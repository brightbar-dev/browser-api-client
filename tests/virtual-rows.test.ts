import { describe, expect, it } from 'vitest';
import { prettyJson } from '../utils/request';
import { findMatches } from '../utils/response';
import { lineOfOffset, lineStarts, marksOnLine, MAX_SPACER_PX, OVERSCAN, ROW_HEIGHT, rowsFit, rowWindow, scrollForRow } from '../utils/virtual-rows';

describe('rowsFit', () => {
  it('accepts lines up to the limit and rejects a longer line wherever it sits', () => {
    expect(rowsFit('')).toBe(true);
    expect(rowsFit('a\nbb\n')).toBe(true);
    expect(rowsFit('x'.repeat(10) + '\n' + 'y'.repeat(10), 10)).toBe(true);
    expect(rowsFit('x'.repeat(11), 10)).toBe(false);
    expect(rowsFit('a\n' + 'y'.repeat(11) + '\nb', 10)).toBe(false);
    expect(rowsFit('a\nb\n' + 'z'.repeat(11), 10)).toBe(false);
  });
});

/** A deterministic ~2.7 MB JSON array, the size of the large-body probe in docs/competitive/competitive-2026-12/api.md. */
function largeBody(): string {
  const items: unknown[] = [];
  let bytes = 2;
  while (bytes < 2_700_000) {
    const i = items.length;
    const item = { id: i, name: `item-${i}`, active: i % 3 === 0, score: i * 1.25, tags: ['alpha', 'beta', `t${i % 17}`], meta: { created: '2026-12-05T00:00:00Z', owner: { id: i % 100, email: `user${i % 100}@example.test` } }, note: null };
    items.push(item);
    bytes += JSON.stringify(item).length + 1;
  }
  return JSON.stringify(items);
}

describe('rowWindow', () => {
  it('renders only the rows near a short list top, and the whole spacer is the list height', () => {
    const w = rowWindow(10_000, 0, 600);
    expect(w.spacer).toBe(10_000 * ROW_HEIGHT);
    expect(w.k).toBe(1);
    expect(w.from).toBe(0);
    expect(w.to).toBe(Math.ceil(600 / ROW_HEIGHT) + 1 + OVERSCAN);
  });

  it('keeps the viewport rows inside the window at every scroll position', () => {
    for (const scroll of [0, 1234, 50_000, 99_999 * ROW_HEIGHT]) {
      const w = rowWindow(100_000, scroll, 600);
      const firstVisible = Math.floor(scroll / ROW_HEIGHT);
      const lastVisible = Math.min(99_999, firstVisible + Math.ceil(600 / ROW_HEIGHT));
      expect(w.from).toBeLessThanOrEqual(firstVisible);
      expect(w.to).toBeGreaterThan(lastVisible);
      expect(w.to - w.from).toBeLessThanOrEqual(Math.ceil(600 / ROW_HEIGHT) + 2 + 2 * OVERSCAN);
    }
  });

  it('reaches the last row at the bottom of the scroll range', () => {
    const count = 50_000;
    const w = rowWindow(count, count * ROW_HEIGHT, 600);
    expect(w.to).toBe(count);
  });

  it('compresses a list taller than the spacer cap onto the whole scroll range', () => {
    const count = 2_000_000; // 40 M px uncompressed, past the cap
    const viewport = 600;
    const top = rowWindow(count, 0, viewport);
    const bottom = rowWindow(count, MAX_SPACER_PX, viewport);
    const middle = rowWindow(count, MAX_SPACER_PX / 2, viewport);
    expect(top.spacer).toBe(MAX_SPACER_PX);
    expect(top.k).toBeLessThan(1);
    expect(top.from).toBe(0);
    expect(bottom.to).toBe(count);
    expect(middle.exact).toBeGreaterThan(top.exact);
    expect(bottom.exact).toBeGreaterThan(middle.exact);
  });

  it('is stable for an empty or tiny list', () => {
    expect(rowWindow(0, 0, 600)).toMatchObject({ spacer: 0, from: 0, to: 0 });
    expect(rowWindow(1, 0, 600).to).toBe(1);
  });
});

