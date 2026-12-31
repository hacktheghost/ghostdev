// Installing or updating an agent CLI. Nothing here runs a command: the server looks at the
// machine first and says what it found and which way it chose; after the user confirms, it opens
// a terminal with the command typed, and Enter stays with the user. How it ended is shown by
// setup-card.js.
import { append, h, icon } from '../core/dom.js';
import { get, post } from '../core/api.js';
import { refresh } from '../core/live.js';
import { t } from '../i18n/index.js';
import { createDialog, openDialog } from '../ui/dialog.js';
import { fail } from '../ui/toast.js';
import * as wb from '../workbench/index.js';
import { downloading, findingText, groups, methodKey, progressOf } from './setup-model.js';
import { onSetup, setState, watchSetup } from './setup-state.js';

const titleKey = (action) => (action === 'update' ? 'agentSetupUpdateTitle' : 'agentSetupInstallTitle');

export function findingsList(plan) {
  return groups(plan).map((g) => h('div', { class: 'as-group is-' + g.id },
    h('p', { class: 'as-group-title', text: t('as_' + g.id) }),
    h('ul', { class: 'as-findings' }, g.findings.map((f) => {
      const { key, vars } = findingText(f);
      return h('li', { class: 'is-' + f.level, 'data-code': f.code }, icon(g.id === 'blocked' ? 'blocked' : g.id === 'solved' ? 'check' : 'info'), h('span', { text: t(key, vars) }));
    }))));
}

// Shows what was found, the exact command and what will happen; downloads the private Node when
// the way needs it and the user says so. Resolves the method to use, or null.
export function confirmSetup(agent, action, method = null) {
  return new Promise((resolve) => {
    let agreed = null;
    let plan = null;
    let waiting = false; // for the download this dialog asked for
    const body = h('div', { class: 'as-body', 'aria-live': 'polite' });
    const actions = h('div', { class: 'ask-actions' });
    const form = h('form', { class: 'ask agent-setup', method: 'dialog' }, h('h2', { text: t(titleKey(action), { name: agent.name }) }), body, actions);
    const cancel = () => h('button', { type: 'button', class: 'btn', text: t('cancel'), onclick: () => dialog.close() });
    const button = (id, text, onclick, cls = '') => h('button', { type: 'button', class: ('btn ' + cls).trim(), id, text, onclick });

    async function check(again = false) {
      body.replaceChildren(h('p', { class: 'as-wait', role: 'status', text: t('as_checking') }));
      actions.replaceChildren(cancel());
      try {
        plan = await get('agents/preflight', { id: agent.id, action, method, refresh: again || undefined }, { timeout: 60000 });
      } catch (e) {
        body.replaceChildren(h('p', { class: 'form-error', role: 'alert', text: t('as_checkFailed', { error: e.message }) }));
        actions.replaceChildren(cancel(), button('agent-setup-recheck', t('agentCheckAgain'), () => check(true), 'primary'));
        return;
      }
      if (dialog.open) draw();
    }

    function draw(problem = null) {
      const found = findingsList(plan);
      const node = plan.needsRuntime;
      body.replaceChildren();
      append(body, [
        ...(found.length ? found : [h('p', { class: 'as-clear' }, icon('check'), h('span', { text: t('as_ready') }))]),
        node && !plan.blocked ? h('div', { class: 'as-node' }, h('h3', { text: t('as_nodeTitle') }), h('p', { text: t('as_nodeOffer', node) })) : null,
        problem ? h('p', { class: 'form-error', role: 'alert', id: 'as-node-error', text: t('as_n_' + problem.code, problem.params) }) : null,
        h('p', { class: 'as-how', text: `${t(methodKey('m', plan.method))} ${node ? '' : t('agentSetupBody')}`.trim() }),
        h('pre', { class: 'agent-setup-command mono', tabindex: '0', 'aria-label': t('command'), text: plan.command }),
        h('p', { class: 'field-hint', text: t(['npm-user', 'npm-private'].includes(plan.method) ? 'as_ownNote' : 'agentSetupNote') }),
      ]);
      const go = plan.blocked ? button('agent-setup-recheck', t('agentCheckAgain'), () => check(true), 'primary')
        : node ? button('agent-setup-node', t('as_nodeGet'), download, 'primary')
          : h('button', { type: 'submit', class: 'btn primary', id: 'agent-setup-ok', text: t('agentSetupOpen') });
      actions.replaceChildren(cancel(), plan.blocked ? h('a', { class: 'btn', href: plan.docs, target: '_blank', rel: 'noopener noreferrer', text: t('as_docs') }) : '', go);
      if (!body.contains(document.activeElement)) go.focus({ preventScroll: true });
    }

    async function download() {
      waiting = true;
      try { setState(await post('agents/runtime', { action: 'install', id: agent.id })); } catch (e) { waiting = false; fail(e); }
    }
    const bar = h('progress', { class: 'as-progress', max: '1' });
    const line = h('p', { class: 'as-wait', role: 'status' });
    const off = onSetup(({ runtime }) => {
      if (!waiting) return;
      if (downloading(runtime)) {
        const p = progressOf(runtime);
        line.textContent = t(p.key, p.vars);
        if (p.value === null) bar.removeAttribute('value'); else bar.value = p.value;
        if (!bar.isConnected) {
          body.replaceChildren(line, bar);
          actions.replaceChildren(button('as-node-cancel', t('as_nodeCancel'), () => post('agents/runtime', { action: 'cancel' }).then(setState).catch(fail)));
        }
        return;
      }
      waiting = false;
      if (runtime.status === 'ready') check();
      else draw(runtime.error);
    });
    form.addEventListener('submit', () => { agreed = plan.method; });
    const dialog = createDialog('modal small as-dialog', form);
    dialog.id = 'agent-setup-dialog';
    // Closing the dialog does not stop a download: the agents list shows it, with its cancel button.
    dialog.addEventListener('close', () => { off(); resolve(agreed); });
    openDialog(dialog);
    watchSetup();
    check();
  });
}

// Confirm, then open the terminal that holds the command. Returns the session name or null.
export async function startSetup(agent, action, method = null) {
  const chosen = await confirmSetup(agent, action, method);
  if (!chosen) return null;
  try {
    const { session } = await post('agents/setup', { id: agent.id, action, method: chosen });
    refresh('sessions');
    wb.openSession(session, { title: t(action === 'update' ? 'agentUpdateName' : 'agentInstallName', { name: agent.name }) });
    watchSetup();
    return session;
  } catch (e) {
    fail(e);
    return null;
  }
}
