// End to end: the built extension, in a real Chrome, really sends Cookie, Origin, Referer and Host.
//
//   pnpm exec wxt build
//   PLAYWRIGHT_MJS=<playwright-core/index.mjs> CFT_EXE=<Chrome for Testing binary> \
//     node tests/e2e/header-override.e2e.mjs .output/chrome-mv3
//
// A local server on 127.0.0.1 records the raw request headers it receives. The workspace page imports a
// cURL command (so the headers come in through the real UI), presses Send, and the server's record is the
// proof. It also proves the rule is scoped and short-lived: a web page's request to the same URL gets none
// of the headers, no rule is left after a send, a failed send or a cancelled one, and a redirect target
// never receives them. Not collected by vitest (the name does not end in .test.*).
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const { chromium } = await import(process.env.PLAYWRIGHT_MJS ?? 'playwright-core');
const EXT = fs.realpathSync(process.argv[2] ?? '.output/chrome-mv3');
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok) });
  console.log(ok ? 'PASS' : 'FAIL', name, ok ? '' : String(detail).slice(0, 400));
};

// What the server saw, newest last: { url, headers: {lowercase name: [values]} }
const seen = [];
const server = http.createServer((q, r) => {
  const headers = {};
  for (let i = 0; i < q.rawHeaders.length; i += 2) (headers[q.rawHeaders[i].toLowerCase()] ??= []).push(q.rawHeaders[i + 1]);
  seen.push({ url: q.url, method: q.method, headers });
  q.resume();
  if (q.url.startsWith('/redirect')) {
    r.statusCode = 302;
    r.setHeader('location', `/final?from=redirect`);
    return r.end();
  }
  const reply = () => {
    r.setHeader('content-type', 'application/json');
    r.end(JSON.stringify({ ok: true }));
  };
  if (q.url.startsWith('/slow')) return setTimeout(reply, 1500);
  reply();
}).listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const BASE = `http://127.0.0.1:${server.address().port}`;
const lastFor = (prefix) => [...seen].reverse().find((s) => s.url.startsWith(prefix));
const one = (s, name) => s?.headers[name]?.join(', ');

const ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), 'bac-a1-')), {
  headless: true,
  executablePath: process.env.CFT_EXE,
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
});
const errors = [];
try {
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
  const id = new URL(sw.url()).host;
  const p = await ctx.newPage();
  p.on('pageerror', (e) => errors.push(e.message));
  await p.goto(`chrome-extension://${id}/app.html`);
  const url = p.locator('input[aria-label="Request URL"]');
  await url.waitFor();
  const send = p.locator('button[type=submit]', { hasText: 'Send' });
  const resp = p.locator('section.bac-response');
  const ruleCount = () => p.evaluate(async () => (await chrome.declarativeNetRequest.getSessionRules()).length);
  const importCurl = (curl) =>
    url.evaluate((el, text) => {
      const dt = new DataTransfer();
      dt.setData('text', text);
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    }, curl);

  check('manifest asks for declarativeNetRequestWithHostAccess and no other new permission', await p.evaluate(() => {
    const m = chrome.runtime.getManifest();
    return JSON.stringify(m.permissions) === JSON.stringify(['storage', 'declarativeNetRequestWithHostAccess']) && JSON.stringify(m.host_permissions) === '["<all_urls>"]';
  }));

  // 1. All four headers reach the server.
  await importCurl(
    `curl -X POST '${BASE}/echo?a=1' -H 'Cookie: sid=abc123; theme=dark' -H 'Origin: https://app.example.com' -H 'Referer: https://app.example.com/page' -H 'Host: api.internal.test' -H 'X-Plain: yes' -H 'Content-Type: application/json' -d '{"x":1}'`,
  );
  await send.click();
  await resp.getByText('200').first().waitFor({ timeout: 8000 });
  let s = lastFor('/echo');
  check('Cookie reaches the server exactly as typed', one(s, 'cookie') === 'sid=abc123; theme=dark', JSON.stringify(s?.headers));
  check('Origin replaces the extension origin', one(s, 'origin') === 'https://app.example.com', JSON.stringify(s?.headers));
  check('Referer reaches the server', one(s, 'referer') === 'https://app.example.com/page', JSON.stringify(s?.headers));
  check('Host reaches the server', one(s, 'host') === 'api.internal.test', JSON.stringify(s?.headers));
  check('an ordinary header still goes through fetch', one(s, 'x-plain') === 'yes');
  check('each special header arrives once', ['cookie', 'origin', 'referer', 'host'].every((h) => s?.headers[h]?.length === 1));
  check('the rule is gone after the send', (await ruleCount()) === 0);
  const text = await p.locator('section.bac-response').innerText();
  check('the note explains what, scope and no new install warning',
    /Sent as written: Cookie, Origin, Referer, Host\./.test(text) && /only on sites it already has access to/.test(text) && /reads nothing and changes no other traffic/.test(text) && /adds no new install warning/.test(text), text.slice(0, 600));
  check('no "will not be sent" warning', !/will not be sent/.test(text));

  // 2. The same URL without those headers carries none of them: nothing lingers.
  await importCurl(`curl -X POST '${BASE}/echo?a=1' -H 'X-Plain: again' -d 'x'`);
  await send.click();
  await resp.getByText('200').first().waitFor();
  await p.waitForTimeout(400);
  s = lastFor('/echo');
  check('a later send of the same URL has no Cookie', one(s, 'x-plain') === 'again' && one(s, 'cookie') === undefined, JSON.stringify(s?.headers));
  check('a later send keeps the browser’s own Origin', /^chrome-extension:\/\//.test(one(s, 'origin') ?? ''), JSON.stringify(s?.headers));

  // 3. Scope: while a slow request holds its rule, a web page's request to the very same URL gets nothing.
  await importCurl(`curl '${BASE}/slow?x=1' -H 'Cookie: only=mine'`);
  await send.click();
  await p.waitForTimeout(500);
  const during = await ruleCount();
  const web = await ctx.newPage();
  await web.goto(`${BASE}/blank`);
  await web.evaluate((u) => fetch(u, { credentials: 'omit' }).then((r) => r.text()), `${BASE}/slow?x=1`);
  const slowHits = seen.filter((x) => x.url === '/slow?x=1');
  check('exactly one rule exists while the slow request is in flight', during === 1, during);
  check('the extension’s request carried the Cookie', one(slowHits[0], 'cookie') === 'only=mine', JSON.stringify(slowHits[0]?.headers));
  check('a web page’s request to the same URL did not', slowHits.length === 2 && one(slowHits[1], 'cookie') === undefined, JSON.stringify(slowHits.map((h) => h.headers.cookie)));
  await web.close();
  await resp.getByText('200').first().waitFor({ timeout: 8000 });
  check('the rule is gone once the slow request finishes', (await ruleCount()) === 0);

  // 4. Cancelled mid-request: the rule is removed.
  await importCurl(`curl '${BASE}/slow?cancel=1' -H 'Cookie: gone=soon'`);
  await send.click();
  await p.waitForTimeout(400);
  const before = await ruleCount();
  await p.getByRole('button', { name: /^Cancel|^Stop/ }).first().click();
  await p.waitForTimeout(400);
  check('cancel: a rule existed, then none', before === 1 && (await ruleCount()) === 0, `${before} → ${await ruleCount()}`);

  // 5. A failed send (connection refused): the rule is removed.
  await importCurl(`curl 'http://127.0.0.1:1/refused' -H 'Cookie: nope=1'`);
  await send.click();
  await p.waitForTimeout(1200);
  check('failure: no rule left', (await ruleCount()) === 0);

  // 6. A redirect: the target must not get the headers meant for the first URL.
  await importCurl(`curl '${BASE}/redirect' -H 'Cookie: stays=home' -H 'Origin: https://app.example.com'`);
  await send.click();
  await p.waitForTimeout(1200);
  const first = lastFor('/redirect');
  const final = lastFor('/final');
  check('redirect: the first hop carried them', one(first, 'cookie') === 'stays=home' && one(first, 'origin') === 'https://app.example.com', JSON.stringify(first?.headers));
  check('redirect: the next hop did not get the Cookie', final !== undefined && one(final, 'cookie') === undefined, JSON.stringify(final?.headers));

  // 6b. URLs the browser rewrites before it sends them: the rule must still match what goes on the wire.
  for (const [label, typed, wire] of [
    ['a bare origin (gains its /)', BASE.replace('http://', 'HTTP://'), '/'],
    ['spaces, non-ASCII and a fragment in the query', `${BASE}/norm?q=a b&n=é#frag`, '/norm?q=a%20b&n=%C3%A9'],
    ['dot segments in the path', `${BASE}/a/../norm2?x=1`, '/norm2?x=1'],
  ]) {
    const before = seen.length;
    await importCurl(`curl '${typed}' -H 'Cookie: n=${label.length}'`);
    await send.click();
    await p.waitForTimeout(1000);
    const hit = seen.slice(before).find((h) => h.url === wire);
    check(`normalisation: ${label} still gets its Cookie`, one(hit, 'cookie') === `n=${label.length}`, JSON.stringify(seen.slice(before).map((h) => [h.url, h.headers.cookie])));
  }
  check('normalisation: no rule left', (await ruleCount()) === 0);

  // 7. The page-load sweep: a reload removes the rule a previous page of this tab left behind, and only that one.
  //    (The browser-start clean-up in the background is covered by tests/background-open.test.ts.)
  await p.evaluate(async () => {
    const tab = await chrome.tabs.getCurrent();
    const rule = (id, tabIds) => ({ id, priority: 1, action: { type: 'modifyHeaders', requestHeaders: [{ header: 'cookie', operation: 'set', value: 'stale' }] }, condition: { urlFilter: '|http://never.invalid/|', resourceTypes: ['xmlhttprequest'], ...(tabIds ? { tabIds } : {}) } });
    await chrome.declarativeNetRequest.updateSessionRules({ addRules: [rule(4242, [tab.id]), rule(4243, [tab.id + 100000])] });
  });
  check('two leftover rules exist (this tab’s and another tab’s)', (await ruleCount()) === 2);
  await p.reload();
  await url.waitFor();
  await p.waitForTimeout(500);
  const left = await p.evaluate(async () => (await chrome.declarativeNetRequest.getSessionRules()).map((r) => r.id));
  check('reload removes this tab’s leftover rule and leaves the other tab’s', JSON.stringify(left) === '[4243]', JSON.stringify(left));
  await p.evaluate(() => chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [4243] }));

  check('no page errors', errors.length === 0, errors.join(' | '));
} finally {
  await ctx.close();
  server.close();
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
