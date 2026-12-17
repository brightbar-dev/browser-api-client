/**
 * Keeping storage.local from filling up.
 *
 * Chrome gives storage.local 10 MB without the `unlimitedStorage` permission, which this extension does
 * not ask for. History, collections, environments and the open tabs all live there. History is the only
 * part that grows on its own (every send adds an entry with up to 64 KB of body), so it gets a byte budget:
 * once full, its oldest entries go first. Measured before this existed (tests/e2e/storage-budget.e2e.mjs,
 * Chrome for Testing 1248): 159 entries of 64 KB filled the quota, and from then on every collection save
 * was refused with "Resource::kQuotaBytes quota exceeded".
 */

/** storage.local's quota in Chrome without `unlimitedStorage` (chrome.storage.local.QUOTA_BYTES). */
export const STORAGE_LOCAL_QUOTA = 10 * 1024 * 1024;

/** The most history may take, leaving the rest of the quota for what the user saved. */
export const HISTORY_BYTE_BUDGET = 4 * 1024 * 1024;

const encoder = new TextEncoder();

/** Bytes a value takes in storage: its JSON in UTF-8, which is what the quota counts. */
export function jsonBytes(value: unknown): number {
  const json = JSON.stringify(value);
  return json === undefined ? 0 : encoder.encode(json).length;
}

/**
 * History as it will be stored, newest first: at most `maxEntries` entries, and no more than
 * `budget` bytes in all. Older entries are dropped first. An entry that alone exceeds the budget
 * is dropped too, so one giant request can never push everything else out.
 */
export function fitHistory<T>(entries: readonly T[], maxEntries: number, budget = HISTORY_BYTE_BUDGET): T[] {
  const out: T[] = [];
  let bytes = 2; // the array's brackets
  for (const entry of entries) {
    if (out.length >= maxEntries) break;
    const size = jsonBytes(entry) + (out.length ? 1 : 0); // a comma between entries
    if (bytes + size > budget) {
      if (out.length === 0) continue; // the newest alone is too big: skip it, keep the rest
      break;
    }
    out.push(entry);
    bytes += size;
  }
  return out;
}

/** True when a storage write failed because the quota is full. */
export function isQuotaError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err ?? '');
  return /quota/i.test(message);
}

/** "2.4 MB" style size for the storage meter. */
export function formatMegabytes(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
}
