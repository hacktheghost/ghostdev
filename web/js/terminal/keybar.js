// On-screen keys for touch devices: they type into the focused terminal.
import { $, h, icon } from '../core/dom.js';
import { tick } from '../core/haptics.js';
import { onSetting, settings } from '../core/settings.js';
import { t } from '../i18n/index.js';
import { askDialog } from '../ui/dialog.js';
import { micKey, openDictation } from '../dictation/index.js';
import { KEYS, clustered, keysFrom } from './keys.js';
import { createModifiers } from './modifiers.js';

// Narrow: a phone, upright or on its side, and a tablet held upright: with the sidebar and a side
// panel in columns, under 1000 px leaves a terminal too few of them. A tablet on its side is a desk.
// The same query is in the css of every area that has a phone layout.
export const narrow = window.matchMedia('(max-width: 799px), (pointer: coarse) and (max-width: 999px)');
export const coarsePointer = window.matchMedia('(pointer: coarse)');
export const keybarVisible = () => (settings.keybar === null ? narrow.matches || coarsePointer.matches : settings.keybar);

const REPEAT_AFTER = 420, REPEAT_EVERY = 70;

let attach = () => {};   // the file picker (drop/app.js)
export const setAttach = (fn) => { attach = fn; };
let target = () => null; // () => { term, send(payload) } | null

/** Ctrl and Alt of the bar: they also hold for the phone's own keyboard (soft-input.js). */
export const modifiers = createModifiers({ now: () => performance.now(), onChange: showModifier });
function showModifier(name, state) {
  const button = $('keybar').querySelector(`[data-key="${name}"]`);
  if (!button) return;
  button.setAttribute('aria-pressed', String(state !== 'off'));
  button.dataset.held = state;
  const label = KEYS[name].label;
  button.setAttribute('aria-label', state === 'locked' ? t('key_locked', { key: label }) : label);
}

// Types straight into xterm when reachable; returns false so the caller can use the API.
function typeInto(term, data) {
  if (!term) return false;
  if (term.input) term.input(data);
  else if (term._core && term._core.coreService) term._core.coreService.triggerDataEvent(data, true);
  else return false;
  return true;
}

// A finger gets no paste menu over a terminal, so the bar has its own key for it.
export async function pasteInto(active) {
  let text;
  try {
    text = await navigator.clipboard.readText();
  } catch (e) {
    // Refused, or plain HTTP (no Clipboard API): a box to paste into by hand.
    text = await askDialog({ title: t('pasteTitle'), field: '', multiline: true, okLabel: t('paste') });
  }
  if (!text) return;
  // xterm's own paste keeps line breaks from being run as separate commands (bracketed paste).
  if (active.term?.paste) { active.term.paste(text); active.term.gdBarrier?.(); } else active.send({ text });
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
  if (key.paste) { modifiers.release(); pasteInto(active); return; }
  if (key.attach) { modifiers.release(); attach(); return; }
  if (key.mic) { modifiers.release(); dictate(active); return; }
  if (key.modifier) { modifiers.tap(key.modifier); return; }
  const { term } = active;
  const plain = key.cursorKey ? (term?.modes?.applicationCursorKeysMode ? '\x1bO' : '\x1b[') + key.cursorKey : key.data;
  const data = modifiers.apply(plain);
  if (typeInto(term, data)) { term.gdBarrier?.(); return; }
  const letter = data !== plain && /^[\x01-\x1a]$/.test(data) ? 'C-' + String.fromCharCode(data.charCodeAt(0) + 96) : null;
  active.send(letter ? { keys: [letter] } : key.api);
}

// The bar's modifiers with a real keyboard, or one whose text xterm reads itself: soft-input.js
// takes the events of the others before they get here a second time.
function sendModified(e, ch) {
  const term = target()?.term;
  if (term?.gdBarrier || !modifiers.held()) return;
  const data = modifiers.apply(ch);
  if (data === ch) return;
  e.preventDefault();
  e.stopPropagation();
  typeInto(term, data);
}
export function onStickyKey(e) {
  if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) sendModified(e, e.key);
}
export function onStickyInput(e) {
  if (e.data && e.data.length === 1) sendModified(e, e.data);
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

function keyButton(id, key) {
  let timer = null, repeated = false;
  const release = () => { clearTimeout(timer); clearInterval(timer); timer = null; };
  return h('button', {
    type: 'button', class: 'key' + (key.icon ? ' key-icon' : ''), text: key.icon ? null : key.label,
    'aria-label': key.i18n ? t(key.i18n) : key.name,
    title: key.i18n ? t(key.i18n) : null,
    dataset: { key: id, ...(key.i18n ? { i18nLabel: key.i18n } : {}) },
    'aria-pressed': key.modifier ? 'false' : null,
    onpointerdown: (e) => {
      // Keeps focus (and the soft keyboard) in the terminal.
      e.preventDefault();
      if (e.pointerType !== 'mouse') tick();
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
}

function renderKeys() {
  const bar = $('keybar');
  const ids = keysFrom(settings.keybarKeys);
  modifiers.release();
  const buttons = ids.map((id) => {
    // Only in a browser that can recognise speech.
    if (!KEYS[id].mic) return keyButton(id, KEYS[id]);
    const mic = micKey(() => press(KEYS.mic));
    if (mic) mic.dataset.key = 'mic';
    return mic;
  }).filter(Boolean);
  bar.replaceChildren(...buttons);
  bar.classList.toggle('is-clustered', clustered(ids));
  bar.style.setProperty('--keys', String(Math.min(16, Math.max(8, buttons.length))));
}

export function initKeybar(getTarget) {
  target = getTarget;
  renderKeys();
  onSetting('keybarKeys', renderKeys);
  narrow.addEventListener('change', updateKeybar);
  coarsePointer.addEventListener('change', updateKeybar);
  updateKeybar();
}
