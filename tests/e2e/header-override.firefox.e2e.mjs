// The Firefox build, in a real headless Firefox (Marionette, no window): the same one-request rule
// sends Cookie, Origin, Referer and Host, and leaves no rule behind.
//
//   pnpm exec wxt build --browser firefox
//   node tests/e2e/header-override.firefox.e2e.mjs .output/firefox-mv2
//
// Needs `firefox` on PATH (checked on 161.0.1). The build is copied to a temp directory
// and given a gecko id and a fixed internal UUID so the page can be opened by URL. Not collected by vitest.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';

const SRC = fs.realpathSync(process.argv[2] ?? '.output/firefox-mv2');
const GECKO_ID = 'bac-a1-e2e@example.test';
const UUID = 'f3a1c0de-5b7e-4d21-9a60-0bac00a1e2e0';
const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok) });
  console.log(ok ? 'PASS' : 'FAIL', name, ok ? '' : String(detail).slice(0, 400));
};

const seen = [];
const server = http.createServer((q, r) => {
  const headers = {};
  for (let i = 0; i < q.rawHeaders.length; i += 2) (headers[q.rawHeaders[i].toLowerCase()] ??= []).push(q.rawHeaders[i + 1]);
  seen.push({ url: q.url, headers });
  q.resume();
  r.setHeader('content-type', 'application/json');
  r.end('{"ok":true}');
}).listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const BASE = `http://127.0.0.1:${server.address().port}`;
const lastFor = (prefix) => [...seen].reverse().find((s) => s.url.startsWith(prefix));
const one = (s, name) => s?.headers[name]?.join(', ');

const ext = fs.mkdtempSync(path.join(os.tmpdir(), 'bac-ff-ext-'));
fs.cpSync(SRC, ext, { recursive: true });
const manifest = JSON.parse(fs.readFileSync(path.join(ext, 'manifest.json'), 'utf8'));
manifest.browser_specific_settings = { gecko: { id: GECKO_ID } };
fs.writeFileSync(path.join(ext, 'manifest.json'), JSON.stringify(manifest));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'bac-ff-profile-'));
fs.writeFileSync(path.join(profile, 'user.js'), `user_pref("extensions.webextensions.uuids", ${JSON.stringify(JSON.stringify({ [GECKO_ID]: UUID }))});\n`);
const PORT = 2800 + Math.floor(Math.random() * 400);
fs.appendFileSync(path.join(profile, 'user.js'), `user_pref("marionette.port", ${PORT});\n`);
const firefox = spawn('firefox', ['--headless', '--no-remote', '--profile', profile, '--marionette', 'about:blank'], { stdio: 'ignore', env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' } });

// Marionette: length-prefixed JSON over TCP, [0, id, command, params] -> [1, id, error, result].
// (BiDi cannot navigate to moz-extension:// pages; Marionette can.)
let socket;
let buffer = Buffer.alloc(0);
const pending = new Map();
let nextId = 0;
for (let i = 0; i < 80 && !socket; i++) {
  try {
    socket = await new Promise((resolve, reject) => {
      const s = net.connect(PORT, '127.0.0.1');
      s.once('error', reject);
      s.once('connect', () => resolve(s));
    });
  } catch {
    await new Promise((r) => setTimeout(r, 250));
  }
}
if (!socket) {
  firefox.kill('SIGKILL');
  throw new Error('could not reach Firefox over Marionette');
}
socket.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const colon = buffer.indexOf(':');
    if (colon < 0) return;
    const len = Number(buffer.subarray(0, colon).toString());
    if (buffer.length < colon + 1 + len) return;
    const msg = JSON.parse(buffer.subarray(colon + 1, colon + 1 + len).toString());
    buffer = buffer.subarray(colon + 1 + len);
    if (Array.isArray(msg) && msg[0] === 1 && pending.has(msg[1])) pending.get(msg[1])(msg);
  }
});
const cmd = (command, params = {}) => new Promise((resolve, reject) => {
  const id = ++nextId;
  pending.set(id, (msg) => (msg[2] ? reject(new Error(JSON.stringify(msg[2]).slice(0, 400))) : resolve(msg[3])));
  const body = JSON.stringify([0, id, command, params]);
  socket.write(`${Buffer.byteLength(body)}:${body}`);
});

