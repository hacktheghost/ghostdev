// Settings, Agent browser: where its pages may go, and whether agents may run JavaScript there.
import { $, h, setText } from '../core/dom.js';
import { get, post } from '../core/api.js';
import { has, onLang, t } from '../i18n/index.js';
import { fail, toast } from '../ui/toast.js';
import { errorKey, readList } from './model.js';

const MODES = ['workspace', 'allowlist', 'anywhere'];

export function buildSettings() {
  const pop = $('settings-pop');
  if (!pop || $('ab-settings')) return;
  let state = null;
  const label = (key) => h('span', { dataset: { abText: key } });
  const mode = h('select', { id: 'ab-set-mode' }, MODES.map((m) => h('option', { value: m })));
  const warn = h('p', { class: 'note', dataset: { abText: 'ab_anywhereWarn' }, hidden: true });
  const list = h('textarea', { id: 'ab-set-allow', rows: '6', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', 'aria-describedby': 'ab-set-allow-hint' });
  const save = h('button', { type: 'button', class: 'btn', dataset: { abText: 'ab_setSave' } });
  const reset = h('button', { type: 'button', class: 'btn', dataset: { abText: 'ab_setReset' } });
  const evaluate = h('input', { type: 'checkbox', id: 'ab-set-eval' });
  const allow = h('div', { class: 'ab-set-allow' },
    h('label', { class: 'field-label', for: 'ab-set-allow', dataset: { abText: 'ab_setAllow' } }), list,
    h('p', { class: 'field-hint', id: 'ab-set-allow-hint', dataset: { abText: 'ab_setAllowHint' } }),
    h('div', { class: 'ab-set-actions' }, save, reset));
  const none = h('p', { class: 'note', hidden: true });
  const box = h('fieldset', { id: 'ab-settings', class: 'ab-settings', hidden: true }, h('legend', { class: 'field-label', dataset: { abText: 'ab_setTitle' } }), none,
    h('label', { class: 'field' }, label('ab_setMode'), mode), warn, allow,
    h('label', { class: 'field check' }, h('span', {}, label('ab_setEval'), h('small', { dataset: { abText: 'ab_setEvalHint' } })), evaluate));
  (pop.querySelector('#set-agents') || pop.lastElementChild).before(box);

  const text = () => (state?.allow || []).join('\n');
  function render() {
    for (const node of box.querySelectorAll('[data-ab-text]')) setText(node, t(node.dataset.abText));
    for (const option of mode.options) option.textContent = t('ab_mode_' + option.value);
    box.hidden = !state;
    if (!state) return;
    none.hidden = state.available;
    setText(none, state.available ? '' : `${t('ab_none')}. ${t('ab_none_' + (state.reason || 'missing'))}`);
    mode.value = state.mode;
    warn.hidden = state.mode !== 'anywhere';
    allow.hidden = state.mode === 'workspace';
    evaluate.checked = state.eval;
    save.disabled = readList(list.value).join('\n') === text();
    reset.disabled = text() === (state.defaults || []).join('\n') && save.disabled;
  }
  async function change(body, { refill = false } = {}) {
    try {
      state = await post('browser/settings', body);
      if (refill) { list.value = text(); toast(t('ab_setSaved')); }
    } catch (e) {
      const said = errorKey(e, has);
      if (said) toast(t(said.key, said.vars), 'error'); else fail(e);
    }
    render();
  }
  mode.addEventListener('change', () => change({ mode: mode.value }));
  evaluate.addEventListener('change', () => change({ eval: evaluate.checked }));
  list.addEventListener('input', render);
  save.addEventListener('click', () => change({ allow: readList(list.value) }, { refill: true }));
  reset.addEventListener('click', () => change({ allow: null }, { refill: true }));
  // Read when the settings open. A list being edited is left as it is.
  pop.addEventListener('toggle', async (e) => {
    if (e.newState !== 'open') return;
    const edited = state && readList(list.value).join('\n') !== text();
    try { state = await get('browser/settings', null, { expect: 'any' }); } catch (err) { return; } // a server without it shows nothing
    if (!edited) list.value = text();
    render();
  });
  onLang(render);
  render();
}
