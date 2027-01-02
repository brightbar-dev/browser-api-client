import { browser } from 'wxt/browser';
import { BACKUP_KEYS, clampMaxHistory, clampRequestTimeout, createBackup, describeImport, mergeBackup, parseBackup, type BackupData } from '@/utils/backup';
import { t, tParts } from '@/utils/i18n';
import { formatMegabytes, HISTORY_BYTE_BUDGET, jsonBytes, storageQuotaFor } from '@/utils/storage-budget';

/**
 * Fill each [data-i18n] element from messages.json. The English in the HTML stays as the
 * no-script fallback; an element's child elements fill its message's placeholders in order.
 */
function localizePage() {
  for (const el of document.querySelectorAll<HTMLElement>('[data-i18n]')) {
    el.replaceChildren(...tParts<Element>(el.dataset.i18n!, ...Array.from(el.children)));
  }
}

localizePage();

const themeSelect = document.getElementById('theme') as HTMLSelectElement;
const maxHistoryInput = document.getElementById('max-history') as HTMLInputElement;
const timeoutInput = document.getElementById('request-timeout') as HTMLInputElement;
const clearHistoryBtn = document.getElementById('clear-history')!;
const exportDataBtn = document.getElementById('export-data')!;
const importDataBtn = document.getElementById('import-data')!;
const importFileInput = document.getElementById('import-file') as HTMLInputElement;
const dataStatus = document.getElementById('data-status')!;
const storageUsage = document.getElementById('storage-usage')!;

/** How much of storage.local is in use, and how much of that is history. */
async function showStorageUsage() {
  const all = await browser.storage.local.get(null);
  const local = browser.storage.local as typeof browser.storage.local & { getBytesInUse?: (keys: null) => Promise<number> };
  const used = typeof local.getBytesInUse === 'function' ? await local.getBytesInUse(null).catch(() => jsonBytes(all)) : jsonBytes(all);
  const quota = storageQuotaFor();
  const history = formatMegabytes(jsonBytes(all.history ?? []));
  const budget = formatMegabytes(HISTORY_BYTE_BUDGET);
  storageUsage.textContent = quota === null
    ? t('optionsStorageUsageNoQuota', formatMegabytes(used), history, budget)
    : t('optionsStorageUsage', formatMegabytes(used), formatMegabytes(quota), history, budget);
}

function applyTheme(theme: string) {
  const dark = theme === 'dark' || (theme === 'auto' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.body.classList.toggle('bac-dark', dark);
}

function showStatus(message: string, isError = false) {
  dataStatus.textContent = message;
  dataStatus.classList.toggle('is-error', isError);
}

async function init() {
  document.getElementById('version')!.textContent = `v${browser.runtime.getManifest().version}`;
  const settings = await browser.storage.local.get(['theme', 'maxHistory', 'requestTimeout']);
  timeoutInput.value = String(clampRequestTimeout(settings.requestTimeout ?? 0));
  themeSelect.value = typeof settings.theme === 'string' ? settings.theme : 'auto';
  maxHistoryInput.value = String(clampMaxHistory(settings.maxHistory ?? 100));
  applyTheme(themeSelect.value);
  void showStorageUsage();
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => applyTheme(themeSelect.value));
}

themeSelect.addEventListener('change', () => {
  applyTheme(themeSelect.value);
  browser.storage.local.set({ theme: themeSelect.value });
});

maxHistoryInput.addEventListener('change', async () => {
  const maxHistory = clampMaxHistory(maxHistoryInput.value);
  maxHistoryInput.value = String(maxHistory);
  const { history } = await browser.storage.local.get('history');
  const update: Record<string, unknown> = { maxHistory };
  if (Array.isArray(history) && history.length > maxHistory) update.history = history.slice(0, maxHistory);
  await browser.storage.local.set(update);
  void showStorageUsage();
});

timeoutInput.addEventListener('change', () => {
  const requestTimeout = clampRequestTimeout(timeoutInput.value);
  timeoutInput.value = String(requestTimeout);
  browser.storage.local.set({ requestTimeout });
});

clearHistoryBtn.addEventListener('click', async () => {
  if (confirm(t('historyClearConfirm'))) {
    await browser.runtime.sendMessage({ action: 'clearHistory' });
    showStatus(t('optionsHistoryCleared'));
    void showStorageUsage();
  }
});

exportDataBtn.addEventListener('click', async () => {
  const stored = await browser.storage.local.get([...BACKUP_KEYS]);
  const backup = createBackup(stored);
  const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `browser-api-client-backup-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
  showStatus(t('optionsBackupExported'));
});

importDataBtn.addEventListener('click', () => importFileInput.click());

importFileInput.addEventListener('change', async () => {
  const file = importFileInput.files?.[0];
  importFileInput.value = '';
  if (!file) return;
  const parsed = parseBackup(await file.text());
  if (!parsed.ok) {
    showStatus(parsed.error, true);
    return;
  }
  const current = (await browser.storage.local.get([...BACKUP_KEYS])) as BackupData;
  try {
    await browser.storage.local.set(mergeBackup(current, parsed.data) as Record<string, unknown>);
  } catch (err) {
    showStatus(t('optionsImportFailed', err instanceof Error ? err.message : String(err)), true);
    return;
  } finally {
    void showStorageUsage();
  }
  if (parsed.data.theme) {
    themeSelect.value = parsed.data.theme;
    applyTheme(parsed.data.theme);
  }
  if (parsed.data.maxHistory !== undefined) maxHistoryInput.value = String(parsed.data.maxHistory);
  if (parsed.data.requestTimeout !== undefined) timeoutInput.value = String(parsed.data.requestTimeout);
  showStatus(describeImport(parsed.data, parsed.ignoredKeys, parsed.dropped));
});

init().catch((err) => console.error('Options init failed:', err));
