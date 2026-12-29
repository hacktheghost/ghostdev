// On-screen keys for touch devices: they type into the focused terminal.
import { $, h, icon } from '../core/dom.js';
import { settings } from '../core/settings.js';
import { t } from '../i18n/index.js';
import { askDialog } from '../ui/dialog.js';
import { micKey, openDictation } from '../dictation/index.js';

// Narrow: a phone held upright, and one on its side (short, touch, and not as wide as a tablet).
// The same query is in the css of every area that has a phone layout.
export const narrow = window.matchMedia('(max-width: 799px), (pointer: coarse) and (max-height: 500px) and (max-width: 960px)');
export const coarsePointer = window.matchMedia('(pointer: coarse)');
export const keybarVisible = () => (settings.keybar === null ? narrow.matches || coarsePointer.matches : settings.keybar);

// Held down, an arrow repeats like a key of a keyboard.
const arrow = (final, key) => ({ label: { A: '↑', B: '↓', C: '→', D: '←' }[final], name: key, id: key.toLowerCase(), cursorKey: final, repeat: true, api: { keys: [key] } });
// In the order of the two rows a phone shows (css: .keybar): what an agent's prompt asks for
// most on top, with Enter in the corner; the arrows are placed by name, up over down.
const KEYS = [
  { label: 'Esc', data: '\x1b', api: { keys: ['Escape'] } },
  { label: 'Tab', data: '\t', api: { keys: ['Tab'] } },
  { label: '⇧Tab', name: 'Shift Tab', data: '\x1b[Z', api: { keys: ['BTab'] } },
  { label: 'Ctrl', sticky: true },
  { label: '^C', name: 'Ctrl C', data: '\x03', api: { keys: ['C-c'] } },
  { label: '/', data: '/', api: { text: '/' } },
  arrow('A', 'Up'),
  { label: '⏎', name: 'Enter', id: 'enter', data: '\r', api: { keys: ['Enter'] } },
  { mic: true },
  { i18n: 'keyboardToggle', icon: 'keyboard', keyboard: true },
  { i18n: 'paste', icon: 'paste', paste: true },
  { label: '-', data: '-', api: { text: '-' } },
  { label: '|', data: '|', api: { text: '|' } },
  arrow('D', 'Left'), arrow('B', 'Down'), arrow('C', 'Right'),
];
const REPEAT_AFTER = 420, REPEAT_EVERY = 70;

let ctrlArmed = false;
let ctrlButton = null;
let target = () => null; // () => { term, send(payload) } | null

function setCtrl(on) {
  ctrlArmed = on;
  ctrlButton.setAttribute('aria-pressed', String(on));
}

const controlCode = (ch) => (/^[a-z@[\\\]^_]$/i.test(ch) ? String.fromCharCode(ch.toUpperCase().charCodeAt(0) & 31) : null);

// Types straight into xterm when reachable; returns false so the caller can use the API.
function typeInto(term, data) {
  if (!term) return false;
  if (term.input) term.input(data);
  else if (term._core && term._core.coreService) term._core.coreService.triggerDataEvent(data, true);
  else return false;
  return true;
}

// A finger gets no paste menu over a terminal, so the bar has its own key for it.
async function paste(active) {
  let text;
  try {
    text = await navigator.clipboard.readText();
  } catch (e) {
    // Refused, or plain HTTP (no Clipboard API): a box to paste into by hand.
    text = await askDialog({ title: t('pasteTitle'), field: '', multiline: true, okLabel: t('paste') });
  }
  if (!text) return;
  // xterm's own paste keeps line breaks from being run as separate commands (bracketed paste).
  if (active.term?.paste) active.term.paste(text);
  else active.send({ text });
}

// Dictated text is reviewed in a box first, then typed like a paste: no Enter is sent, so the
// line still waits for the user in the terminal.
function dictate(active) {
  openDictation({
    okLabel: t('dict_type'),
    onConfirm: (text) => {
      if (active.term?.paste) active.term.paste(text);
      else active.send(text.includes('\n') ? { text, paste: true } : { text });
    },
  });
}

// Opens the phone's keyboard on the terminal, or puts it away: a tap on the terminal also
// opens it, but nothing on an iPhone closes it.
function toggleKeyboard(term) {
  const box = term?.textarea;
  if (!box) return;
  if (box.ownerDocument.activeElement === box) box.blur();
  else term.focus();
}

function press(key) {
  const active = target();
  if (!active) return;
  if (key.keyboard) { toggleKeyboard(active.term); return; }
  if (key.paste) { setCtrl(false); paste(active); return; }
  if (key.mic) { setCtrl(false); dictate(active); return; }
  if (key.sticky) { setCtrl(!ctrlArmed); return; }
  const { term } = active;
  let data = key.data;
  if (key.cursorKey) data = (term?.modes?.applicationCursorKeysMode ? '\x1bO' : '\x1b[') + key.cursorKey;
  let payload = key.api;
  if (ctrlArmed) {
    const code = data.length === 1 && controlCode(data);
    if (code) { data = code; payload = { keys: ['C-' + key.data] }; }
    setCtrl(false);
  }
  if (!typeInto(term, data)) active.send(payload);
}

function sendControl(e, ch) {
  const code = controlCode(ch);
  setCtrl(false);
  if (!code) return;
  e.preventDefault();
  e.stopPropagation();
  typeInto(target()?.term, code);
}
export function onStickyKey(e) {
  if (ctrlArmed && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) sendControl(e, e.key);
}
// Soft keyboards report no usable keydown, only the inserted text.
export function onStickyInput(e) {
  if (ctrlArmed && e.data && e.data.length === 1) sendControl(e, e.data);
}

// The keys type into a terminal, so they go away while another kind of tab is in front.
let overTerminal = true;
export function showKeybarFor(terminal) {
  overTerminal = terminal;
  updateKeybar();
}
export function updateKeybar() {
  $('keybar').hidden = !keybarVisible() || !overTerminal;
}

export function initKeybar(getTarget) {
  target = getTarget;
  const bar = $('keybar');
  for (const key of KEYS) {
    if (key.mic) {
      // Only in a browser that can recognise speech.
      const mic = micKey(() => press(key));
      if (mic) bar.append(mic);
      continue;
    }
    let timer = null, repeated = false;
    const release = () => { clearTimeout(timer); clearInterval(timer); timer = null; };
    const button = h('button', {
      type: 'button', class: 'key' + (key.icon ? ' key-icon' : ''), text: key.icon ? null : key.label,
      'aria-label': key.i18n ? t(key.i18n) : key.name || key.label,
      title: key.i18n ? t(key.i18n) : null,
      dataset: { ...(key.i18n ? { i18nLabel: key.i18n } : {}), ...(key.id ? { key: key.id } : {}) },
      'aria-pressed': key.sticky ? 'false' : null,
      onpointerdown: (e) => {
        // Keeps focus (and the soft keyboard) in the terminal.
        e.preventDefault();
        if (!key.repeat) return;
        release();
        repeated = false;
        timer = setTimeout(() => { repeated = true; press(key); timer = setInterval(() => press(key), REPEAT_EVERY); }, REPEAT_AFTER);
      },
      onpointerup: release, onpointercancel: release, onpointerleave: release,
      // The key was already typed while it was held.
      onclick: () => { release(); if (repeated) repeated = false; else press(key); },
      oncontextmenu: (e) => e.preventDefault(),
    }, key.icon ? icon(key.icon) : null);
    if (key.sticky) ctrlButton = button;
    bar.append(button);
  }
  narrow.addEventListener('change', updateKeybar);
  coarsePointer.addEventListener('change', updateKeybar);
  updateKeybar();
}
