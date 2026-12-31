// Settings, Plugins: what is installed, the catalog, and adding one from a folder or a git
// address. And the choice of theme, in Appearance.
import { $, h } from '../core/dom.js';
import { post } from '../core/api.js';
import { chooseTheme, currentTheme, onTheme } from '../core/theme.js';
import { writeStore } from '../core/settings.js';
import { onLang, t } from '../i18n/index.js';
import { askDialog } from '../ui/dialog.js';
import { fail, sayError, toast } from '../ui/toast.js';
import * as host from '../panels/host.js';
import { leaveSettings, registerSection } from '../settings/surface.js';
import { themeOf, themesIn, typeOf } from './model.js';
import { panelId, storeKey } from './panel.js';
import { reviewPlugin } from './review.js';
import { browseButton, browseField } from '../workspaces/folder-help.js';

const SLOW = { timeout: 120000 }; // a clone
const KINDS = { theme: 'pl_k_theme', panel: 'pl_k_panel', skill: 'pl_k_skill', mcp: 'pl_k_mcp' };

export function buildSection(state) {
  const intro = h('p', { class: 'field-hint' });
  const reason = h('p', { class: 'note', id: 'pl-reason', hidden: true });
  const list = h('ul', { class: 'plugin-list', id: 'pl-installed' });
  const none = h('p', { class: 'field-hint' });
  const installed = h('fieldset', { class: 'set-group' }, h('legend', { class: 'field-label' }), none, list);
  const offers = h('ul', { class: 'plugin-list', id: 'pl-catalog' });
  const catalog = h('fieldset', { class: 'set-group' }, h('legend', { class: 'field-label' }), offers);
  const label = h('span', { class: 'field-label' });
  const location = h('input', { type: 'text', class: 'mono', id: 'pl-location', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', 'aria-describedby': 'pl-add-hint' });
  const browse = browseButton(location, { id: 'pl-browse' });
  const add = h('button', { type: 'submit', class: 'btn', id: 'pl-add' });
  const hint = h('p', { class: 'field-hint', id: 'pl-add-hint' });
  const alert = h('p', { class: 'form-error', role: 'alert', hidden: true });
  const form = h('form', { class: 'root-add plugin-add', novalidate: true }, browseField(h('label', { class: 'field-block' }, label, location), browse), add, hint, alert);
  let busy = false;

  // One change at a time: the buttons wait meanwhile.
  async function during(work) {
    if (busy) return;
    busy = true;
    render();
    try { await work(); } catch (e) { fail(e); }
    busy = false;
    await state.load().catch(() => {});
    render();
  }
  const left = (answer) => { if (answer?.kept?.length) toast(t('pl_kept', { paths: answer.kept.join(', ') }), 'error'); };

  async function enable(plugin) {
    const answer = await reviewPlugin(plugin, { mode: 'enable' });
    if (!answer) return;
    await state.load();
    if (answer.theme) chooseTheme(themeOf(answer));
    toast(t('pl_enabled', { name: answer.name }));
  }
  async function install(type, where) {
    const made = await post('plugins/install', { type, location: where }, SLOW);
    await state.load();
    render();
    await enable(made);
  }
  async function disable(plugin, target) {
    left(await post('plugins/disable', { id: plugin.id, ...(target && { project: target.project, scope: target.scope }) }));
  }
  async function update(plugin) {
    const found = await post('plugins/update', { id: plugin.id }, SLOW);
    if (!found.changed) { toast(t('pl_upToDate', { name: plugin.name })); return; }
    const answer = await reviewPlugin(found.next, { mode: 'update', current: plugin });
    if (!answer) return;
    left(answer);
    toast(t(plugin.enabled && !answer.enabled ? 'pl_updatedOff' : 'pl_updated', { name: answer.name, version: answer.version }));
  }
  async function remove(plugin) {
    if (!await askDialog({ title: t('pl_removeTitle', { name: plugin.name }), body: t('pl_removeBody'), okLabel: t('remove'), danger: true })) return;
    left(await post('plugins/remove', { id: plugin.id }));
    writeStore(storeKey(plugin.id), undefined);
  }

  const button = (text, name, act, extra = {}) => h('button', { type: 'button', class: 'btn', text: t(text), 'aria-label': `${t(text)}: ${name}`, disabled: busy, onclick: () => during(act), ...extra });
  const head = (p) => [
    h('span', { class: 'plugin-name' }, h('b', { text: p.name }), ` ${p.version}`, p.kinds.map((k) => h('span', { class: 'plugin-kind', text: t(KINDS[k]) }))),
    p.description ? h('span', { class: 'field-hint', text: p.description }) : null];
  const targetName = (x) => (x.scope === 'user' ? t('pl_whereUser') : x.projectName || t('pl_projectGone'));
  // Said when it is not only Claude Code: the names are those of the products.
  const NAMES = { claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity CLI', gemini: 'Gemini CLI', qwen: 'Qwen Code', pi: 'Pi', kiro: 'Kiro CLI' };
  const agentNames = (x) => { const ids = x.agents || ['claude']; return ids.join() === 'claude' ? '' : ` (${ids.map((id) => NAMES[id] || id).join(', ')})`; };

  function row(p) {
    const may = state.view().canChange;
    const status = p.damaged ? 'pl_damaged' : p.enabled ? 'pl_on' : 'pl_off';
    // On in one project does not keep it from another.
    const more = !p.damaged && (!p.enabled || p.needsProject);
    return h('li', { class: 'plugin-row', dataset: { plugin: p.id } },
      h('div', { class: 'plugin-about' }, head(p), h('span', { class: 'plugin-state' + (p.damaged ? ' is-warn' : p.enabled ? ' is-on' : ''), text: t(status) }),
        p.targets.length ? h('ul', { class: 'plugin-targets' }, p.targets.map((x) => h('li', {}, h('span', { text: targetName(x) + agentNames(x) }),
          may ? button('pl_takeOut', `${p.name}, ${targetName(x)}`, () => disable(p, x)) : null))) : null),
      h('div', { class: 'plugin-buttons' },
        may && more ? button(p.enabled ? 'pl_enableMore' : 'pl_enable', p.name, () => enable(p), { class: p.enabled ? 'btn' : 'btn primary', dataset: { act: 'enable' } }) : null,
        p.enabled && p.panel && state.view().panels ? button('pl_showPanel', p.name, () => leaveSettings(() => host.open(panelId(p.id))), { class: 'btn primary', dataset: { act: 'show' } }) : null,
        may && p.enabled && !p.needsProject ? button('pl_disable', p.name, () => disable(p), { dataset: { act: 'disable' } }) : null,
        p.damaged ? null : button('pl_look', p.name, () => reviewPlugin(p, { mode: 'look' }), { dataset: { act: 'look' } }),
        may ? button('pl_check', p.name, () => update(p), { dataset: { act: 'update' } }) : null,
        may ? button('remove', p.name, () => remove(p), { dataset: { act: 'remove' } }) : null));
  }
  const offer = (p) => h('li', { class: 'plugin-row', dataset: { plugin: p.id } }, h('div', { class: 'plugin-about' }, head(p)),
    h('div', { class: 'plugin-buttons' }, button('pl_install', p.name, () => install('catalog', p.id), { dataset: { act: 'install' } })));

  function render() {
    const view = state.view();
    intro.textContent = t('pl_intro');
    installed.querySelector('legend').textContent = t('pl_installed');
    catalog.querySelector('legend').textContent = t('pl_catalog');
    label.textContent = t('pl_location');
    browse.textContent = t('br_browse');
    hint.textContent = t('pl_locationHint');
    add.textContent = t(busy ? 'pl_working' : 'pl_install');
    add.disabled = busy;
    installed.hidden = !view;
    const more = view?.canChange ? view.catalog.filter((p) => !p.installed) : [];
    catalog.hidden = !more.length;
    form.hidden = !view?.canChange;
    reason.hidden = !view || view.canChange;
    if (!view) return;
    if (view.reason) reason.textContent = sayError(view.reason);
    none.textContent = t('pl_none');
    none.hidden = view.plugins.length > 0;
    // The focus stays on the button it was on, when that is still there.
    const at = document.activeElement?.closest?.('.plugin-row') && { plugin: document.activeElement.closest('.plugin-row').dataset.plugin, act: document.activeElement.dataset.act };
    list.replaceChildren(...view.plugins.map(row));
    list.hidden = !view.plugins.length;
    offers.replaceChildren(...more.map(offer));
    if (at) (document.querySelector(`.plugin-row[data-plugin="${at.plugin}"] [data-act="${at.act}"]`) || document.querySelector(`.plugin-row[data-plugin="${at.plugin}"] .btn`))?.focus({ preventScroll: true });
  }
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const where = location.value.trim();
    if (!where) { location.focus(); return; }
    alert.hidden = true;
    during(async () => {
      try {
        await install(typeOf(where), where);
        location.value = '';
      } catch (err) { alert.textContent = sayError(err); alert.hidden = false; }
    });
  });
  state.watch(() => { if (!busy) render(); });
  onLang(render);
  render();
  registerSection({ id: 'plugins', title: 'pl_title', icon: 'plugin', order: 105, build: (body) => body.append(intro, reason, installed, catalog, form),
    shown: () => state.load().catch((e) => { reason.textContent = sayError(e); reason.hidden = false; }) });
}

export function buildThemeRow(state) {
  const select = h('select', { id: 'set-theme' });
  const row = h('label', { class: 'field', hidden: true }, h('span', {}, h('span', { 'data-i18n': 'pl_theme', text: t('pl_theme') }), h('small', { 'data-i18n': 'pl_themeHint', text: t('pl_themeHint') })), select);
  function render() {
    const themes = state.view() ? themesIn(state.view().plugins) : [];
    row.hidden = !themes.length;
    select.replaceChildren(h('option', { value: '', text: t('pl_themeOwn') }), ...themes.map((p) => h('option', { value: p.id, text: p.name })));
    select.value = themes.some((p) => p.id === currentTheme()?.plugin) ? currentTheme().plugin : '';
  }
  select.addEventListener('change', () => { const plugin = state.find(select.value); chooseTheme(plugin ? themeOf(plugin) : null); });
  $('settings-appearance').querySelector('.set-title').after(row);
  state.watch(render);
  onTheme(render);
  onLang(render);
}
