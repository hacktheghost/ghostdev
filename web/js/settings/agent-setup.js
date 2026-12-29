// Installing or updating an agent CLI. Nothing here runs a command: after the user confirms,
// the server opens a terminal with the command typed, and Enter stays with the user.
import { h } from '../core/dom.js';
import { post } from '../core/api.js';
import { refresh } from '../core/live.js';
import { t } from '../i18n/index.js';
import { createDialog, openDialog } from '../ui/dialog.js';
import { fail } from '../ui/toast.js';
import * as wb from '../workbench/index.js';

// What one row of the agents list says about versions. `info` is the agent's entry of
// GET /agents/versions, or undefined while it is unknown.
export function setupOf(agent, info) {
  if (!agent?.builtin || !info) return { version: null, newer: null, action: null, command: null };
  const available = !!info.available;
  const action = available ? (info.updateCommand ? 'update' : null) : (info.installCommand ? 'install' : null);
  return {
    version: available ? info.installed || null : null,
    newer: available && info.update ? info.latest : null,
    action,
    command: action === 'update' ? info.updateCommand : action === 'install' ? info.installCommand : null,
  };
}

// True when no agent CLI is installed (the plain shell does not count).
export const noAgentInstalled = (agents) => agents.length > 0 && !agents.some((a) => a.available && a.id !== 'shell');

const titleKey = (action) => (action === 'update' ? 'agentSetupUpdateTitle' : 'agentSetupInstallTitle');

// Shows the exact command and what will happen. Resolves true when the user agrees.
export function confirmSetup(agent, action, command) {
  return new Promise((resolve) => {
    let agreed = false;
    const form = h('form', { class: 'ask agent-setup', method: 'dialog' },
      h('h2', { text: t(titleKey(action), { name: agent.name }) }),
      h('p', { text: t('agentSetupBody') }),
      h('pre', { class: 'agent-setup-command mono', tabindex: '0', 'aria-label': t('command'), text: command }),
      h('p', { class: 'field-hint', text: t('agentSetupNote') }),
      h('div', { class: 'ask-actions' },
        h('button', { type: 'button', class: 'btn', text: t('cancel'), onclick: () => dialog.close() }),
        h('button', { type: 'submit', class: 'btn primary', id: 'agent-setup-ok', text: t('agentSetupOpen') })));
    form.addEventListener('submit', () => { agreed = true; });
    const dialog = createDialog('modal small', form);
    dialog.id = 'agent-setup-dialog';
    dialog.addEventListener('close', () => resolve(agreed));
    openDialog(dialog);
  });
}

// Confirm, then open the terminal that holds the command. Returns the session name or null.
export async function startSetup(agent, action, command) {
  if (!await confirmSetup(agent, action, command)) return null;
  try {
    const { session } = await post('agents/setup', { id: agent.id, action });
    refresh('sessions');
    wb.openSession(session, { title: t(action === 'update' ? 'agentUpdateName' : 'agentInstallName', { name: agent.name }) });
    return session;
  } catch (e) {
    fail(e);
    return null;
  }
}
