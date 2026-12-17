# Browser API Client — Browser Extension

## What This Is
Lightweight API client right in your browser. Build requests, inspect responses, manage environments, export as cURL/fetch/Python. Positioned as a lightweight alternative to Postman — no desktop app, no account required.

Built with [WXT](https://wxt.dev/) — builds for Chrome (MV3) and Firefox (MV2) from one codebase.

## Architecture
- **entrypoints/background.ts** — Service worker. The toolbar button opens `app.html` in a tab, or focuses the one already open (Chrome: `runtime.getContexts`; Firefox: the app page answers a `focusApp` message). Serializes history writes and owns the history, environment and collection storage messages.
- **entrypoints/app/** — The workspace, a full-tab Preact app. `library.ts` holds collection/environment actions (save to collection, move across collections, environment CRUD); `components/Dialogs.tsx` has the save, environment editor, import and code-snippet dialogs; `components/VarField.tsx` colours `{{variables}}` (defined vs undefined) in any input or textarea. `store.ts` holds state and persists the open tabs' drafts to `storage.local` (debounced, flushed on pagehide); `send.ts` executes requests from the page itself (extension pages bypass CORS for `<all_urls>`), with `AbortController` cancel, `credentials: 'omit'` unless the request opts into the site's cookies, live Server-Sent Events, and tests/variable extraction after each response; `oauth.ts` fetches OAuth 2.0 tokens (client credentials from the page; authorization code + PKCE through `identity.launchWebAuthFlow`) and keeps them in `storage.local` `oauthTokens`, never in requests, exports or backups; `components/Runner.tsx` runs a collection or folder in order; `network.ts` watches only the app tab's own requests through `webRequest` to recover what fetch() hides (redirect hops, Set-Cookie, the real network error code); `components/` has the sidebar (History grouped by day with method/status filters; Collections tree with one level of folders, drag and Alt+Arrow reorder, rename, duplicate, Postman export; Environments with active switch, duplicate, export), request tab strip, request editor (URL ⇄ params sync, headers, auth, body modes) and response viewer (pretty/tree/raw JSON, sandboxed HTML preview, image preview, hex view, search, download).
- **entrypoints/options/** — Settings page (theme, history limit, backup export/import through `utils/backup.ts`).
- **utils/request.ts** — Request model (body modes: none, JSON, x-www-form-urlencoded, multipart, raw text, binary file, GraphQL), resolved-request types, formatting.
- **utils/url.ts** — Raw-text URL ⇄ query params sync, scheme defaulting (`http://` for local hosts, `https://` otherwise).
- **utils/resolve.ts** — Turns an editable request into exactly what is sent: variables, auth, Content-Type, forbidden-header and body warnings. With `canOverrideHeaders` (the permission is present) Cookie, Origin, Referer and Host get a `notes` entry explaining how they are sent instead of the "will not be sent" warning.
- **utils/header-override.ts** — Sends the headers fetch drops: one `declarativeNetRequest` SESSION rule (`modifyHeaders`, `set`) scoped to the request's exact URL and method, `xmlhttprequest`, the app tab's id and the extension's host (`initiatorDomains`), added just before `fetch()` and removed when the response headers arrive (also on error and cancel). Same-URL sends take turns; leftovers are cleared at browser start (background) and per tab at page load. Pure logic with an injected DNR object; `send.ts` wires it. **Not `tabIds: [-1]`**: that matches only tabless requests, and the workspace is a tab (measured, Chrome 156). Only Cookie, Origin, Referer and Host; other forbidden headers keep the warning.
- **utils/response.ts** — Body classification (json/html/xml/text/image/binary), decoding, hex dump, search, history summaries, fetch error explanations.
- **utils/workspace.ts** — Open request tabs: add/close/move, unsaved-change detection, restore from storage.
- **utils/sanitize.ts** / **utils/backup.ts** — Validate stored and imported data; backups only ever carry known keys.
- **utils/storage-budget.ts** — storage.local quota constants, `fitHistory` (entry limit + byte budget), `jsonBytes`, `isQuotaError`; used by the background, backup import and the Settings storage meter.
- **utils/idb.ts** — IndexedDB for file bodies and each tab's last response (bytes that don't belong in `storage.local`).
- **utils/environment.ts** — Environment variable interpolation (`{{var}}` names may use letters, digits, `_ . -`), segmentation for highlighting, duplicate/rename, secret flag.
- **utils/codegen.ts** — Code snippets from a resolved request: cURL, JavaScript fetch, Node axios, Python requests, Go net/http, PHP cURL, C# HttpClient, HTTPie; every string literal escaped for its language.
- **utils/curl-import.ts** — Parse a `curl` command (bash, DevTools cmd style) into a request.
- **utils/openapi-import.ts** — OpenAPI 3 / Swagger 2 JSON to a collection (folders by tag, example bodies from schemas) plus an environment of variables.
- **utils/har-import.ts** — HAR 1.2 entries to requests.
- **utils/import-detect.ts** — Detect what pasted text is and run the matching importer.
- **utils/jsonpath.ts** — A safe JSONPath subset (`$`, `.key`, `['key']`, `[n]`, `[-n]`, `[*]`, `..key`), no filters or scripts.
- **utils/assertions.ts** — Test rules (status, header, JSON path, body, time) and "set variable from response" rules; evaluated without eval.
- **utils/sse.ts** — WHATWG-conformant incremental `text/event-stream` parser.
- **utils/oauth2.ts** — OAuth 2.0 client credentials and authorization code + PKCE: URLs, token requests, token parsing, expiry.
- **utils/net-errors.ts** — Name the cause of a network failure from Chrome `net::ERR_*` / Firefox `NS_ERROR_*` codes, with a next step.
- **utils/set-cookie.ts** — Parse Set-Cookie headers for the Cookies tab.
- **utils/runner.ts** — Collection runner orchestration with an injected sender: order, abort, stop on failure, re-run failed.
- **utils/history.ts** — Request history sorting, grouping by day, filtering (query, method, status bucket), truncation.
- **utils/collections.ts** — Collections with one level of folders: upsert/move/duplicate/remove requests anywhere, folder operations, tree search.
- **utils/import-export.ts** — Postman v2.1 collection (nested folders, every body mode) and environment import/export, native export.
- **utils/review-nudge.ts** — The one-time store review request (`@brightbar-dev/review-nudge`, private on GitHub Packages; `.npmrc` + `NODE_AUTH_TOKEN` in CI, a proxy-injected credential in cloud sessions — see Installing). `sendTab` counts a request that got a response and closes the window on its first send; `ResponsePane`'s idle empty state (not the first-run welcome) tries once per page load. The package owns the thresholds and the once-only rule. Never in the Firefox build. Strings are `reviewNudge*` in messages.json.

## Key Implementation Details
- The UI is a full browser tab, never a popup, so nothing is lost when focus leaves it. Every edit to an open request is saved as a draft and restored on reload; a page with an in-flight request asks before unloading.
- Requests run in the app page with `fetch()`: host permission `<all_urls>` bypasses CORS; the browser's cookies are never attached (`credentials: 'omit'`).
- Cookie, Origin, Referer and Host the user types are sent through the one-request rule above. The only permission it needs is `declarativeNetRequestWithHostAccess`, which adds no install-warning line (built manifest before and after: "Read and change all your data on all websites", via `chrome.management.getPermissionWarningsByManifest`); never plain `declarativeNetRequest`, `webRequest` or `debugger` (that one adds "Access the page debugger backend"). Both browsers' builds carry it (Firefox 113+ has the API); without it the app falls back to the warning. Its explanation is in the in-app note (`noteHeaderOverride`), `store/cws.json` (justification and description) and the privacy page; keep them in step. Chrome already delivers Origin from an extension page on its own; Cookie, Referer, Host and User-Agent are dropped by fetch (User-Agent is settable by the same rule, not offered yet).
- Environment variables use `{{variable}}` mustache syntax, interpolated at send time
- Auth support: Bearer Token, Basic Auth, API Key (header or query), OAuth 2.0 (client credentials; authorization code with PKCE is built but needs the `identity` permission, which the manifest does not request since 0.5.0 — the Auth tab says so and disables Get token)
- Tests and chaining: per-request assertion rules and "set variable from response" rules (JSONPath/header/status/body → active environment); no scripts
- GraphQL body mode (query + variables, sent as JSON POST); Server-Sent Events shown live as they arrive
- Errors name their cause (DNS, refused connection, TLS, timeout, unsafe port, blocked) via `webRequest` when it is available (not requested since 0.5.0: `network.ts` then observes nothing, errors fall back to `describeFetchError`, and the Headers tab says Set-Cookie is hidden rather than showing none); a request timeout lives in Settings (`requestTimeout`, seconds, 0 = none)
- Keyboard: Cmd/Ctrl+Enter send, Cmd/Ctrl+S save, Alt+T/W/L new tab, close tab, focus URL (browsers reserve Cmd/Ctrl+T/W/L), Esc cancel, ? shortcut sheet
- First run opens a sample request to httpbin.org and a welcome panel; nothing is sent until the user clicks Send (`welcomed` in storage)
- "Send this site's cookies" is a per-request toggle (`credentials: 'include'`), off by default; no `cookies` permission
- Files chosen for multipart/binary bodies are stored in IndexedDB so drafts with files survive a reload
- History is written by the background (serialized) up to the user's max-entries setting AND a byte budget (`utils/storage-budget.ts`: 4 MB of storage.local's 10 MB quota, shrunk so everything else keeps 1 MB of headroom; oldest entries go first; an entry over 512 KB is skipped wherever it is and `addHistory` returns false so the app toasts; trimmed on update and at start; a quota refusal retries at half the budget); response bodies over 64 KB are cut in history. Before 0.8.1 history alone could fill the quota (159 entries of 64 KB, measured) and every later collection save was refused silently — `tests/e2e/storage-budget.e2e.mjs` proves it cannot happen now
- Every storage.local write from the app goes through `persist()` in `store.ts`: a refused write sets `saveError`, shown as a banner (`role=alert`) with "Remove older history and save" (background `makeRoom`, then `persistAll()`) or "Try saving again"; the banner clears only when every refused key is written again by a later write (`failedKeys` + a write sequence), never by an unrelated success. Never write storage.local from the app with a bare `void browser.storage.local.set`
- Import: Postman v2.1 collections and environments, cURL (dialog or paste into the URL bar), OpenAPI 3 / Swagger 2 JSON, HAR. Export: collections to Postman v2.1, environments to Postman, code snippets in 8 languages, native backup from Settings
- Save with Cmd/Ctrl+S: in place for a request opened from a collection, otherwise a dialog asks where
- No account, no pairing, no cloud — ever. Everything stays in the browser.
- UI framework: Preact (MIT, ~10 KB), because the workspace is large enough that declarative rendering removes a class of stale-DOM bugs. Keep logic in `utils/` (Node-tested); components stay thin.
- All DOM classes are prefixed with `bac-`
- UI strings live in `public/_locales/en/messages.json` and are read with `t(key, ...subs)` from `utils/i18n.ts` (browser i18n, English fallback in Node). `tests/i18n.test.ts` fails on a `t()` key missing from messages.json or a message key no code uses; add the key when you add text. Other locales fall back to English until translated.

## Store listing assets
- `store/cws.json` — listing copy, single purpose and permission justifications (the dashboard is updated from it by hand).
- `store/screenshots/` — five 1280×800 PNGs (no alpha); `store/promo/` — 440×280 and 1400×560 tiles (no alpha).
- They are generated from the real built extension by `store/capture/capture.mjs` against `store/capture/server.mjs`, a local HTTPS demo API that Chrome reaches as `https://api.example.com` through `--host-resolver-rules`. **Re-run it in any PR that changes what a screenshot shows:**
  ```bash
  pnpm exec wxt build
  (cd store/capture && openssl req -x509 -newkey rsa:2048 -nodes -keyout key.pem -out cert.pem -days 7 -subj "/CN=api.example.com" -addext "subjectAltName=DNS:api.example.com" && node server.mjs &)
  PLAYWRIGHT=<path to playwright/index.mjs> CHROME=<Chrome for Testing binary> node store/capture/capture.mjs .output/chrome-mv3 store
  ```
  Needs Python 3 with Pillow (strips alpha). The key and certificate are ignored by git.

## Monetization
- Free for everyone: full request builder, unlimited history, multiple environments, collections. No payment code ships in the package.
- Ruling (Ken, 2026-09-15): keep the whole extension free for now; a Pro tier may come later. Sunk cost — no hosting/server bills to recoup. If a paid tier is added, see brightbar-dev/org-work `RUNBOOK.md` § "Adding a paid tier later" for the checklist (ExtensionPay registration, re-adding `wxt-extpay`, CWS Payments toggle, etc.).

## Installing
- **`pnpm install --frozen-lockfile` only.** `pnpm-lock.yaml` pins every version and integrity hash; `@brightbar-dev/review-nudge` is pinned to an exact version (no `^` or `~`) in `package.json` too. Never `pnpm add <pkg>` or `pnpm update` a `@brightbar-dev/*` package: moving it is a deliberate PR that changes `package.json` and the lock together.
- `.npmrc` sends only the `@brightbar-dev` scope to `npm.pkg.github.com`; everything else comes from the public npm registry.
- pnpm 12.6.0 (pinned via `packageManager` in `package.json` and `[tools]` in `mise.toml`) denies dependency build scripts by default; `pnpm-workspace.yaml` allow-lists `esbuild` (needed for its postinstall) and excludes `@brightbar-dev/*` from the release-age hold (`minimumReleaseAgeExclude`), since our own packages must not wait a day.
- **Claude cloud sessions:** `.claude/hooks/cloud-install.sh` runs `pnpm install --frozen-lockfile` + `wxt prepare` at session start (`CLAUDE_CODE_REMOTE=true` only; locally it does nothing). The GitHub Packages token is an API credential the cloud environment's proxy attaches to `npm.pkg.github.com` requests. It is never in a file or an environment variable, so do not add an `_authToken` line to `.npmrc`.

## Commands
```bash
pnpm run dev          # Dev mode with HMR (Chrome)
pnpm run dev:firefox  # Dev mode (Firefox)
pnpm run build        # Production build (Chrome)
pnpm run build:firefox # Production build (Firefox)
pnpm run zip          # Build + zip for store submission
pnpm test             # Run Vitest tests
pnpm run test:watch   # Watch mode
```

## Testing
```bash
pnpm test
pnpm exec tsc --noEmit   # CI runs this too
```
- Vitest unit tests for every `utils/` module (Node environment, no DOM); `background.test.ts` uses `wxt/testing/fake-browser` for the message handlers
- UI behaviour is verified by hand in Chrome for Testing; each PR description lists what was checked
- `tests/e2e/header-override.e2e.mjs` (Chrome for Testing) and `tests/e2e/header-override.firefox.e2e.mjs` (headless Firefox over Marionette) drive the built extension against a local echo server and prove Cookie, Origin, Referer and Host arrive, the rule is scoped and short-lived, and none is left behind. Run them in any PR that touches `utils/header-override.ts`, `send.ts` or the manifest permissions; the header of each file says how

## Conventions
- WXT framework, TypeScript; Preact for the app page (the options page stays vanilla)
- Version: semver, 0.2.x (CWS-submitted), 1.x = production-ready
- Release: merging the release-please PR runs `.github/workflows/release.yml`, which builds both zips and calls `scripts/cws-publish.sh` (Chrome Web Store API v2, the only API that works after 2026-10-15; `CWS_AUTO_PUBLISH=false` uploads to the draft without submitting). `tests/cws-publish.test.mjs` runs that script against a stub `curl`, because nothing else exercises the release path before a release is cut. Change the script, run the test.
- Conventional commits: feat:, fix:, chore:
- Do NOT add Claude/AI as co-author or contributor
