// Settings, Model providers: the ones that are set up, adding one in three steps, and its form.
// The key is typed here and never comes back: the server only tells its last four characters.
// What was spent and what is left is providers-billing.js.
import { h, icon, iconButton } from '../core/dom.js';
import { get, post } from '../core/api.js';
import { refresh, subscribe } from '../core/live.js';
import { isOwner } from '../core/role.js';
import { compact } from '../core/format.js';
import { lang, onLang, t } from '../i18n/index.js';
import { askDialog, createDialog, dialogHead, dialogShowing, openDialog } from '../ui/dialog.js';
import { fail, sayError, toast } from '../ui/toast.js';
import { serviceMark } from '../ui/service-mark.js';
import { registerSection } from './surface.js';
import { amount, modelOf, modelsFromText, money, stateOf, TONES } from './providers-model.js';
import { openBilling } from './providers-billing.js';
import { setOpenBilling } from '../topbar/usage.js';

let view = null;   // GET /providers, as last read
const drawn = new Set(); // what redraws when it changes
export const cash = (n, currency) => money(n, lang(), currency);

async function load() {
  if (!isOwner()) return null;
  view = await get('providers');
  for (const fn of [...drawn]) fn();
  return view;
}
const byId = (id) => view?.providers.find((p) => p.id === id) || null;
const link = (href, text) => (href ? h('a', { href, target: '_blank', rel: 'noopener noreferrer', text }) : null);
const field = (label, control, hint) => h('label', { class: 'field-block' }, h('span', { class: 'field-label', text: label }), control, hint ? h('span', { class: 'field-hint', text: hint }) : null);
const input = (id, value = '', more = {}) => { const el = h('input', { type: 'text', id, spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', ...more }); el.value = value ?? ''; return el; };
const moneyInput = (id, value) => input(id, value, { inputmode: 'decimal', class: 'pv-money' });
const keyInput = (id, placeholder) => h('input', { type: 'password', id, class: 'mono', autocomplete: 'off', spellcheck: 'false', autocapitalize: 'off', placeholder });
const select = (id, options, value) => {
  const el = h('select', { id }, options.map(([v, text, disabled]) => h('option', { value: v, text, disabled })));
  el.value = value;
  return el;
};
export const providerMark = (p, where = 'card') => serviceMark(p.mark || p.id, p.name, where);

// ---- the section ----------------------------------------------------------------------

function card(p) {
  const state = stateOf(p);
  const model = p.models.find((m) => m.id === p.model);
  const main = p.balance.list?.find((b) => b.currency === 'USD') || p.balance.list?.[0];
  const figure = (label, value, more, tone) => h('div', { class: ('pv-figure ' + (tone || '')).trim() }, h('dt', { text: label }), h('dd', {}, h('strong', { text: value }), more ? h('span', { text: more }) : null));
  const cap = p.caps.day === null ? t('pv_noCap') : t('pv_ofCap', { cap: cash(p.caps.day) });
  return h('li', { class: 'pv-card', 'data-provider': p.id },
    h('div', { class: 'acc-head' }, h('span', { class: 'acc-mark' }, providerMark(p)),
      h('span', { class: 'acc-title' }, h('h3', { text: p.name }), h('span', { class: 'acc-provider', text: t('pv_runsIn', { model: model?.name || p.model, cli: p.drivers.find((d) => d.id === p.driverInUse)?.name }) })),
      h('span', { class: ('chip ' + TONES[state]).trim(), text: t('pv_state_' + state) }), iconButton('edit', t('pv_editOf', { name: p.name }), () => openEditor(p.id))),
    p.local ? null : h('dl', { class: 'pv-figures' },
      figure(t('pv_today'), p.budget.priced ? cash(p.budget.day.spent) : '—', p.budget.priced ? cap : null, p.budget.by === 'day' ? 'is-' + p.budget.state : ''),
      figure(t('pv_month'), p.budget.priced ? cash(p.budget.month.spent) : '—', p.budget.priced && p.caps.month !== null ? t('pv_ofCap', { cap: cash(p.caps.month) }) : null, p.budget.by === 'month' ? 'is-' + p.budget.state : ''),
      p.balance.supported ? figure(t('pv_balance'), main ? cash(main.total, main.currency) : '—', p.balance.low ? t('pv_low_now') : null, p.balance.low ? 'is-warn' : '') : null),
    state === 'noCli' ? h('p', { class: 'note', text: t('pv_needCli', { cli: p.drivers.map((d) => d.name).join(' / ') }) }) : null,
    !p.budget.priced ? h('p', { class: 'field-hint', text: t('pv_noPrices') }) : null,
    h('div', { class: 'pv-actions' },
      h('button', { type: 'button', class: 'btn pv-billing-button', text: t('pv_billing'), onclick: () => openBilling(p.id) }),
      h('span', { class: 'field-hint', text: p.key ? t('pv_keyEnds', { last4: p.key.last4 }) : '' })));
}

function buildSection(body) {
  const list = h('ul', { class: 'pv-list', id: 'pv-list' });
  const none = h('p', { class: 'field-hint', id: 'pv-none' });
  const intro = h('p', { class: 'field-hint', 'data-names': 'DeepSeek Kimi Moonshot Z.ai GLM OpenRouter Ollama LM Studio API key' });
  const add = h('button', { type: 'button', class: 'btn primary', id: 'pv-add', onclick: () => openAdd() }, icon('plus'), h('span'));
  const draw = () => {
    intro.textContent = t('pv_intro');
    none.textContent = view ? t('pv_none') : t('loading');
    none.hidden = !!view?.providers.length;
    add.lastChild.textContent = t('pv_add');
    list.replaceChildren(...(view?.providers || []).map(card));
  };
  body.append(intro, list, none, add);
  drawn.add(draw);
  onLang(draw);
  draw();
}

// ---- the connection test ------------------------------------------------------------------

// `onTested(ok)`; `retype`: a key that is refused can be typed again right there.
function testBox(id, { onTested, retype = false } = {}) {
  const result = h('div', { class: 'pv-result', role: 'status' });
  const button = h('button', { type: 'button', class: 'btn', id: 'pv-test', text: t('pv_test') });
  const p = byId(id);
  const again = () => {
    const key = keyInput('pv-key-again', 'sk-…');
    key.setAttribute('aria-label', t('pv_key'));
    const send = async () => {
      if (!key.value.trim()) { key.focus(); return; }
      try { await post('providers/key', { id, key: key.value.trim() }); key.value = ''; button.click(); } catch (e) { fail(e); }
    };
    key.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); send(); } });
    return h('div', { class: 'pv-again' }, key, h('button', { type: 'button', class: 'btn', id: 'pv-again', text: t('pv_useKey'), onclick: send }));
  };
  button.addEventListener('click', async () => {
    button.disabled = true;
    result.className = 'pv-result';
    result.replaceChildren(h('p', { text: t('pv_testing') }));
    try {
      const r = await post('providers/test', { id }, { timeout: 40000 });
      const model = byId(id)?.models.find((m) => m.id === r.model)?.name || r.model;
      result.classList.add(r.ok ? 'is-ok' : 'is-bad');
      result.dataset.code = r.ok ? 'ok' : r.code;
      if (r.ok) {
        const facts = t('pv_testFacts', { time: r.ms < 1000 ? `${r.ms} ms` : `${(r.ms / 1000).toFixed(1)} s`, tokens: compact(r.tokens.hit + r.tokens.miss + r.tokens.out), cost: p.local ? t('pv_free') : r.usd === null ? t('pv_costUnknown') : cash(r.usd) });
        result.replaceChildren(h('p', {}, icon('check'), h('strong', { text: t('pv_testOk', { model }) })), r.text ? h('blockquote', { text: r.text }) : null, h('p', { class: 'field-hint', text: facts }));
      } else {
        result.replaceChildren(h('p', {}, icon('blocked'), h('span', { text: t('pv_e_' + r.code) })), ...(r.detail ? [h('p', { class: 'field-hint', text: t('pv_said', { detail: r.detail }) })] : []),
          ...(r.code === 'noBalance' && p.links.topUp ? [h('p', {}, link(p.links.topUp, t('pv_topUp')))] : []));
      }
      if (!r.ok && retype && r.code === 'badKey') { result.append(again()); }
      onTested?.(r.ok);
      load().catch(() => {});
    } catch (e) { result.classList.add('is-bad'); result.replaceChildren(h('p', { text: sayError(e) })); }
    button.disabled = false;
  });
  return h('div', { class: 'pv-test' }, h('p', { class: 'field-hint', text: t('pv_testHint', { model: p.models.find((m) => m.id === p.model)?.name || p.model }) }), button, result);
}

