// A finger on a terminal. A drag scrolls it by as many lines as the finger covers and a flick
// keeps it going; a finger that rests selects (select.js); a tap is xterm's (focus, a click for
// the program). xterm's own touch handling (one pixel per pixel, no glide, nothing at all while
// a program owns the mouse) is replaced. Where the lines go depends on who keeps the history:
//   - a program that owns the mouse (tmux with `mouse on`, vim): wheel reports at the touched
//     cell (scroll-target.js);
//   - a full-screen program without the mouse (less, man): arrow keys, as xterm does for a wheel;
//   - otherwise xterm's own scrollback.
import { t } from '../i18n/index.js';
import * as store from '../core/store.js';
import { createKinetic, SLOP } from './touch-scroll.js';
import { createWheel } from './scroll-target.js';
import { HOLD_MS } from './select-model.js';
import { createSelection } from './select.js';

export function attachTouch(term, win) {
  const el = term.element;
  const doc = el.ownerDocument;
  const view = win || doc.defaultView;
  // The page never pans or zooms here, so the browser need not wait to find out.
  el.style.touchAction = 'none';
  let at = { x: 0, y: 0 };
  const mouseOwned = () => !!term.modes && term.modes.mouseTrackingMode !== 'none';
  const ownHistory = () => !mouseOwned() && term.buffer?.active?.type !== 'alternate';

  // The rows and columns themselves: the terminal's element is a part of a row taller.
  const grid = () => (el.querySelector('.xterm-screen') || el).getBoundingClientRect();

  const wheel = createWheel({
    // Only tmux has the bindings, and only a server that saw them there says so.
    fine: () => store.data.stats?.touchScroll === true,
    report(button, times) {
      const rect = grid();
      const col = Math.max(1, Math.min(term.cols, Math.floor((at.x - rect.left) / (rect.width / term.cols)) + 1));
      const row = Math.max(1, Math.min(term.rows, Math.floor((at.y - rect.top) / (rect.height / term.rows)) + 1));
      term.input(`\x1b[<${button};${col};${row}M`.repeat(times), false);
    },
  });

  const toBottom = bottomButton(doc, () => {
    kinetic.stop();
    selection.dismiss();
    if (mouseOwned()) wheel.toEnd();
    term.scrollToBottom?.();
    showBottom();
  });
  const showBottom = () => {
    const buffer = term.buffer?.active;
    toBottom.hidden = !(wheel.away() || (buffer && ownHistory() && buffer.viewportY < buffer.baseY));
  };

  function scroll(lines) {
    // xterm's own history carries the selection along; anyone else repaints the screen under it.
    if (selection.active() && !ownHistory()) selection.dismiss();
    if (mouseOwned()) wheel.scroll(lines);
    else if (term.buffer?.active?.type === 'alternate') {
      const key = (term.modes?.applicationCursorKeysMode ? '\x1bO' : '\x1b[') + (lines > 0 ? 'A' : 'B');
      term.input(key.repeat(Math.abs(lines)), false);
    } else term.scrollLines(-lines);
    showBottom();
  }

  const kinetic = createKinetic({
    cell: () => grid().height / term.rows,
    scroll,
    schedule: (fn) => view.requestAnimationFrame(fn),
    cancel: (id) => view.cancelAnimationFrame(id),
    now: () => view.performance.now(),
  });
  const selection = createSelection({ term, win: view });

  // One finger: undecided until it moves (a scroll), rests (a selection) or lifts (a tap).
  let hold = null, selecting = false, scrolling = false, touchedAt = -Infinity;
  const unhold = () => { view.clearTimeout(hold); hold = null; };
  // In the capture phase and stopped there, so that xterm's handlers on the same element
  // never see the move and do not scroll a second time.
  el.addEventListener('touchstart', (e) => {
    touchedAt = view.performance.now();
    unhold();
    if (e.touches.length !== 1) { kinetic.stop(); return; }
    at = { x: e.touches[0].clientX, y: e.touches[0].clientY };
    const from = at;
    selecting = scrolling = false;
    const moving = kinetic.gliding();
    wheel.reset();
    kinetic.start(at.y, e.timeStamp);
    // A finger that stops a glide is not choosing a word.
    if (!moving) hold = view.setTimeout(() => { hold = null; selecting = true; kinetic.stop(); selection.begin(from.x, from.y); }, HOLD_MS);
  }, { passive: true, capture: true });
  el.addEventListener('touchmove', (e) => {
    if (e.touches.length !== 1) return;
    const from = at;
    at = { x: e.touches[0].clientX, y: e.touches[0].clientY };
    e.stopPropagation();
    if (selecting) {
      if (e.cancelable) e.preventDefault();
      selection.drag(at.x, at.y);
      return;
    }
    if (hold && Math.abs(at.x - from.x) >= SLOP) unhold();
    // Once it is a scroll the touch is no tap: no click follows, so the keyboard stays as it was.
    if (kinetic.move(at.y, e.timeStamp)) {
      scrolling = true;
      unhold();
      if (e.cancelable) e.preventDefault();
    }
  }, { passive: false, capture: true });
  el.addEventListener('touchend', (e) => {
    touchedAt = view.performance.now();
    unhold();
    kinetic.end(e.timeStamp);
    if (selecting) {
      // Not a tap: no click, so no keyboard.
      selecting = false;
      if (e.cancelable) e.preventDefault();
      selection.end();
    } else if (!scrolling && selection.active()) {
      if (e.cancelable) e.preventDefault();
      selection.dismiss();
    }
  }, { passive: false, capture: true });
  el.addEventListener('touchcancel', () => { unhold(); kinetic.stop(); if (selecting) { selecting = false; selection.end(); } }, { passive: true, capture: true });
  // Android's own long press asks for a context menu: xterm would then select its input field.
  el.addEventListener('contextmenu', (e) => {
    if (view.performance.now() - touchedAt > 1500 && !selecting) return;
    e.preventDefault();
    e.stopPropagation();
  }, true);
  term.onScroll?.(showBottom);
}

// Back to the newest output in one tap. It lives in the terminal's own document, over the
// bottom right corner, and never takes the focus (the keyboard stays as it was).
function bottomButton(doc, onPress) {
  const button = doc.createElement('button');
  button.type = 'button';
  button.hidden = true;
  button.className = 'gd-to-bottom';
  button.setAttribute('aria-label', t('term_toBottom'));
  button.textContent = '↓';
  button.style.cssText = 'position:fixed;right:12px;bottom:12px;z-index:20;width:44px;height:44px;border-radius:22px;' +
    'border:1px solid #41454e;background:#1f2228;color:#e6e7ea;font:20px/1 system-ui,sans-serif;padding:0;' +
    'box-shadow:0 4px 14px rgba(0,0,0,.5);touch-action:manipulation;-webkit-tap-highlight-color:transparent;cursor:pointer';
  const style = doc.createElement('style');
  style.textContent = '.gd-to-bottom[hidden]{display:none}';
  doc.head.append(style);
  button.addEventListener('pointerdown', (e) => e.preventDefault());
  button.addEventListener('click', () => { button.setAttribute('aria-label', t('term_toBottom')); onPress(); });
  doc.body.append(button);
  return button;
}
