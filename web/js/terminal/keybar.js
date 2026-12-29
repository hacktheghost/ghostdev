// On-screen keys for touch devices: they type into the focused terminal.
import { $, h } from '../core/dom.js';
import { settings } from '../core/settings.js';
import { t } from '../i18n/index.js';
import { askDialog } from '../ui/dialog.js';
import { micKey, openDictation } from '../dictation/index.js';

export const narrow = window.matchMedia('(max-width: 799px)');
export const coarsePointer = window.matchMedia('(pointer: coarse)');
export const keybarVisible = () => (settings.keybar === null ? narrow.matches || coarsePointer.matches : settings.keybar);

const arrow = (final, key) => ({ label: { A: '↑', B: '↓', C: '→', D: '←' }[final], name: key, cursorKey: final, api: { keys: [key] } });
const KEYS = [
  { mic: true }, // first, where a thumb finds it without scrolling the bar
  { label: 'Esc', data: '\x1b', api: { keys: ['Escape'] } },
  { label: 'Tab', data: '\t', api: { keys: ['Tab'] } },
  { label: '⇧Tab', name: 'Shift Tab', data: '\x1b[Z', api: { keys: ['BTab'] } },
  { label: 'Ctrl', sticky: true },
  arrow('D', 'Left'), arrow('B', 'Down'), arrow('A', 'Up'), arrow('C', 'Right'),
  { label: '^C', name: 'Ctrl C', data: '\x03', api: { keys: ['C-c'] } },
  { i18n: 'paste', paste: true },
  { label: '/', data: '/', api: { text: '/' } },
  { label: '-', data: '-', api: { text: '-' } },
  { label: '|', data: '|', api: { text: '|' } },
  { label: '⏎', name: 'Enter', data: '\r', api: { keys: ['Enter'] } },
];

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

function press(key) {
  const active = target();
  if (!active) return;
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
    const button = h('button', {
      type: 'button', class: 'key', text: key.i18n ? t(key.i18n) : key.label,
      'aria-label': key.i18n ? null : key.name || key.label,
      dataset: key.i18n ? { i18n: key.i18n } : null,
      'aria-pressed': key.sticky ? 'false' : null,
      // Keeps focus (and the soft keyboard) in the terminal.
      onpointerdown: (e) => e.preventDefault(),
      onclick: () => press(key),
    });
    if (key.sticky) ctrlButton = button;
    bar.append(button);
  }
  narrow.addEventListener('change', updateKeybar);
  coarsePointer.addEventListener('change', updateKeybar);
  updateKeybar();
}
