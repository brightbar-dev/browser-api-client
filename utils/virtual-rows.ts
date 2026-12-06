/**
 * Fixed-height row windowing for long text, such as a large pretty-printed JSON body.
 *
 * Only the rows near the viewport are rendered. The scroll container holds a spacer as tall as the
 * whole list, so the scrollbar still spans every row. When the list is taller than MAX_SPACER_PX, the
 * scroll position is compressed onto the rows (k < 1). The geometry follows JSON Viewer Pro's virtual
 * layout (lib/view.ts: rowWindow / geometry), reduced to one row height and a plain scrollTop.
 *
 * Pure functions only: the component in entrypoints/app/components/ResponsePane.tsx does the DOM work.
 */

/** Row height in px. Must equal the `.bac-vrow` height in style.css. */
export const ROW_HEIGHT = 20;
/** Largest spacer we let the element grow to, comfortably below every engine's element-height limit. */
export const MAX_SPACER_PX = 8_000_000;
/** Rows rendered beyond each edge of the viewport. */
export const OVERSCAN = 15;
/**
 * Longest line a row may hold. A body with a longer line keeps the single-block view, so no text is
 * clipped (rows are one fixed-height line each; a clipped row would hide part of the body in Pretty).
 */
export const MAX_ROW_CHARS = 10_000;

/** True when every line of `text` fits in one row (no line longer than `maxChars`). */
export function rowsFit(text: string, maxChars = MAX_ROW_CHARS): boolean {
  let start = 0;
  while (start <= text.length) {
    let end = text.indexOf('\n', start);
    if (end < 0) end = text.length;
    if (end - start > maxChars) return false;
    start = end + 1;
  }
  return true;
}

export interface RowWindow {
  /** Spacer height in px: the scrollable height of the list. */
  spacer: number;
  /** Rows per scroll px is 1 / (k * rowHeight); k is 1 unless the list is capped. */
  k: number;
  /** Fractional row at the top of the viewport. */
  exact: number;
  /** First row to render. */
  from: number;
  /** End of the rendered range (exclusive). */
  to: number;
}

function geometry(count: number, viewport: number, rowHeight: number) {
  const total = count * rowHeight;
  const spacer = Math.min(total, MAX_SPACER_PX);
  const maxScroll = Math.max(0, spacer - viewport);
  const rowsBelowFold = Math.max(0, count - viewport / rowHeight);
  const k = total > MAX_SPACER_PX && rowsBelowFold > 0 ? maxScroll / (rowsBelowFold * rowHeight) : 1;
  return { spacer, maxScroll, k };
}

/** The rows to render for a viewport `viewport` px tall, scrolled to `scrollTop` px. */
export function rowWindow(count: number, scrollTop: number, viewport: number, rowHeight = ROW_HEIGHT): RowWindow {
  const { spacer, maxScroll, k } = geometry(count, viewport, rowHeight);
  const scroll = Math.min(maxScroll, Math.max(0, scrollTop));
  const exact = Math.min(count, scroll / (k * rowHeight));
  const first = Math.floor(exact);
  const from = Math.max(0, first - OVERSCAN);
  const to = Math.min(count, first + Math.ceil(viewport / rowHeight) + 1 + OVERSCAN);
  return { spacer, k, exact, from, to };
}

/** The scrollTop that puts `row` in the middle of the viewport. */
export function scrollForRow(count: number, row: number, viewport: number, rowHeight = ROW_HEIGHT): number {
  const { maxScroll, k } = geometry(count, viewport, rowHeight);
  const exact = row - viewport / (2 * rowHeight);
  return Math.min(maxScroll, Math.max(0, exact * k * rowHeight));
}

/** Offsets in the joined text where each line starts, for mapping a match offset to its line. */
export function lineStarts(lines: readonly string[]): number[] {
  const starts = new Array<number>(lines.length);
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    starts[i] = offset;
    offset += lines[i]!.length + 1;
  }
  return starts;
}

/** The index of the line that holds `offset` (the last line starting at or before it). */
export function lineOfOffset(starts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid]! <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * The parts of `matches` (sorted, non-overlapping [start, end) offsets) that fall on one line, as
 * [start, end, matchIndex] relative to that line and clipped to its first `drawn` characters.
 * Empty when nothing on the line matches.
 */
export function marksOnLine(matches: ReadonlyArray<readonly [number, number]>, lineStart: number, drawn: number): Array<[number, number, number]> {
  const lineEnd = lineStart + drawn;
  // First match that ends after the line starts: matches are sorted and do not overlap.
  let lo = 0;
  let hi = matches.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (matches[mid]![1] <= lineStart) lo = mid + 1;
    else hi = mid;
  }
  const out: Array<[number, number, number]> = [];
  for (let j = lo; j < matches.length && matches[j]![0] < lineEnd; j++) {
    const [s, e] = matches[j]!;
    out.push([Math.max(s, lineStart) - lineStart, Math.min(e, lineEnd) - lineStart, j]);
  }
  return out;
}
