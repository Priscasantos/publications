#!/usr/bin/env node
/**
 * Ingestão automática de PDFs órfãos em docs/.
 *
 * Uso: node scripts/auto-ingest.mjs [--pr-body <path>]
 *
 * Varre `docs/articles`, `docs/presentations` e `docs/thesis` (recursivo,
 * como check-content.mjs; diretórios ausentes são ignorados) e compara com
 * os `pdf:` de src/data/publications.yml. Para cada PDF sem entrada:
 *   - gera a capa WebP 600 px q75 (mesmo pipeline pdftoppm→WebP de
 *     build-covers.mjs: RENDER_WIDTH 1200, COVER_WIDTH 600, WEBP_QUALITY 75);
 *   - acrescenta o registro em src/assets/covers/covers.json (ordenado por id);
 *   - propõe metadados a partir do PDF e da proveniência, com pendências
 *     explícitas e um relatório de revisão para os dados extraídos.
 *
 * Códigos de saída: 0 = ingeriu ≥1 PDF (resumo no stdout); 2 = nada a
 * fazer (idempotente); 1 = erro (fail-closed, sem escrita parcial válida).
 */
import { createHash } from 'node:crypto';
import { execFile as execFileCallback } from 'node:child_process';
import {
  appendFile,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { readCatalogMetadata } from './pdf-catalog-metadata.mjs';

const execFile = promisify(execFileCallback);

const SITE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO = path.resolve(SITE, '..');
const DATA = path.join(SITE, 'src', 'data', 'publications.yml');
const COVERS = path.join(SITE, 'src', 'assets', 'covers');
const MANIFEST = path.join(COVERS, 'covers.json');
const PROVENANCE = path.join(SITE, 'src/data/pdf-provenance.json');

const TODO = 'TODO(from docs/README.md)';
const SCAN_DIRS = ['docs/articles', 'docs/presentations', 'docs/thesis'];
const RENDER_WIDTH = 1200;
const COVER_WIDTH = 600;
const WEBP_QUALITY = 75;
const MAX_COVER_BYTES = 10_000_000;
const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const TYPES = [
  'article-journal',
  'article-conference',
  'presentation',
  'software',
];
const TODO_FIELDS = [
  'venue',
  'title',
  'title_pt',
  'authors',
  'authors_display',
  'abstract',
  'keywords',
  'doi',
  'external_url',
  'license',
];

function toPosix(file) {
  return file.split(path.sep).join('/');
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

/** id a partir do nome do arquivo: minúsculas, sem acento, [a-z0-9-]. */
function slugify(basename) {
  const noExt = basename.replace(/\.pdf$/i, '');
  const slug = noExt
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');
  return slug || 'doc';
}

function inferType(posixPdf, provenance) {
  if (posixPdf.startsWith('docs/presentations/')) return 'presentation';
  if (provenance?.originalPath?.startsWith('uploads/articles/periodicos/')) return 'article-journal';
  return 'article-conference';
}

/** Ano do nome do arquivo (primeiro 19xx/20xx) ou ano atual (sempre VERIFY). */
function inferYear(basename) {
  const match = /((?:19|20)\d{2})/.exec(basename);
  if (match) return { year: Number(match[1]), from: 'nome do arquivo' };
  return { year: new Date().getFullYear(), from: 'ano atual (confirmar)' };
}

async function listDiskPdfs() {
  const found = [];
  for (const dir of SCAN_DIRS) {
    const absolute = path.join(REPO, dir);
    let entries;
    try {
      entries = await readdir(absolute, { recursive: true });
    } catch (error) {
      if (error?.code === 'ENOENT') continue; // pasta ainda não existe (ex.: thesis/)
      throw error;
    }
    for (const entry of entries) {
      if (String(entry).toLowerCase().endsWith('.pdf')) {
        found.push(toPosix(`${dir}/${entry}`));
      }
    }
  }
  return found.sort();
}

async function commandExists(command) {
  try {
    await execFile('which', [command]);
    return true;
  } catch {
    return false;
  }
}

async function pdfPages(pdf) {
  const { stdout } = await execFile('pdfinfo', [pdf]);
  const match = /^Pages:\s+(\d+)\s*$/m.exec(stdout);
  if (!match) throw new Error(`pdfinfo não informou o número de páginas: ${pdf}`);
  return Number(match[1]);
}

async function renderPng(pdf, prefix) {
  await execFile('pdftoppm', [
    '-f',
    '1',
    '-l',
    '1',
    '-singlefile',
    '-scale-to-x',
    String(RENDER_WIDTH),
    '-scale-to-y',
    '-1',
    '-png',
    pdf,
    prefix,
  ]);
  return `${prefix}.png`;
}

async function webpTools() {
  if (await commandExists('convert')) {
    return {
      name: 'ImageMagick convert',
      encode: (png, out) =>
        execFile('convert', [
          png,
          '-resize',
          `${COVER_WIDTH}x>`,
          '-strip',
          '-quality',
          String(WEBP_QUALITY),
          '-define',
          'webp:method=6',
          out,
        ]),
      size: async (file) => {
        const { stdout } = await execFile('identify', [
          '-format',
          '%w %h',
          file,
        ]);
        const [width, height] = stdout.trim().split(/\s+/).map(Number);
        return { width, height };
      },
    };
  }

  if (await commandExists('magick')) {
    return {
      name: 'ImageMagick magick',
      encode: (png, out) =>
        execFile('magick', [
          png,
          '-resize',
          `${COVER_WIDTH}x>`,
          '-strip',
          '-quality',
          String(WEBP_QUALITY),
          '-define',
          'webp:method=6',
          out,
        ]),
      size: async (file) => {
        const { stdout } = await execFile('magick', [
          'identify',
          '-format',
          '%w %h',
          file,
        ]);
        const [width, height] = stdout.trim().split(/\s+/).map(Number);
        return { width, height };
      },
    };
  }

  throw new Error(
    'DEPENDÊNCIA_FALTANDO: nenhum codificador WebP encontrado (convert ou magick).',
  );
}

function fail(message, details = []) {
  const detailText = details.length ? `\n${details.map((detail) => `  - ${detail}`).join('\n')}` : '';
  throw new Error(`auto-ingest: FALHOU — ${message}${detailText}`);
}

function pendingFields(entry) {
  return TODO_FIELDS.filter((field) => entry[field] === TODO || entry[field]?.includes?.(TODO));
}

function prBody(ingested) {
  const lines = [
    `## PDFs preparados para revisão (${ingested.length})`,
    '',
    'Confira os dados extraídos no catálogo antes de mesclar. A publicação no Pages começa após o merge.',
    '',
  ];
  for (const { entry, yearFrom } of ingested) {
    const pending = pendingFields(entry);
    lines.push(`### \`${entry.id}\``);
    lines.push(`- Tipo: \`${entry.type}\`. Ano: ${entry.year} (${yearFrom}).`);
    lines.push(`- Conferir no catálogo: ${TODO_FIELDS.filter((field) => !pending.includes(field)).join(', ') || 'nenhum metadado extraído'}.`);
    if (pending.length) lines.push(`- Preencher se disponível: ${pending.join(', ')}.`);
    if (entry.type === 'presentation' && !entry.related.length) {
      lines.push('- Confirmar se há um artigo relacionado.');
    }
    lines.push('');
  }
  return lines.join('\n') + '\n';
}

async function main() {
  const prBodyIndex = process.argv.indexOf('--pr-body');
  const prBodyPath =
    (prBodyIndex !== -1 ? process.argv[prBodyIndex + 1] : null) ||
    process.env.INGEST_PR_BODY ||
    null;

  for (const [command, why] of [
    ['pdftoppm', 'renderizar a página 1'],
    ['pdfinfo', 'ler metadados e número de páginas'],
    ['pdftotext', 'ler o conteúdo do PDF'],
  ]) {
    if (!(await commandExists(command))) {
      fail(`DEPENDÊNCIA_FALTANDO: ${command} não encontrado (${why}).`);
    }
  }
  const webp = await webpTools().catch((error) => fail(error.message));

  let raw;
  try {
    raw = yaml.load(await readFile(DATA, 'utf8'));
  } catch (error) {
    fail(
      `não foi possível ler ${DATA}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!Array.isArray(raw)) fail(`${DATA} precisa conter uma lista.`);
  const entries = raw;

  const ids = new Set();
  const pdfToId = new Map();
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    if (typeof entry.id === 'string') ids.add(entry.id);
    if (typeof entry.pdf === 'string') pdfToId.set(entry.pdf, entry.id);
  }

  let manifest;
  try {
    manifest = JSON.parse(await readFile(MANIFEST, 'utf8'));
  } catch (error) {
    fail(
      `covers.json ausente ou inválido — rode "npm run covers": ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!Array.isArray(manifest)) fail('covers.json precisa conter uma lista.');
  const manifestById = new Map(
    manifest.filter((c) => c && typeof c === 'object').map((c) => [c.id, c]),
  );

  const diskPdfs = await listDiskPdfs().catch((error) => fail(error.message));
  const orphans = diskPdfs.filter((pdf) => !pdfToId.has(pdf));

  if (orphans.length === 0) {
    console.log('auto-ingest: nada a fazer — todos os PDFs têm entrada no YAML.');
    process.exit(2);
  }

  const provenance = JSON.parse(await readFile(PROVENANCE, 'utf8'));
  const byDestination = new Map(provenance.map((item) => [item.destinationPath, item]));
  const planned = [];
  for (const pdf of orphans) {
    const base = slugify(path.posix.basename(pdf));
    let id = base;
    let n = 2;
    while (ids.has(id)) id = `${base}-${n++}`;
    ids.add(id);
    const source = byDestination.get(pdf);
    const type = inferType(pdf, source);
    const { year, from } = source?.year
      ? { year: source.year, from: source.yearSource }
      : inferYear(path.posix.basename(pdf));
    const metadata = await readCatalogMetadata(path.join(REPO, pdf), source);
    const entry = {
      id, type, year,
      venue: metadata.venue || TODO,
      title: metadata.title || TODO,
      title_pt: TODO,
      authors: metadata.authors.length ? metadata.authors : [TODO],
      authors_display: metadata.authors.join(', ') || TODO,
      abstract: metadata.abstract || TODO,
      keywords: metadata.keywords.length ? metadata.keywords : [TODO],
      pdf,
      doi: metadata.doi || TODO,
      external_url: metadata.doi ? `https://doi.org/${metadata.doi}` : TODO,
      license: TODO,
      related: [],
    };
    planned.push({ id, type, year, yearFrom: from, pdf, entry });
  }

  const articles = [...entries, ...planned.map(({ entry }) => entry)]
    .filter((entry) => entry?.type?.startsWith('article-') && entry.pdf);
  for (const item of planned) {
    if (item.type !== 'presentation') continue;
    const matches = articles.filter((article) =>
      article.year === item.year && path.posix.basename(article.pdf) === path.posix.basename(item.pdf),
    );
    if (matches.length === 1) item.entry.related = [matches[0].id];
  }

  // Orçamento de 10 MB antes de qualquer escrita.
  let existingTotal = 0;
  for (const cover of manifest) {
    if (!cover || typeof cover !== 'object' || typeof cover.id !== 'string') continue;
    try {
      existingTotal += (await stat(path.join(COVERS, `${cover.id}.webp`))).size;
    } catch {
      fail(
        `capa ausente para entrada existente ${cover.id} — rode "npm run covers" antes de ingerir.`,
      );
    }
  }

  // Gera capas só do que falta (reaproveita registro+arquivo quando o sha confere).
  const tmp = await mkdtemp(path.join(tmpdir(), 'publications-ingest-'));
  const generatedWebp = [];
  const newRecords = [];
  try {
    for (const item of planned) {
      const absolute = path.join(REPO, item.pdf);
      let buffer;
      try {
        buffer = await readFile(absolute);
      } catch {
        fail(`PDF órfão ilegível: ${item.pdf}`);
      }
      const digest = sha256(buffer);
      const existing = manifestById.get(item.id);
      const webpPath = path.join(COVERS, `${item.id}.webp`);
      if (
        existing &&
        existing.sourcePdf === item.pdf &&
        existing.sourceSha256 === digest
      ) {
        try {
          await stat(webpPath);
          newRecords.push(existing);
          console.log(`  ${item.id}: capa reaproveitada (sha confere).`);
          continue;
        } catch {
          // cai para regenerar
        }
      }
      const pages = await pdfPages(absolute);
      const png = await renderPng(absolute, path.join(tmp, item.id));
      await webp.encode(png, webpPath);
      generatedWebp.push(webpPath);
      const { width, height } = await webp.size(webpPath);
      const coverBytes = (await stat(webpPath)).size;
      if (width > 640) fail(`capa larga demais: ${item.id} (${width}px)`);
      if (pages < 1) fail(`PDF sem páginas: ${item.pdf}`);
      newRecords.push({
        id: item.id,
        sourcePdf: item.pdf,
        sourceSha256: digest,
        bytes: buffer.length,
        pages,
        width,
        height,
      });
      console.log(
        `  ${item.id}: ${width}x${height}, ${coverBytes} bytes (${pages} páginas).`,
      );
    }
  } catch (error) {
    for (const file of generatedWebp) await rm(file, { force: true });
    if (error instanceof Error && error.message.startsWith('auto-ingest:')) throw error;
    fail(error instanceof Error ? error.message : String(error));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }

  const freshBytes = (
    await Promise.all(generatedWebp.map((f) => stat(f)))
  ).reduce((sum, info) => sum + info.size, 0);
  if (existingTotal + freshBytes >= MAX_COVER_BYTES) {
    for (const file of generatedWebp) await rm(file, { force: true });
    fail(
      `capas somariam ${existingTotal + freshBytes} bytes (limite ${MAX_COVER_BYTES}); ` +
        'reduza COVER_WIDTH ou WEBP_QUALITY',
    );
  }

  // Valida o YAML combinado em memória ANTES de escrever.
  let original;
  try {
    original = await readFile(DATA, 'utf8');
  } catch {
    fail(`não foi possível ler ${DATA}`);
  }
  const blocks = planned.map(({ entry }) => yaml.dump([entry], {
    lineWidth: -1, noRefs: true, quotingType: '"',
  })).join('\n');
  const combined = (original.endsWith('\n') ? original : `${original}\n`) + `\n${blocks}`;
  let parsed;
  try {
    parsed = yaml.load(combined);
  } catch (error) {
    for (const file of generatedWebp) await rm(file, { force: true });
    fail(
      `stub YAML inválido: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!Array.isArray(parsed)) {
    for (const file of generatedWebp) await rm(file, { force: true });
    fail('YAML combinado inválido após anexar stubs.');
  }
  const seen = new Set(entries.map((e) => e?.id));
  for (const item of planned) {
    const found = parsed.find((e) => e && e.id === item.id);
    if (!found) {
      for (const file of generatedWebp) await rm(file, { force: true });
      fail(`stub ${item.id} não sobreviveu ao parse do YAML.`);
    }
    if (
      typeof found.id !== 'string' ||
      !ID_PATTERN.test(found.id) ||
      !TYPES.includes(found.type) ||
      !Number.isInteger(found.year) ||
      found.pdf !== item.pdf
    ) {
      for (const file of generatedWebp) await rm(file, { force: true });
      fail(`stub ${item.id} falhou na validação (id/type/year/pdf).`);
    }
    seen.add(item.id);
  }

  const records = [...manifest, ...newRecords.filter((r) => !manifestById.has(r.id))];
  records.sort((a, b) => String(a.id).localeCompare(String(b.id)));
  await writeFile(MANIFEST, `${JSON.stringify(records, null, 2)}\n`, 'utf8');
  await appendFile(DATA, `\n${blocks}`, 'utf8');

  const body = prBody(planned);
  if (prBodyPath) await writeFile(prBodyPath, body, 'utf8');

  console.log(`auto-ingest: ${planned.length} PDF(s) ingerido(s).`);
  for (const item of planned) {
    const base = path.posix.basename(item.pdf);
    console.log(`INGESTED ${base} id=${item.id} type=${item.type} year=${item.year}`);
    console.log(`TODO_FIELDS ${item.id}: ${pendingFields(item.entry).join(',')}`);
    console.log(
      `VERIFY ${item.id}: type,year${item.type === 'presentation' ? ',related' : ''}`,
    );
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(message.startsWith('auto-ingest:') ? message : `auto-ingest: FALHOU — ${message}`);
  process.exitCode = 1;
});