// ---- adding one, in three steps ---------------------------------------------------------------

export async function openAdd() {
  if (dialogShowing('pv-add-dialog')) return;
  try { if (!view) await load(); } catch (e) { fail(e); return; }
  const step = h('p', { class: 'field-hint pv-step' });
  const body = h('div', { class: 'form-body' });
  const foot = h('div', { class: 'form-actions' });
  const dialog = createDialog('modal form-dialog', body, foot);
  dialog.id = 'pv-add-dialog';
  dialog.prepend(dialogHead(t('pv_add'), dialog, 'pv-add-title'));
  dialog.setAttribute('aria-labelledby', 'pv-add-title');
  const page = (n, title, content, buttons) => {
    dialog.dataset.step = n;
    step.textContent = t('pv_step', { n });
    body.replaceChildren(h('div', {}, step, h('h3', { text: title })), ...content.filter(Boolean));
    foot.replaceChildren(...buttons.filter(Boolean));
    foot.hidden = !foot.childElementCount;
    body.scrollTop = 0;
  };

  function choose() {
    page(1, t('pv_step1'), [h('ul', { class: 'pv-catalog' }, view.catalog.map((c) => h('li', {}, h('button', { type: 'button', class: 'pv-offer', 'data-preset': c.id, onclick: () => fill(c) },
      h('span', { class: 'acc-mark' }, c.id === 'other' ? icon('plus') : providerMark(c)),
      h('span', { class: 'acc-title' }, h('strong', { text: c.id === 'other' ? t('pv_other') : c.name }),
        h('span', { class: 'acc-provider', text: c.id === 'other' ? t('pv_otherHint') : c.local ? t('pv_local') : c.models.map((m) => m.name).join(', ') })), icon('chevron')))))], []);
    body.querySelector('.pv-offer')?.focus();
  }

  function fill(c) {
    const other = c.id === 'other';
    const typed = other || c.local;
    const key = keyInput('pv-key', c.needsKey ? 'sk-…' : '');
    const name = input('pv-name', other ? '' : c.name);
    const anthropic = input('pv-anthropic', c.api.anthropic, { class: 'mono', placeholder: 'https://…/anthropic' });
    const openai = input('pv-openai', c.api.openai, { class: 'mono', placeholder: 'https://…/v1' });
    const models = h('textarea', { id: 'pv-models', class: 'mono', rows: '3', spellcheck: 'false' });
    const day = moneyInput('pv-cap-day', c.caps.day);
    const month = moneyInput('pv-cap-month', c.caps.month);
    const priced = c.models.some((m) => m.price);
    const alert = h('div', { class: 'form-error', role: 'alert', hidden: true });
    const next = h('button', { type: 'submit', class: 'btn primary', id: 'pv-next', form: 'pv-form', text: t('pv_continue') });
    const form = h('form', { id: 'pv-form', class: 'agent-form', novalidate: true },
      h('div', { class: 'pv-chosen' }, h('span', { class: 'acc-mark' }, other ? icon('plus') : providerMark(c)), h('strong', { text: other ? t('pv_other') : c.name }),
        h('span', { class: 'pv-links' }, link(c.docs, t('pv_docs')), link(c.pricing, t('pv_pricing')), link(c.privacy, t('pv_privacy')))),
      typed ? field(t('pv_name'), name) : null,
      typed ? field(t('pv_urlAnthropic'), anthropic) : null, typed ? field(t('pv_urlOpenai'), openai, t('pv_urlHint')) : null,
      typed ? field(t('pv_modelIds'), models, t('pv_modelIdsHint')) : null,
      h('div', { class: 'field-block' }, h('label', { class: 'field-label', for: 'pv-key', text: t('pv_key') }), key,
        h('span', { class: 'field-hint' }, c.needsKey ? t('pv_keyKept') + ' ' : t('pv_keyOptional'), c.keys ? link(c.keys, t('pv_getKey')) : null)),
      c.local ? null : h('div', { class: 'field-row' }, field(t('pv_capDay'), day), field(t('pv_capMonth'), month)),
      c.local ? null : h('p', { class: 'field-hint', text: priced ? t('pv_capHint') : t('pv_noPrices') }),
      c.local ? null : h('p', { class: 'note', text: t(c.country === 'CN' ? 'pv_sentCN' : 'pv_sent', { name: other ? t('pv_other') : c.name }) }),
      c.readOn ? h('p', { class: 'field-hint', text: t('pv_readOn', { date: c.readOn }) }) : null, alert);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (c.needsKey && !key.value.trim()) { key.focus(); return; }
      next.disabled = true;
      alert.hidden = true;
      const payload = { preset: c.id, key: key.value.trim() || undefined };
      if (typed) Object.assign(payload, { name: name.value, api: { anthropic: anthropic.value, openai: openai.value }, models: modelsFromText(models.value) });
      if (!c.local) payload.caps = { day: amount(day.value), month: amount(month.value) };
      try {
        const made = await post('providers/save', payload);
        key.value = ''; // never kept in the page
        await load();
        tryIt(made.id);
      } catch (err) {
        alert.hidden = false;
        alert.textContent = sayError(err);
        alert.scrollIntoView({ block: 'nearest' });
        next.disabled = false;
      }
    });
    page(2, t(c.needsKey ? 'pv_step2' : 'pv_step2Local'), [form], [h('button', { type: 'button', class: 'btn', text: t('pv_back'), onclick: choose }), next]);
    (typed && other ? name : typed ? models : key).focus();
  }

  function tryIt(id) {
    const p = byId(id);
    const installed = p.drivers.some((d) => d.installed);
    // Ready is said once it has answered, not before.
    const ready = h('p', { class: installed ? 'pv-ready' : 'note', hidden: installed, text: installed ? t('pv_ready', { name: p.name }) : t('pv_needCli', { cli: p.drivers.map((d) => d.name).join(' / ') }) });
    page(3, t('pv_step3'), [testBox(id, { retype: true, onTested: (ok) => { if (installed) ready.hidden = !ok; } }), ready, notesList(p)],
    [h('button', { type: 'button', class: 'btn primary', id: 'pv-done', text: t('pv_done'), onclick: () => dialog.close() })]);
    body.querySelector('#pv-test').focus();
  }

  openDialog(dialog);
  choose();
}

