// How an installation or update ended: a card over the workbench, beside the terminal that ran
// it. A failure has its cause in plain words and what can be done about it; pressing one of
// those opens the same dialog as any installation, so nothing runs without being shown first.
import { h, icon, iconButton } from '../core/dom.js';
import { get, post } from '../core/api.js';
import * as store from '../core/store.js';
import { refresh } from '../core/live.js';
import { has, onLang, t } from '../i18n/index.js';
import { copyWithToast } from '../ui/clipboard.js';
import { fail } from '../ui/toast.js';
import { serviceMark } from '../ui/service-mark.js';
import { startSetup } from './agent-setup.js';
import { causeText, methodKey, remedies } from './setup-model.js';
import { onSetup, setState, setupState, watchSetup } from './setup-state.js';

let el = null;
let drawn = '';

// The one to show: the last that has something to say.
export const cardOf = (state) => state.runs.filter((r) => ['checking', 'ok', 'failed'].includes(r.state)).pop() || null;

const say = ({ key, vars }) => t(key, vars);
const close = (run) => post('agents/setup-dismiss', { session: run.session }).then(watchSetup, fail);

async function closeTerminal(run) {
  try { await post('sessions/kill', { s: run.session }); } catch (e) { if (e.status !== 404) { fail(e); return; } }
  refresh('sessions');
  close(run);
}

async function again(run, method) {
  if (await startSetup({ id: run.agent, name: run.name }, run.action, method)) close(run);
}

function failure(run) {
  const also = run.also.map((c) => h('p', { class: 'as-cause', text: say(causeText(c.cause, c.params, has)) }));
  const unknown = !has('as_c_' + run.cause) || run.cause === 'unknown';
  const details = [`${run.name}: ${run.command}`, `exit ${run.exit}`, '', run.detail].join('\n');
  return [
    h('p', { class: 'as-cause', role: 'status', id: 'as-cause', text: say(causeText(run.cause, run.params, has)) }), also,
    h('div', { class: 'as-remedies' }, remedies(run).map((r, i) => h('button', {
      type: 'button', class: 'btn' + (i ? '' : ' primary'), 'data-method': r.method, text: t(r.again ? 'as_retry' : methodKey('go', r.method)), onclick: () => again(run, r.method),
    }))),
    run.detail ? h('details', { class: 'as-details', open: unknown }, h('summary', { text: t('as_details') }), h('pre', { class: 'mono', tabindex: '0', text: run.detail })) : null,
    h('div', { class: 'as-tools' },
      h('button', { type: 'button', class: 'btn', text: t('as_copyDetails'), onclick: () => copyWithToast(details) }),
      h('button', { type: 'button', class: 'btn', text: t('as_copyCommand'), onclick: () => copyWithToast(run.command) }),
      h('a', { class: 'btn', href: run.docs, target: '_blank', rel: 'noopener noreferrer' }, icon('link'), h('span', { text: t('as_docs') }))),
  ];
}

function draw(state) {
  const run = cardOf(state);
  const key = run ? JSON.stringify([run.session, run.startedAt, run.state]) : '';
  if (key === drawn) return;
  drawn = key;
  el?.remove();
  el = null;
  if (!run) return;
  const update = run.action === 'update';
  const title = run.state === 'failed'
    ? t(run.exit === 0 && run.cause !== 'notOnPath' ? 'as_failStart' : update ? 'as_failUpdate' : 'as_failInstall', { name: run.name })
    : t(update ? 'agentUpdateName' : 'agentInstallName', { name: run.name });
  const fold = iconButton('chevron', t('acc_fold'), () => {
    fold.setAttribute('aria-expanded', String(!el.classList.toggle('is-folded')));
  }, 'acc-fold');
  fold.setAttribute('aria-expanded', 'true');
  const body = run.state === 'checking' ? h('p', { role: 'status', text: t('as_checkingEnd') })
    : run.state === 'failed' ? failure(run)
      : [h('p', { class: 'acc-end ok', role: 'status' }, icon('check'), h('span', { text: t(!run.version ? 'as_okPlain' : update ? 'as_okUpdate' : 'as_okInstall', { name: run.name, version: run.version }) })),
        h('button', { type: 'button', class: 'btn', id: 'as-close-terminal', text: t('as_closeTerminal'), onclick: () => closeTerminal(run) })];
  el = h('section', { class: `acc-flow as-card is-${run.state}`, id: 'agent-setup-card', role: 'region', 'aria-label': title },
    h('div', { class: 'acc-flow-head' }, serviceMark(run.agent, run.name, 'bar'), h('h2', { text: title }), fold, iconButton('x', t('close'), () => close(run))),
    h('div', { class: 'acc-flow-body' }, body));
  document.body.append(el);
}

// What is installed changed: every list of agents is told.
const ends = new Set();
async function noticeEnds(state) {
  const fresh = state.runs.filter((r) => ['ok', 'failed', 'closed'].includes(r.state) && !ends.has(r.session + r.startedAt));
  for (const r of fresh) ends.add(r.session + r.startedAt);
  if (fresh.length) try { store.setAgents(await get('agents')); } catch (e) { /* the next time the list is opened */ }
}

export function initSetupCard() {
  onSetup((state) => { draw(state); noticeEnds(state); });
  onLang(() => { drawn = ''; if (setupState()) setState(setupState()); });
  watchSetup();
}
