// A session without a workspace, under Sessions: a terminal, or an agent in a folder.
import { h, setText } from '../core/dom.js';
import * as store from '../core/store.js';
import { refresh } from '../core/live.js';
import { isOwner } from '../core/role.js';
import { settings, saveSetting } from '../core/settings.js';
import { IS_MAC, keyLabel } from '../core/platform.js';
import { t } from '../i18n/index.js';
import { createDialog, dialogHead, dialogShowing, openDialog } from '../ui/dialog.js';
import { openMenu } from '../ui/menu.js';
import { showLimitWarning } from '../ui/limit-warning.js';
import { agentMark, modelPicker } from '../agents/index.js';
import { can } from '../agents/model.js';
import { agentsFor, byId, machineOf, machines } from '../machines/index.js';
import * as wb from '../workbench/index.js';
import { createWorkspace } from './actions.js';
import { browseButton, browseField, showFolderError, suggestFolders } from './folder-help.js';

/** The agents a session can be started with: those a new workspace offers. */
export const startable = (machine = '') => (isOwner() && store.data.supported ? agentsFor(machine).filter((a) => a.available && a.id !== 'shell') : []);

/** "Terminal", or one of the agents. Without an agent there is nothing to choose. */
export function newSessionMenu(anchor, before = () => {}) {
  const agents = startable();
  const terminal = () => { before(); wb.newLooseSession(); };
  if (!agents.length) return terminal();
  return openMenu([
    { label: t('terminal'), icon: 'terminal', action: terminal },
    '-',
    { header: t('ns_agents') },
    ...agents.map((a) => ({ label: a.name + '…', lead: agentMark(a.id), action: () => { before(); openNewSession({ agent: a.id }); } })),
  ], anchor);
}

// Where the user is, else where the last one was started.
function folder(machine) {
  const ws = wb.currentWorkspace();
  if (ws?.path && (machineOf(ws.id) || '') === machine) return ws.path;
  return machine ? '' : settings.lastFolder || '';
}

const field = (label, control, hint) => h('label', { class: 'field-block' }, h('span', { class: 'field-label', text: label }), control, hint || null);
const option = (value, label, selected) => { const el = h('option', { value, text: label }); el.selected = selected; return el; };

