// What ttyd 1.7.7 lacks: Shift+Enter and OSC 52 copy (Claude Code relies on both),
// Ctrl+V paste, and touch scrolling while tmux owns the mouse.
import { t } from '../i18n/index.js';
import { toast } from '../ui/toast.js';
import { copyWithToast } from '../ui/clipboard.js';
import { IS_MAC } from '../core/platform.js';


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
  if (term.element) touchScroll(term);
}

// A finger drag scrolls. With mouse tracking on (tmux `mouse on`) xterm ignores touch,
// so the drag is reported as wheel events at the touched cell; otherwise xterm's own
// scrollback moves.
function touchScroll(term) {
  const el = term.element;
  let lastY = null;
  let moved = false;
  el.addEventListener('touchstart', (e) => {
    lastY = e.touches.length === 1 ? e.touches[0].clientY : null;
    moved = false;
  }, { passive: true });
  el.addEventListener('touchmove', (e) => {
    if (lastY === null || e.touches.length !== 1) return;
    const touch = e.touches[0];
    const rect = el.getBoundingClientRect();
    const cell = rect.height / term.rows;
    const step = cell * 4; // tmux scrolls about five lines per wheel event
    const delta = touch.clientY - lastY;
    if (!moved && Math.abs(delta) < 10) return;
    moved = true;
    e.preventDefault();
    const ticks = Math.trunc(delta / step);
    if (!ticks) return;
    lastY += ticks * step;
    if (term.modes && term.modes.mouseTrackingMode !== 'none') {
      const col = Math.max(1, Math.min(term.cols, Math.floor((touch.clientX - rect.left) / (rect.width / term.cols)) + 1));
      const row = Math.max(1, Math.min(term.rows, Math.floor((touch.clientY - rect.top) / cell) + 1));
      // SGR wheel report: 64 = up (finger moving down shows older output), 65 = down.
      term.input(`\x1b[<${ticks > 0 ? 64 : 65};${col};${row}M`.repeat(Math.abs(ticks)), false);
    } else {
      term.scrollLines(-ticks * 2);
    }
  }, { passive: false });
  el.addEventListener('touchend', () => { lastY = null; }, { passive: true });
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