/** What does not work with a provider, as a list that opens. */
export function notesList(p) {
  const notes = p.notes || [];
  if (!notes.length) return null;
  return h('details', { class: 'pv-notes' }, h('summary', { text: t('pv_limits') }), h('ul', {}, notes.map((n) => h('li', { 'data-note': n.code, text: t('pv_n_' + n.code, n.params) }))));
}

// ---- its form -----------------------------------------------------------------------------------

export function openEditor(id) {
  const p = byId(id);
  if (!p || dialogShowing('pv-edit-dialog')) return;
  const name = input('pe-name', p.name, { maxlength: '60' });
  const key = keyInput('pe-key', p.key ? t('pv_keyReplace', { last4: p.key.last4 }) : p.needsKey ? 'sk-…' : t('pv_keyOptional'));
  const recommended = (p.drivers.find((d) => d.installed) || p.drivers[0]).name;
  const driver = select('pe-driver', [['', t('pv_driverAuto', { cli: recommended })], ...p.drivers.map((d) => [d.id, d.installed ? d.name : t('pv_driverMissing', { cli: d.name })])], p.driver || '');
  const names = p.models.map((m) => [m.id, m.name]);
  const model = select('pe-model', names, p.model);
  const small = select('pe-small', [['', t('pv_same')], ...names], p.roles.small || '');
  const sub = select('pe-sub', [['', t('pv_same')], ...names], p.roles.subagent || '');
  const day = moneyInput('pe-cap-day', p.caps.day), month = moneyInput('pe-cap-month', p.caps.month), low = moneyInput('pe-low', p.lowBalance);
  const check = (cid, label, on) => { const box = h('input', { type: 'checkbox', id: cid }); box.checked = on; return [box, h('label', { class: 'check-row' }, box, h('span', { text: label }))]; };
  const [offPeak, offPeakRow] = check('pe-offpeak', t('pv_offPeak'), p.offPeakAutomations);
  const [enabled, enabledRow] = check('pe-enabled', t('pv_enabled'), p.enabled);
  const anthropic = input('pe-anthropic', p.api.anthropic, { class: 'mono' }), openai = input('pe-openai', p.api.openai, { class: 'mono' });

  const rows = h('div', { class: 'pv-models', role: 'group', 'aria-label': t('pv_modelsAndPrices') });
  const addRow = (m = { id: '' }) => {
    const cell = (key, value, more = {}) => h('label', { class: 'field-block pv-c-' + key }, h('span', { class: 'field-label', text: t('pv_m_' + key) }), input(null, value, { 'data-field': key, ...more }));
    const images = select(null, [['', '?'], ['yes', t('pv_yes')], ['no', t('pv_no')]], m.vision === true ? 'yes' : m.vision === false ? 'no' : '');
    images.dataset.field = 'vision';
    const dec = { inputmode: 'decimal' };
    const row = h('div', { class: 'pv-model' }, cell('id', m.id, { class: 'mono' }), cell('context', m.context, { inputmode: 'numeric' }), cell('in', m.price?.in, dec), cell('cached', m.price?.cached, dec), cell('out', m.price?.out, dec),
      h('label', { class: 'field-block pv-c-images' }, h('span', { class: 'field-label', text: t('pv_m_images') }), images),
      iconButton('trash', t('pv_m_remove'), () => row.remove(), 'danger'));
    row.before_ = m;
    rows.append(row);
  };
  p.models.forEach(addRow);

  const alert = h('div', { class: 'form-error', role: 'alert', hidden: true });
  const save = h('button', { type: 'submit', class: 'btn primary', id: 'pe-save', form: 'pe-form', text: t('save') });
  const form = h('form', { id: 'pe-form', class: 'agent-form', novalidate: true },
    h('div', { class: 'field-row' }, field(t('pv_name'), name), field(t('pv_defaultModel'), model)),
    h('div', { class: 'field-block' }, h('label', { class: 'field-label', for: 'pe-key', text: t('pv_key') }), key, h('span', { class: 'field-hint' }, t('pv_keyKept') + ' ', link(p.links.keys, t('pv_getKey')))),
    p.drivers.length > 1 ? field(t('pv_driver'), driver, t('pv_driverHint')) : null,
    p.local ? null : h('div', { class: 'field-row' }, field(t('pv_capDay'), day), field(t('pv_capMonth'), month)),
    p.local ? null : h('p', { class: 'field-hint', text: p.budget.priced ? t('pv_capHint') : t('pv_noPrices') }),
    p.balance.supported ? field(t('pv_low'), low, t('pv_lowHint')) : null,
    p.peak ? offPeakRow : null, enabledRow,
    h('details', { class: 'pv-more' }, h('summary', { text: t('pv_modelsAndPrices') }), h('p', { class: 'field-hint' }, t('pv_pricesHint') + ' ', p.readOn ? t('pv_readOn', { date: p.readOn }) + ' ' : null, link(p.links.pricing, t('pv_pricing'))),
      rows, h('button', { type: 'button', class: 'btn', text: t('pv_m_add'), onclick: () => { addRow(); rows.lastChild.querySelector('input').focus(); } }),
      h('div', { class: 'field-row' }, field(t('pv_smallModel'), small), field(t('pv_subModel'), sub))),
    h('details', { class: 'pv-more' }, h('summary', { text: t('pv_addresses') }), field(t('pv_urlAnthropic'), anthropic), field(t('pv_urlOpenai'), openai, t('pv_urlHint'))),
    notesList(p), testBox(id), alert);
  const foot = h('div', { class: 'form-actions' },
    h('button', { type: 'button', class: 'btn danger pv-remove', id: 'pe-remove', text: t('pv_remove'), onclick: async () => {
      if (!await askDialog({ title: t('pv_removeTitle', { name: p.name }), body: t('pv_removeBody'), okLabel: t('pv_remove'), danger: true })) return;
      try { await post('providers/remove', { id }); dialog.close(); await load(); } catch (e) { fail(e); }
    } }),
    h('button', { type: 'button', class: 'btn', text: t('cancel'), onclick: () => dialog.close() }), save);
  const dialog = createDialog('modal form-dialog pv-wide', h('div', { class: 'form-body' }, form), foot);
  dialog.id = 'pv-edit-dialog';
  dialog.prepend(dialogHead(t('pv_editOf', { name: p.name }), dialog, 'pv-edit-title'));
  dialog.setAttribute('aria-labelledby', 'pv-edit-title');

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    save.disabled = true;
    alert.hidden = true;
    const models = [...rows.children].map((row) => {
      const at = (f) => row.querySelector(`[data-field="${f}"]`).value;
      return modelOf({ id: at('id'), context: at('context'), in: at('in'), cached: at('cached'), out: at('out'), vision: at('vision') }, row.before_);
    }).filter((m) => m.id);
    const has = (v) => models.some((m) => m.id === v);
    try {
      await post('providers/save', {
        id, name: name.value, key: key.value.trim() || undefined, driver: driver.value || null, model: has(model.value) ? model.value : undefined, models,
        roles: { small: small.value || undefined, subagent: sub.value || undefined }, caps: { day: amount(day.value), month: amount(month.value) }, lowBalance: amount(low.value),
        offPeakAutomations: offPeak.checked, enabled: enabled.checked, api: { anthropic: anthropic.value, openai: openai.value },
      });
      key.value = '';
      dialog.close();
      toast(t('pv_saved'));
      await load();
    } catch (err) {
      alert.hidden = false;
      alert.textContent = sayError(err);
      alert.scrollIntoView({ block: 'nearest' });
    }
    save.disabled = false;
  });
  openDialog(dialog);
}

export function initProviders(when) {
  registerSection({ id: 'providers', title: 'pv_title', icon: 'globe', order: 55, when, build: buildSection, shown: () => { load().catch(fail); } });
  setOpenBilling(openBilling);
  let timer = null;
  subscribe('providers', () => {
    refresh('agents'); // one more or one less to pick, or another model
    if (!view) return;
    clearTimeout(timer); timer = setTimeout(() => load().catch(() => {}), 300);
  });
}
