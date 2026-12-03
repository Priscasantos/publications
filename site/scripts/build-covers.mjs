#!/usr/bin/env node
/**
 * Gera as capas WebP (página 1) dos 13 PDFs e o manifesto covers.json.
 *
 * Ferramentas: `pdftoppm` (Poppler) renderiza a página 1 em PNG e o
 * ImageMagick (`convert`/`magick`) reduz para 600 px de largura e codifica
 * WebP qualidade 75. A largura 600 (abaixo do máximo 640) foi escolhida
 * porque 640 px em qualidade 75 ultrapassava o orçamento de 1,0 MB.
 *
 * O script é fail-closed: valida o YAML, exige 14 entradas e 13 PDFs,
 * compara os caminhos nos dois sentidos e recusa publicar um conjunto de
 * capas que não caiba em 1,0 MB.
 */
import { createHash } from 'node:crypto';
import { execFile as execFileCallback } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';

const execFile = promisify(execFileCallback);

const SITE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO = path.resolve(SITE, '..');
const DATA = path.join(SITE, 'src', 'data', 'publications.yml');
const COVERS = path.join(SITE, 'src', 'assets', 'covers');
const MANIFEST = path.join(COVERS, 'covers.json');

const EXPECTED_ENTRIES = 14;
const EXPECTED_PDFS = 13;
const RENDER_WIDTH = 1200;
const COVER_WIDTH = 600;
const WEBP_QUALITY = 75;
const MAX_COVER_BYTES = 1_000_000;
const ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

function toPosix(file) {
  return file.split(path.sep).join('/');
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

async function listPdfs() {
  const found = [];
  for (const dir of ['docs/articles', 'docs/presentations']) {
    const absolute = path.join(REPO, dir);
    const entries = await readdir(absolute, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isFile() && entry.name.toLowerCase().endsWith('.pdf')) {
        found.push(`${dir}/${entry.name}`);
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
    'DEPENDENCY_MISSING: nenhum codificador WebP encontrado (convert ou magick).',
  );
}

function fail(message, details = []) {
  console.error(`build-covers: FALHOU — ${message}`);
  for (const detail of details) console.error(`  - ${detail}`);
  process.exit(1);
}

async function main() {
  for (const [command, why] of [
    ['pdftoppm', 'renderizar a página 1'],
    ['pdfinfo', 'ler o número de páginas'],
  ]) {
    if (!(await commandExists(command))) {
      fail(`DEPENDENCY_MISSING: ${command} não encontrado (${why}).`);
    }
  }
  const webp = await webpTools();

  const raw = yaml.load(await readFile(DATA, 'utf8'));
  if (!Array.isArray(raw)) fail(`${DATA} precisa conter uma lista.`);

  const entries = raw;
  const problems = [];

  if (entries.length !== EXPECTED_ENTRIES) {
    problems.push(
      `publications.yml tem ${entries.length} entradas; esperado ${EXPECTED_ENTRIES}`,
    );
  }

  const ids = new Set();
  const byPdf = new Map();
  for (const [index, entry] of entries.entries()) {
    const label = entry && typeof entry === 'object' ? entry.id ?? `#${index}` : `#${index}`;
    if (!entry || typeof entry !== 'object') {
      problems.push(`entrada ${label} não é um objeto`);
      continue;
    }
    if (typeof entry.id !== 'string' || !ID_PATTERN.test(entry.id)) {
      problems.push(`id inválido em ${label}: use [a-z0-9-]`);
      continue;
    }
    if (ids.has(entry.id)) {
      problems.push(`id duplicado: ${entry.id}`);
      continue;
    }
    ids.add(entry.id);

    if (entry.pdf === null) {
      if (entry.type !== 'software') {
        problems.push(`${entry.id}: somente software pode ter pdf: null`);
      }
      continue;
    }
    if (typeof entry.pdf !== 'string' || entry.pdf.trim() === '') {
      problems.push(`${entry.id}: campo pdf vazio ou inválido`);
      continue;
    }
    if (byPdf.has(entry.pdf)) {
      problems.push(`PDF usado por mais de uma entrada: ${entry.pdf}`);
      continue;
    }
    byPdf.set(entry.pdf, entry);
  }

  const diskPdfs = await listPdfs();
  if (diskPdfs.length !== EXPECTED_PDFS) {
    problems.push(
      `docs/ tem ${diskPdfs.length} PDFs; esperado ${EXPECTED_PDFS}`,
    );
  }
  for (const pdf of diskPdfs) {
    if (!byPdf.has(pdf)) problems.push(`PDF sem entrada no YAML: ${pdf}`);
  }
  for (const pdf of byPdf.keys()) {
    if (!diskPdfs.includes(pdf)) {
      problems.push(`entrada aponta para PDF inexistente: ${pdf}`);
    }
  }

  if (problems.length > 0) fail('estado inválido antes de gerar capas', problems);

  await rm(COVERS, { recursive: true, force: true });
  await mkdir(COVERS, { recursive: true });
  const tmp = await mkdtemp(path.join(tmpdir(), 'publications-covers-'));
  const records = [];

  try {
    for (const pdf of diskPdfs) {
      const entry = byPdf.get(pdf);
      const absolute = path.join(REPO, pdf);
      const buffer = await readFile(absolute);
      const pages = await pdfPages(absolute);

      const png = await renderPng(absolute, path.join(tmp, entry.id));
      const output = path.join(COVERS, `${entry.id}.webp`);
      await webp.encode(png, output);
      const { width, height } = await webp.size(output);
      const coverBytes = (await stat(output)).size;

      records.push({
        id: entry.id,
        sourcePdf: pdf,
        sourceSha256: sha256(buffer),
        bytes: buffer.length,
        pages,
        width,
        height,
      });

      console.log(
        `  ${entry.id}: ${width}x${height}, ${coverBytes} bytes ` +
          `(${pages} páginas, ${(buffer.length / 1024 / 1024).toFixed(1)} MiB)`,
      );
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }

  if (records.length !== EXPECTED_PDFS) {
    fail(`foram geradas ${records.length} capas; esperado ${EXPECTED_PDFS}`);
  }
  for (const record of records) {
    if (record.width > 640) fail(`capa larga demais: ${record.id} (${record.width}px)`);
    if (record.pages < 1) fail(`PDF sem páginas: ${record.sourcePdf}`);
  }

  records.sort((a, b) => a.id.localeCompare(b.id));
  await writeFile(MANIFEST, `${JSON.stringify(records, null, 2)}\n`, 'utf8');

  const total = (
    await Promise.all(records.map((r) => stat(path.join(COVERS, `${r.id}.webp`))))
  ).reduce((sum, info) => sum + info.size, 0);

  if (total >= MAX_COVER_BYTES) {
    fail(
      `capas somam ${total} bytes (limite ${MAX_COVER_BYTES}); ` +
        'reduza COVER_WIDTH ou WEBP_QUALITY',
    );
  }

  console.log(
    `build-covers: ${records.length} capas (${webp.name}) em ${toPosix(COVERS)} — ` +
      `${total} bytes (${(total / 1024).toFixed(0)} KiB).`,
  );
}

main().catch((error) => {
  console.error(
    `build-covers: FALHOU — ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
});
