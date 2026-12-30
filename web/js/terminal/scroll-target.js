// Where the lines of a finger drag go in a terminal whose program owns the mouse. No DOM: the
// caller (patches.js) sends the reports.
//
// Plain wheel reports scroll as much as their receiver likes: tmux's copy mode five lines, most
// full-screen programs three. With ghostdev's own bindings (config/tmux.conf, "A finger on a
// phone"; the server says whether they are there: /stats touchScroll) a drag is exact instead:
// each line goes as one LINE report, and each third line also as a THIRD one. tmux acts on
// exactly one of the two: the page cannot know whether tmux itself or a program inside it is
// scrolled, tmux does.

/** Wheel reports without the bindings: one for this many lines. */
export const WHEEL_LINES = 3;

// SGR buttons: 64 and 65 are the wheel up and down; +4 is Shift, +8 Alt, +16 Ctrl.
export const WHEEL_UP = 64, WHEEL_DOWN = 65;
export const LINE_UP = 64 + 12, LINE_DOWN = 65 + 12;
export const THIRD_UP = 64 + 24, THIRD_DOWN = 65 + 24;
export const TO_END = 65 + 28;
const MOST = 4000;

/**
 * fine() → the bindings are there; report(button, times) sends wheel reports.
 * Returns { scroll(lines): positive shows older output; toEnd(): back to the latest;
 * away(): whether there is anything to go back to; reset(): a new finger, no remainder }.
 */
export function createWheel({ fine, report }) {
  let rest = 0; // lines not yet made into a report of three
  let lines = 0; // sent up and not yet back down
  const thirds = (n) => {
    rest += n;
    const whole = Math.trunc(rest / WHEEL_LINES);
    rest -= whole * WHEEL_LINES;
    return whole;
  };
  return {
    scroll(n) {
      if (!n) return;
      const exact = fine();
      if (exact) {
        report(n > 0 ? LINE_UP : LINE_DOWN, Math.abs(n));
        lines = Math.max(0, lines + n);
      }
      const ticks = thirds(n);
      if (!ticks) return;
      report(ticks > 0 ? (exact ? THIRD_UP : WHEEL_UP) : (exact ? THIRD_DOWN : WHEEL_DOWN), Math.abs(ticks));
      if (!exact) lines = Math.max(0, lines + ticks * WHEEL_LINES);
    },
    toEnd() {
      if (!lines) return;
      // A few more than went up: without the bindings the first report only opens copy mode.
      const ticks = Math.min(Math.ceil(lines / WHEEL_LINES) + 3, MOST);
      if (fine()) report(TO_END, 1);
      report(fine() ? THIRD_DOWN : WHEEL_DOWN, ticks);
      lines = rest = 0;
    },
    away: () => lines > 0,
    reset() { rest = 0; },
  };
}
