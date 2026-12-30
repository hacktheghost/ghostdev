// What ttyd 1.7.7 lacks: Shift+Enter and OSC 52 copy (Claude Code relies on both),
// Ctrl+V paste, and a phone: touch (touch.js) and its keyboard (soft-input.js).
import { t } from '../i18n/index.js';
import { toast } from '../ui/toast.js';
import { copyWithToast } from '../ui/clipboard.js';
import { IS_MAC } from '../core/platform.js';
import { attachTouch } from './touch.js';
import { attachSoftInput, wantsSoftInput } from './soft-input.js';
import { modifiers } from './keybar.js';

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
  if (term.element) attachTouch(term, win);
  if (term.textarea && term.input && wantsSoftInput(win)) attachSoftInput({ term, win, mods: modifiers });
  // xterm already turns off autocorrect, capitals and spelling for its input; a phone's
  // keyboard must not offer saved text either, and its Enter key is a plain Enter.
  term.textarea?.setAttribute('autocomplete', 'off');
  term.textarea?.setAttribute('enterkeyhint', 'enter');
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
