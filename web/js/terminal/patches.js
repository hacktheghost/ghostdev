// What ttyd 1.7.7 lacks: Shift+Enter and OSC 52 copy (Claude Code relies on both),
// Ctrl+V paste, and touch scrolling while tmux owns the mouse.
import { t } from '../i18n/index.js';
import { toast } from '../ui/toast.js';
import { copyWithToast } from '../ui/clipboard.js';
import { IS_MAC } from '../core/platform.js';
import { carry, createKinetic, WHEEL_LINES } from './touch-scroll.js';


export function patchTerm({ term, win, isWatched }) {
  if (term.attachCustomKeyEventHandler) {
    term.attachCustomKeyEventHandler((e) => {
      const plain = !e.altKey && !e.metaKey && !e.isComposing;
      // Ctrl+V: leave the key to the browser so it fires a paste event, which xterm
      // handles. (On macOS Cmd+V already pastes and Ctrl+V stays a terminal key.)
      if (!IS_MAC && plain && e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === 'v') return false;
      if (e.key !== 'Enter' || !e.shiftKey || e.ctrlKey || !plain) return true;
      // The keypress must be swallowed too, or xterm sends a plain Enter after ours.
      if (e.type === 'keydown') {
        e.preventDefault();
        term.input('\x1b\r');
      }
      return false;
    });
  }
  if (term.parser) term.parser.registerOscHandler(52, (data) => { copyFromTerminal(win, data, isWatched); return true; });
  if (term.element) touchScroll(term, win);
  // xterm already turns off autocorrect, capitals and spelling for its input; a phone's
  // keyboard must not offer saved text either, and its Enter key is a plain Enter.
  term.textarea?.setAttribute('autocomplete', 'off');
  term.textarea?.setAttribute('enterkeyhint', 'enter');
}

// A finger drag scrolls the terminal by as many lines as the finger covers, and a flick keeps
// it going. xterm's own touch handling (one pixel per pixel, no glide, nothing at all while a
// program owns the mouse) is replaced. Where the lines go depends on who keeps the history:
//   - a program that owns the mouse (tmux with `mouse on`, vim): wheel reports at the touched cell;
//   - a full-screen program without the mouse (less, man): arrow keys, as xterm does for a wheel;
//   - otherwise xterm's own scrollback.
function touchScroll(term, win) {
  const el = term.element;
  const doc = el.ownerDocument;
  const view = win || doc.defaultView;
  // The page never pans or zooms here, so the browser need not wait to find out.
  el.style.touchAction = 'none';
  const wheel = carry(WHEEL_LINES);
  let at = { x: 0, y: 0 };
  let away = 0; // wheel reports sent up and not yet back down: how far a mouse owner is from its end
  const mouseOwned = () => !!term.modes && term.modes.mouseTrackingMode !== 'none';
  const ownHistory = () => !mouseOwned() && term.buffer?.active?.type !== 'alternate';

  const toBottom = bottomButton(doc, () => {
    kinetic.stop();
    if (mouseOwned() && away > 0) {
      // A few more than went up: the first report of a drag only opens tmux's copy mode.
      report(-Math.min(away + 3, 4000));
      away = 0;
    }
    term.scrollToBottom?.();
    showBottom();
  });
  const showBottom = () => {
    const buffer = term.buffer?.active;
    toBottom.hidden = !(away > 0 || (buffer && ownHistory() && buffer.viewportY < buffer.baseY));
  };

  function report(ticks) {
    const rect = el.getBoundingClientRect();
    const col = Math.max(1, Math.min(term.cols, Math.floor((at.x - rect.left) / (rect.width / term.cols)) + 1));
    const row = Math.max(1, Math.min(term.rows, Math.floor((at.y - rect.top) / (rect.height / term.rows)) + 1));
    // SGR wheel report: 64 = up (finger moving down shows older output), 65 = down.
    term.input(`\x1b[<${ticks > 0 ? 64 : 65};${col};${row}M`.repeat(Math.abs(ticks)), false);
  }

  function scroll(lines) {
    if (mouseOwned()) {
      const ticks = wheel.take(lines);
      if (!ticks) return;
      away = Math.max(0, away + ticks);
      report(ticks);
    } else if (term.buffer?.active?.type === 'alternate') {
      const key = (term.modes?.applicationCursorKeysMode ? '\x1bO' : '\x1b[') + (lines > 0 ? 'A' : 'B');
      term.input(key.repeat(Math.abs(lines)), false);
    } else {
      term.scrollLines(-lines);
    }
    showBottom();
  }

  const kinetic = createKinetic({
    cell: () => el.getBoundingClientRect().height / term.rows,
    scroll,
    schedule: (fn) => view.requestAnimationFrame(fn),
    cancel: (id) => view.cancelAnimationFrame(id),
    now: () => view.performance.now(),
  });

  // In the capture phase and stopped there, so that xterm's handlers on the same element
  // never see the move and do not scroll a second time.
  el.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) { kinetic.stop(); return; }
    at = { x: e.touches[0].clientX, y: e.touches[0].clientY };
    wheel.reset();
    kinetic.start(at.y);
  }, { passive: true, capture: true });
  el.addEventListener('touchmove', (e) => {
    if (e.touches.length !== 1) return;
    at = { x: e.touches[0].clientX, y: e.touches[0].clientY };
    e.stopPropagation();
    // Once it is a scroll the touch is no tap: no click follows, so the keyboard stays as it was.
    if (kinetic.move(at.y) && e.cancelable) e.preventDefault();
  }, { passive: false, capture: true });
  el.addEventListener('touchend', () => kinetic.end(), { passive: true, capture: true });
  el.addEventListener('touchcancel', () => kinetic.stop(), { passive: true, capture: true });
  term.onScroll?.(showBottom);
  return { kinetic, toBottom };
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

let withdrawOffer = null;

// Safari only lets a click or tap write to the clipboard, and plain HTTP has no Clipboard
// API at all: offer the text behind a button, which is such a click, instead of losing it.
function offerCopy(text) {
  withdrawOffer?.();
  withdrawOffer = toast(t('copyOffer'), 'info', { action: t('copy'), onAction: () => copyWithToast(text) });
}

// OSC 52 payload is "<targets>;<base64>". "?" asks to read the clipboard and is never answered.
async function copyFromTerminal(win, data, isWatched) {
  const payload = data.slice(data.indexOf(';') + 1);
  // Output in a terminal the user is not working in must not replace the clipboard.
  if (!payload || payload === '?' || !isWatched()) return;
  let text;
  try {
    text = new TextDecoder().decode(Uint8Array.from(atob(payload), (c) => c.charCodeAt(0)));
  } catch (e) {
    return;
  }
  try {
    await win.navigator.clipboard.writeText(text);
  } catch (e) {
    offerCopy(text);
  }
}
