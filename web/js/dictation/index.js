// Voice dictation: a microphone button and the box where what was heard is reviewed. The
// browser's own recognizer does the listening (Web Speech API); some browsers send the audio
// to their speech service for that. ghostdev's server gets no audio, and the text goes where
// the caller puts it only when the user confirms (docs/dictation.md).
import { $, h, icon, iconButton, setAttr, setText } from '../core/dom.js';
import { addStrings, lang, t } from '../i18n/index.js';
import { createDialog, openDialog } from '../ui/dialog.js';
import strings from './i18n.js';
import { SPEECH_LANGS, createDictation, joinDictated, recognitionClass, speechLang } from './model.js';

addStrings(strings);

const LANG_KEY = 'ghost.dev.dictation.lang';
const MIC = ['M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3z', 'M5.5 11.5a6.5 6.5 0 0 0 13 0', 'M12 18v3'];

/** Whether this browser can dictate. Without it no button is shown anywhere. */
export const dictationSupported = () => !!recognitionClass(window);

function chosenLang() {
  try {
    const saved = localStorage.getItem(LANG_KEY) || '';
    return SPEECH_LANGS.includes(saved) ? saved : '';
  } catch (e) { return ''; }
}
function saveLang(tag) {
  try { if (tag) localStorage.setItem(LANG_KEY, tag); else localStorage.removeItem(LANG_KEY); } catch (e) { /* storage may be off */ }
}

// The sprite of index.html has no microphone: the symbol is added once, when first needed.
export function micIcon() {
  const sprite = $('i-blank')?.parentNode;
  if (sprite && !$('i-mic')) {
    const NS = 'http://www.w3.org/2000/svg';
    const symbol = document.createElementNS(NS, 'symbol');
    symbol.id = 'i-mic';
    symbol.setAttribute('viewBox', '0 0 24 24');
    for (const d of MIC) {
      const path = document.createElementNS(NS, 'path');
      path.setAttribute('d', d);
      symbol.append(path);
    }
    sprite.append(symbol);
  }
  return icon('mic');
}

/** A microphone icon button, or null in a browser that cannot dictate. */
export function micButton(onclick, extra = '') {
  if (!dictationSupported()) return null;
  micIcon();
  const button = iconButton('mic', t('dict_button'), onclick, extra);
  button.dataset.i18nLabel = 'dict_button';
  return button;
}

/** The same, as a key of the on-screen key bar. */
export function micKey(onclick) {
  if (!dictationSupported()) return null;
  return h('button', {
    type: 'button', class: 'key key-icon', 'aria-label': t('dict_button'), title: t('dict_button'),
    dataset: { i18nLabel: 'dict_button' },
    onpointerdown: (e) => e.preventDefault(), // keeps the soft keyboard where it is
    onclick,
  }, micIcon());
}

/**
 * Listens and shows what was heard in an editable box. `onConfirm(text)` runs only when the
 * user presses the confirm button (`okLabel`); closing or cancelling discards the text.
 */
export function openDictation({ okLabel, onConfirm }) {
  const Recognition = recognitionClass(window);
  if (!Recognition) return;
  let choice = chosenLang();
  let result = null;
  const tag = () => speechLang(lang(), choice, navigator.languages || [navigator.language]);

  const box = h('textarea', { class: 'dict-text', rows: '4', 'aria-label': t('dict_text'), placeholder: t('dict_placeholder'), spellcheck: 'true' });
  const interim = h('p', { class: 'dict-interim', 'aria-hidden': 'true' });
  const statusText = h('span', { role: 'status' });
  const toggleText = h('span');
  const toggle = h('button', { type: 'button', class: 'btn dict-toggle' }, micIcon(), toggleText);
  const select = h('select', { class: 'dict-lang', 'aria-label': t('dict_language') },
    h('option', { value: '', text: t('dict_langAuto', { tag: speechLang(lang(), '', navigator.languages || [navigator.language]) }) }),
    SPEECH_LANGS.map((code) => h('option', { value: code, text: t('dict_lang_' + code) })));
  select.value = choice;
  const ok = h('button', { type: 'submit', class: 'btn primary', text: okLabel });
  const form = h('form', { class: 'ask dict', method: 'dialog' },
    h('h2', { text: t('dict_title') }),
    h('div', { class: 'dict-status' }, h('span', { class: 'dict-dot', 'aria-hidden': 'true' }), statusText),
    box,
    interim,
    h('div', { class: 'dict-row' }, toggle, select),
    h('p', { class: 'dict-note', text: t('dict_privacy') }),
    h('div', { class: 'ask-actions' },
      h('button', { type: 'button', class: 'btn', text: t('cancel'), onclick: () => dialog.close() }),
      ok));

  // What confirming would hand over: the box, plus the words still being heard.
  const pending = () => joinDictated(box.value, dictation.interim).trim();

  function render() {
    const listening = dictation.state === 'listening';
    const error = listening ? null : dictation.error;
    form.classList.toggle('is-listening', listening);
    form.classList.toggle('is-error', !!error);
    setText(statusText, error ? t('dict_err_' + error) : listening ? t('dict_listening') : t('dict_paused'));
    setText(interim, dictation.interim);
    setText(toggleText, listening ? t('dict_pause') : t('dict_resume'));
    setAttr(toggle, 'aria-pressed', listening ? 'true' : 'false');
    ok.disabled = !pending();
  }

  const dictation = createDictation({
    Recognition,
    lang: tag,
    onPhrase: (phrase) => {
      box.value = joinDictated(box.value, phrase);
      box.scrollTop = box.scrollHeight;
    },
    onChange: render,
  });

  toggle.addEventListener('click', () => (dictation.state === 'listening' ? dictation.stop() : dictation.start()));
  box.addEventListener('input', render);
  box.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) form.requestSubmit();
  });
  select.addEventListener('change', () => {
    choice = select.value;
    saveLang(choice);
    // A session keeps the language it started with.
    if (dictation.state === 'listening') { dictation.cancel(); dictation.start(); }
  });
  form.addEventListener('submit', (e) => {
    result = pending();
    if (!result) e.preventDefault();
  });

  const dialog = createDialog('modal small', form);
  dialog.dataset.sticky = '1'; // a stray tap beside the box must not throw the dictation away
  dialog.addEventListener('close', () => {
    dictation.cancel();
    if (result) onConfirm(result);
  });
  openDialog(dialog);
  dictation.start();
  render();
}
