// xterm.js 5 (the one inside ttyd 1.7.7) can break its own alternate screen, the one tmux draws
// on. That screen has no scrollback, so its list of lines must hold exactly one line per row.
// While the screen is not in use its list is empty, and Buffer.resize() then lets the list's
// limit grow but never shrink. ttyd shrinks the terminal on every connect (it opens with 13 px
// text and gets our font size a moment later), so tmux's screen starts with room for a few lines
// too many. They fill up as history nobody asked for (ybase > 0), and when the terminal grows
// next, `ybase + rows` runs past the end of the list. A scroll takes a line out and puts a new
// one in at the bottom; past the end, that leaves the last line in the list twice. A program that
// clears its screen makes tmux scroll the whole of it (CSI 94 S), and then every row is the same
// line: whatever is written last, an agent's status line for instance, shows on all of them.
//
// This keeps the limit right after every resize, and repairs a list that is already off.

const own = (buffer) => buffer && buffer._hasScrollback === false && buffer.lines;

/** Whether the alternate screen's list agrees with the number of rows. */
export function altIsSound(buffer, rows) {
  const { lines } = buffer;
  return lines.maxLength === rows && (lines.length === 0 || (lines.length === rows && buffer.ybase === 0 && buffer.ydisp === 0));
}

/** Makes the list hold `rows` lines again, the newest ones. True when something was off. */
export function repairAlt(buffer, rows, cols) {
  if (!own(buffer) || altIsSound(buffer, rows)) return false;
  const { lines } = buffer;
  if (lines.length > 0) {
    const extra = Math.min(lines.length, Math.max(buffer.ybase, lines.length - rows));
    if (extra > 0) lines.trimStart(extra);
    buffer.ybase = buffer.ydisp = 0;
    while (lines.length > rows) lines.pop();
  }
  lines.maxLength = rows;
  while (lines.length > 0 && lines.length < rows) lines.push(buffer.getBlankLine(undefined));
  for (let y = 0; y < lines.length; y++) if (lines.get(y).length !== cols) lines.get(y).resize(cols, buffer.getNullCell());
  return true;
}

/**
 * Guards the alternate screen of `term`; returns check(), which repairs it now and says whether
 * it had to. Uses xterm's internals: when they look different it does nothing.
 */
export function guardAltBuffer(term) {
  const buffers = term?._core?.buffers;
  if (!own(buffers?.alt) || typeof buffers.alt.resize !== 'function') return () => false;
  const check = () => repairAlt(term._core.buffers.alt, term.rows, term.cols);
  // On the class: a reconnect resets the terminal and makes new buffers.
  const proto = Object.getPrototypeOf(buffers.alt);
  if (!proto.gdGuarded) {
    const resize = proto.resize;
    proto.resize = function (cols, rows) {
      // Before, so that a list that is off does not wrap; after, for the limit xterm leaves.
      if (own(this)) repairAlt(this, this._rows, this._cols);
      resize.call(this, cols, rows);
      if (own(this)) repairAlt(this, rows, cols);
    };
    proto.gdGuarded = true;
  }
  if (check()) term.refresh?.(0, term.rows - 1);
  return check;
}