async function main() {
  // The first packet is Marionette's hello (not a response); the session starts after it.
  await new Promise((r) => setTimeout(r, 500));
  await cmd('WebDriver:NewSession', { capabilities: {} });
  const installed = await cmd('Addon:Install', { path: ext, temporary: true });
  check('the Firefox build installs with its manifest', installed.value === GECKO_ID, JSON.stringify(installed));
  // WebDriver may not navigate to moz-extension:// pages, so open the tab from the browser's own (chrome) context.
  const before = await cmd('WebDriver:GetWindowHandles');
  await cmd('Marionette:SetContext', { value: 'chrome' });
  await cmd('WebDriver:ExecuteScript', {
    script: `const win = Services.wm.getMostRecentWindow('navigator:browser'); win.gBrowser.selectedTab = win.gBrowser.addTab(arguments[0], { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() });`,
    args: [`moz-extension://${UUID}/app.html`],
  });
  await cmd('Marionette:SetContext', { value: 'content' });
  let handle;
  for (let i = 0; i < 50 && !handle; i++) {
    handle = (await cmd('WebDriver:GetWindowHandles')).find((h) => !before.includes(h));
    if (!handle) await new Promise((r) => setTimeout(r, 200));
  }
  await cmd('WebDriver:SwitchToWindow', { handle, focus: true });
  // Run async code in the page itself (sandbox: null = the page's own global, where `browser` exists).
  const run = async (body) => {
    const r = await cmd('WebDriver:ExecuteAsyncScript', {
      script: `const done = arguments[arguments.length - 1]; (async () => { ${body} })().then((v) => done(JSON.stringify(v)), (e) => done(JSON.stringify({ __error: String(e) })));`,
      args: [],
      sandbox: null,
      scriptTimeout: 30000,
    });
    const v = JSON.parse(r.value);
    if (v && v.__error) throw new Error(v.__error);
    return v;
  };
  await run(`for (let i = 0; i < 100 && !document.querySelector('input[aria-label="Request URL"]'); i++) await new Promise(r => setTimeout(r, 100));`);
  check('the workspace opens', await run(`return !!document.querySelector('input[aria-label="Request URL"]')`));
  // Import the cURL command through the real Import dialog (Firefox ignores a synthetic paste event's data),
  // and refuse to press Send unless the URL is the local server's: the first-run sample points at httpbin.org.
  const sendCurl = (curl) => run(`
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const buttons = (root) => [...root.querySelectorAll('button')];
    buttons(document).find((b) => b.textContent.trim() === 'Import' && !b.closest('[role=dialog],dialog')).click();
    await wait(300);
    const dialog = document.querySelector('[role=dialog],dialog');
    const ta = dialog.querySelector('textarea');
    ta.value = ${JSON.stringify(curl)};
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    await wait(200);
    buttons(dialog).find((b) => b.textContent.trim() === 'Import').click();
    await wait(500);
    const url = document.querySelector('input[aria-label="Request URL"]').value;
    if (!url.startsWith(${JSON.stringify(BASE)})) throw new Error('refusing to send: URL is ' + url);
    buttons(document).find((b) => b.type === 'submit' && /Send/.test(b.textContent)).click();
    for (let i = 0; i < 100 && !/^\\s*200/.test(document.querySelector('section.bac-response')?.innerText ?? ''); i++) await wait(100);
    await wait(200);
    return { text: document.querySelector('section.bac-response').innerText, rules: (await browser.declarativeNetRequest.getSessionRules()).length };`);

  check('the manifest carries the permission', await run(`return browser.runtime.getManifest().permissions.includes('declarativeNetRequestWithHostAccess')`));
  const r = await sendCurl(`curl -X POST '${BASE}/echo?a=1' -H 'Cookie: sid=abc123; theme=dark' -H 'Origin: https://app.example.com' -H 'Referer: https://app.example.com/page' -H 'Host: api.internal.test' -H 'X-Plain: yes' -d 'x'`);
  const s = lastFor('/echo');
  check('Cookie reaches the server', one(s, 'cookie') === 'sid=abc123; theme=dark', JSON.stringify(s?.headers));
  check('Origin reaches the server', one(s, 'origin') === 'https://app.example.com', JSON.stringify(s?.headers));
  check('Referer reaches the server', one(s, 'referer') === 'https://app.example.com/page', JSON.stringify(s?.headers));
  check('Host reaches the server', one(s, 'host') === 'api.internal.test', JSON.stringify(s?.headers));
  check('an ordinary header still goes through fetch', one(s, 'x-plain') === 'yes');
  check('the rule is gone after the send', r.rules === 0, r.rules);
  check('the note is shown, not the old warning', /Sent as written: Cookie, Origin, Referer, Host\./.test(r.text) && !/will not be sent/.test(r.text), r.text.slice(0, 400));
  const r2 = await sendCurl(`curl -X POST '${BASE}/echo?a=1' -H 'X-Plain: again' -d 'x'`);
  const s2 = lastFor('/echo');
  check('a later send of the same URL has no Cookie', one(s2, 'x-plain') === 'again' && one(s2, 'cookie') === undefined, JSON.stringify(s2?.headers));
  check('no rule left after the second send', r2.rules === 0);
}

try {
  await main();
} catch (e) {
  check('the run completes', false, e.stack);
} finally {
  firefox.kill('SIGKILL');
  server.close();
}
const failed = results.filter((x) => !x.ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
