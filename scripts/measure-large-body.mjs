#!/usr/bin/env node
// Browser timing for a large response body, in headless Chrome with the built extension. Not run in CI:
// it needs a Chromium build that loads extensions, and Playwright.
//
//   pnpm exec wxt build
//   PLAYWRIGHT=<path to playwright/index.mjs> CHROME=<Chromium or Chrome for Testing binary> \
//     node scripts/measure-large-body.mjs .output/chrome-mv3 [runs]
//
// It serves a deterministic ~2.7 MB JSON array and a small body from 127.0.0.1 and reports, per run:
//   shown  - Send to "response shown": the status line is up and the body has text, plus two frames
//   scroll - one frame after moving the body pane to its middle
// Then one run checks the large body: the last line appears after scrolling to the end, and search
// jumps to a match inside the viewport. One run times the first Tree-mode render. Exit 1 on a failed check.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const { chromium } = await import(pathToFileURL(process.env.PLAYWRIGHT).href);
const exe = process.env.CHROME;
const ext = path.resolve(process.argv[2] || '.output/chrome-mv3');
const runs = Number(process.argv[3] || 5);

const items = [];
let bytes = 2;
while (bytes < 2_700_000) {
  const i = items.length;
  const item = { id: i, name: `item-${i}`, active: i % 3 === 0, score: i * 1.25, tags: ['alpha', 'beta', `t${i % 17}`], meta: { created: '2026-12-05T00:00:00Z', owner: { id: i % 100, email: `user${i % 100}@example.test` } }, note: null };
  items.push(item);
  bytes += JSON.stringify(item).length + 1;
}
const large = JSON.stringify(items);
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(req.url.startsWith('/large') ? large : '{"ok":true}');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), 'bac-large-body-')), {
  headless: true,
  executablePath: exe,
  viewport: { width: 1280, height: 800 },
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
});
const sw = ctx.serviceWorkers()[0] || (await ctx.waitForEvent('serviceworker'));
const id = sw.url().split('/')[2];

/** One fresh app tab: send `url`, then time the first paint of the body; optional Tree or checks. */
async function oneRun(url, { tree = false, checks = false } = {}) {
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(`chrome-extension://${id}/app.html`);
  await page.waitForSelector('.bac-app');
  await page.fill('.bac-url-input', url);
  await page.evaluate(() => {
    window.__t0 = performance.now();
    document.querySelector('.bac-urlbar .bac-send').click();
  });
  await page.waitForFunction(
    () => document.querySelector('.bac-status') && ((document.querySelector('.bac-code')?.textContent?.length ?? 0) > 0 || document.querySelectorAll('.bac-vrow').length > 0),
    null,
    { timeout: 60000, polling: 'raf' },
  );
  const result = { errors };
  result.shown = await page.evaluate(() => new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(() => res(performance.now() - window.__t0)))));
  result.scroll = await page.evaluate(() => new Promise((res) => {
    const box = document.querySelector('.bac-vcode') || document.querySelector('.bac-body-content');
    const t = performance.now();
    box.scrollTop = box.scrollHeight / 2;
    requestAnimationFrame(() => res(performance.now() - t));
  }));
  if (tree) {
    result.tree = await page.evaluate(() => new Promise((res) => {
      const t0 = performance.now();
      document.querySelectorAll('.bac-seg input')[1].click(); // Pretty, Tree, Raw
      const poll = () => (document.querySelector('.bac-jt') ? res(performance.now() - t0) : requestAnimationFrame(poll));
      poll();
    }));
  }
  if (checks) {
    await page.evaluate(() => {
      const box = document.querySelector('.bac-vcode') || document.querySelector('.bac-body-content');
      box.scrollTop = box.scrollHeight;
    });
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    result.lastLine = await page.evaluate(() => {
      const box = document.querySelector('.bac-vcode') || document.querySelector('.bac-body-content');
      return box.textContent.trimEnd().endsWith(']');
    });
    await page.fill('.bac-search-input', 'item-14014');
    await page.press('.bac-search-input', 'Enter');
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    result.searchInView = await page.evaluate(() => {
      const mark = document.querySelector('mark.is-current');
      if (!mark || mark.textContent !== 'item-14014') return false;
      const box = (document.querySelector('.bac-vcode') || document.querySelector('.bac-body-content')).getBoundingClientRect();
      const m = mark.getBoundingClientRect();
      return m.top >= box.top && m.bottom <= box.bottom;
    });
  }
  await page.close();
  return result;
}

const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const fmt = (xs) => `median ${median(xs).toFixed(0)} ms [${xs.map((x) => x.toFixed(0)).join(', ')}]`;

const small = [];
for (let r = 0; r < runs; r++) small.push(await oneRun(`${base}/echo?run=${r}`));
const big = [];
for (let r = 0; r < runs; r++) big.push(await oneRun(`${base}/large?run=${r}`));
const checked = await oneRun(`${base}/large?check=1`, { checks: true });
const treed = await oneRun(`${base}/large?tree=1`, { tree: true });

console.log(`small body (/echo, ${runs} runs):  shown ${fmt(small.map((o) => o.shown))}; scroll frame ${fmt(small.map((o) => o.scroll))}`);
console.log(`2.7 MB body (/large, ${runs} runs): shown ${fmt(big.map((o) => o.shown))}; scroll frame ${fmt(big.map((o) => o.scroll))}`);
console.log(`2.7 MB body, Tree mode:        first .bac-jt ${treed.tree.toFixed(0)} ms`);
console.log(`checks: last line after scrolling to the end = ${checked.lastLine}; search match in view = ${checked.searchInView}`);
const errors = [...small, ...big, checked, treed].flatMap((o) => o.errors);
if (errors.length) console.log(`page errors: ${errors.join(' | ')}`);

await ctx.close();
server.close();
process.exit(checked.lastLine && checked.searchInView && errors.length === 0 ? 0 : 1);
