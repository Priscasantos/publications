import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';

const execFile = promisify(execFileCallback);
const EVENT_NAMES = {
  geoinfo: 'Simpósio Brasileiro de Geoinformática (GEOINFO)',
  sbsr: 'Simpósio Brasileiro de Sensoriamento Remoto (SBSR)',
  worcap: 'Workshop de Computação Aplicada (WorCap)',
  'remote-sensing': 'Remote Sensing',
};

function clean(value) {
  return (value ?? '').normalize('NFC').replace(/\s+/g, ' ').trim();
}

function splitList(value, separator) {
  return (value ?? '').split(separator).map(clean).filter(Boolean);
}

function authorsWithAffiliations(front) {
  const byline = front.match(/^[^\n]*\p{L}\d{1,2}\s*,[\s\S]*?(?=\n\s*\d{1,2}\s*\n)/mu)?.[0];
  if (!byline) return [];
  const names = splitList(byline, /\s*,\s*/).map((name) => name.replace(/\d{1,2}$/, '').trim());
  const fullName = /^\p{L}[\p{L}\p{M}.'’\-]*(?: +\p{L}[\p{L}\p{M}.'’\-]*){1,9}$/u;
  return names.length > 1 && names.every((name) => fullName.test(name)) ? names : [];
}

export async function readCatalogMetadata(pdf, provenance) {
  const options = { timeout: 30_000, maxBuffer: 2 * 1024 * 1024 };
  const [info, text, firstPage] = await Promise.all([
    execFile('pdfinfo', ['-enc', 'UTF-8', pdf], options),
    execFile('pdftotext', ['-f', '1', '-l', '2', '-enc', 'UTF-8', pdf, '-'], options),
    execFile('pdftotext', ['-f', '1', '-l', '1', '-enc', 'UTF-8', pdf, '-'], options),
  ]);
  const infoField = (name) => info.stdout.match(new RegExp(`^${name}:[ \\t]*(.*)$`, 'im'))?.[1];
  const titleFromInfo = clean(infoField('Title'));
  const detectedTitle = provenance?.titleSource === 'filename-fallback' ? '' : clean(provenance?.title);
  const title = titleFromInfo.length >= 12 && !/\.pdf$/i.test(titleFromInfo)
    ? titleFromInfo
    : detectedTitle;

  const front = firstPage.stdout.split(/^\s*(?:abstract|resumo)\s*[:.–—\n]/im, 1)[0];
  const authorLine = clean(front.match(/^\s*(?:authors?|autoria|autores?)\s*:\s*(.+)$/im)?.[1]);
  const authorText = clean(infoField('Author')) || authorLine;
  const authors = authorText && !/@|https?:\/\/|^unknown$|^anonymous$/i.test(authorText)
    ? splitList(authorText, /\s*[;,]\s*/)
    : authorsWithAffiliations(front);

  const abstract = text.stdout.match(
    /^[ \t]*(?:abstract|resumo)[ \t]*(?:[:.–—][ \t]*|\r?\n)[\s\S]*?(?=\r?\n[ \t]*(?:(?:keywords|key words|index terms|palavras[- ]chave|abstract|resumo|introdu[cç][aã]o|introduction)\b|(?:\d+|[IVX]+)\.[ \t]+\p{L})|\f|$)/imu,
  )?.[0].replace(/^[ \t]*(?:abstract|resumo)[ \t]*[:.–—]?[ \t]*/i, '');
  const abstractText = clean(abstract);
  const keywordLine = text.stdout.match(/^[ \t]*(?:keywords|key words|index terms|palavras[- ]chave)[ \t]*[:.–—][ \t]*(.+)$/im)?.[1];
  const keywords = splitList(keywordLine || infoField('Keywords'), /[;,]/)
    .map((keyword) => keyword.replace(/\.$/, ''));
  const doi = firstPage.stdout.match(/(?:\bDOI\s*:\s*|https?:\/\/(?:dx\.)?doi\.org\/)(10\.\d{4,9}\/[-._;()/:a-z0-9]+)/i)?.[1]
    ?.replace(/[.,;]+$/, '');
  const event = provenance?.event;
  const venue = event && Object.hasOwn(EVENT_NAMES, event) ? EVENT_NAMES[event] : '';

  return {
    title,
    venue,
    authors,
    abstract: abstractText.length >= 40 && abstractText.length <= 4500 ? abstractText : '',
    keywords,
    doi,
  };
}
