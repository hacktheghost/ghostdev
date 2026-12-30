// The desktop application's update notice: a chip in the top bar, its popover, and the switch in
// Settings, About. The server looks for a newer version (server/modules/desktop.js) and nothing
// is downloaded or installed here: the button opens the download in the user's browser.
// Only in the application's own window: a phone or another browser cannot update it.
import { $, h, setText } from '../core/dom.js';
import { get, post } from '../core/api.js';
import { openExternal } from '../core/external.js';
import { ago } from '../core/format.js';
import { subscribe } from '../core/live.js';
import { lang, onLang, t } from '../i18n/index.js';
import { anchorPopover, refit } from '../topbar/index.js';
import { addToSection, onShown } from '../settings/surface.js';
import { fail } from '../ui/toast.js';

let state = null;

const offered = () => (state?.update && !state.update.hidden ? state.update : null);

function said() {
  if (state.checking) return t('upd_checking');
  if (state.error) return t('upd_failed', { detail: state.error.params.detail });
  if (state.update) return t('upd_newer', { version: state.update.version });
  return state.checkedAt ? t('upd_newest', { when: ago(state.checkedAt) }) : t('upd_never');
}

function render() {
  const shown = offered();
  if ($('update-chip').hidden === !!shown) { $('update-chip').hidden = !shown; refit(); }
  if (!shown) $('update-pop').hidePopover();
  else {
    setText($('update-versions'), t('upd_versions', { version: shown.version, current: state.current }));
    setText($('update-notes'), shown.notes[lang()] || shown.notes.en || '');
    $('update-notes').hidden = !$('update-notes').textContent;
    $('update-get').hidden = !shown.download && !shown.page;
    setText($('update-get'), t(shown.download ? 'upd_get' : 'upd_page'));
    $('update-news').hidden = !shown.download || !shown.page;
  }
  $('set-updates').checked = state.enabled;
  $('set-updates').disabled = state.fixed;
  $('set-updates-fixed').hidden = !state.fixed;
  $('set-updates-row').hidden = !state.enabled;
  $('set-updates-check').disabled = state.checking;
  setText($('set-updates-said'), said());
  setText($('set-updates-version'), `${t('upd_app')} ${state.current}`);
}

function take(next) {
  if (!next?.desktop) return;
  state = next;
  render();
}
const ask = (path, body) => post(path, body).then(take, fail);

function buildSettings() {
  const label = (title, hint) => h('span', {}, h('span', { 'data-i18n': title, text: t(title) }), h('small', { 'data-i18n': hint, text: t(hint) }));
  addToSection('about', h('fieldset', { class: 'set-group', id: 'set-updates-group' },
    h('legend', { class: 'field-label', id: 'set-updates-version' }),
    h('label', { class: 'field check' }, label('upd_switch', 'upd_switchHint'), h('input', { type: 'checkbox', id: 'set-updates', onchange: (e) => ask('desktop/update', { enabled: e.target.checked }) })),
    h('p', { class: 'note', id: 'set-updates-fixed', hidden: true, 'data-i18n': 'upd_fixed', text: t('upd_fixed') }),
    h('div', { class: 'field set-action', id: 'set-updates-row' },
      h('span', { id: 'set-updates-said', role: 'status' }),
      h('button', { type: 'button', class: 'btn', id: 'set-updates-check', 'data-i18n': 'upd_check', text: t('upd_check'), onclick: () => ask('desktop/update/check', {}) }))));
  onShown('about', render);
}

export async function initUpdate() {
  if (!window.ghostdevShell) return;
  const first = await get('desktop/update', null, { timeout: 8000 }).catch(() => null);
  if (!first?.desktop) return;
  buildSettings();
  $('update-chip').addEventListener('click', () => anchorPopover($('update-pop'), $('update-chip')));
  $('update-get').addEventListener('click', () => { const { download, page } = offered(); openExternal(download || page); $('update-pop').hidePopover(); });
  $('update-news').addEventListener('click', () => openExternal(offered().page));
  $('update-hide').addEventListener('click', () => ask('desktop/update', { hide: offered().version }));
  subscribe('desktop-update', take);
  onLang(render);
  take(first);
}
