import { defineConfig } from 'wxt';

export default defineConfig({
  vite: () => ({
    esbuild: {
      jsx: 'automatic',
      jsxImportSource: 'preact',
    },
  }),
  manifest: {
    name: '__MSG_appName__',
    description: '__MSG_appDescription__',
    default_locale: 'en',
    // `identity` (OAuth authorization-code sign-in) and `webRequest` (redirect chain, Set-Cookie,
    // named network errors) are held back: each new permission needs a store justification and
    // lengthens review. The code already degrades without them (oauth.ts, network.ts).
    //
    // `declarativeNetRequestWithHostAccess` lets the workspace send Cookie, Origin, Referer and Host
    // (utils/header-override.ts). Measured with chrome.management.getPermissionWarningsByManifest:
    // it adds no install-warning line (before and after: "Read and change all your data on all
    // websites"). Firefox 113+ has the API and takes the same permission in its MV2 build (MDN: not shown
    // to users); older Firefox ignores it and the app falls back to the "will not be sent" warning.
    // Never the plain `declarativeNetRequest` permission, `webRequest` or `debugger`.
    permissions: ['storage', 'declarativeNetRequestWithHostAccess'],
    host_permissions: ['<all_urls>'],
    action: {
      default_title: '__MSG_appName__',
    },
  },
});
