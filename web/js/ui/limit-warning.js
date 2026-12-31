// What a dialog that starts agents says when the limit of the chosen model is reached: which
// one, until when, and the models that still have room, one press away.
import { h, icon } from '../core/dom.js';
import * as store from '../core/store.js';
import { knownModels, loadModels } from '../agents/index.js';
import { t } from '../i18n/index.js';
import { launchWarning } from '../topbar/limits-model.js';
import { limitName, resetText } from '../topbar/usage.js';

const asked = new WeakMap(); // box -> what it was last filled for

// Fills `box` (an element with role=status) for this agent and model. pick(model) is called
// with a suggested one.
export function showLimitWarning(box, { agent, model, pick }) {
  const request = { agent, model, pick };
  asked.set(box, request);
  const models = agent ? knownModels(agent) : null;
  // Which models belong to the limit is in the agent's list: again once that is here.
  if (agent && !models) loadModels(agent).then((data) => { if (data && asked.get(box) === request) showLimitWarning(box, request); });
  const w = agent ? launchWarning(store.data.usage?.services || [], agent, model, models) : null;
  const key = w ? [w.kind, w.limit.id, w.limit.resetsAt, ...w.suggestions].join('|') : '';
  if (box.dataset.shown === key) return;
  box.dataset.shown = key;
  box.hidden = !w;
  if (!w) { box.replaceChildren(); return; }
  const name = w.limit.model || (w.limit.bucket ? `${w.limit.bucket}, ${limitName(w.limit)}` : limitName(w.limit));
  const text = t(w.kind === 'model' ? 'warnModel' : w.kind === 'all' ? 'warnAll' : 'warnDefault', { name });
  box.replaceChildren(icon('blocked'), h('span', { class: 'limit-warning-text', text: [text, resetText(w.limit)].filter(Boolean).join(' ') }),
    ...(w.suggestions.length ? [h('span', { class: 'limit-warning-picks' }, h('span', { text: t('warnTry') }),
      w.suggestions.map((m) => h('button', { type: 'button', class: 'btn', text: m, onclick: () => pick(m) })))] : []));
}
