// End to end: history can never fill storage.local, so a saved request always survives.
//
//   pnpm exec wxt build
//   PLAYWRIGHT_MJS=<playwright-core/index.mjs> CFT_EXE=<Chrome for Testing binary> \
//     node tests/e2e/storage-budget.e2e.mjs .output/chrome-mv3
//
// storage.local holds 10 MB in Chrome without `unlimitedStorage` (which this extension does not ask for).
// History, collections, environments and the open tabs share it. Before 0.8.1 the history setting allowed
// 1,000 entries of up to 64 KB of body each, so heavy use filled the quota, and from then on every
// collection and environment save was refused while the app went on as if it had saved. This run, in a
// real Chrome with the built extension:
//   1. sends 300 history entries with 64 KB bodies through the background, as real sends do;
//   2. checks history stayed inside its byte budget and the whole store well under the quota;
//   3. saves a collection and reads it back from storage;
//   4. reloads the workspace and checks the saved collection is still listed.
// Not collected by vitest (the name does not end in .test.*).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { chromium } = await import(process.env.PLAYWRIGHT_MJS ?? 'playwright-core');
const EXT = fs.realpathSync(process.argv[2] ?? '.output/chrome-mv3');
const QUOTA = 10 * 1024 * 1024;
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok) });
  console.log(ok ? 'PASS' : 'FAIL', name, detail ? `— ${String(detail).slice(0, 300)}` : '');
};

const ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), 'bac-b1-')), {
  headless: true,
  executablePath: process.env.CFT_EXE,
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
});
try {
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  const id = new URL(sw.url()).host;
  const p = await ctx.newPage();
  await p.goto(`chrome-extension://${id}/app.html`);
  await p.waitForSelector('.bac-app, #app', { timeout: 15000 });

  const filled = await p.evaluate(async () => {
    await chrome.storage.local.set({ maxHistory: 1000 });
    const body = 'x'.repeat(64 * 1024);
    let refused = 0;
    for (let i = 0; i < 300; i++) {
      const entry = {
        id: `e2e-${i}`,
        timestamp: Date.now() + i,
        request: { id: `r${i}`, name: '', method: 'GET', url: `https://example.test/${i}`, params: [], headers: [], body: { mode: 'none' }, auth: { type: 'none' } },
        response: { status: 200, statusText: 'OK', headers: {}, body, size: body.length, time: 1, contentType: 'application/json' },
      };
      const ok = await chrome.runtime.sendMessage({ action: 'addHistory', entry }).catch(() => false);
      if (ok === false) refused++;
    }
    const all = await chrome.storage.local.get(null);
    const bytes = (v) => new TextEncoder().encode(JSON.stringify(v)).length;
    return { refused, total: await chrome.storage.local.getBytesInUse(null), history: bytes(all.history ?? []), entries: (all.history ?? []).length };
  });
  console.log('after 300 x 64 KB sends:', JSON.stringify(filled));
  check('history stays inside its byte budget (<= 4 MB)', filled.history <= 4 * 1024 * 1024, `${filled.history} bytes, ${filled.entries} entries`);
  check('the whole store stays well under the 10 MB quota', filled.total < QUOTA * 0.6, `${filled.total} bytes`);
  check('no history write was refused', filled.refused === 0, `${filled.refused} refused`);

  const saved = await p.evaluate(async () => {
    const collection = { id: 'col-e2e', name: 'Saved after a heavy session', requests: [{ id: 'req-e2e', name: 'kept', method: 'GET', url: 'https://example.test/kept', params: [], headers: [], body: { mode: 'none' }, auth: { type: 'none' } }], folders: [] };
    const big = { ...collection, requests: [...collection.requests, ...Array.from({ length: 40 }, (_, i) => ({ ...collection.requests[0], id: `bulk-${i}`, body: { mode: 'raw', raw: 'y'.repeat(32 * 1024) } }))] };
    let error = '';
    await chrome.storage.local.set({ collections: [big] }).catch((e) => { error = String(e?.message ?? e); });
    const { collections = [] } = await chrome.storage.local.get('collections');
    return { error, found: collections.some((c) => c.id === 'col-e2e') };
  });
  check('a 1.3 MB collection save succeeds after the heavy session', saved.found && !saved.error, saved.error);

  // Open on the Collections panel, so the check reads what the user would see.
  await p.evaluate(() => chrome.storage.local.set({ layout: { sidebarOpen: true, sidebarWidth: 280, sidebarPanel: 'collections', requestFraction: 0.5 } }));
  await p.reload();
  await p.waitForSelector('.bac-app, #app', { timeout: 15000 });
  await p.waitForTimeout(800);
  const listed = await p.evaluate(() => document.body.innerText.includes('Saved after a heavy session'));
  check('the saved collection is listed after a reload', listed);

  // 5. A save the browser refuses is shown, and "Remove older history and save" recovers it.
  //    Fill the rest of the quota with a junk key, then toggle the sidebar (a layout save).
  //    The junk leaves no byte free (key + JSON value is what the quota counts), so the next write that
  //    grows anything is refused: hiding the sidebar turns `true` into `false`, one byte more.
  const free = await p.evaluate(async () => {
    const QUOTA = 10 * 1024 * 1024;
    const used = await chrome.storage.local.getBytesInUse(null);
    let n = QUOTA - used - 'e2eJunk'.length - 2;
    for (let i = 0; i < 64; i++, n--) {
      try { await chrome.storage.local.set({ e2eJunk: 'z'.repeat(n) }); break; } catch { /* one byte less */ }
    }
    return QUOTA - (await chrome.storage.local.getBytesInUse(null));
  });
  console.log('bytes left after the junk:', free);
  await p.getByRole('button', { name: /sidebar/i }).first().click();
  const banner = p.getByRole('alert').filter({ hasText: /not saved/i });
  const shown = await banner.waitFor({ timeout: 5000 }).then(() => true, () => false);
  check('a refused save shows the banner (role=alert)', shown);
  if (shown && process.env.E2E_SHOT) await p.screenshot({ path: process.env.E2E_SHOT }); // optional: look at it
  if (shown) {
    await banner.getByRole('button', { name: /remove older history and save/i }).click();
    const gone = await banner.waitFor({ state: 'detached', timeout: 5000 }).then(() => true, () => false);
    const after = await p.evaluate(async () => {
      const { history = [], layout } = await chrome.storage.local.get(['history', 'layout']);
      return { entries: history.length, sidebarOpen: layout?.sidebarOpen };
    });
    check('"Remove older history and save" clears the banner and stores the change', gone && after.sidebarOpen === false, JSON.stringify(after));
  }
} finally {
  await ctx.close();
}
const failed = results.filter((r) => !r.ok).length;
console.log(`${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