describe('scrollForRow', () => {
  it('scrolls a row into the middle of the viewport, including in a compressed list', () => {
    const viewport = 600;
    for (const count of [5_000, 2_000_000]) {
      for (const row of [0, Math.floor(count / 3), count - 1]) {
        const scroll = scrollForRow(count, row, viewport);
        const w = rowWindow(count, scroll, viewport);
        expect(row).toBeGreaterThanOrEqual(w.from);
        expect(row).toBeLessThan(w.to);
        // The row sits about half a viewport down, unless the scroll range clamps it at an end.
        const offsetPx = (row - w.exact) * ROW_HEIGHT;
        if (row > 0 && row < count - 1) expect(Math.abs(offsetPx - viewport / 2)).toBeLessThanOrEqual(ROW_HEIGHT);
      }
    }
  });
});

describe('lineStarts and lineOfOffset', () => {
  it('maps every character offset to the line that holds it', () => {
    const text = 'ab\ncd\n\nef';
    const lines = text.split('\n');
    const starts = lineStarts(lines);
    expect(starts).toEqual([0, 3, 6, 7]);
    expect([0, 1, 2].map((o) => lineOfOffset(starts, o))).toEqual([0, 0, 0]);
    expect([3, 4, 5].map((o) => lineOfOffset(starts, o))).toEqual([1, 1, 1]);
    expect(lineOfOffset(starts, 6)).toBe(2);
    expect(lineOfOffset(starts, 7)).toBe(3);
    expect(lineOfOffset(starts, text.length - 1)).toBe(3);
  });
});

describe('marksOnLine', () => {
  it('returns each match on its line, relative to the line, with its index', () => {
    const text = 'xaa\nbab\n';
    const matches = findMatches(text, 'a');
    const starts = lineStarts(text.split('\n'));
    expect(marksOnLine(matches, starts[0]!, 3)).toEqual([
      [1, 2, 0],
      [2, 3, 1],
    ]);
    expect(marksOnLine(matches, starts[1]!, 3)).toEqual([[1, 2, 2]]);
    expect(marksOnLine(matches, starts[2]!, 0)).toEqual([]);
  });

  it('clips marks to the characters that are drawn', () => {
    const matches: Array<[number, number]> = [[1, 3]];
    expect(marksOnLine(matches, 0, 2)).toEqual([[1, 2, 0]]);
    expect(marksOnLine(matches, 0, 1)).toEqual([]);
  });

  it('accounts for every match of a large body, once, across all lines', () => {
    const text = prettyJson(largeBody());
    const matches = findMatches(text, 'user4', false, 1_000_000);
    expect(matches.length).toBeGreaterThan(100);
    const lines = text.split('\n');
    const starts = lineStarts(lines);
    let marked = 0;
    for (let i = 0; i < lines.length; i++) marked += marksOnLine(matches, starts[i]!, lines[i]!.length).length;
    expect(marked).toBe(matches.length);
  });
});

describe('large pretty JSON budget (2.7 MB body)', () => {
  // Measured in Node on the development Mac: 24-27 ms per run for the pretty-print, the line split,
  // the line starts and the first window together (266,287 lines). The budget leaves about 20x headroom
  // for a slower CI runner. The browser figure (Send to painted rows) is measured by
  // scripts/measure-large-body.mjs, because this suite has no DOM.
  const BUDGET_MS = 500;

  it('prepares the view model within budget and renders a bounded window', () => {
    const body = largeBody();
    expect(body.length).toBeGreaterThan(2_600_000);
    expect(body.length).toBeLessThan(2_800_000);

    const t0 = performance.now();
    const pretty = prettyJson(body);
    const lines = pretty.split('\n');
    const starts = lineStarts(lines);
    const w = rowWindow(lines.length, 0, 800);
    const elapsed = performance.now() - t0;

    expect(lines.length).toBeGreaterThan(100_000);
    expect(starts.length).toBe(lines.length);
    expect(w.to - w.from).toBeLessThanOrEqual(Math.ceil(800 / ROW_HEIGHT) + 1 + 2 * OVERSCAN);
    expect(elapsed).toBeLessThan(BUDGET_MS);
  });
});
