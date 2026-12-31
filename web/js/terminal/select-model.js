// Selecting terminal text with a finger, as numbers. A position is a cell of the buffer
// counted from its first one (row * columns + column); a range is { from, to }, `to` excluded.
// No DOM: select.js draws and listens.

/** How long a finger rests before it selects instead of scrolling or tapping. */
export const HOLD_MS = 450;

// What ends a word: space, quotes, brackets, the lines TUIs draw. Paths, addresses and
// options stay whole.
const BREAK = /[\s"'`()[\]{}<>|,;\u2500-\u259f]/;
const TAIL = /[.:!?]/;

/**
 * The word at `column` of a row, as [from, to) columns. `cells`: the characters of each cell,
 * ' ' for a blank and '' for the second half of a wide one. Between words: the nearest one within
 * two cells (a finger is wide), else the cell itself.
 */
export function wordAt(cells, column) {
  const n = cells.length;
  let at = Math.max(0, Math.min(n - 1, column));
  const inWord = (i) => i >= 0 && i < n && !BREAK.test(cells[i] || cells[i - 1] || ' ');
  if (!inWord(at)) {
    const near = [-1, 1, -2, 2].find((d) => inWord(at + d));
    if (near === undefined) return [at, at + 1];
    at += near;
  }
  let from = at, to = at + 1;
  while (inWord(from - 1)) from--;
  while (inWord(to)) to++;
  // "file.js:" and "done." without what follows them, unless that is what was touched.
  while (to - 1 > at && TAIL.test(cells[to - 1])) to--;
  return [from, to];
}

/**
 * Whether a row goes on in the next one: a word runs to its last cell and from the first of the
 * next. tmux paints each row by itself, so xterm does not know, and at the 45 columns of a
 * phone that is most addresses and paths.
 */
export function goesOn(cells, next) {
  const last = cells[cells.length - 1] || cells[cells.length - 2];
  return !!last && !!next && !BREAK.test(last) && !BREAK.test(next[0] || ' ');
}

/** The text of rows of cells: blanks at the end of a line dropped, a broken word put together. */
export function textOf(rows) {
  let text = '';
  rows.forEach(({ cells, on }, i) => {
    const row = cells.join('');
    text += on ? row : row.trimEnd() + (i < rows.length - 1 ? '\n' : '');
  });
  return text;
}

/** The range from the word first touched to the cell under the finger. */
export const extend = (word, position) => ({ from: Math.min(word.from, position), to: Math.max(word.to, position + 1) });

/** One end moved to `position`; dragged past the other end the two change places. */
export function moveEnd(range, end, position) {
  const fixed = end === 'from' ? range.to - 1 : range.from;
  return { from: Math.min(fixed, position), to: Math.max(fixed, position) + 1, end: position < fixed ? 'from' : position > fixed ? 'to' : end };
}

/** Where the floating bar goes: over the selection, else under it, else at the top. */
export function placeBar({ top, bottom, left, right, width, height, viewWidth, viewHeight, gap = 10, handle = 30 }) {
  const x = Math.max(8, Math.min(viewWidth - width - 8, (left + right) / 2 - width / 2));
  if (top - gap - height >= 8) return { x, y: top - gap - height };
  if (bottom + handle + gap + height <= viewHeight - 8) return { x, y: bottom + handle + gap };
  return { x, y: 8 };
}
