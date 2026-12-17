import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { HISTORY_BYTE_BUDGET, jsonBytes } from '../utils/storage-budget';

// The background keeps history inside its byte budget, and the workspace never lets a refused save pass silently.

vi.mock('@/utils/idb', () => ({ idbGet: vi.fn(async () => undefined), idbPut: vi.fn(async () => undefined), idbDelete: vi.fn(async () => undefined) }));
vi.mock('../entrypoints/app/network', () => ({ startNetworkObserver: vi.fn(async () => false) }));

const big = (i: number) => ({ id: `h${i}`, timestamp: i, request: { url: `https://example.test/${i}` }, response: { status: 200, body: 'x'.repeat(64 * 1024) } });

async function storedHistory(): Promise<Array<{ id: string }>> {
  return ((await fakeBrowser.storage.local.get('history')) as { history?: Array<{ id: string }> }).history ?? [];
}

beforeEach(() => {
  fakeBrowser.reset();
  vi.resetModules();
});
afterEach(() => vi.restoreAllMocks());

describe('background history budget', () => {
  async function loadBackground() {
    const background = await import('../entrypoints/background');
    background.default.main();
  }
  async function send(message: unknown) {
    const [result] = await fakeBrowser.runtime.onMessage.trigger(message, {} as never, () => {});
    return result;
  }

  // 120 x 64 KB = 7.7 MB offered, nearly twice the budget. (The real-Chrome run, tests/e2e/storage-budget.e2e.mjs,
  // sends 300.) The fake browser has no getBytesInUse, so each send measures the store as JSON: give it time on CI.
  it('120 sends with 64 KB bodies stay inside the history budget (before 0.8.1 history grew until the 10 MB quota)', async () => {
    await loadBackground();
    await fakeBrowser.storage.local.set({ maxHistory: 1000 });
    for (let i = 0; i < 120; i++) await send({ action: 'addHistory', entry: big(i) });
    const history = await storedHistory();
    expect(jsonBytes(history)).toBeLessThanOrEqual(HISTORY_BYTE_BUDGET);
    expect(history[0]!.id).toBe('h119'); // newest first
    expect(history.length).toBeGreaterThan(50);
  }, 30_000);

  it('a quota refusal retries with half the budget, so the send is still recorded', async () => {
    await loadBackground();
    for (let i = 0; i < 80; i++) await send({ action: 'addHistory', entry: big(i) });
    const realSet = fakeBrowser.storage.local.set.bind(fakeBrowser.storage.local);
    const set = vi.spyOn(fakeBrowser.storage.local, 'set').mockImplementationOnce(async () => {
      throw new Error('Resource::kQuotaBytes quota exceeded');
    }).mockImplementation(realSet);
    await send({ action: 'addHistory', entry: big(999) });
    expect(set).toHaveBeenCalledTimes(2);
    const history = await storedHistory();
    expect(history[0]!.id).toBe('h999');
    expect(jsonBytes(history)).toBeLessThanOrEqual(HISTORY_BYTE_BUDGET / 2);
  });

  it('makeRoom keeps only the newest history, within a quarter of the budget', async () => {
    await loadBackground();
    for (let i = 0; i < 80; i++) await send({ action: 'addHistory', entry: big(i) });
    await send({ action: 'makeRoom' });
    const history = await storedHistory();
    expect(jsonBytes(history)).toBeLessThanOrEqual(HISTORY_BYTE_BUDGET / 4);
    expect(history[0]!.id).toBe('h79');
  });

  it('history gives way when other data is large: it keeps 1 MB of headroom free (review r1 P2)', async () => {
    await fakeBrowser.storage.local.set({ collections: [{ id: 'c', blob: 'y'.repeat(7 * 1024 * 1024) }] });
    await loadBackground();
    for (let i = 0; i < 80; i++) await send({ action: 'addHistory', entry: big(i) });
    const history = await storedHistory();
    expect(jsonBytes(history)).toBeLessThanOrEqual(10 * 1024 * 1024 - 7 * 1024 * 1024 - 1024 * 1024);
    expect(history[0]!.id).toBe('h79');
  });

  it('addHistory answers false when the send is too large to keep, so the app can say so (review r1 P2)', async () => {
    await loadBackground();
    expect(await send({ action: 'addHistory', entry: big(1) })).toBe(true);
    const huge = { ...big(2), request: { url: 'https://example.test/', body: 'z'.repeat(600 * 1024) } };
    expect(await send({ action: 'addHistory', entry: huge })).toBe(false);
    expect((await storedHistory()).map((h) => h.id)).toEqual(['h1']);
  });

  it('an update trims history stored by an older version that had no budget', async () => {
    const old = Array.from({ length: 150 }, (_, i) => big(149 - i)); // ~9.8 MB, as 0.8.0 could leave it
    await fakeBrowser.storage.local.set({ history: old, maxHistory: 1000 });
    await loadBackground();
    await fakeBrowser.runtime.onInstalled.trigger({ reason: 'update', previousVersion: '0.8.0' } as never);
    await new Promise((r) => setTimeout(r, 0));
    const history = await storedHistory();
    expect(jsonBytes(history)).toBeLessThanOrEqual(HISTORY_BYTE_BUDGET);
    expect(history[0]!.id).toBe('h149');
  });
});

