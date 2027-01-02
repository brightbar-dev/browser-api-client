import { describe, expect, it } from 'vitest';
import { fitHistory, formatMegabytes, HISTORY_BYTE_BUDGET, HISTORY_ENTRY_LIMIT, historyBudget, isQuotaError, jsonBytes, STORAGE_HEADROOM, STORAGE_LOCAL_QUOTA, storageQuotaFor } from '../utils/storage-budget';
import { formatMessage, type MessageEntry } from '../utils/i18n';
import english from '../public/_locales/en/messages.json';

const entry = (i: number, bodyBytes: number) => ({ id: `h${i}`, timestamp: i, response: { body: 'x'.repeat(bodyBytes) } });

// The storage meter, per browser (report 20261217-055344: Firefox showed Chrome's "of 10 MB").
describe('storage meter quota, per browser', () => {
  it('Chrome (and other Chromium browsers) shows the 10 MB quota, as before', () => {
    expect(storageQuotaFor(false)).toBe(STORAGE_LOCAL_QUOTA);
    expect(storageQuotaFor(false)).toBe(10 * 1024 * 1024);
  });

  it('Firefox sets no quota, so the meter shows usage and no limit', () => {
    expect(storageQuotaFor(true)).toBeNull();
  });

  it('Chrome keeps its message: it still names the quota', () => {
    const msg = (english as Record<string, MessageEntry>).optionsStorageUsage!;
    expect(msg.message).toContain('of $QUOTA$');
    expect(formatMessage(msg.message, ['2.1 MB', '10 MB', '0.4 MB', '4.0 MB'], msg.placeholders)).toBe(
      'Using 2.1 MB of 10 MB (history: 0.4 MB). History never takes more than 4.0 MB; its oldest entries make way for new ones.',
    );
  });

  it('Firefox renders usage with no quota in the text', () => {
    const msg = (english as Record<string, MessageEntry>).optionsStorageUsageNoQuota!;
    expect(msg.message).not.toMatch(/QUOTA/i);
    expect(formatMessage(msg.message, ['2.1 MB', '0.4 MB', '4.0 MB'], msg.placeholders)).toBe(
      'Using 2.1 MB (history: 0.4 MB). History never takes more than 4.0 MB; its oldest entries make way for new ones.',
    );
  });
});

describe('jsonBytes', () => {
  it('counts UTF-8 bytes of the JSON, as the storage quota does', () => {
    expect(jsonBytes('abc')).toBe(5); // "abc"
    expect(jsonBytes('é')).toBe(4); // two bytes plus the quotes
    expect(jsonBytes({ a: 1 })).toBe(7);
    expect(jsonBytes(undefined)).toBe(0);
  });
});

describe('fitHistory', () => {
  it('keeps the newest entries up to the entry limit', () => {
    const all = Array.from({ length: 10 }, (_, i) => entry(i, 10));
    expect(fitHistory(all, 3).map((e) => e.id)).toEqual(['h0', 'h1', 'h2']);
  });

  it('stops at the byte budget, dropping the oldest first', () => {
    const all = Array.from({ length: 1000 }, (_, i) => entry(i, 64 * 1024));
    const kept = fitHistory(all, 1000);
    expect(jsonBytes(kept)).toBeLessThanOrEqual(HISTORY_BYTE_BUDGET);
    expect(kept[0]!.id).toBe('h0');
    expect(kept.length).toBeGreaterThan(55);
    expect(kept.length).toBeLessThan(65);
    // contiguous from the newest: nothing in the middle was skipped
    expect(kept.map((e) => e.id)).toEqual(all.slice(0, kept.length).map((e) => e.id));
  });

  it('measures exactly: the stored array is never over the budget, and one more entry would be', () => {
    const all = Array.from({ length: 50 }, (_, i) => entry(i, 1000 + i));
    const budget = 20_000;
    const kept = fitHistory(all, 50, budget);
    expect(jsonBytes(kept)).toBeLessThanOrEqual(budget);
    expect(jsonBytes(all.slice(0, kept.length + 1))).toBeGreaterThan(budget);
  });

  it('skips a newest entry that alone exceeds the budget, keeping the rest', () => {
    const all = [entry(0, 5000), entry(1, 10), entry(2, 10)];
    expect(fitHistory(all, 10, 1000).map((e) => e.id)).toEqual(['h1', 'h2']);
  });

  it('an oversized entry in the middle is skipped alone: newer and older entries are kept (review r1 P1)', () => {
    const all = [entry(0, 10), entry(1, HISTORY_ENTRY_LIMIT), ...Array.from({ length: 5 }, (_, i) => entry(i + 2, 10))];
    expect(fitHistory(all, 100).map((e) => e.id)).toEqual(['h0', 'h2', 'h3', 'h4', 'h5', 'h6']);
  });

  it('an entry just under the budget cannot push everything else out: the per-entry limit applies', () => {
    const all = [entry(0, 3.9 * 1024 * 1024), ...Array.from({ length: 5 }, (_, i) => entry(i + 1, 10))];
    expect(fitHistory(all, 100).map((e) => e.id)).toEqual(['h1', 'h2', 'h3', 'h4', 'h5']);
  });

  it('leaves room for everything else: the budget is well under the quota', () => {
    expect(HISTORY_BYTE_BUDGET).toBeLessThanOrEqual(STORAGE_LOCAL_QUOTA / 2);
  });
});

describe('isQuotaError', () => {
  it('recognises Chrome and Firefox quota errors', () => {
    expect(isQuotaError(new Error('Resource::kQuotaBytes quota exceeded'))).toBe(true);
    expect(isQuotaError(new Error('QuotaExceededError: storage full'))).toBe(true);
    expect(isQuotaError('QUOTA_BYTES quota exceeded')).toBe(true);
    expect(isQuotaError(new Error('Extension context invalidated.'))).toBe(false);
    expect(isQuotaError(undefined)).toBe(false);
  });
});

describe('formatMegabytes', () => {
  it('formats sizes for the storage meter', () => {
    expect(formatMegabytes(10 * 1024 * 1024)).toBe('10 MB');
    expect(formatMegabytes(4 * 1024 * 1024)).toBe('4.0 MB');
    expect(formatMegabytes(256 * 1024)).toBe('0.3 MB');
  });
});

describe('historyBudget', () => {
  it('is the full budget while other data is small', () => {
    expect(historyBudget(100_000)).toBe(HISTORY_BYTE_BUDGET);
  });
  it('shrinks so other data keeps its headroom, and never goes negative', () => {
    const other = 7 * 1024 * 1024;
    expect(historyBudget(other)).toBe(STORAGE_LOCAL_QUOTA - other - STORAGE_HEADROOM);
    expect(historyBudget(STORAGE_LOCAL_QUOTA)).toBe(0);
  });
});
