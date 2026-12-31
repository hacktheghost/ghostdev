// The size of a terminal: when it is fitted to its frame, and that tmux agrees with it.
//
// Every fit that changes the size travels to tmux and on to the agent, which repaints itself.
// Dragging a divider or a window edge gives dozens per second, so fits are limited to one per
// EVERY ms, the last one always done. A terminal that is out of sight, or in a frame without a
// usable size, is not fitted at all: it catches up when it is shown.
export const EVERY = 100;
export const SETTLE = 250;
const SMALLEST = 40; // px; a frame below this is being laid out, not looked at

/** Whether a frame of this many pixels can be fitted. */
export const usable = (width, height) => width >= SMALLEST && height >= SMALLEST;

/**
 * fit():     fit the terminal to its frame now.
 * ready():   in sight, with a usable size.
 * settled(): the size has not changed for SETTLE ms, or the terminal has just been shown.
 */
export function createFitter({ fit, ready, settled, now = () => performance.now(), later = setTimeout, cancel = clearTimeout }) {
  let last = -Infinity, timer = null, quiet = null, owed = false, stopped = false;

  function run() {
    timer = null;
    if (stopped) return;
    if (!ready()) { owed = true; return; }
    owed = false;
    last = now();
    fit();
    settle();
  }
  function settle() {
    if (quiet !== null) cancel(quiet);
    quiet = later(() => {
      quiet = null;
      if (!stopped && !owed && ready()) settled();
    }, SETTLE);
  }
  return {
    /** The frame changed its size. */
    request() {
      if (stopped || timer !== null) return;
      if (!ready()) { owed = true; return; }
      const wait = last + EVERY - now();
      if (wait <= 0) run();
      else timer = later(run, wait);
    },
    /** The terminal came into sight. Fitted at once, so that it is never painted at an old size. */
    shown() {
      if (stopped) return;
      if (timer !== null) { cancel(timer); timer = null; }
      run();
      // Its frame may be moved into place right after this: that fit must not wait either.
      last = -Infinity;
    },
    stop() {
      stopped = true;
      if (timer !== null) cancel(timer);
      if (quiet !== null) cancel(quiet);
    },
  };
}

/** Whether one of tmux's clients ([{ cols, rows }]) has this terminal's size. */
export const agrees = (clients, { cols, rows }) => !Array.isArray(clients) || !clients.length || clients.some((c) => c.cols === cols && c.rows === rows);

/** ttyd's message for "the terminal has this size". */
export const resizeMessage = ({ cols, rows }) => new TextEncoder().encode('1' + JSON.stringify({ columns: cols, rows }));