describe('workspace saves that fail are shown, not swallowed', () => {
  it('a refused collection save raises saveError; the next successful save clears it', async () => {
    const store = await import('../entrypoints/app/store');
    const lib = await import('../entrypoints/app/library');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const realSet = fakeBrowser.storage.local.set.bind(fakeBrowser.storage.local);
    vi.spyOn(fakeBrowser.storage.local, 'set').mockImplementationOnce(async () => {
      throw new Error('Resource::kQuotaBytes quota exceeded');
    }).mockImplementation(realSet);

    lib.commitCollections([{ id: 'c1', name: 'Mine', requests: [], folders: [] } as never]);
    await vi.waitFor(() => expect(store.getState().saveError).toEqual({ quota: true }));

    expect(await store.persistAll()).toBe(true);
    expect(store.getState().saveError).toBeNull();
    const { collections } = (await fakeBrowser.storage.local.get('collections')) as { collections: Array<{ id: string }> };
    expect(collections.map((c) => c.id)).toEqual(['c1']);
  });

  it('an unrelated successful save does not clear the banner while the refused key is unsaved (review r1 P1)', async () => {
    const store = await import('../entrypoints/app/store');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(fakeBrowser.storage.local, 'set').mockRejectedValueOnce(new Error('QUOTA_BYTES quota exceeded'));
    expect(await store.persist({ collections: [{ id: 'c1' }] })).toBe(false);
    expect(store.getState().saveError).toEqual({ quota: true });

    expect(await store.persist({ layout: { sidebarOpen: false } })).toBe(true);
    expect(store.getState().saveError).toEqual({ quota: true }); // collections are still not saved

    expect(await store.persist({ collections: [{ id: 'c1' }] })).toBe(true);
    expect(store.getState().saveError).toBeNull();
  });

  it('a write that started before the refusal does not clear it, even for the same key', async () => {
    const store = await import('../entrypoints/app/store');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let releaseFirst!: () => void;
    const realSet = fakeBrowser.storage.local.set.bind(fakeBrowser.storage.local);
    vi.spyOn(fakeBrowser.storage.local, 'set')
      .mockImplementationOnce((items) => new Promise<void>((r) => { releaseFirst = () => void realSet(items).then(r); }))
      .mockImplementationOnce(async () => { throw new Error('QUOTA_BYTES quota exceeded'); })
      .mockImplementation(realSet);
    const earlier = store.persist({ collections: [{ id: 'old' }] }); // starts first, finishes last
    expect(await store.persist({ collections: [{ id: 'new' }] })).toBe(false);
    releaseFirst();
    expect(await earlier).toBe(true);
    expect(store.getState().saveError).toEqual({ quota: true });
  });

  it('a non-quota failure is reported as such', async () => {
    const store = await import('../entrypoints/app/store');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(fakeBrowser.storage.local, 'set').mockRejectedValueOnce(new Error('IO error'));
    expect(await store.persist({ layout: {} })).toBe(false);
    expect(store.getState().saveError).toEqual({ quota: false });
  });
});
