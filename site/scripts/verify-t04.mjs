#!/usr/bin/env node
/**
 * Verificação T04 — acessibilidade, impressão, SEO/OG e URLs base-aware.
 *
 * Uso: node scripts/verify-t04.mjs
 * Requer um preview server em http://127.0.0.1:4321/publications/.
 */
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import AxeBuilder from '@axe-core/playwright';
import { chromium } from 'playwright';
import sharp from 'sharp';

const SITE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ORIGIN = 'http://127.0.0.1:4321';
const HOME = `${ORIGIN}/publications/`;
const DETAIL = `${HOME}publicacoes/remotesensing-17-02324/`;
const READER_A = `${HOME}publicacoes/remotesensing-17-02324/ler/`;
const READER_B = `${HOME}publicacoes/sbsr2023-sentinel2-crop-monitoring/ler/`;

const out = { axe: {}, keyboard: {}, responsive: {}, print: {}, og: {}, sitemap: {}, urls: {} };

async function axePage(context, name, url) {
  const page = await context.newPage();
  await page.goto(url, { waitUntil: 'networkidle' });
  // Escopo do site: o iframe do PDF.js é produto vendorizado (T01), avaliado
  // separadamente para transparência.
  const siteResults = await new AxeBuilder({ page }).exclude('iframe#pdf-frame').analyze();
  const fullResults = await new AxeBuilder({ page }).analyze();
  const summarize = (results) => {
    const counts = {};
    for (const v of results.violations) counts[v.impact ?? 'unknown'] = (counts[v.impact ?? 'unknown'] ?? 0) + 1;
    return {
      criticalSerious: results.violations
        .filter((v) => v.impact === 'critical' || v.impact === 'serious')
        .map((v) => ({ id: v.id, impact: v.impact, nodes: v.nodes.length, help: v.help })),
      violationCounts: counts,
      passes: results.passes.length,
    };
  };
  out.axe[name] = {
    url,
    site: summarize(siteResults),
    includingVendorIframe: summarize(fullResults),
  };
  await page.close();
}

async function keyboardWalk(context) {
  const page = await context.newPage();
  await page.goto(HOME, { waitUntil: 'networkidle' });
  const trail = [];
  let entered = false;
  for (let i = 0; i < 80; i++) {
    await page.keyboard.press('Tab');
    const el = await page.evaluate(() => {
      const a = document.activeElement;
      if (!a) return null;
      return { tag: a.tagName, href: a.getAttribute('href'), text: (a.textContent ?? '').trim().slice(0, 60) };
    });
    if (!el || el.tag === 'BODY') break;
    trail.push(el);
    if (el.href && /\/ler\/$/.test(el.href)) { entered = true; break; }
  }
  if (entered) {
    await page.keyboard.press('Enter');
    await page.waitForURL(/\/ler\/$/, { timeout: 15000 });
  }
  const reader = {
    reachedReaderByKeyboard: entered,
    url: page.url(),
    frames: page.frames().length,
    iframeTitle: await page.locator('iframe#pdf-frame').count()
      ? await page.locator('iframe#pdf-frame').getAttribute('title') : null,
  };
  await page.waitForTimeout(1500);
  reader.ariaBusyAfterLoad = await page.locator('iframe#pdf-frame').count()
    ? await page.locator('iframe#pdf-frame').getAttribute('aria-busy') : null;
  await page.goBack({ waitUntil: 'networkidle' });
  reader.backReturnedHome = page.url() === HOME;
  out.keyboard = { ...reader, tabTrailSample: trail.slice(0, 6), tabCount: trail.length };
  await page.close();
}

const RESPONSIVE_URLS = { home: HOME, detail: DETAIL, readerA: READER_A, readerB: READER_B };
async function responsive(context) {
  for (const [name, url] of Object.entries(RESPONSIVE_URLS)) {
    const page = await context.newPage();
    await page.setViewportSize({ width: 320, height: 900 });
    await page.goto(url, { waitUntil: 'networkidle' });
    await page.addStyleTag({ content: 'html { font-size: 200% !important; }' });
    const result = await page.evaluate(() => {
      const de = document.documentElement;
      const clipped = [];
      for (const el of document.querySelectorAll('h1,h2,h3,p,a,span,dt,dd,li,button')) {
        if (!el.textContent || !el.textContent.trim()) continue;
        if (el.closest('iframe') || el.classList.contains('sr-only')) continue;
        if (el.scrollWidth > el.clientWidth + 1 && el.clientWidth > 0) {
          clipped.push({ tag: el.tagName, cls: el.className?.toString().slice(0, 40), sw: el.scrollWidth, cw: el.clientWidth });
        }
      }
      return { scrollWidth: de.scrollWidth, clientWidth: de.clientWidth, clipped: clipped.slice(0, 10), clippedCount: clipped.length };
    });
    out.responsive[name] = { url, ...result, noHorizontalScroll: result.scrollWidth === result.clientWidth };
    await page.close();
  }
}

