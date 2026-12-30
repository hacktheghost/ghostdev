// A sign-in or sign-out while its terminal is open: a card over the workbench with what the
// program asks for (its page, its one-time code), and how it ended. The program does the
// signing in; codes from its page are typed into its own terminal, never into this card.
import { h, icon, iconButton } from '../core/dom.js';
import { get, post } from '../core/api.js';
import { refresh, subscribe } from '../core/live.js';
import { t } from '../i18n/index.js';
import { createDialog, openDialog } from '../ui/dialog.js';
import { copyWithToast } from '../ui/clipboard.js';
import { fail } from '../ui/toast.js';
import { serviceMark } from '../ui/service-mark.js';
import * as wb from '../workbench/index.js';
import { defaultMode, flowSteps, hasTwoModes } from './accounts-model.js';

const POLL_MS = 1200;
let shown = null; // { session, el, stop }

// Says which command will run and where to open its page. Resolves 'remote', 'local' or null.
function confirmSignIn(agent) {
  return new Promise((resolve) => {
    let mode = defaultMode(agent, location.hostname);
    let agreed = false;
    const command = h('pre', { class: 'agent-setup-command mono', tabindex: '0', 'aria-label': t('command') });
    const note = h('p', { class: 'field-hint' });
    const sync = () => {
      command.textContent = mode === 'local' ? agent.signin.localCommand : agent.signin.command;
      note.textContent = agent.signin.inside ? t('acc_insideNote', { command: agent.signin.inside }) : mode === 'local' ? t('acc_localNote') : t('acc_remoteNote');
    };
    const choice = (value, label) => h('label', { class: 'check-row' },
      h('input', { type: 'radio', name: 'acc-mode', value, checked: value === mode, onchange: () => { mode = value; sync(); } }), h('span', { text: label }));
    const form = h('form', { class: 'ask agent-setup', method: 'dialog' },
      h('h2', { text: t('acc_signInTo', { name: agent.name }) }),
      h('p', { text: t('acc_signInBody', { provider: agent.provider }) }),
      hasTwoModes(agent) ? h('fieldset', { class: 'acc-modes' }, h('legend', { class: 'field-label', text: t('acc_where') }), choice('remote', t('acc_whereHere')), choice('local', t('acc_whereServer'))) : null,
      command, note,
      h('div', { class: 'ask-actions' },
        h('button', { type: 'button', class: 'btn', text: t('cancel'), onclick: () => dialog.close() }),
        h('button', { type: 'submit', class: 'btn primary', id: 'acc-signin-ok', text: t('agentSetupOpen') })));
    sync();
    form.addEventListener('submit', () => { agreed = true; });
    const dialog = createDialog('modal small', form);
    dialog.id = 'acc-signin-dialog';
    dialog.addEventListener('close', () => resolve(agreed ? mode : null));
    openDialog(dialog);
  });
}

function openTerminal(agent, session, action) {
  refresh('sessions');
  wb.openSession(session, { title: t(action === 'signout' ? 'acc_signOutOf' : 'acc_signInTo', { name: agent.name }) });
}

// Opens the terminal of the CLI's own command. Resolves true when it did.
export async function startSignIn(agent, account = 'default') {
  const mode = await confirmSignIn(agent);
  if (!mode) return false;
  return begin(agent, 'accounts/signin', { id: agent.id, account, mode });
}
export const startSignOut = (agent, account = 'default') => begin(agent, 'accounts/signout', { id: agent.id, account });

async function begin(agent, path, body) {
  try {
    const flow = await post(path, body);
    openTerminal(agent, flow.session, flow.action);
    showFlow(agent, flow);
    return true;
  } catch (e) {
    fail(e);
    return false;
  }
}

// Back to a sign-in that is still open (another device, a reloaded page).
export async function resumeFlow(agent) {
  try {
    const flow = await get('accounts/flow', { session: agent.flow });
    openTerminal(agent, flow.session, flow.action);
    showFlow(agent, flow);
  } catch (e) { fail(e); }
}

