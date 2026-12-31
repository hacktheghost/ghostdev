// Agents and models as every view shows them: the mark, the name, the model list, the picker.
import { h, setAttr } from '../core/dom.js';
import { get } from '../core/api.js';
import * as store from '../core/store.js';
import { addStrings, t } from '../i18n/index.js';
import { combobox } from '../ui/combobox.js';
import { resetText } from '../topbar/usage.js';
import { toMs } from '../core/format.js';
import strings from './i18n.js';
import { localId } from '../machines/ids.js';
import { can, contextText, featureLists, markOf, modelFacts, modelName as readable, quotaText } from './model.js';

addStrings(strings);

// "claude@machine" asks for the models of another machine; what an agent can do is the same.
export const agentById = (id) => store.data.agents.find((a) => a.id === localId(id)) || null;

/** The mark of an agent, 16 px. Decorative: its name is always written next to it. */
export function agentMark(id, extra = '') {
  const el = h('span', { class: ('ag-mark ' + extra).trim(), 'aria-hidden': 'true' });
  setMark(el, id);
  return el;
}
/** Points an existing mark at another agent; does nothing when it already shows it. */
export function setMark(el, id) {
  const mark = markOf(agentById(id), id);
  const sig = (mark.img || mark.letters) + mark.color;
  if (el.dataset.mark === sig) return;
  el.dataset.mark = sig;
  el.style.setProperty('--mark', mark.color);
  el.replaceChildren(mark.img ? h('img', { src: mark.img, alt: '', width: 16, height: 16, draggable: 'false' }) : mark.letters);
}

/** { ok, text }: whether an agent can do something, and the reason in words when not. */
export function ability(id, what) {
  const agent = agentById(id);
  const { ok, why } = can(agent, what);
  return { ok, text: ok ? '' : t(why, { agent: store.agentName(id) }) };
}

/** What its CLI can do, in one line; '' when nothing is known. */
export function featuresText(id) {
  const lists = featureLists(agentById(id));
  if (!lists) return '';
  const say = (key, keys) => (keys.length ? t(key, { list: keys.map((k) => t(k)).join(', ') }) : '');
  return [say('ag_featuresYes', lists.yes), say('ag_featuresNo', lists.no), say('ag_featuresUnknown', lists.unknown)].filter(Boolean).join(' ');
}

// ---- models ----

const lists = new Map();   // agent id -> { at, data }
const loading = new Map();
const listeners = new Set();
const FRESH_MS = 60000;
export const onModels = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };

/** The list of an agent as it was last loaded, or null. */
export const knownModels = (id) => lists.get(id)?.data || null;
// The limits changed: the shares in the lists are of before.
store.on('usage', () => { for (const known of lists.values()) known.at = 0; });

export async function loadModels(id, { force = false } = {}) {
  const known = lists.get(id);
  if (known && !force && Date.now() - known.at < FRESH_MS) return known.data;
  if (!loading.has(id)) {
    loading.set(id, get('agents/models', { agent: id }, { timeout: 25000 }).then((data) => {
      lists.set(id, { at: Date.now(), data });
      for (const fn of [...listeners]) fn(id);
      return data;
    }).catch(() => {
      lists.set(id, { at: Date.now(), data: known?.data || null });
      return known?.data || null;
    }).finally(() => loading.delete(id)));
  }
  return loading.get(id);
}
/** "GPT-6.2-Sol" for what the agent calls gpt-6.2-sol. Asks for the list the first time. */
export function modelName(agent, model) {
  if (!model) return '';
  if (agent && agent !== 'shell' && !lists.has(agent) && agentById(agent)) loadModels(agent);
  return readable(model, lists.get(agent)?.data?.models || []);
}

const hintOf = (m) => {
  const q = quotaText(m.quota);
  const reset = m.quota?.exhausted ? resetText({ resetsAt: toMs(m.quota.resetsAt), resetsDay: m.quota.resetsDay }) : '';
  return [contextText(m.context), q && t(q.key, q.vars), reset].filter(Boolean).join(' · ');
};

const factsText = (m, options) => modelFacts(m, options).map((f) => t(f.key, f.vars)).join(' · ');

/**
 * What a permission mode is for an agent of a model provider, where it is not what its name says
 * elsewhere, or null: auto mode needs a Claude model, and skipping every check is accepted once.
 */
export function modeNote(id, mode) {
  const def = agentById(id);
  const p = def?.modelProvider;
  if (!p?.autoMode) return null;
  if (mode === 'auto' && !p.autoMode.real) return t('pv_modeAuto', { name: def.name });
  return mode === 'yolo' ? t('pv_modeYolo', { cli: p.driverName }) : null;
}

/**
 * Turns a text field into the model picker: the agent's models, free text for any other.
 * `agent()` says whose; call the returned `sync()` when that changes. `mode()` is the permission
 * mode chosen beside it, if there is one: `tell()` when that changes.
 */
export function modelPicker(input, { agent, mode = () => null, label = t('model'), onPick } = {}) {
  let options = [];
  let listed = null; // whose models the options are
  const box = combobox(input, { label, getOptions: () => options, onPick: (...args) => { onPick?.(...args); tellProvider(); } });
  const note = h('span', { class: 'ag-model-note field-hint', hidden: true });
  async function sync() {
    const id = agent();
    if (id !== listed) { options = []; note.hidden = true; about.hidden = true; box.refresh(); }
    listed = id;
    tellProvider();
    if (!id || !can(agentById(id), 'model').ok) return;
    const data = await loadModels(id);
    if (agent() !== id || !data) return;
    options = data.models.map((m) => ({ value: m.id, text: m.name, hint: hintOf(m), detail: factsText(m, { context: false }), out: !!m.quota?.exhausted }));
    models = data.models;
    tellProvider();
    note.textContent = !options.length ? t('ag_modelsNone') : data.source === 'cli' || data.source === 'provider' ? '' : t('ag_modelsTable', { date: data.verified });
    note.hidden = !note.textContent;
    setAttr(input, 'title', note.textContent || null);
    box.refresh();
  }
  // A model provider: what it runs in, who is paid, and what does not work with it.
  const about = h('div', { class: 'ag-provider-note field-hint', hidden: true });
  const after = input.closest('.combo') || input;
  let models = [];
  function tellProvider() {
    const agent_ = agentById(agent());
    const p = agent_?.modelProvider;
    about.hidden = !p;
    if (!p) { models = []; return; }
    if (!about.isConnected && after.parentElement) after.after(about);
    const model = models.find((m) => m.id === (input.value.trim() || p.model));
    const open = about.querySelector('details')?.open;
    const about_ = modeNote(agent(), mode());
    about.replaceChildren(about_ ? h('p', { class: 'pv-mode', role: 'status', text: about_ }) : '',
      h('p', { text: t(p.local ? 'pv_pickLocal' : 'pv_pick', { cli: p.driverName, name: agent_.name }) }),
      model?.vision === false ? h('p', { class: 'warn', text: t('pv_blind', { model: model.name }) }) : '',
      p.notes.length ? h('details', { class: 'pv-notes', open }, h('summary', { text: t('pv_limits') }), h('ul', {}, p.notes.map((n) => h('li', { text: t('pv_n_' + n.code, n.params) })))) : '');
  }
  input.addEventListener('input', tellProvider);
  input.addEventListener('change', tellProvider);
  input.addEventListener('focus', sync); // a limit may have been reached since
  sync();
  return { sync, note, tell: tellProvider };
}
