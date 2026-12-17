import type { Browser } from 'wxt/browser';
import { removeAllRules, type DnrApi } from '@/utils/header-override';
import { fitHistory, historyBudget, HISTORY_BYTE_BUDGET, isQuotaError, jsonBytes } from '@/utils/storage-budget';

export default defineBackground(() => {
  // Session rules that set Cookie, Origin, Referer and Host last for one request (utils/header-override.ts).
  // A crash or a reload mid-send can leave one behind, so start clean: this feature owns every session rule.
  const clearHeaderRules = () => {
    const dnr = (browser as unknown as { declarativeNetRequest?: DnrApi }).declarativeNetRequest;
    if (!dnr || typeof dnr.getSessionRules !== 'function') return;
    removeAllRules(dnr).catch((err) => console.warn('Could not clear header rules:', err));
  };
  browser.runtime.onStartup.addListener(clearHeaderRules);
  browser.runtime.onInstalled.addListener(clearHeaderRules);

  // History older than 0.8.1 had no byte budget and could hold the whole 10 MB quota, after which no
  // collection or environment could be saved. Bring it inside the budget on update and at each start.
  const trimStoredHistory = () =>
    serialized(async () => {
      const stored = await browser.storage.local.get(['history', 'maxHistory']);
      if (!Array.isArray(stored.history) || stored.history.length === 0) return;
      const fitted = fitHistory(stored.history, maxHistoryOf(stored.maxHistory));
      if (fitted.length !== stored.history.length) await writeHistory(fitted, fitted.length);
    }).catch((err) => console.warn('Could not trim history:', err));
  browser.runtime.onStartup.addListener(trimStoredHistory);
  browser.runtime.onInstalled.addListener((details) => {
    if (details.reason === 'update') void trimStoredHistory();
  });

  // Set defaults on install
  browser.runtime.onInstalled.addListener(async (details) => {
    if (details.reason === 'install') {
      await browser.storage.local.set({
        theme: 'auto',
        history: [],
        environments: [],
        collections: [],
        activeEnvId: null,
        maxHistory: 100,
      });
    }
  });

  // The toolbar button opens the app in a tab, or focuses the one already open.
  const action = browser.action ?? (browser as unknown as { browserAction: typeof browser.action }).browserAction;
  action.onClicked.addListener((tab) => {
    openApp(tab).catch((err) => console.error('Could not open the app:', err));
  });

  // Writes that read-modify-write one key run one at a time, so two app tabs can't interleave.
  let queue: Promise<unknown> = Promise.resolve();
  function serialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = queue.then(fn, fn);
    queue = next.catch(() => undefined);
    return next;
  }

  /**
   * Store history inside its byte budget (utils/storage-budget.ts), shrunk when the rest of
   * storage.local leaves less room. If the quota still refuses it, try once more with half that,
   * so a send never fails for want of room that history itself is holding. Returns what was stored.
   */
  async function writeHistory(entries: unknown[], maxHistory: number): Promise<unknown[]> {
    const budget = historyBudget(await otherBytes());
    let history = fitHistory(entries, maxHistory, budget);
    try {
      await browser.storage.local.set({ history });
    } catch (err) {
      if (!isQuotaError(err)) throw err;
      history = fitHistory(entries, maxHistory, budget / 2);
      await browser.storage.local.set({ history });
    }
    return history;
  }

  /** Bytes in storage.local other than history. */
  async function otherBytes(): Promise<number> {
    const local = browser.storage.local as typeof browser.storage.local & {
      getBytesInUse?: (keys: string | string[] | null) => Promise<number>;
    };
    if (typeof local.getBytesInUse === 'function') {
      try {
        const [all, history] = await Promise.all([local.getBytesInUse(null), local.getBytesInUse('history')]);
        return Math.max(0, all - history);
      } catch {
        // Not implemented here (older Firefox): measure the JSON instead.
      }
    }
    const { history: _history, ...rest } = await browser.storage.local.get(null);
    return jsonBytes(rest);
  }

  browser.runtime.onMessage.addListener(async (msg) => {
    if (msg.action === 'getSettings') {
      const settings = await browser.storage.local.get(['theme', 'maxHistory']);
      return settings;
    }

    if (msg.action === 'saveSettings') {
      return browser.storage.local.set(msg.settings);
    }

    if (msg.action === 'getHistory') {
      const { history = [] } = await browser.storage.local.get('history');
      return history;
    }

    if (msg.action === 'addHistory') {
      return serialized(async () => {
        const stored = await browser.storage.local.get(['history', 'maxHistory']);
        const history = Array.isArray(stored.history) ? stored.history : [];
        const kept = await writeHistory([msg.entry, ...history], maxHistoryOf(stored.maxHistory));
        // False tells the app this send is not in history (too large to keep, or no room), so it can say so.
        return kept[0] === msg.entry;
      });
    }

    if (msg.action === 'deleteHistory') {
      return serialized(async () => {
        const ids = new Set<string>(msg.ids || []);
        const stored = await browser.storage.local.get('history');
        const history = Array.isArray(stored.history) ? stored.history : [];
        await browser.storage.local.set({ history: history.filter((h: { id: string }) => !ids.has(h.id)) });
        return true;
      });
    }

    if (msg.action === 'makeRoom') {
      // The app's "Make room and save": keep only the newest history, within a quarter of the budget.
      return serialized(async () => {
        const { history } = await browser.storage.local.get('history');
        const kept = Array.isArray(history) ? fitHistory(history, history.length, HISTORY_BYTE_BUDGET / 4) : [];
        await browser.storage.local.set({ history: kept });
        return true;
      });
    }

    if (msg.action === 'clearHistory') {
      await serialized(() => browser.storage.local.set({ history: [] }));
      return true;
    }

    if (msg.action === 'getEnvironments') {
      const { environments = [] } = await browser.storage.local.get('environments');
      return environments;
    }

    if (msg.action === 'saveEnvironments') {
      return browser.storage.local.set({ environments: msg.environments || [] });
    }

    if (msg.action === 'getCollections') {
      const { collections = [] } = await browser.storage.local.get('collections');
      return collections;
    }

    if (msg.action === 'saveCollections') {
      return browser.storage.local.set({ collections: msg.collections });
    }
  });
});

async function openApp(fromTab?: Browser.tabs.Tab) {
  const appUrl = browser.runtime.getURL('/app.html');
  const runtime = browser.runtime as typeof browser.runtime & {
    getContexts?: (filter: { contextTypes: string[] }) => Promise<Array<{ tabId: number; windowId: number; documentUrl?: string }>>;
  };

  if (typeof runtime.getContexts === 'function') {
    // Chrome: find our own app tab; needs no "tabs" permission.
    const contexts = await runtime.getContexts({ contextTypes: ['TAB'] });
    const open = contexts.find((c) => c.tabId >= 0 && c.documentUrl?.startsWith(appUrl));
    if (open) {
      await browser.tabs.update(open.tabId, { active: true });
      await browser.windows.update(open.windowId, { focused: true });
      return;
    }
  } else {
    // Firefox: an open app page answers by focusing itself.
    try {
      if (await browser.runtime.sendMessage({ action: 'focusApp' })) return;
    } catch {
      // no app page is open
    }
  }

  await browser.tabs.create({
    url: appUrl,
    windowId: fromTab?.windowId,
    index: fromTab && fromTab.index >= 0 ? fromTab.index + 1 : undefined,
  });
}

function maxHistoryOf(value: unknown): number {
  return typeof value === 'number' && value > 0 ? value : 100;
}