function step(kind, flow) {
  const line = (...children) => h('li', { class: 'acc-step acc-step-' + kind }, ...children);
  if (kind === 'wait') return line(h('span', { text: t('acc_stepWait') }));
  if (kind === 'browser') return line(h('span', { text: t('acc_stepBrowser') }));
  if (kind === 'inside') return line(h('span', { text: t('acc_stepInside') }), h('code', { class: 'acc-code', text: flow.inside }), copyButton(flow.inside, 'acc_copyCommand'));
  if (kind === 'open') {
    return line(h('a', { class: 'btn primary', id: 'acc-open', href: flow.url, target: '_blank', rel: 'noopener noreferrer' }, icon('link'), h('span', { text: t('acc_openPage') })),
      copyButton(flow.url, 'acc_copyLink'), h('span', { class: 'acc-host', text: new URL(flow.url).hostname }));
  }
  if (kind === 'code') return line(h('span', { text: t('acc_stepCode') }), h('code', { class: 'acc-code', id: 'acc-code', text: flow.code }), copyButton(flow.code, 'acc_copyCode'));
  return line(h('span', { text: t('acc_stepPaste') }));
}
const copyButton = (text, key) => iconButton('copy', t(key), () => copyWithToast(text));

export function showFlow(agent, first) {
  shown?.stop();
  let flow = first;
  let timer = null;
  let drawn = '';
  const body = h('div', { class: 'acc-flow-body' });
  const fold = iconButton('chevron', t('acc_fold'), () => {
    const folded = el.classList.toggle('is-folded');
    fold.setAttribute('aria-expanded', String(!folded));
  }, 'acc-fold');
  fold.setAttribute('aria-expanded', 'true');
  const el = h('section', { class: 'acc-flow', id: 'acc-flow', role: 'region', 'aria-label': t(flow.action === 'signout' ? 'acc_signOutOf' : 'acc_signInTo', { name: agent.name }) },
    h('div', { class: 'acc-flow-head' }, serviceMark(agent.id, agent.name, 'bar'),
      h('h2', { text: t(flow.action === 'signout' ? 'acc_signOutOf' : 'acc_signInTo', { name: agent.name }) }), fold,
      iconButton('x', t('close'), () => stop())),
    body);

  function draw() {
    const key = JSON.stringify([flow.state, flow.url, flow.code]);
    if (key === drawn) return;
    drawn = key;
    if (flow.state === 'running') {
      const steps = flowSteps(flow);
      body.replaceChildren(
        steps.length ? h('ol', { class: 'acc-steps' }, steps.map((s) => step(s, flow))) : h('p', { text: t('acc_signOutRunning') }),
        flow.action === 'signin' && !flow.inside ? h('details', { class: 'acc-help' }, h('summary', { text: t('acc_callback') }), h('p', { text: t('acc_callbackHelp') })) : null);
    } else {
      const done = flow.state === 'done';
      body.replaceChildren(h('p', { class: 'acc-end ' + (done ? 'ok' : 'warn'), role: 'status' }, icon(done ? 'check' : 'info'),
        h('span', { text: t(done ? (flow.action === 'signout' ? 'acc_signedOut' : 'acc_signedIn') : 'acc_ended', { name: agent.name }) })),
      done ? h('button', { type: 'button', class: 'btn', text: t('acc_closeTerminal'), onclick: closeTerminal }) : null);
    }
  }
  async function closeTerminal() {
    try { await post('sessions/kill', { s: flow.session }); } catch (e) { if (e.status !== 404) { fail(e); return; } }
    refresh('sessions');
    stop();
  }
  async function poll() {
    try { flow = await get('accounts/flow', { session: flow.session }); } catch (e) {
      if (e.status === 404) { stop(); return; }
    }
    if (!el.isConnected) return;
    draw();
    if (flow.state === 'running') timer = setTimeout(poll, POLL_MS);
  }
  // Told at once when the server notices the end.
  const off = subscribe('accounts', (e) => { if (e.session === flow.session && e.state !== 'running') { clearTimeout(timer); poll(); } });
  function stop() {
    clearTimeout(timer);
    off();
    el.remove();
    if (shown?.el === el) shown = null;
  }
  shown = { session: flow.session, el, stop };
  draw();
  document.body.append(el);
  timer = setTimeout(poll, POLL_MS);
}
