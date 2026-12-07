#!/usr/bin/env node
/**
 * Guarda de integridade bidirecional entre docs/, publications.yml e capas.
 *
 * Falha (exit 1) quando:
 *   - um PDF em docs/articles, docs/presentations ou docs/thesis não tem entrada no YAML;
 *   - uma entrada aponta para um PDF inexistente;
 *   - há id duplicado ou campo obrigatório vazio;
 *   - falta uma capa ou o sourceSha256 não corresponde mais ao PDF;
 *   - o manifesto covers.json está dessincronizado do YAML;
 *   - as capas somam 10 MB ou mais.
 *
 * O sentinela TODO(from docs/README.md) é permitido; apenas é contabilizado.
 *
 * Sem contagens fixas: qualquer número N de PDFs exige N entradas mapeadas
 * (mais o registro de software, sem PDF). Stubs do auto-ingest (metadados
 * TODO, `related: []`) passam — o `related` vazio só é exigido quando a
 * entrada não contém TODO.
 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';

const SITE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO = path.resolve(SITE, '..');
const DATA = path.join(SITE, 'src', 'data', 'publications.yml');
const COVERS = path.join(SITE, 'src', 'assets', 'covers');
const MANIFEST = path.join(COVERS, 'covers.json');
const PROVENANCE = path.join(SITE, 'src', 'data', 'pdf-provenance.json');

const TODO = 'TODO(from docs/README.md)';
const MAX_COVER_BYTES = 10_000_000;
const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const TYPES = [
  'article-journal',
  'article-conference',
  'presentation',
  'software',
];
// Contagens por tipo são dinâmicas (o auto-ingest adiciona entradas);
// apenas relatadas no resumo, sem valores fixos esperados.
const STRING_FIELDS = [
  'id',
  'type',
  'venue',
  'title',
  'title_pt',
  'authors_display',
  'abstract',
  'doi',
  'external_url',
  'license',
];
const ARRAY_FIELDS = ['authors', 'keywords'];

const problems = [];
const notes = [];

function problem(message) {
  problems.push(message);
}

function toPosix(file) {
  return file.split(path.sep).join('/');
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(file)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')))
      .on('error', reject);
  });
}

const SCAN_DIRS = ['docs/articles', 'docs/presentations', 'docs/thesis'];
const MARKDOWN_FILES = ['README.md', 'docs/README.md'];

async function checkMarkdownLinks() {
  for (const relativeFile of MARKDOWN_FILES) {
    const file = path.join(REPO, relativeFile);
    const source = await readFile(file, 'utf8');
    const links = /\]\(([^)]*)\)/g;
    let match;
    while ((match = links.exec(source))) {
      const href = match[1].trim();
      const line = source.slice(0, match.index).split('\n').length;
      if (!href) {
        problem(`${relativeFile}:${line}: link Markdown sem destino.`);
        continue;
      }
      if (href.startsWith('#') || /^(?:https?:|mailto:)/i.test(href)) continue;

      const localPath = href.split(/[?#]/, 1)[0];
      let decodedPath;
      try {
        decodedPath = decodeURIComponent(localPath);
      } catch {
        problem(`${relativeFile}:${line}: caminho de link inválido: ${href}`);
        continue;
      }
      if (!decodedPath) {
        problem(`${relativeFile}:${line}: link Markdown sem destino local.`);
        continue;
      }
      try {
        await stat(path.resolve(path.dirname(file), decodedPath));
      } catch {
        problem(`${relativeFile}:${line}: destino local não encontrado: ${href}`);
      }
    }
  }
}

async function listPdfs() {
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
      if (entry.toLowerCase().endsWith('.pdf')) {
        found.push(toPosix(`${dir}/${entry}`));
      }
    }
  }
  return found.sort();
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function countTodo(value) {
  if (typeof value === 'string') return value === TODO ? 1 : 0;
  if (Array.isArray(value)) return value.includes(TODO) ? 1 : 0;
  return 0;
}

/** Stub do auto-ingest: algum campo obrigatório ainda é o sentinela TODO. */
function hasTodo(entry) {
  if (!entry || typeof entry !== 'object') return false;
  for (const field of [...STRING_FIELDS, ...ARRAY_FIELDS]) {
    if (countTodo(entry[field]) > 0) return true;
  }
  return false;
}

