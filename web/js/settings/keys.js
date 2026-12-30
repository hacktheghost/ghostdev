// Which keys the on-screen bar has, and in what order. Changes apply at once: the bar is in
// sight under the dialog on a tablet, and on a phone as soon as it closes.
import { h, icon } from '../core/dom.js';
import { saveSetting, settings } from '../core/settings.js';
import { t } from '../i18n/index.js';
import { createDialog, dialogHead, dialogShowing, openDialog } from '../ui/dialog.js';
import { dictationSupported, micIcon } from '../dictation/index.js';
import { KEYS, MOST_KEYS, PRESETS, keysFrom, moveKey, presetOf } from '../terminal/keys.js';

const nameOf = (key) => (key.i18n ? t(key.i18n) : key.name);
const offered = (id) => !KEYS[id].mic || dictationSupported();
const glyphOf = (key) => (key.mic ? micIcon() : key.icon ? icon(key.icon) : null);
const cap = (key) => h('span', { class: 'key-cap', 'aria-hidden': 'true' }, glyphOf(key) || key.label);

export function openKeyEditor() {
  if (dialogShowing('key-editor')) return;
  let ids = keysFrom(settings.keybarKeys);
  const presets = h('div', { class: 'key-presets', role: 'group', 'aria-label': t('key_preset') });
  const shown = h('ol', { class: 'key-list' });
  const more = h('div', { class: 'key-more' });
  const full = h('p', { class: 'field-hint', role: 'status' });

  // `focus`: the button to be on afterwards, as the rows are made again.
  function save(next, focus) {
    ids = next;
    saveSetting('keybarKeys', presetOf(ids) === 'default' ? null : ids);
    render();
    const wanted = focus && dialog.querySelector(focus);
    if (wanted && !wanted.disabled) wanted.focus({ preventScroll: true });
    else if (!dialog.contains(document.activeElement)) presets.querySelector('button').focus({ preventScroll: true });
  }

  const act = (id, name, label, glyph, disabled, run) => h('button', {
    type: 'button', class: 'iconbtn', dataset: { act: name, id }, disabled, 'aria-label': t(label, { key: nameOf(KEYS[id]) }), title: t(label, { key: nameOf(KEYS[id]) }), onclick: run,
  }, icon(glyph));

  function render() {
    const current = presetOf(ids);
    presets.replaceChildren(...Object.keys(PRESETS).map((name) => h('button', {
      type: 'button', class: 'btn', dataset: { preset: name }, 'aria-pressed': String(name === current), text: t('key_preset_' + name),
      onclick: () => save(PRESETS[name].slice(), `[data-preset="${name}"]`),
    })));
    shown.replaceChildren(...ids.filter(offered).map((id, i, list) => h('li', { class: 'key-row' },
      cap(KEYS[id]), h('span', { class: 'key-name', text: nameOf(KEYS[id]) }),
      act(id, 'earlier', 'key_earlier', 'up', i === 0, () => save(moveKey(ids, id, -1), `[data-act="earlier"][data-id="${id}"]`)),
      act(id, 'later', 'key_later', 'down', i === list.length - 1, () => save(moveKey(ids, id, 1), `[data-act="later"][data-id="${id}"]`)),
      act(id, 'remove', 'key_remove', 'x', list.length === 1, () => {
        const near = list[i + 1] || list[i - 1];
        save(ids.filter((other) => other !== id), `[data-act="remove"][data-id="${near}"]`);
      }))));
    const room = ids.length < MOST_KEYS;
    full.textContent = room ? '' : t('key_full');
    more.replaceChildren(...Object.keys(KEYS).filter((id) => offered(id) && !ids.includes(id)).map((id) => h('button', {
      type: 'button', class: 'key', dataset: { add: id }, disabled: !room, 'aria-label': t('key_add', { key: nameOf(KEYS[id]) }), title: nameOf(KEYS[id]),
      onclick: () => save([...ids, id]),
    }, glyphOf(KEYS[id]) || KEYS[id].label)));
  }

  const dialog = createDialog('modal form-dialog key-editor');
  dialog.id = 'key-editor';
  dialog.setAttribute('aria-labelledby', 'key-editor-title');
  dialog.append(dialogHead(t('key_title'), dialog, 'key-editor-title'), h('div', { class: 'form' }, h('div', { class: 'form-body' },
    h('section', {}, h('h3', { text: t('key_preset') }), presets, h('p', { class: 'field-hint', text: t('key_hint') })),
    h('section', {}, h('h3', { text: t('key_shown') }), shown),
    h('section', {}, h('h3', { text: t('key_more') }), full, more))));
  render();
  openDialog(dialog);
}
