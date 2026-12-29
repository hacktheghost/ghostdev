// A finger drag over a terminal, as numbers: how many lines the content moves while the finger
// is down (pixels / cell height, the remainder carried, so a slow drag follows the finger), and
// the glide after it is lifted (the speed of the last moments, decaying). No DOM in here: the
// terminal side (patches.js) feeds touches in and gets whole lines out.

/** Pixels a finger may wander before the touch counts as a scroll and not a tap. */
export const SLOP = 8;
/** Time constant of the glide, in ms: the distance covered after release is speed * GLIDE_MS. */
export const GLIDE_MS = 380;
/** Below this speed (px/ms) a release is a stop, and a glide ends. */
export const MIN_SPEED = 0.05;
/** A flick is never taken to be faster than this (px/ms). */
export const MAX_SPEED = 9;
/** The speed at release is read from the touches of this many ms. */
const SAMPLE_MS = 100;
/** A finger that rested this long before lifting was placing the text, not flicking it. */
const REST_MS = 70;

/**
 * Wheel reports for programs that own the mouse (tmux, vim): they scroll a number of lines per
 * report that the page cannot ask for. tmux's copy mode takes 5, most full-screen programs 3.
 * Three keeps the first at least as fast as the finger and the second exact.
 */
export const WHEEL_LINES = 3;

/**
 * Whole units out of a stream of fractions: `take(1.4)` → 1, then `take(1.4)` → 1, then 2.
 * `per` is how many of the input make one unit.
 */
export function carry(per = 1) {
  let rest = 0;
  return {
    take(amount) {
      rest += amount / per;
      const whole = Math.trunc(rest);
      rest -= whole;
      return whole;
    },
    reset() { rest = 0; },
  };
}

/**
 * opts: cell() → height of one line in px; scroll(lines) with whole lines, positive when the
 * finger went down (older output comes into view); schedule(fn) → handle and cancel(handle),
 * the frame clock (requestAnimationFrame); now() in ms.
 * Returns { start(y), move(y) → true once it is a scroll, end(), stop(), gliding() }.
 */
export function createKinetic({ cell, scroll, schedule, cancel, now }) {
  const lines = carry();
  let startY = null, lastY = 0, scrolling = false;
  let samples = [];
  let speed = 0, frame = null, lastFrame = 0, kept = 0;

  const emit = (px) => {
    const height = cell();
    if (!(height > 0)) return;
    const n = lines.take(px / height);
    if (n) scroll(n);
  };

  function halt() {
    if (frame !== null) cancel(frame);
    frame = null;
    speed = 0;
  }

  function step() {
    const t = now();
    const dt = Math.min(64, Math.max(0, t - lastFrame));
    lastFrame = t;
    // The distance of a speed that decays exponentially over dt.
    const decay = Math.exp(-dt / GLIDE_MS);
    emit(speed * GLIDE_MS * (1 - decay));
    speed *= decay;
    if (Math.abs(speed) < MIN_SPEED) { frame = null; speed = 0; return; }
    frame = schedule(step);
  }

  return {
    start(y) {
      // A finger put down on a gliding terminal stops it; what speed it had is added to a
      // flick in the same direction, so repeated flicks cover a long scrollback.
      kept = speed;
      halt();
      startY = lastY = y;
      scrolling = false;
      samples = [{ t: now(), y }];
    },
    move(y) {
      if (startY === null) return false;
      const t = now();
      if (!scrolling) {
        if (Math.abs(y - startY) < SLOP) return false;
        scrolling = true;
        lines.reset();
        // The slop itself is not scrolled: the content starts under the finger.
        lastY = startY + Math.sign(y - startY) * SLOP;
      }
      emit(y - lastY);
      lastY = y;
      samples.push({ t, y });
      while (samples.length > 2 && t - samples[0].t > SAMPLE_MS) samples.shift();
      return true;
    },
    end() {
      if (startY === null) return;
      startY = null;
      if (!scrolling) { kept = 0; return; }
      scrolling = false;
      const t = now();
      const first = samples[0], last = samples[samples.length - 1];
      let v = 0;
      if (samples.length > 1 && t - last.t < REST_MS && last.t > first.t) v = (last.y - first.y) / (last.t - first.t);
      if (v && Math.sign(kept) === Math.sign(v)) v += kept;
      kept = 0;
      v = Math.max(-MAX_SPEED, Math.min(MAX_SPEED, v));
      if (Math.abs(v) < MIN_SPEED * 4) return;
      speed = v;
      lastFrame = t;
      frame = schedule(step);
    },
    stop() { startY = null; scrolling = false; kept = 0; halt(); },
    gliding: () => frame !== null,
  };
}