export function openNewSession(preset = {}, error = null) {
  if (dialogShowing('new-session')) return;
  const state = { machine: '', permission: settings.lastPermission || 'manual', model: '', prompt: '', ...preset };
  const agents = () => startable(state.machine);
  const choose = (wanted) => [wanted, settings.lastAgent, 'claude'].find((id) => agents().some((a) => a.id === id)) || agents()[0]?.id || '';
  state.path ??= folder(state.machine);

  const machine = h('select', { id: 'ns-machine' }, option('', t('mc_here', { name: store.data.stats?.label || 'ghostdev' }), !state.machine),
    ...machines().filter((m) => m.state === 'online' || m.id === state.machine).map((m) => option(m.id, m.name, m.id === state.machine)));
  const agent = h('select', { id: 'ns-agent' });
  const permission = h('select', { id: 'ns-permission' });
  const model = h('input', { type: 'text', id: 'ns-model', class: 'mono', spellcheck: 'false', autocapitalize: 'off', placeholder: t('modelDefault'), value: state.model });
  const path = h('input', { type: 'text', id: 'ns-path', class: 'mono', spellcheck: 'false', autocapitalize: 'off', value: state.path });
  const prompt = h('textarea', { id: 'ns-prompt', rows: '3', spellcheck: 'true' });
  prompt.value = state.prompt;
  const browse = browseButton(path, { id: 'ns-browse' });
  const yolo = h('p', { class: 'field-hint warn', text: t('yoloWarning'), hidden: true });
  const limit = h('p', { class: 'limit-warning', id: 'ns-limit', role: 'status', hidden: true });
  const alert = h('div', { class: 'form-error folder-error', role: 'alert', hidden: true });
  const submit = h('button', { type: 'submit', class: 'btn primary', id: 'ns-start', text: t('ns_start') });
  const modelField = field(t('model'), model);
  const permissionField = field(t('permissions'), permission);
  const promptField = field(t('firstPrompt'), prompt, h('span', { class: 'field-hint keys-hint', text: t(IS_MAC ? 'submitHintMac' : 'submitHint', { key: keyLabel('Mod+Enter') }) }));
  const form = h('form', { class: 'form', novalidate: true },
    h('div', { class: 'form-body' },
      h('p', { class: 'field-hint', text: t('ns_hint') }),
      machines().length ? field(t('mc_machine'), machine) : null,
      h('div', { class: 'field-row' }, field(t('agent'), agent), permissionField, modelField), yolo, limit,
      h('div', { class: 'field-block' }, browseField(field(t('ns_folder'), path), browse), h('span', { class: 'field-hint', text: t('ns_folderHint') })),
      promptField, alert),
    h('div', { class: 'form-actions' }, h('button', { type: 'button', class: 'btn', text: t('cancel'), onclick: () => dialog.close() }), submit));
  const dialog = createDialog('modal form-dialog', form);
  dialog.id = 'new-session';
  dialog.dataset.sticky = '1';
  dialog.prepend(dialogHead(t('ns_title'), dialog, 'ns-title'));
  dialog.setAttribute('aria-labelledby', 'ns-title');

  const chosen = () => agents().find((a) => a.id === agent.value);
  const models = modelPicker(model, { agent: () => agent.value + (state.machine ? '@' + state.machine : ''), mode: () => permission.value });
  const syncLimit = () => showLimitWarning(limit, {
    agent: state.machine ? '' : agent.value, model: modelField.hidden ? '' : model.value, pick: (name) => { model.value = name; syncLimit(); model.focus(); },
  });
  function sync() {
    const def = chosen();
    const modes = def?.permissionModes ? Object.keys(def.permissionModes) : [];
    permissionField.hidden = !modes.length;
    permission.replaceChildren(...['manual', 'auto', 'yolo'].filter((m) => modes.includes(m)).map((m) => option(m, t('perm_' + m), m === state.permission)));
    yolo.hidden = !modes.length || permission.value !== 'yolo';
    modelField.hidden = !can(def, 'model').ok;
    promptField.hidden = !def || def.promptArg === 'none';
    prompt.setAttribute('placeholder', def ? t('promptPlaceholder', { agent: def.name }) : '');
    submit.disabled = !def;
    models.sync();
    syncLimit();
  }
  const fill = (wanted) => { const id = choose(wanted); agent.replaceChildren(...agents().map((a) => option(a.id, a.name, a.id === id))); sync(); };
  const current = () => ({
    machine: state.machine || undefined, agent: agent.value, permission: permissionField.hidden ? undefined : permission.value,
    model: modelField.hidden ? '' : model.value.trim(), path: path.value.trim(), prompt: promptField.hidden ? '' : prompt.value,
  });

  suggestFolders(path, () => state.machine);
  machine.addEventListener('change', () => { state.machine = machine.value; path.value = folder(state.machine); browse.hidden = !!state.machine; fill(agent.value); });
  agent.addEventListener('change', () => { model.value = ''; sync(); });
  permission.addEventListener('change', () => { state.permission = permission.value; yolo.hidden = permission.value !== 'yolo'; models.tell(); });
  model.addEventListener('input', syncLimit);
  prompt.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); form.requestSubmit(); } });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const v = current();
    if (!chosen()) return;
    if (v.machine && byId(v.machine)?.state !== 'online') { setText(alert, t('mc_e_offline', { name: byId(v.machine)?.name || '' })); alert.hidden = false; return; }
    saveSetting('lastAgent', v.agent);
    if (v.permission && v.permission !== 'yolo') saveSetting('lastPermission', v.permission); // the other is chosen each time
    if (!v.machine) saveSetting('lastFolder', v.path);
    dialog.close();
    const asked = Object.fromEntries(Object.entries(v).filter(([, value]) => value !== '' && value !== undefined));
    // A refusal (the folder, a cap that is reached) opens this again with what was typed.
    createWorkspace({ ...asked, projectId: null, loose: true }).then((r) => { if (!r.ok) openNewSession(v, r.error); });
  });
  const offAgents = store.on('agents', () => fill(agent.value));
  const offUsage = store.on('usage', syncLimit);
  dialog.addEventListener('close', () => { offAgents(); offUsage(); });
  browse.hidden = !!state.machine || !isOwner();
  fill(state.agent);
  refresh('agents');
  openDialog(dialog);
  if (error) showFolderError(alert, error, { machine: state.machine, retry: () => form.requestSubmit() });
  else submit.focus();
}
