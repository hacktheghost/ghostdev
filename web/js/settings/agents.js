// Agents: what is installed, and custom command-line agents added by the user.
import { ability, featuresText, agentMark } from '../agents/index.js';
import { h, iconButton } from '../core/dom.js';
import * as store from '../core/store.js';
import { get, post } from '../core/api.js';
import { refresh } from '../core/live.js';
import { has, lang, t } from '../i18n/index.js';
import { askDialog, closeThen, createDialog, dialogHead, dialogShowing, openDialog } from '../ui/dialog.js';
import { fail } from '../ui/toast.js';
import { coarsePointer } from '../terminal/keybar.js';
import { dayText, noAgentInstalled, setupOf } from './agent-model.js';
import { startSetup } from './agent-setup.js';
import { causeText } from './setup-model.js';
import { openSettings } from './surface.js';
import { nodeRow } from './setup-node.js';
import { onSetup, setupState, watchSetup } from './setup-state.js';

const field = (label, control, hint) => h('label', { class: 'field-block' }, h('span', { class: 'field-label', text: label }), control, hint ? h('span', { class: 'field-hint', text: hint }) : null);
const lines = (text) => text.split('\n').map((x) => x.trim()).filter(Boolean);
const textInput = (id, extra = {}) => h('input', { type: 'text', id, spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', ...extra });
const area = (id) => h('textarea', { id, class: 'mono', rows: '2', spellcheck: 'false', autocapitalize: 'off' });

export function openAgents() {
  if (dialogShowing('agents-dialog')) return;
  const list = h('ul', { class: 'agent-list' });
  const body = h('div', { class: 'form-body' });
  const dialog = createDialog('modal form-dialog', body);
  dialog.id = 'agents-dialog';
  dialog.prepend(dialogHead(t('agents'), dialog, 'agents-title'));
  dialog.setAttribute('aria-labelledby', 'agents-title');

  let versions = null; // GET agents/versions, by agent id
  let updatesOn = true;
  const updatesNote = h('span', { class: 'field-hint' });
  const recheck = h('button', { type: 'button', class: 'btn', id: 'agent-recheck', onclick: () => loadVersions(true) }, h('span', { text: t('agentCheckAgain') }));
  const node = h('div', { class: 'as-node-slot' });
  const none = h('p', { class: 'agent-none', role: 'status', hidden: true, text: t('noAgentHint') });

  async function loadVersions(again) {
    recheck.disabled = true;
    try {
      const view = await get('agents/versions', again ? { refresh: true } : undefined);
      versions = Object.fromEntries(view.agents.map((a) => [a.id, a]));
      updatesOn = view.updates !== false;
      if (again) await reload();
    } catch (e) {
      if (again) fail(e);
    }
    recheck.disabled = false;
    renderList();
  }

  async function setup(a, s) {
    const session = await startSetup(a, s.action);
    if (session) dialog.close();
  }

  function setupParts(a) {
    const s = setupOf(a, versions?.[a.id]);
    const broken = brokenOf(a);
    if (broken) {
      return [h('span', { class: 'chip warn agent-broken', text: t('as_cannotRun') }), h('button', {
        type: 'button', class: 'btn agent-setup-btn primary', 'data-agent': a.id, 'data-action': 'repair', 'aria-label': t('as_repairName', { name: a.name }),
        text: t('as_repair'), onclick: () => setup(a, { action: 'update' }),
      })];
    }
    return [
      s.version ? h('span', { class: 'chip agent-version', title: t('agentVersion', { version: s.version }), text: s.version }) : null,
      s.newer ? h('span', { class: 'chip agent-newer', text: t('agentUpdateTo', { version: s.newer }) }) : null,
      s.action ? h('button', {
        type: 'button', class: 'btn agent-setup-btn' + (s.newer ? ' primary' : ''), 'data-agent': a.id, 'data-action': s.action,
        'aria-label': t(s.action === 'update' ? 'agentUpdateName' : 'agentInstallName', { name: a.name }),
        text: t(s.action === 'update' ? 'agentUpdate' : 'agentInstall'), onclick: () => setup(a, s),
      }) : null,
    ];
  }

  // It is there and does not start: why, in place of its version.
  const brokenOf = (a) => (a.builtin && versions?.[a.id]?.available ? versions[a.id].problem : null);
  function brokenNote(a) {
    const problem = brokenOf(a);
    if (!problem) return null;
    const { key, vars } = causeText(problem.code, problem.params, has);
    return h('span', { class: 'field-hint agent-broken-note', text: `${t(key, vars)} ${versions[a.id].path || ''}`.trim() });
  }

  // The vendor replaced this CLI: a chip where "Install" would be, and a line that says with
  // what, since when and for whom.
  const supersededId = (a) => `agent-superseded-${a.id}`;
  function supersededChip(a) {
    return setupOf(a, versions?.[a.id]).superseded
      ? h('span', { class: 'chip warn agent-superseded', text: t('agentSuperseded') }) : null;
  }
  function supersededNote(a) {
    const s = setupOf(a, versions?.[a.id]).superseded;
    return s ? h('span', { class: 'field-hint agent-superseded-note', id: supersededId(a), text: t('agentSupersededNote_' + a.id, { name: s.name, date: dayText(s.since, lang()) }) }) : null;
  }

  // What ghostdev can do with it, and what not, with the reason.
  function abilities(a) {
    const c = a.capabilities;
    if (!c) return '';
    const lacks = ['chat', 'approvals', 'model', 'modelSwitch'].map((what) => ability(a.id, what)).filter((x) => !x.ok).map((x) => x.text);
    return [t('ag_state_' + c.state), ...lacks, featuresText(a.id)].filter(Boolean).join(' ');
  }

  function renderList() {
    none.hidden = !noAgentInstalled(store.data.agents);
    updatesNote.textContent = t(updatesOn ? 'agentUpdatesOn' : 'agentUpdatesOff');
    list.replaceChildren(...store.data.agents.map((a) => h('li', { class: 'agent' },
      h('span', { class: 'repo-text' },
        h('span', { class: 'repo-name' }, agentMark(a.id), ' ' + a.name),
        h('span', { class: 'repo-path', text: a.id === 'shell' ? t('shellHint') : a.modelProvider ? t('pv_runsIn', { model: a.modelProvider.model, cli: a.modelProvider.driverName }) : [a.command, ...(a.args || [])].join(' ') }),
        a.id === 'shell' || !a.available ? null : h('span', { class: 'field-hint agent-can', text: abilities(a) })),
      a.available ? null : h('span', { class: 'chip warn', text: t('notInstalled') }),
      supersededChip(a),
      ...setupParts(a),
      a.builtin ? h('span', { class: 'chip agent-builtin', text: t('builtIn') }) : null,
      a.modelProvider ? h('button', { type: 'button', class: 'btn', text: t('pv_title'), onclick: () => closeThen(dialog, () => openSettings('providers')) }) : null,
      a.builtin || a.modelProvider ? null : iconButton('edit', t('editAgent', { name: a.name }), () => showForm(a)),
      a.builtin || a.modelProvider ? null : iconButton('trash', t('removeAgent', { name: a.name }), () => removeAgent(a), 'danger'),
      brokenNote(a), supersededNote(a))));
  }

  async function removeAgent(a) {
    if (!await askDialog({ title: t('removeAgentTitle', { name: a.name }), body: t('removeAgentBody'), okLabel: t('remove'), danger: true })) return;
    try {
      await post('agents/delete', { id: a.id });
      await reload();
    } catch (e) {
      fail(e);
    }
  }

  async function reload() {
    try {
      store.setAgents(await get('agents'));
    } catch (e) {
      fail(e);
    }
    refresh('agents');
    renderList();
  }

  const add = h('button', { type: 'button', class: 'btn', id: 'agent-add', onclick: () => showForm(null) }, h('span', { text: t('addAgent') }));

  function showList() {
    body.replaceChildren(h('p', { class: 'field-hint', text: t('agentsHint') }), none, list, node, h('div', { class: 'agent-foot' }, add, recheck), updatesNote);
    renderList();
  }

  function showForm(agent) {
    const name = textInput('agent-name', { maxlength: '60', value: agent?.name || '' });
    const command = textInput('agent-command', { class: 'mono', value: agent?.command || '', placeholder: 'aider' });
    const args = area('agent-args');
    args.value = (agent?.args || []).join('\n');
    const promptArg = agent?.promptArg || 'positional';
    const promptMode = h('select', { id: 'agent-prompt' }, ['positional', 'flag', 'stdin', 'none'].map((v) => h('option', { value: v, text: t('prompt_' + v) })));
    promptMode.value = promptArg.startsWith('flag:') ? 'flag' : promptArg;
    const flag = textInput('agent-flag', { class: 'mono', value: promptArg.startsWith('flag:') ? promptArg.slice(5) : '', placeholder: '--prompt' });
    const flagField = field(t('promptFlag'), flag);
    flagField.hidden = promptMode.value !== 'flag';
    promptMode.addEventListener('change', () => { flagField.hidden = promptMode.value !== 'flag'; });
    const resume = area('agent-resume');
    resume.value = (agent?.resumeArgs || []).join('\n');
    const modelFlag = textInput('agent-model-flag', { class: 'mono', value: agent?.modelArg ? agent.modelArg.slice(5) : '', placeholder: '--model' });
    const alert = h('p', { class: 'form-error', role: 'alert', hidden: true });

    const form = h('form', { class: 'agent-form', novalidate: true },
      h('h3', { text: agent ? t('editAgent', { name: agent.name }) : t('addAgent') }),
      h('div', { class: 'field-row' }, field(t('agentName'), name), field(t('command'), command, t('commandHint'))),
      field(t('arguments'), args, t('oneArgumentPerLine')),
      h('div', { class: 'field-row' }, field(t('promptPassing'), promptMode), flagField),
      h('div', { class: 'field-row' }, field(t('resumeArguments'), resume, t('oneArgumentPerLine')), field(t('modelFlag'), modelFlag, t('optional'))),
      alert,
      h('div', { class: 'form-actions' },
        h('button', { type: 'button', class: 'btn', text: t('cancel'), onclick: showList }),
        h('button', { type: 'submit', class: 'btn primary', text: t('save') })));

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const agentDef = {
        ...(agent ? { id: agent.id } : {}),
        name: name.value.trim(),
        command: command.value.trim(),
        args: lines(args.value),
        promptArg: promptMode.value === 'flag' ? 'flag:' + flag.value.trim() : promptMode.value,
        resumeArgs: lines(resume.value).length ? lines(resume.value) : null,
        modelArg: modelFlag.value.trim() ? 'flag:' + modelFlag.value.trim() : null,
        permissionModes: agent?.permissionModes || null,
        detect: agent?.detect || 'activity',
      };
      try {
        await post('agents/save', { agentDef });
        await reload();
        showList();
      } catch (err) {
        alert.textContent = err.message;
        alert.hidden = false;
      }
    });
    body.replaceChildren(form);
    if (!coarsePointer.matches) name.focus();
  }

  const off = store.on('agents', renderList);
  let ended = 0;
  const drawNode = (state) => node.replaceChildren(...[nodeRow(state?.runtime)].filter(Boolean));
  const offSetup = onSetup((state) => {
    drawNode(state);
    // Something was installed or removed while the list is open.
    const now = state.runs.filter((r) => r.endedAt).length + (state.runtime.installed ? 100 : 0);
    if (now !== ended && versions) loadVersions(false);
    ended = now;
  });
  drawNode(setupState());
  watchSetup();
  dialog.addEventListener('close', () => { off(); offSetup(); });
  showList();
  openDialog(dialog);
  reload();
  loadVersions(false);
}
