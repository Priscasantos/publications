#!/usr/bin/env node
/**
 * Vendoriza o visualizador stock do PDF.js (build legacy) em `public/pdfjs/`.
 *
 * Por que não basta `npm install pdfjs-dist`: o pacote npm publica apenas a
 * biblioteca (`build/`, `web/pdf_viewer.mjs`); o app do viewer
 * (`web/viewer.html`, `web/viewer.mjs`, `web/locale/`, `web/wasm/`,
 * `web/cmaps/`, `web/standard_fonts/`, `web/iccs/`) só existe no artefato
 * oficial de release `pdfjs-<versão>-legacy-dist.zip`. Vendorizamos esse
 * artefato, com versão e sha256 fixados, para que o viewer e a biblioteca
 * sejam sempre o mesmo build.
 *
 * Estrutura publicada (é a que o próprio viewer espera; em PDF.js >= 4 os
 * assets wasm/cmaps/standard_fonts vivem DENTRO de `web/`):
 *
 *   public/pdfjs/
 *   ├── build/   (pdf.mjs, pdf.worker.mjs, pdf.sandbox.mjs)
 *   ├── web/     (viewer.html, viewer.mjs, locale/, wasm/, cmaps/, standard_fonts/, iccs/, images/)
 *   └── LICENSE
 *
 * Exclusões deliberadas:
 *   - `**\/*.map`: source maps de desenvolvimento (~15 MB); não servem ao site.
 *   - `web/compressed.tracemonkey-pldi-09.pdf`: PDF de exemplo do upstream.
 *     Ele quebraria o invariante "dist contém exatamente 13 PDFs" e não é
 *     conteúdo deste site. Só era usado como `defaultUrl`, inerte porque
 *     sempre passamos `?file=`.
 *
 * Idempotente: se o manifesto existir, casar versão + sha256 e os arquivos
 * obrigatórios estiverem presentes, o script não faz nada.
 */
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);

const SITE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(SITE, 'public', 'pdfjs');
const MANIFEST = path.join(OUT, '.vendor.json');

const PDFJS = Object.freeze({
  version: '6.5.438',
  flavor: 'legacy',
  url: 'https://github.com/mozilla/pdf.js/releases/download/v6.5.438/pdfjs-6.5.438-legacy-dist.zip',
  sha256: '55138aa33b5f1f6f68809895338b947f395f344eb6381d424b2420d6daa6a844',
});

const EXCLUDED = Object.freeze([
  '**/*.map',
  'web/compressed.tracemonkey-pldi-09.pdf',
]);

const REQUIRED = Object.freeze([
  'build/pdf.mjs',
  'build/pdf.worker.mjs',
  'build/pdf.sandbox.mjs',
  'build/pdf.renderer.mjs',
  'web/viewer.html',
  'web/viewer.mjs',
  'web/viewer.css',
  'web/locale/pt-BR/viewer.ftl',
  'web/wasm',
  'web/cmaps',
  'web/standard_fonts',
]);

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

async function exists(target) {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

async function readManifest() {
  try {
    return JSON.parse(await readFile(MANIFEST, 'utf8'));
  } catch {
    return null;
  }
}

async function missingEntries(root) {
  const missing = [];
  for (const entry of REQUIRED) {
    if (!(await exists(path.join(root, entry)))) missing.push(entry);
  }
  return missing;
}

async function dirSize(root) {
  let total = 0;
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const parent = entry.parentPath ?? entry.path;
    total += (await stat(path.join(parent, entry.name))).size;
  }
  return total;
}

function formatBytes(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function shouldSkipCopy(source) {
  if (source.endsWith('.map')) return true;
  if (path.basename(source) === 'compressed.tracemonkey-pldi-09.pdf') return true;
  return false;
}

async function main() {
  const current = await readManifest();
  if (
    current &&
    current.version === PDFJS.version &&
    current.sha256 === PDFJS.sha256 &&
    current.flavor === PDFJS.flavor &&
    (await missingEntries(OUT)).length === 0
  ) {
    console.log(
      `vendor-pdfjs: PDF.js ${PDFJS.version} (${PDFJS.flavor}) já vendorizado — nada a fazer.`,
    );
    return;
  }

  console.log(`vendor-pdfjs: obtendo PDF.js ${PDFJS.version} (${PDFJS.flavor})...`);
  const response = await fetch(PDFJS.url, { redirect: 'follow' });
  if (!response.ok) {
    throw new Error(
      `download falhou: ${response.status} ${response.statusText} — ${PDFJS.url}`,
    );
  }
  const archive = Buffer.from(await response.arrayBuffer());
  const digest = sha256(archive);
  if (digest !== PDFJS.sha256) {
    throw new Error(
      `sha256 do artefato não confere.\n  esperado: ${PDFJS.sha256}\n  obtido:   ${digest}`,
    );
  }

  const work = await mkdtemp(path.join(tmpdir(), 'pdfjs-vendor-'));
  try {
    const zip = path.join(work, 'pdfjs.zip');
    const extracted = path.join(work, 'extracted');
    await writeFile(zip, archive);

    try {
      await run('unzip', ['-q', '-o', zip, '-d', extracted], {
        maxBuffer: 16 * 1024 * 1024,
      });
    } catch (error) {
      if (error?.code === 'ENOENT') {
        throw new Error(
          "comando 'unzip' não encontrado no PATH; ele é necessário para extrair o artefato do PDF.js.",
        );
      }
      throw error;
    }

    const missing = await missingEntries(extracted);
    if (missing.length > 0) {
      throw new Error(
        `artefato extraído não contém entradas obrigatórias: ${missing.join(', ')}`,
      );
    }

    await rm(OUT, { recursive: true, force: true });
    await mkdir(OUT, { recursive: true });

    for (const dir of ['build', 'web']) {
      await cp(path.join(extracted, dir), path.join(OUT, dir), {
        recursive: true,
        filter: (source) => !shouldSkipCopy(source),
      });
    }
    await cp(path.join(extracted, 'LICENSE'), path.join(OUT, 'LICENSE'));

    const stillMissing = await missingEntries(OUT);
    if (stillMissing.length > 0) {
      throw new Error(`vendorização incompleta: ${stillMissing.join(', ')}`);
    }

    await writeFile(
      MANIFEST,
      `${
        JSON.stringify(
          {
            package: 'pdfjs-dist',
            version: PDFJS.version,
            flavor: PDFJS.flavor,
            source: PDFJS.url,
            sha256: PDFJS.sha256,
            excluded: EXCLUDED,
            vendoredAt: new Date().toISOString(),
          },
          null,
          2,
        )
      }\n`,
      'utf8',
    );

    const size = await dirSize(OUT);
    console.log(
      `vendor-pdfjs: PDF.js ${PDFJS.version} vendorizado em public/pdfjs (${formatBytes(size)}).`,
    );
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(`vendor-pdfjs: FALHOU — ${error instanceof Error ? error.message : error}`);
  process.exit(1);
});
