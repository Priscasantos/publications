#!/usr/bin/env node
/**
 * Cartões Open Graph (1200x630) para a home e para cada publicação.
 *
 * A faixa do repositório tem 1000x250: ela é ESCALONADA proporcionalmente
 * para uma faixa de 1200x300 dentro de uma tela nova, nunca esticada para
 * 1200x630. Texto, capas e fundo são compostos por SVG + sharp.
 *
 * Título, veículo e ano vêm de src/data/publications.yml (dados reais).
 * Nenhum DOI, licença, autor ou data é inventado.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import sharp from 'sharp';

const SITE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO = path.resolve(SITE, '..');
const DATA = path.join(SITE, 'src', 'data', 'publications.yml');
const COVERS = path.join(SITE, 'src', 'assets', 'covers');
const HERO = path.join(REPO, 'docs', 'images', 'docs_ilustration.png');
const OUT = path.join(SITE, 'public', 'og');

const W = 1200;
const H = 630;
const BANNER_H = 300;
const QUALITY = 82;
const FONT = 'DejaVu Sans, sans-serif';
const BG = '#0e1a2e';
const FG = '#ffffff';
const MUTED = '#c5d4e8';

/**
 * Espelho de display.present para cartões OG: o sentinela TODO nunca vira
 * texto público — vira o rótulo neutro "Não informado na fonte".
 */
const TODO = 'TODO(from docs/README.md)';
const UNKNOWN = 'Não informado na fonte';
const safe = (value) =>
  typeof value === 'string' && value.trim() !== '' && value !== TODO
    ? value
    : UNKNOWN;

function xml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** Quebra por palavras com limite conservador de caracteres. */
function wrap(text, maxChars, maxLines) {
  const words = String(text).split(/\s+/).filter(Boolean);
  const lines = [];
  let current = '';
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length <= maxChars) {
      current = candidate;
      continue;
    }
    if (current) lines.push(current);
    current = '';
    if (word.length <= maxChars) {
      current = word;
    } else {
      let rest = word;
      while (rest.length > maxChars && lines.length < maxLines - 1) {
        lines.push(rest.slice(0, maxChars));
        rest = rest.slice(maxChars);
      }
      current = rest;
    }
    if (lines.length >= maxLines) break;
  }
  if (current && lines.length < maxLines) lines.push(current);
  if (lines.length === maxLines && words.join(' ').length > lines.join(' ').length) {
    const last = lines[maxLines - 1];
    if (last.length > 3) lines[maxLines - 1] = `${last.slice(0, -3).trimEnd()}…`;
  }
  return lines;
}

function textLines(lines, x, y, size, color, weight = 'normal', step = null) {
  const leading = step ?? Math.round(size * 1.28);
  return lines.map((line, i) =>
    `<text x="${x}" y="${y + i * leading}" fill="${color}" ` +
    `font-family="${FONT}" font-size="${size}" font-weight="${weight}">${xml(line)}</text>`
  ).join('');
}

async function compose({ title, kicker, coverPath }) {
  // 1000x250 -> 1200x300 mantém exatamente a proporção 4:1 da origem.
  const banner = await sharp(HERO)
    .resize(W, BANNER_H, { fit: 'fill' })
    .jpeg({ quality: 90 })
    .toBuffer();

  const layers = [{ input: banner, left: 0, top: 0 }];
  const hasCover = Boolean(coverPath);
  const background = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`,
    `<rect x="0" y="${BANNER_H}" width="${W}" height="${H - BANNER_H}" fill="${BG}"/>`,
    `<rect x="0" y="${BANNER_H}" width="${W}" height="4" fill="#7ba7e5"/>`,
    hasCover ? `<rect x="52" y="326" width="218" height="288" fill="#8fa9c9"/>` : '',
    '</svg>',
  ].join('');
  layers.push({ input: Buffer.from(background), left: 0, top: 0 });
  let textX = 56;
  let titleSize = 62;
  let maxChars = 30;
  let maxLines = 2;
  let titleY = 405;

  if (hasCover) {
    const cover = await sharp(coverPath)
      .resize(210, 280, { fit: 'cover', position: 'attention' })
      .jpeg({ quality: 88 })
      .toBuffer();
    layers.push({ input: cover, left: 56, top: 330 });
    textX = 292;
    titleSize = 30;
    maxChars = 38;
    maxLines = 4;
    titleY = 378;
  }

  const titleLines = wrap(title, maxChars, maxLines);
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`,
    textLines(titleLines, textX, titleY, titleSize, FG, 'bold'),
    hasCover
      ? textLines(wrap(kicker, 48, 2), textX, 520, 22, MUTED)
      : textLines(wrap(kicker, 58, 3), textX, 500, 25, MUTED),
    `<text x="${textX}" y="${H - 38}" fill="#8fa9c9" font-family="${FONT}" font-size="18">Publicações · Priscilla Azevedo dos Santos</text>`,
    '</svg>',
  ].join('');

  layers.push({ input: Buffer.from(svg), left: 0, top: 0 });

  const buf = await sharp({
    create: { width: W, height: H, channels: 3, background: BG },
  })
    .composite(layers)
    .jpeg({ quality: QUALITY, mozjpeg: true })
    .toBuffer();

  const meta = await sharp(buf).metadata();
  if (meta.width !== W || meta.height !== H || meta.format !== 'jpeg') {
    throw new Error(`Cartão inválido: ${meta.width}x${meta.height} ${meta.format}`);
  }
  return { buf, meta };
}

async function main() {
  const yamlText = await readFile(DATA, 'utf8');
  const entries = yaml.load(yamlText);
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error('publications.yml precisa conter ao menos 1 entrada');
  }
  await mkdir(OUT, { recursive: true });

  const results = [];
  const siteDescription = 'Publicações científicas, apresentações e registros de software de Priscilla Azevedo dos Santos.';
  const siteCard = await compose({ title: 'Publicações', kicker: siteDescription });
  await writeFile(path.join(OUT, 'site.jpg'), siteCard.buf);
  results.push({ file: 'site.jpg', ...siteCard.meta, bytes: siteCard.buf.length });

  for (const entry of entries) {
    const coverPath = path.join(COVERS, `${entry.id}.webp`);
    let coverExists = false;
    try {
      await readFile(coverPath);
      coverExists = true;
    } catch {
      coverExists = false;
    }
    const card = await compose({
      title: safe(entry.title),
      kicker: `${safe(entry.venue)} · ${entry.year}`,
      coverPath: coverExists ? coverPath : null,
    });
    const name = `${entry.id}.jpg`;
    await writeFile(path.join(OUT, name), card.buf);
    results.push({ file: name, ...card.meta, bytes: card.buf.length, cover: coverExists });
  }

  for (const row of results) {
    console.log(
      `og: ${row.file} ${row.width}x${row.height} ${row.format} ` +
      `${row.bytes} bytes${row.cover === false ? ' (sem capa na fonte)' : ''}`,
    );
  }
  console.log(`og: ${results.length} cartões gerados em ${path.relative(SITE, OUT)}`);
}

main().catch((error) => {
  console.error(`build-og: FALHOU — ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