async function printCheck(context) {
  const page = await context.newPage();
  await page.goto(READER_A, { waitUntil: 'networkidle' });
  const selectors = ['.site-header', '.site-footer', '.reader-header', '.toolbar', '.reader-title', '.badge', 'iframe#pdf-frame'];
  const screen = await page.evaluate((sels) => Object.fromEntries(sels.map((s) => [s, document.querySelector(s) ? getComputedStyle(document.querySelector(s)).display : 'absent'])), selectors);
  await page.emulateMedia({ media: 'print' });
  const print = await page.evaluate((sels) => Object.fromEntries(sels.map((s) => [s, document.querySelector(s) ? getComputedStyle(document.querySelector(s)).display : 'absent'])), selectors);
  out.print = { screen, print, chromeHidden: selectors.slice(0, 6).every((s) => print[s] === 'none' || print[s] === 'absent'), documentVisible: print['iframe#pdf-frame'] !== 'none' };
  await page.close();
}

async function ogCheck() {
  const dir = path.join(SITE, 'public', 'og');
  const files = (await readdir(dir)).filter((f) => f.endsWith('.jpg') || f.endsWith('.png')).sort();
  const results = [];
  for (const f of files) {
    const buf = await readFile(path.join(dir, f));
    const m = await sharp(buf).metadata();
    results.push({ file: f, width: m.width, height: m.height, bytes: buf.length, format: m.format });
  }
  out.og = { count: results.length, all1200x630: results.every((r) => r.width === 1200 && r.height === 630), files: results };
}

async function sitemapCheck() {
  for (const name of ['sitemap-index.xml', 'sitemap-0.xml']) {
    const res = await fetch(`${HOME}${name}`);
    const text = await res.text();
    const urls = [...text.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
    out.sitemap[name] = { status: res.status, urlCount: urls.length, allCarryBase: urls.length > 0 && urls.every((u) => u.includes('/publications/')), sample: urls.slice(0, 3) };
  }
}

async function metadataCheck(context) {
  const pages = {
    home: HOME,
    doiArticle: DETAIL,
    doiSoftware: `${HOME}publicacoes/landagri-b-dashboard/`,
    noDoi: `${HOME}publicacoes/sbsr2023-changes-lulc/`,
    readerA: READER_A,
  };
  out.metadata = {};
  for (const [name, url] of Object.entries(pages)) {
    const page = await context.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    out.metadata[name] = await page.evaluate(() => ({
      lang: document.documentElement.lang,
      title: document.title.slice(0, 70),
      canonical: document.querySelector('link[rel="canonical"]')?.getAttribute('href') ?? null,
      description: document.querySelector('meta[name="description"]')?.getAttribute('content')?.slice(0, 70) ?? null,
      ogType: document.querySelector('meta[property="og:type"]')?.getAttribute('content') ?? null,
      ogImage: document.querySelector('meta[property="og:image"]')?.getAttribute('href') ?? document.querySelector('meta[property="og:image"]')?.getAttribute('content') ?? null,
      twitterCard: document.querySelector('meta[name="twitter:card"]')?.getAttribute('content') ?? null,
      jsonLdTypes: [...document.querySelectorAll('script[type="application/ld+json"]')]
        .map((s) => { try { return JSON.parse(s.textContent)['@type']; } catch { return 'INVALID'; } }),
    }));
    await page.close();
  }
}

async function urlCheck() {
  const files = [];
  async function walk(dir) {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.name.endsWith('.html')) files.push(p);
    }
  }
  await walk(path.join(SITE, 'dist'));
  const hits = [];
  for (const f of files) {
    const html = await readFile(f, 'utf8');
    const all = [...html.matchAll(/(?:href|src)="(\/[^\"]*)"|url\((\/[^)]*)\)/g)].map((m) => m[1] ?? m[2]);
    const matches = all.filter((u) => !u.startsWith('/publications/'));
    if (matches.length) hits.push({ file: path.relative(SITE, f), matches: [...new Set(matches)].slice(0, 10) });
  }
  out.urls = { htmlFiles: files.length, filesWithRootAbsolute: hits };
}

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
try {
  await axePage(context, 'home', HOME);
  await axePage(context, 'readerA', READER_A);
  await axePage(context, 'readerB', READER_B);
  await axePage(context, 'detail', DETAIL);
  await keyboardWalk(context);
  await responsive(context);
  await printCheck(context);
  await metadataCheck(context);
  await ogCheck().catch((e) => { out.og = { error: e.message }; });
  await sitemapCheck().catch((e) => { out.sitemap = { error: e.message }; });
  await urlCheck();
} finally {
  await browser.close();
}
console.log(JSON.stringify(out, null, 2));
