import { readFile, readdir } from 'node:fs/promises';
import { extname, join } from 'node:path';

const locales = ['pt-BR', 'en-US', 'es-ES'];
const dictionaries = await Promise.all(
  locales.map(async (locale) => [
    locale,
    JSON.parse(await readFile(new URL(`../src/i18n/${locale}.json`, import.meta.url), 'utf8')),
  ]),
);
const referenceKeys = Object.keys(dictionaries[0][1]).sort();
const errors = [];
const placeholders = (value) => [...value.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort().join(',');
for (const [locale, dictionary] of dictionaries) {
  const keys = Object.keys(dictionary).sort();
  const missing = referenceKeys.filter((key) => !(key in dictionary));
  const extra = keys.filter((key) => !(key in dictionaries[0][1]));
  for (const key of missing) errors.push(`${locale}: chave ausente "${key}"`);
  for (const key of extra) errors.push(`${locale}: chave não prevista "${key}"`);
  for (const [key, value] of Object.entries(dictionary)) {
    if (typeof value !== 'string' || !value.trim()) errors.push(`${locale}: valor inválido para "${key}"`);
    else if (placeholders(value) !== placeholders(dictionaries[0][1][key])) {
      errors.push(`${locale}: parâmetros diferentes para "${key}"`);
    }
  }
}

async function sourceFiles(directory) {
  const result = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) result.push(...await sourceFiles(path));
    else if (['.astro', '.ts'].includes(extname(path))) result.push(path);
  }
  return result;
}

const source = (await Promise.all(
  (await sourceFiles(new URL('../src', import.meta.url).pathname))
    .map((path) => readFile(path, 'utf8')),
)).join('\n');
const usedKeys = new Set();
for (const match of source.matchAll(/data-i18n(?:-attr-[\w-]+)?="([\w.]+)"/g)) usedKeys.add(match[1]);
for (const match of source.matchAll(/\bt\(\s*['"]([\w.]+)['"]/g)) usedKeys.add(match[1]);
for (const key of usedKeys) {
  if (!(key in dictionaries[0][1])) errors.push(`pt-BR: chave usada no site mas ausente: "${key}"`);
}
if (errors.length) {
  console.error(`check:i18n: FALHOU (${errors.length} problema(s))`);
  for (const error of errors) console.error(` - ${error}`);
  process.exitCode = 1;
} else {
  console.log(`check:i18n: ${locales.length} idiomas; ${referenceKeys.length} mensagens consistentes.`);
}
