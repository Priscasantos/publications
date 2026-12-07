#!/usr/bin/env node
/**
 * Canonicaliza a estrutura e a nomenclatura dos PDFs a partir do conteúdo.
 *
 * Destino: docs/<material>/<ano>/<evento>/<ano>-<evento>-<titulo>.pdf
 * Cada movimento é registrado em src/data/pdf-provenance.json por SHA-256.
 *
 * Por padrão, só organiza PDFs sem entrada no catálogo (ideal antes de ingest).
 * `--all` também corrige caminhos já catalogados; `--dry-run` só mostra o plano.
 * PDFs com metadados insuficientes ficam no lugar, com aviso para revisão.
 */
import { createHash } from 'node:crypto';
import { execFile as execFileCallback } from 'node:child_process';
import {
  mkdir,
  readFile,
  readdir,
  rename,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';

const execFile = promisify(execFileCallback);
const SITE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO = path.resolve(SITE, '..');
const DATA = path.join(SITE, 'src/data/publications.yml');
const COVERS = path.join(SITE, 'src/assets/covers/covers.json');
const PROVENANCE = path.join(SITE, 'src/data/pdf-provenance.json');
const MATERIALS = ['articles', 'presentations', 'thesis'];
const SCAN_DIRS = MATERIALS.flatMap((material) => [`docs/${material}`, `uploads/${material}`]);
const YEAR_PATTERN = /(?<!\d)((?:19|20)\d{2})(?!\d)/;
const EVENT_RULES = [
  {
    slug: 'geoinfo',
    regex: /geo[\s_-]?info[\s_-]*20\d{2}|geoinform[aá]tica/i,
  },
  {
    slug: 'sbsr',
    regex: /sbsr(?:[-_\s]?20\d{2})?|simp[oó]sio\s+brasileiro\s+de\s+sensoriamento\s+remoto/i,
  },
  {
    slug: 'worcap',
    regex: /worcap|workshop\s+de\s+computa[cç][aã]o\s+aplicada/i,
  },
];

function toPosix(value) {
  return value.split(path.sep).join('/');
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function slugify(value, max = 64) {
  const slug = String(value ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .replace(/-{2,}/g, '-');
  if (slug.length <= max) return slug;
  const shortened = slug.slice(0, max);
  const boundary = shortened.lastIndexOf('-');
  return (boundary > 0 ? shortened.slice(0, boundary) : shortened).replace(/-+$/g, '');
}

function parseInfo(stdout) {
  const values = {};
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^([^:]+):\s*(.*?)\s*$/.exec(line);
    if (match) values[match[1].toLowerCase()] = match[2];
  }
  return values;
}

function findEvent(text, basename, catalogVenue) {
  if (catalogVenue && !/^TODO\(/.test(catalogVenue)) {
    if (/\bremote\s+sensing\b/i.test(catalogVenue)) {
      return { slug: 'remote-sensing', source: 'catalog-venue' };
    }
    for (const rule of EVENT_RULES) {
      if (rule.regex.test(catalogVenue)) return { slug: rule.slug, source: 'catalog-venue' };
    }
    return { slug: slugify(catalogVenue, 48) || 'unclassified', source: 'catalog-venue' };
  }
  for (const rule of EVENT_RULES) {
    if (rule.regex.test(text)) return { slug: rule.slug, source: 'pdf-text' };
  }
  for (const rule of EVENT_RULES) {
    if (rule.regex.test(basename)) return { slug: rule.slug, source: 'filename-fallback' };
  }
  const normalizedName = slugify(basename);
  if (normalizedName.includes('geoinfo')) return { slug: 'geoinfo', source: 'filename-fallback' };
  if (normalizedName.includes('worcap')) return { slug: 'worcap', source: 'filename-fallback' };
  if (normalizedName.includes('sbsr')) return { slug: 'sbsr', source: 'filename-fallback' };
  return null;
}

function detectYear(text, basename, info, catalogYear, event, upload) {
  if (Number.isInteger(catalogYear)) return { value: catalogYear, source: 'catalog' };
  if (event) {
    const eventIndex = text.toLowerCase().indexOf(event.slug.replace('-', ' '));
    const aroundEvent = eventIndex >= 0 ? text.slice(Math.max(0, eventIndex - 80), eventIndex + 160) : '';
    const nearbyYear = YEAR_PATTERN.exec(aroundEvent)?.[1];
    if (nearbyYear) return { value: Number(nearbyYear), source: 'pdf-event-context' };
  }
  const fileYear = YEAR_PATTERN.exec(basename)?.[1];
  if (fileYear) return { value: Number(fileYear), source: 'filename' };
  const labeledYear = /(?:publication year|ano de publica[cç][aã]o|published|publicado)[^\n\d]{0,30}((?:19|20)\d{2})/i.exec(text)?.[1];
  if (labeledYear) return { value: Number(labeledYear), source: 'pdf-publication-year' };
  if (upload) return null;
  const firstYear = YEAR_PATTERN.exec(text)?.[1];
  if (firstYear) return { value: Number(firstYear), source: 'pdf-text-review' };
  const created = /(?:19|20)\d{2}/.exec(info.creationdate ?? '');
  if (created) return { value: Number(created[0]), source: 'pdf-creation-date-review' };
  return null;
}

function extractTitle(firstPage, metadataTitle, basename) {
  const fromMetadata = String(metadataTitle ?? '').replace(/\s+/g, ' ').trim();
  if (fromMetadata.length >= 18 && !/\.pdf$|^Microsoft Word\b/i.test(fromMetadata)) {
    return { value: fromMetadata, source: 'pdf-metadata' };
  }
  const lines = firstPage
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const titleLines = [];
  for (const line of lines.slice(0, 24)) {
    if (/^(abstract|resumo|keywords|palavras-chave)\b/i.test(line)) break;
    if (/^(authors?|autores?|autoria|doi)\s*:/i.test(line)) break;
    if (/\b(?:priscilla|marcos|igor|victor|júlio|julio|maria|thales|author|authors)\b/i.test(line)) break;
    if (/@|\b(?:university|universidade|institute|instituto|department|division|division|department|email)\b/i.test(line)) break;
    if (/^(review|research article|original article|proceedings of)\b/i.test(line)) continue;
    if (line.length < 8 || /^\d+$/.test(line)) continue;
    titleLines.push(line);
    if (titleLines.join(' ').length >= 180) break;
    if (titleLines.length >= 5) break;
  }
  const fromText = titleLines.join(' ');
  if (fromText.length >= 18) return { value: fromText, source: 'pdf-first-page' };

  const stem = basename.replace(/\.pdf$/i, '').replace(/[_-]+/g, ' ');
  if (stem.length >= 8) return { value: stem, source: 'filename-fallback' };
  return null;
}

function materialFor(relativePath, metadataTitle, catalogType) {
  const pathMaterial = relativePath.split('/')[1];
  if (relativePath.startsWith('uploads/')) return pathMaterial;
  if (catalogType === 'presentation') return 'presentations';
  const presentationCue = /poster|banner|oral[\s_-]?presentation|\bpresentation\b/i;
  if (presentationCue.test(`${metadataTitle ?? ''}\n${path.basename(relativePath)}`)) return 'presentations';
  if (['articles', 'presentations', 'thesis'].includes(pathMaterial)) return pathMaterial;
  return 'articles';
}

function canonicalPath(item) {
  const titleSlug = slugify(item.title.value);
  const filename = `${item.year.value}-${item.event.slug}-${titleSlug || 'documento'}.pdf`;
  return `docs/${item.material}/${item.year.value}/${item.event.slug}/${filename}`;
}

async function listPdfs() {
  const files = [];
  for (const dir of SCAN_DIRS) {
    let entries;
    try {
      entries = await readdir(path.join(REPO, dir), { recursive: true });
    } catch (error) {
      if (error?.code === 'ENOENT') continue;
      throw error;
    }
    for (const entry of entries) {
      if (String(entry).toLowerCase().endsWith('.pdf')) {
        files.push(toPosix(`${dir}/${entry}`));
      }
    }
  }
  return files.sort();
}

async function readPdfMetadata(relativePath, catalogEntry) {
  const absolute = path.join(REPO, relativePath);
  const [infoResult, fullText, firstPage] = await Promise.all([
    execFile('pdfinfo', [absolute]),
    execFile('pdftotext', ['-f', '1', '-l', '3', '-enc', 'UTF-8', absolute, '-']),
    execFile('pdftotext', ['-f', '1', '-l', '1', '-enc', 'UTF-8', '-layout', absolute, '-']),
  ]);
  const info = parseInfo(infoResult.stdout);
  const combined = `${info.title ?? ''}\n${fullText.stdout}`;
  const basename = path.posix.basename(relativePath);
  const event = findEvent(combined, basename, catalogEntry?.venue);
  const year = detectYear(combined, basename, info, catalogEntry?.year, event, relativePath.startsWith('uploads/'));
  const title = catalogEntry?.title && !/^TODO\(/.test(catalogEntry.title)
    ? { value: catalogEntry.title, source: 'catalog' }
    : extractTitle(firstPage.stdout, info.title, basename);
  const material = materialFor(relativePath, info.title, catalogEntry?.type);
  const resolvedEvent = event ?? { slug: 'unclassified', source: 'not-found' };
  if (!year || !title) {
    return {
      relativePath,
      sha256: sha256(await readFile(absolute)),
      event: resolvedEvent,
      year,
      title,
      material,
      status: 'review',
      reason: [!event && 'evento não identificado no PDF/nome', !year && 'ano não identificado', !title && 'título não identificado'].filter(Boolean).join('; '),
    };
  }
  const item = {
    relativePath,
    sha256: sha256(await readFile(absolute)),
    event: resolvedEvent,
    year,
    title,
    material,
    status: 'ready',
    needsReview: !event || event.source !== 'catalog-venue' || year.source !== 'catalog' || title.source !== 'catalog',
    reviewReason: [!event && 'evento não identificado; usado unclassified', event && event.source !== 'catalog-venue' && `evento inferido por ${event.source}`, year.source !== 'catalog' && `ano inferido por ${year.source}`, title.source !== 'catalog' && `título inferido por ${title.source}`].filter(Boolean).join('; '),
  };
  item.destination = canonicalPath(item);
  return item;
}

function replacePathReferences(yamlText, coverRecords, oldPath, newPath) {
  const escaped = oldPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const updatedYaml = yamlText.replace(new RegExp(`(\\bpdf:\\s*)${escaped}(?=\\s|$)`, 'g'), `$1${newPath}`);
  for (const record of coverRecords) {
    if (record.sourcePdf === oldPath) record.sourcePdf = newPath;
  }
  return updatedYaml;
}

function updateMarkdown(text, oldPath, newPath, isDocsReadme) {
  const oldName = path.posix.basename(oldPath);
  const newName = path.posix.basename(newPath);
  const oldRelative = isDocsReadme ? oldPath.replace(/^docs\//, '') : oldPath;
  const newRelative = isDocsReadme ? newPath.replace(/^docs\//, '') : newPath;
  return text.replace(/(!?\[)([^\]]*)(\]\()([^)]*)(\))/g, (link, open, label, close, target, end) => {
    const suffixIndex = target.search(/[?#]/);
    const targetPath = suffixIndex < 0 ? target : target.slice(0, suffixIndex);
    if (targetPath !== oldRelative) return link;
    const updatedLabel = label === oldName ? newName : label;
    return `${open}${updatedLabel}${close}${newRelative}${target.slice(targetPath.length)}${end}`;
  });
}

function args() {
  return {
    dryRun: process.argv.includes('--dry-run'),
    all: process.argv.includes('--all'),
  };
}

async function main() {
  for (const command of ['pdfinfo', 'pdftotext']) {
    try {
      await execFile('which', [command]);
    } catch {
      throw new Error(`dependência ausente: ${command} (instale poppler-utils)`);
    }
  }

  const options = args();
  const catalogText = await readFile(DATA, 'utf8');
  const catalog = yaml.load(catalogText);
  if (!Array.isArray(catalog)) throw new Error('publications.yml deve conter uma lista');
  const indexedPaths = new Set(catalog.map((item) => item?.pdf).filter((p) => typeof p === 'string'));
  const catalogByPath = new Map(catalog.filter((item) => typeof item?.pdf === 'string').map((item) => [item.pdf, item]));
  const coverRecords = JSON.parse(await readFile(COVERS, 'utf8'));
  const previousProvenance = JSON.parse(
    await readFile(PROVENANCE, 'utf8').catch((error) => {
      if (error?.code === 'ENOENT') return '[]';
      throw error;
    }),
  );
  const previousByHash = new Map(previousProvenance.map((item) => [item.sha256, item]));
  const pdfs = await listPdfs();
  const selected = options.all ? pdfs : pdfs.filter((pdf) => !indexedPaths.has(pdf));
  const plan = [];
  const reviews = [];
  const now = new Date().toISOString();
  const provenance = new Map(previousProvenance.map((item) => [item.sha256, item]));
  let newReviewRecord = false;

  const catalogedHashes = new Set(coverRecords.map((cover) => cover.sourceSha256));
  const parsedItems = [];
  for (const pdf of selected) {
    const upload = pdf.startsWith('uploads/');
    try {
      const item = await readPdfMetadata(pdf, catalogByPath.get(pdf));
      if (upload && catalogedHashes.has(item.sha256)) {
        console.log(`REVIEW ${pdf}: PDF idêntico a outro arquivo do catálogo ou deste lote.`);
        continue;
      }
      if (upload && item.status === 'ready') catalogedHashes.add(item.sha256);
      parsedItems.push(item);
    } catch (error) {
      if (!upload) throw error;
      console.log(`REVIEW ${pdf}: não foi possível ler o PDF; confira se abre sem senha.`);
    }
  }
  const byTitle = new Map();
  for (const item of parsedItems) {
    if (item.title?.value) {
      const key = slugify(item.title.value, 240);
      const matches = byTitle.get(key) ?? [];
      matches.push(item);
      byTitle.set(key, matches);
    }
  }
  for (const item of parsedItems) {
    if (item.status !== 'ready' || item.event.slug !== 'unclassified' || !item.title?.value) continue;
    const peers = byTitle.get(slugify(item.title.value, 240)) ?? [];
    const peer = peers.find((candidate) => candidate.status === 'ready' && candidate.event.slug !== 'unclassified');
    if (!peer) continue;
    item.event = { ...peer.event, source: 'paired-document' };
    if (item.year.source.endsWith('review') || item.year.source === 'filename') {
      item.year = { value: peer.year.value, source: 'paired-document' };
    }
    item.destination = canonicalPath(item);
    item.needsReview = true;
    item.reviewReason = `evento/ano inferidos pelo documento pareado ${peer.relativePath}; confirmar`;
  }

  for (const parsed of parsedItems) {
    if (parsed.status !== 'ready') {
      reviews.push(parsed);
      if (!previousByHash.has(parsed.sha256)) {
        provenance.set(parsed.sha256, {
          sha256: parsed.sha256,
          originalPath: parsed.relativePath,
          destinationPath: null,
          status: 'needs-review',
          reason: parsed.reason,
          lastCheckedAt: now,
        });
        newReviewRecord = true;
      }
      continue;
    }
    if (parsed.destination === parsed.relativePath) continue;
    const existing = previousByHash.get(parsed.sha256);
    plan.push({ ...parsed, originalPath: existing?.originalPath ?? parsed.relativePath });
  }

  if (!plan.length && !newReviewRecord) {
    console.log(`organize-pdfs: nada para reorganizar (${reviews.length} item(ns) para revisão).`);
    for (const item of reviews) console.log(`REVIEW ${item.relativePath}: ${item.reason}`);
    process.exit(2);
  }

  const occupied = new Map();
  for (const item of plan) {
    let destination = item.destination;
    const conflict = occupied.get(destination);
    if (conflict && conflict !== item.sha256) destination = destination.replace(/\.pdf$/i, `-${item.sha256.slice(0, 8)}.pdf`);
    try {
      const existing = await readFile(path.join(REPO, destination));
      if (sha256(existing) !== item.sha256) destination = destination.replace(/\.pdf$/i, `-${item.sha256.slice(0, 8)}.pdf`);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    occupied.set(destination, item.sha256);
    item.destination = destination;
  }

  let nextCatalogText = catalogText;
  for (const item of plan) {
    nextCatalogText = replacePathReferences(nextCatalogText, coverRecords, item.relativePath, item.destination);
  }
  // Ensure rewritten references still point to each same publication.
  yaml.load(nextCatalogText);

  const markdownFiles = [
    { path: path.join(REPO, 'README.md'), docsReadme: false },
    { path: path.join(REPO, 'docs/README.md'), docsReadme: true },
  ];
  const markdownText = new Map();
  for (const file of markdownFiles) {
    let text = await readFile(file.path, 'utf8');
    for (const item of plan) {
      if (!item.relativePath.startsWith('uploads/')) {
        text = updateMarkdown(text, item.relativePath, item.destination, file.docsReadme);
      }
    }
    markdownText.set(file.path, text);
  }

  for (const item of plan) {
    const old = provenance.get(item.sha256);
    provenance.set(item.sha256, {
      sha256: item.sha256,
      originalPath: item.originalPath,
      destinationPath: item.destination,
      status: 'organized',
      organizedAt: old?.organizedAt ?? now,
      material: item.material,
      year: item.year.value,
      yearSource: item.year.source,
      event: item.event.slug,
      eventSource: item.event.source,
      title: item.title.value,
      titleSource: item.title.source,
      needsReview: item.needsReview,
      reviewReason: item.reviewReason || null,
      lastCheckedAt: now,
    });
  }

  for (const item of plan) {
    console.log(`MOVE ${item.relativePath} -> ${item.destination}`);
    console.log(`META ${item.material}/${item.year.value}/${item.event.slug}: ${item.title.value}`);
    if (item.needsReview) console.log(`REVIEW ${item.relativePath}: ${item.reviewReason}`);
  }
  for (const item of reviews) console.log(`REVIEW ${item.relativePath}: ${item.reason}`);
  if (options.dryRun) {
    console.log(`organize-pdfs: dry-run, ${plan.length} movimentação(ões).`);
    return;
  }

  if (!plan.length && newReviewRecord) {
    await writeFile(PROVENANCE, `${JSON.stringify([...provenance.values()].sort((a, b) => String(a.destinationPath ?? a.originalPath).localeCompare(String(b.destinationPath ?? b.originalPath))), null, 2)}\n`, 'utf8');
    console.log(`organize-pdfs: ${reviews.length} PDF(s) registrados para revisão.`);
    return;
  }

  const moved = [];
  try {
    for (const item of plan) {
      const source = path.join(REPO, item.relativePath);
      const destination = path.join(REPO, item.destination);
      await mkdir(path.dirname(destination), { recursive: true });
      await rename(source, destination);
      moved.push(item);
    }
    await writeFile(DATA, nextCatalogText, 'utf8');
    await writeFile(COVERS, `${JSON.stringify(coverRecords, null, 2)}\n`, 'utf8');
    await writeFile(PROVENANCE, `${JSON.stringify([...provenance.values()].sort((a, b) =>
      (a.destinationPath ?? a.originalPath).localeCompare(b.destinationPath ?? b.originalPath),
    ), null, 2)}\n`, 'utf8');
    for (const [file, text] of markdownText) await writeFile(file, text, 'utf8');
  } catch (error) {
    for (const item of moved.reverse()) {
      const source = path.join(REPO, item.destination);
      const destination = path.join(REPO, item.relativePath);
      await mkdir(path.dirname(destination), { recursive: true });
      await rename(source, destination).catch(() => {});
    }
    throw error;
  }

  const reviewCount = reviews.length + plan.filter((item) => item.needsReview).length;
  console.log(`organize-pdfs: ${plan.length} PDF(s) organizados; ${reviewCount} requerem revisão.`);
}

main().catch((error) => {
  console.error(`organize-pdfs: FALHOU — ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
