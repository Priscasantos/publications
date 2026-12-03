#!/usr/bin/env node
/**
 * postbuild: copia apenas a allowlist de `../docs` para `dist/docs`.
 *
 * Allowlist (nada fora dela é publicado):
 *   - docs/**\/*.pdf                    (exatamente 13)
 *   - docs/README.md
 *   - docs/images/docs_ilustration.png
 *
 * Qualquer outro arquivo sob docs/ é listado como aviso e bloqueia o build.
 * Cada arquivo copiado tem o sha256 conferido contra o original.
 */
import { createHash } from 'node:crypto';
import { cp, mkdir, readdir, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SITE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = path.resolve(SITE, '..', 'docs');
const DEST = path.join(SITE, 'dist', 'docs');
const EXPECTED_PDFS = 13;
const EXACT_ALLOWLIST = new Set(['README.md', 'images/docs_ilustration.png']);

function toPosix(file) {
  return file.split(path.sep).join('/');
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

async function listFiles(root, relative = '') {
  const dir = relative ? path.join(root, relative) : root;
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  const unsupported = [];

  for (const entry of entries) {
    const child = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      const nested = await listFiles(root, child);
      files.push(...nested.files);
      unsupported.push(...nested.unsupported);
    } else if (entry.isFile()) {
      files.push(toPosix(child));
    } else {
      unsupported.push(toPosix(child));
    }
  }

  return { files: files.sort(), unsupported: unsupported.sort() };
}

function formatBytes(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

async function main() {
  await stat(SOURCE).catch(() => {
    throw new Error(`diretório de origem inexistente: ${SOURCE}`);
  });

  const { files: sourceFiles, unsupported } = await listFiles(SOURCE);
  const sourceSet = new Set(sourceFiles);
  const problems = [];

  for (const entry of unsupported) {
    problems.push(`entrada não suportada em docs/: ${entry}`);
  }

  const pdfs = sourceFiles.filter((file) => file.toLowerCase().endsWith('.pdf'));
  const allowed = sourceFiles.filter(
    (file) => file.toLowerCase().endsWith('.pdf') || EXACT_ALLOWLIST.has(file),
  );
  const allowedSet = new Set(allowed);
  const unexpected = sourceFiles.filter((file) => !allowedSet.has(file));

  if (unexpected.length > 0) {
    console.warn('sync-docs: AVISO — arquivo(s) não permitido(s) em docs/:');
    for (const file of unexpected) console.warn(`  - ${file}`);
  }

  if (pdfs.length !== EXPECTED_PDFS) {
    problems.push(
      `origem tem ${pdfs.length} PDFs; esperado exatamente ${EXPECTED_PDFS}`,
    );
  }

  for (const file of EXACT_ALLOWLIST) {
    if (!sourceSet.has(file)) problems.push(`arquivo obrigatório ausente: ${file}`);
  }

  for (const file of unexpected) {
    problems.push(`arquivo não permitido em docs/: ${file}`);
  }

  if (problems.length > 0) {
    console.error('sync-docs: FALHOU');
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exit(1);
  }

  await rm(DEST, { recursive: true, force: true });
  await mkdir(DEST, { recursive: true });

  for (const file of allowed) {
    const target = path.join(DEST, file);
    await mkdir(path.dirname(target), { recursive: true });
    await cp(path.join(SOURCE, file), target);
  }

  const { files: destFiles, unsupported: destUnsupported } = await listFiles(DEST);
  const destSet = new Set(destFiles);
  for (const file of destUnsupported) {
    problems.push(`entrada inesperada na cópia: ${file}`);
  }
  for (const file of allowed) {
    if (!destSet.has(file)) problems.push(`ausente na cópia: ${file}`);
  }
  for (const file of destFiles) {
    if (!allowedSet.has(file)) problems.push(`não deveria estar na cópia: ${file}`);
  }

  let totalBytes = 0;
  for (const file of allowed) {
    if (!destSet.has(file)) continue;
    const [original, copied] = await Promise.all([
      readFile(path.join(SOURCE, file)),
      readFile(path.join(DEST, file)),
    ]);
    totalBytes += original.length;
    const expected = sha256(original);
    const actual = sha256(copied);
    if (expected !== actual) {
      problems.push(
        `sha256 divergente em ${file}\n    origem: ${expected}\n    cópia:  ${actual}`,
      );
    }
  }

  if (problems.length > 0) {
    console.error('sync-docs: FALHOU');
    for (const problem of problems) console.error(`  - ${problem}`);
    process.exit(1);
  }

  console.log(
    `sync-docs: ${pdfs.length}/${EXPECTED_PDFS} PDFs + ` +
      `${allowed.length - pdfs.length} arquivo(s) da allowlist copiados para dist/docs ` +
      `(${formatBytes(totalBytes)}) com sha256 idêntico ao original.`,
  );
}

main().catch((error) => {
  console.error(
    `sync-docs: FALHOU — ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exit(1);
});