async function main() {
  const raw = yaml.load(await readFile(DATA, 'utf8'));
  if (!Array.isArray(raw)) {
    problem(`${DATA} precisa conter uma lista de publicações.`);
    throw new Error('YAML inválido');
  }

  const entries = raw;

  const ids = new Map();
  const byPdf = new Map();
  const byType = Object.fromEntries(TYPES.map((type) => [type, 0]));
  const todo = new Map();

  for (const [index, entry] of entries.entries()) {
    const label = isNonEmptyString(entry?.id) ? entry.id : `#${index + 1}`;

    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      problem(`entrada ${label}: não é um objeto`);
      continue;
    }

    for (const field of STRING_FIELDS) {
      if (!isNonEmptyString(entry[field])) {
        problem(`${label}: campo obrigatório vazio: ${field}`);
      }
    }
    for (const field of ARRAY_FIELDS) {
      const value = entry[field];
      if (!Array.isArray(value) || value.length === 0) {
        problem(`${label}: campo obrigatório vazio: ${field}`);
        continue;
      }
      const empty = value.findIndex((item) => !isNonEmptyString(item));
      if (empty !== -1) {
        problem(`${label}: ${field}[${empty}] vazio ou inválido`);
      }
    }

    if (!Array.isArray(entry.related)) {
      problem(`${label}: campo obrigatório inválido: related`);
    } else {
      const empty = entry.related.findIndex((item) => !isNonEmptyString(item));
      if (empty !== -1) {
        problem(`${label}: related[${empty}] vazio ou inválido`);
      }
    }

    if (isNonEmptyString(entry.id) && !ID_PATTERN.test(entry.id)) {
      problem(`${label}: id inválido; use [a-z0-9-]`);
    }
    if (isNonEmptyString(entry.id)) {
      if (ids.has(entry.id)) {
        problem(`id duplicado: ${entry.id}`);
      } else {
        ids.set(entry.id, entry);
      }
    }

    if (!TYPES.includes(entry.type)) {
      problem(`${label}: type inválido: ${String(entry.type)}`);
    } else {
      byType[entry.type] += 1;
    }

    if (!Number.isInteger(entry.year)) {
      problem(`${label}: year precisa ser inteiro`);
    }

    if (
      isNonEmptyString(entry.external_url) &&
      entry.external_url !== TODO &&
      !/^https?:\/\/\S+$/.test(entry.external_url)
    ) {
      problem(`${label}: external_url inválida: ${entry.external_url}`);
    }

    for (const field of [
      'title_pt',
      'authors',
      'authors_display',
      'abstract',
      'keywords',
      'doi',
      'external_url',
      'license',
    ]) {
      const count = countTodo(entry[field]);
      if (count > 0) todo.set(field, (todo.get(field) ?? 0) + count);
    }

    if (entry.type === 'software') {
      if (entry.pdf !== null) {
        problem(`${label}: registro de software deve ter pdf: null`);
      }
    } else if (!isNonEmptyString(entry.pdf)) {
      problem(`${label}: campo pdf vazio; esperado caminho ou null`);
    }

    if (isNonEmptyString(entry.pdf)) {
      if (byPdf.has(entry.pdf)) {
        problem(
          `PDF usado por mais de uma entrada: ${entry.pdf} ` +
            `(${byPdf.get(entry.pdf)} e ${label})`,
        );
      } else {
        byPdf.set(entry.pdf, label);
      }
    }

    // Stubs do auto-ingest (com TODO) podem nascer com `related: []`; o dono
    // preenche o artigo relacionado na PR. Entradas completas seguem exigidas.
    if (
      entry.type === 'presentation' &&
      Array.isArray(entry.related) &&
      entry.related.length === 0 &&
      !hasTodo(entry)
    ) {
      problem(`${label}: apresentação/pôster sem related`);
    }
  }

  // Sem contagens fixas por tipo: o auto-ingest adiciona entradas e o resumo
  // abaixo relata a distribuição atual.

  for (const entry of entries) {
    if (!entry || !Array.isArray(entry.related)) continue;
    for (const related of entry.related) {
      if (!ids.has(related)) {
        problem(`${entry.id}: related inexistente: ${related}`);
      }
    }
  }

  const diskPdfs = await listPdfs();
  const diskSet = new Set(diskPdfs);
  const pendingPdfs = [];
  for (const pdf of diskPdfs) {
    if (!byPdf.has(pdf)) pendingPdfs.push(pdf);
  }
  for (const [pdf, id] of byPdf) {
    if (!diskSet.has(pdf)) problem(`${id}: PDF inexistente: ${pdf}`);
  }

  let manifest;
  try {
    manifest = JSON.parse(await readFile(MANIFEST, 'utf8'));
  } catch (error) {
    problem(
      `covers.json ausente ou inválido: ${error instanceof Error ? error.message : String(error)}`,
    );
    manifest = [];
  }
  if (!Array.isArray(manifest)) {
    problem('covers.json precisa conter uma lista.');
    manifest = [];
  }

  const coversById = new Map();
  for (const cover of manifest) {
    if (!cover || typeof cover !== 'object') {
      problem('covers.json: registro de capa inválido');
      continue;
    }
    if (!isNonEmptyString(cover.id)) {
      problem('covers.json: capa sem id');
      continue;
    }
    if (coversById.has(cover.id)) {
      problem(`covers.json: capa duplicada: ${cover.id}`);
      continue;
    }
    coversById.set(cover.id, cover);
  }
  const coverByPdf = new Map(
    manifest
      .filter((cover) => cover && typeof cover === 'object')
      .map((cover) => [cover.sourcePdf, cover]),
  );

  let coverTotal = 0;
  const coverFiles = new Set();
  for (const entry of entries) {
    if (!entry || !isNonEmptyString(entry.pdf)) continue;

    const cover = coversById.get(entry.id);
    const coverPath = path.join(COVERS, `${entry.id}.webp`);
    coverFiles.add(`${entry.id}.webp`);
    const pdfExists = diskSet.has(entry.pdf);

    let info;
    try {
      info = await stat(coverPath);
    } catch {
      problem(`${entry.id}: capa ausente: ${toPosix(coverPath)}`);
      continue;
    }
    coverTotal += info.size;

    if (!cover) {
      problem(`${entry.id}: capa existe mas não está em covers.json`);
      continue;
    }
    if (cover.sourcePdf !== entry.pdf) {
      problem(
        `${entry.id}: covers.json aponta para ${cover.sourcePdf}; YAML aponta para ${entry.pdf}`,
      );
    }
    if (!Number.isInteger(cover.bytes) || cover.bytes < 1) {
      problem(`${entry.id}: covers.json com bytes inválido`);
    } else if (pdfExists) {
      const pdfInfo = await stat(path.join(REPO, entry.pdf));
      if (pdfInfo.size !== cover.bytes) {
        problem(
          `${entry.id}: bytes do PDF mudaram (manifesto ${cover.bytes}, atual ${pdfInfo.size})`,
        );
      }
    }
    if (!Number.isInteger(cover.pages) || cover.pages < 1) {
      problem(`${entry.id}: covers.json com pages inválido`);
    }
    if (!Number.isInteger(cover.width) || cover.width < 1 || cover.width > 640) {
      problem(`${entry.id}: largura de capa inválida: ${cover.width}`);
    }
    if (!Number.isInteger(cover.height) || cover.height < 1) {
      problem(`${entry.id}: altura de capa inválida: ${cover.height}`);
    }
    if (!/^[a-f0-9]{64}$/.test(String(cover.sourceSha256))) {
      problem(`${entry.id}: sourceSha256 inválido no covers.json`);
      continue;
    }

    if (pdfExists) {
      const actual = await sha256File(path.join(REPO, entry.pdf));
      if (actual !== cover.sourceSha256) {
        problem(
          `${entry.id}: sourceSha256 não corresponde ao PDF\n` +
            `      manifesto: ${cover.sourceSha256}\n` +
            `      atual:     ${actual}`,
        );
      }
    }
  }

  for (const [id] of coversById) {
    if (!ids.has(id)) problem(`covers.json: capa sem entrada no YAML: ${id}`);
  }

  try {
    const files = await readdir(COVERS);
    for (const file of files) {
      if (!file.endsWith('.webp')) continue;
      if (!coverFiles.has(file)) {
        problem(`capa sem entrada no YAML: ${file}`);
      }
    }
  } catch {
    problem(`diretório de capas ausente: ${toPosix(COVERS)}`);
  }

  if (coverTotal >= MAX_COVER_BYTES) {
    problem(
      `capas somam ${coverTotal} bytes; limite ${MAX_COVER_BYTES} (10 MB)`,
    );
  }

  let provenance;
  try {
    provenance = JSON.parse(await readFile(PROVENANCE, 'utf8'));
  } catch (error) {
    problem(
      `pdf-provenance.json ausente ou inválido: ${error instanceof Error ? error.message : String(error)}`,
    );
    provenance = [];
  }
  if (!Array.isArray(provenance)) {
    problem('pdf-provenance.json precisa conter uma lista.');
    provenance = [];
  }
  const provenanceHashes = new Set();
  for (const record of provenance) {
    if (!record || typeof record !== 'object') {
      problem('pdf-provenance.json contém registro inválido.');
      continue;
    }
    if (!/^[a-f0-9]{64}$/.test(String(record.sha256))) {
      problem('pdf-provenance.json contém sha256 inválido.');
      continue;
    }
    if (provenanceHashes.has(record.sha256)) {
      problem(`pdf-provenance.json contém sha256 duplicado: ${record.sha256}`);
    }
    provenanceHashes.add(record.sha256);
    if (typeof record.originalPath !== 'string' || !/^(docs|uploads)\//.test(record.originalPath)) {
      problem(`proveniência ${record.sha256}: originalPath inválido.`);
    }
    if (record.status === 'organized') {
      if (typeof record.destinationPath !== 'string' || !diskSet.has(record.destinationPath)) {
        problem(`proveniência ${record.sha256}: destino não existe em docs/.`);
        continue;
      }
      const cover = coverByPdf.get(record.destinationPath);
      if (!cover || cover.sourceSha256 !== record.sha256) {
        problem(`proveniência ${record.sha256}: hash não confere com covers.json.`);
      }
    } else if (record.status === 'needs-review') {
      if (typeof record.reason !== 'string' || !record.reason) {
        problem(`proveniência ${record.sha256}: registro de revisão sem motivo.`);
      }
    } else {
      problem(`proveniência ${record.sha256}: status desconhecido (${record.status}).`);
    }
  }

  await checkMarkdownLinks();

  if (pendingPdfs.length && process.argv.includes('--defer-uncatalogued') && problems.length === 0) {
    console.log(`check-content: publicação aguarda o catálogo de ${pendingPdfs.length} PDF(s).`);
    process.exit(2);
  }
  for (const pdf of pendingPdfs) problem(`PDF sem entrada no YAML: ${pdf}`);

  if (problems.length > 0) {
    console.error(`check-content: FALHOU (${problems.length} problema(s))`);
    for (const message of problems) console.error(`  - ${message}`);
    process.exit(1);
  }

  const todoSummary = [...todo.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([field, count]) => `${field}=${count}`)
    .join(', ');

  console.log('check-content: OK');
  console.log(
    `  entradas: ${entries.length} ` +
      TYPES.map((type) => `${type}=${byType[type]}`).join(', '),
  );
  console.log(`  PDFs: ${diskPdfs.length}, todos mapeados`);
  console.log(`  proveniência: ${provenance.length} registro(s) válido(s)`);
  console.log(
    `  capas: ${coversById.size}, ${coverTotal} bytes ` +
      `(${(coverTotal / 1024 / 1024).toFixed(2)} MiB), sha256 confere`,
  );
  console.log(`  TODO (${TODO}): ${todoSummary || 'nenhum'}`);
  for (const note of notes) console.log(`  nota: ${note}`);
}

main().catch((error) => {
  console.error(
    `check-content: FALHOU — ${error instanceof Error ? error.message : String(error)}`,
  );
  if (problems.length > 0) {
    for (const message of problems) console.error(`  - ${message}`);
  }
  process.exit(1);
});
