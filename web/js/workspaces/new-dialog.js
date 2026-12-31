// New workspace: project, name, base, branch, agent, permissions and a first prompt.
import { h, icon, setText } from '../core/dom.js';
import * as store from '../core/store.js';
import { get } from '../core/api.js';
import { refresh } from '../core/live.js';
import { settings, saveSetting } from '../core/settings.js';
import { IS_MAC, keyLabel } from '../core/platform.js';
import { t } from '../i18n/index.js';
import { createDialog, dialogHead, dialogShowing, openDialog } from '../ui/dialog.js';
import { combobox } from '../ui/combobox.js';
import { modelPicker } from '../agents/index.js';
import { can } from '../agents/model.js';
import { isOwner } from '../core/role.js';
import { coarsePointer } from '../terminal/keybar.js';
import { agentsFor, byId, machineOf, machines } from '../machines/index.js';
import * as wb from '../workbench/index.js';
import { createWorkspace } from './actions.js';
import { browseButton, browseField, showFolderError, suggestFolders } from './folder-help.js';
import { showLimitWarning } from '../ui/limit-warning.js';

const FOLDER = '~folder';
const ADD = '~add';
let draft = null; // what was typed in a dialog that got cancelled

// The branch the server derives from a name (server/lib/names.js), so the preview matches.
export function branchSlug(name) {
  const base = String(name).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').normalize('NFC').toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}_.]+/gu, '-').replace(/\.{2,}/g, '.').replace(/-{2,}/g, '-');
  return Array.from(base).slice(0, 48).join('').replace(/^[-._]+/, '').replace(/(\.lock)+$/, '').replace(/[-.]+$/, '');
}
export const validBranch = (b) => /^[^\s~^:?*[\\\x00-\x1f\x7f]+$/.test(b) && !/\.\.|@\{|\/\/|^[-/.]|[/.]$|\.lock$/.test(b);

let addProjectDialog = null;
export const setAddProject = (fn) => { addProjectDialog = fn; };

let issuePicker = null;
let hasIssuePicker = () => false;
export function setIssuePicker(openFn, availableFn) {
  issuePicker = openFn;
  hasIssuePicker = availableFn || (() => !!openFn);
}

const projectsOn = (machine) => store.allProjects().filter((p) => (machineOf(p.id) || '') === machine);

function defaults(preset) {
  const ws = wb.currentWorkspace();
  const machine = preset.machine !== undefined ? preset.machine : machineOf(preset.projectId === undefined ? ws?.id : preset.projectId) || '';
  const projects = projectsOn(machine);
  const projectId = preset.projectId !== undefined ? preset.projectId
    : [ws?.projectId, settings.lastProject].find((id) => projects.some((p) => p.id === id)) || projects[0]?.id || null;
  return { machine, projectId, name: '', base: '', branch: '', kind: 'worktree', agent: null, permission: settings.lastPermission || 'manual', model: '', prompt: '', path: '', ...preset };
}

const agentsOn = (machine) => {
  const list = agentsFor(machine).filter((a) => a.available);
  return list.some((a) => a.id === 'shell') ? list : [...list, { id: 'shell', name: 'Shell', promptArg: 'none', permissionModes: null }];
};
const pickAgent = (wanted, machine) => {
  const list = agentsOn(machine);
  return [wanted, settings.lastAgent, 'claude'].find((id) => list.some((a) => a.id === id)) || list[0]?.id || 'shell';
};

const field = (label, control, hint) => h('label', { class: 'field-block' }, h('span', { class: 'field-label', text: label }), control, hint || null);
const option = (value, label, selected) => {
  const el = h('option', { value, text: label });
  el.selected = selected;
  return el;
};

// Extra buttons of the dialog: ({ current, close }) => element.
export const newWorkspaceActions = [];

export function openNewWorkspace(preset = {}, error = null) {
  if (dialogShowing('new-workspace')) return;
  const state = defaults(preset.name === undefined && !preset.parentId && !preset.source && draft ? { ...draft, ...preset } : preset);
  state.agent = pickAgent(state.agent, state.machine);
  const availableAgents = () => agentsOn(state.machine);
  let refs = null;
  let source = state.source || null;
  let prCheckout = state.source?.type === 'pr' ? { fetch: state.fetch, start: state.start, upstream: state.upstream, reuseBranch: state.reuseBranch } : null;
  let branchEdited = (!!state.branch && state.branch !== branchSlug(state.name)) || (state.source?.type === 'pr' && !!state.branch);
  let baseEdited = !!state.base;
  let submitted = false;

  // Only when there are others. An issue or a parent decide where the work goes.
  const machine = h('select', { id: 'nw-machine' }, option('', t('mc_here', { name: store.data.stats?.label || 'ghostdev' }), !state.machine),
    ...machines().filter((m) => m.state === 'online' || m.id === state.machine).map((m) => option(m.id, m.name, m.id === state.machine)));
  machine.disabled = !!state.parentId || !!state.source;
  const project = h('select', { id: 'nw-project' });
  const kindRadios = ['worktree', 'main'].map((kind) => h('input', { type: 'radio', name: 'nw-kind', value: kind }));
  const kindBox = h('fieldset', { class: 'segmented', id: 'nw-kind' }, h('legend', { class: 'field-label', text: t('where') }),
    ['worktree', 'main'].map((kind, i) => h('label', {}, kindRadios[i], h('span', { text: t(kind === 'worktree' ? 'newWorktree' : 'projectFolder') }))));
  const kindHint = h('p', { class: 'field-hint' });
  const name = h('input', { type: 'text', id: 'nw-name', maxlength: '60', autocomplete: 'off', spellcheck: 'false', required: true });
  const base = h('input', { type: 'text', id: 'nw-base', class: 'mono', spellcheck: 'false', autocapitalize: 'off' });
  const branch = h('input', { type: 'text', id: 'nw-branch', class: 'mono', spellcheck: 'false', autocapitalize: 'off', maxlength: '120', placeholder: t('branchAuto') });
  const path = h('input', { type: 'text', id: 'nw-path', class: 'mono', spellcheck: 'false', autocapitalize: 'off' });
  const agent = h('select', { id: 'nw-agent' });
  const permission = h('select', { id: 'nw-permission' });
  const permissionNote = h('p', { class: 'field-hint warn', text: t('yoloWarning'), hidden: true });
  const model = h('input', { type: 'text', id: 'nw-model', class: 'mono', spellcheck: 'false', autocapitalize: 'off', placeholder: t('modelDefault') });
  const prompt = h('textarea', { id: 'nw-prompt', rows: '4', spellcheck: 'true' });
  const promptHint = h('span', { class: 'field-hint keys-hint', text: t(IS_MAC ? 'submitHintMac' : 'submitHint', { key: keyLabel('Mod+Enter') }) });
  const authorNote = source && state.author ? h('p', { class: 'field-hint', text: t('fg_authorNote', { author: state.author }) }) : null;
  const promptCutNote = source && state.promptTruncated ? h('p', { class: 'field-hint warn', text: t('fg_promptCut') }) : null;
  const prNote = source && state.prNoteKey ? h('p', { class: 'field-hint', text: t(state.prNoteKey) }) : null;
  const sourceBanner = source ? (() => {
    const label = source.type === 'pr'
      ? t('fg_fromPrBanner', { n: source.id, title: source.title || '' })
      : t('fg_fromIssueBanner', { key: source.key || '#' + source.id, title: source.title || '' });
    const ext = /^https?:\/\//i.test(source.url || '')
      ? h('a', { class: 'iconbtn', href: source.url, target: '_blank', rel: 'noopener noreferrer', 'aria-label': label, title: source.url }, icon('link'))
      : null;
    const clearBtn = h('button', {
      type: 'button',
      class: 'iconbtn',
      'aria-label': t('fg_removeSource'),
      title: t('fg_removeSource'),
      onclick: () => {
        source = null;
        prCheckout = null;
        bannerEl.hidden = true;
        if (authorNote) authorNote.hidden = true;
        if (promptCutNote) promptCutNote.hidden = true;
        if (prNote) prNote.hidden = true;
      },
    }, icon('x'));
    const bannerEl = h('div', { class: 'fg-source-banner' },
      icon('info'),
      h('span', { class: 'fg-source-banner-text', text: label, title: label }),
      ext,
      clearBtn);
    return bannerEl;
  })() : null;
  const alert = h('div', { class: 'form-error folder-error', role: 'alert', hidden: true });
  const submit = h('button', { type: 'submit', class: 'btn primary', id: 'nw-create', text: t('createWorkspaceButton') });

  const gitFields = h('div', { class: 'field-row' }, field(t('baseBranch'), base), field(t('branchName'), branch));
  const browse = browseButton(path, { id: 'nw-browse' });
  const pathField = h('div', { class: 'field-block' }, browseField(field(t('folderPath'), path), browse), h('span', { class: 'field-hint', text: t('folderPathHint') }));
  const modelField = field(t('model'), model);
  const agentRow = h('div', { class: 'field-row' }, field(t('agent'), agent), field(t('permissions'), permission), modelField);
  const limitNote = h('p', { class: 'limit-warning', id: 'nw-limit', role: 'status', hidden: true });
  const syncLimit = () => showLimitWarning(limitNote, {
    agent: state.machine ? '' : agent.value, model: modelField.hidden ? '' : model.value,
    pick: (name) => { model.value = name; syncLimit(); model.focus(); },
  });
  const promptField = field(t('firstPrompt'), prompt, promptHint);
  const fromIssueBtn = !source && issuePicker && hasIssuePicker()
    ? h('button', {
      type: 'button',
      class: 'linklike fg-source-link',
      text: t('fg_fromLink'),
      onclick: () => {
        submitted = true;
        draft = null;
        dialog.close();
        issuePicker({ projectId: project.value && project.value !== FOLDER && project.value !== ADD ? project.value : undefined });
      },
    })
    : null;
  if (authorNote) promptField.append(authorNote);
  if (promptCutNote) promptField.append(promptCutNote);
  if (prNote) promptField.append(prNote);
  if (fromIssueBtn) promptField.append(fromIssueBtn);

  const actionButtons = newWorkspaceActions.map((make) => make({ current: () => current(), close: () => { submitted = true; draft = null; dialog.close(); } }));
  // They start work, or look for a folder, on this machine only.
  const syncMachine = () => { for (const el of [...actionButtons, fromIssueBtn]) if (el) el.hidden = !!state.machine; browse.hidden = !!state.machine || !isOwner(); };
  syncMachine();

  const form = h('form', { class: 'form', novalidate: true },
    h('div', { class: 'form-body' },
      sourceBanner, machines().length ? field(t('mc_machine'), machine) : null, field(t('project'), project), kindBox, kindHint, field(t('workspaceName'), name), pathField, gitFields, agentRow, permissionNote, limitNote, promptField, alert),
    h('div', { class: 'form-actions' },
      // Other ways to start from what was typed; closing this way keeps no draft.
      actionButtons,
      h('button', { type: 'button', class: 'btn', text: t('cancel'), onclick: () => dialog.close() }),
      submit));

  const dialog = createDialog('modal form-dialog', form);
  dialog.id = 'new-workspace';
  dialog.dataset.sticky = '1';
  dialog.prepend(dialogHead(t(state.parentId ? 'newChildWorkspace' : 'newWorkspace'), dialog, 'nw-title'));
  dialog.setAttribute('aria-labelledby', 'nw-title');

  const isFolder = () => project.value === FOLDER;
  const kindValue = () => (isFolder() ? 'dir' : kindRadios[1].checked ? 'main' : 'worktree');
  const agentDef = () => availableAgents().find((a) => a.id === agent.value);

  function fillProjects() {
    const list = projectsOn(state.machine);
    project.replaceChildren(
      ...list.map((p) => option(p.id, p.name, p.id === state.projectId)),
      ...(list.length ? [] : [option('', t('noProjectsYet'), true)]),
      option(ADD, t('addProjectEllipsis'), false),
      option(FOLDER, t('folderWithoutGit'), state.kind === 'dir'));
  }

  function fillAgents() {
    agent.replaceChildren(...availableAgents().map((a) => option(a.id, a.id === 'shell' ? t('shellTerminal') : a.name, a.id === state.agent)));
  }

  function syncAgent() {
    const def = agentDef();
    const modes = def?.permissionModes ? Object.keys(def.permissionModes) : [];
    permission.parentElement.hidden = !modes.length;
    permission.replaceChildren(...['manual', 'auto', 'yolo'].filter((m) => modes.includes(m)).map((m) => option(m, t('perm_' + m), m === state.permission)));
    permissionNote.hidden = !modes.length || permission.value !== 'yolo';
    modelField.hidden = !can(def, 'model').ok;
    models.sync();
    promptField.hidden = !def || def.id === 'shell' || def.promptArg === 'none';
    prompt.setAttribute('placeholder', def && def.id !== 'shell' ? t('promptPlaceholder', { agent: def.name }) : '');
    syncLimit();
  }

  function syncKind() {
    const kind = kindValue();
    kindBox.hidden = kind === 'dir';
    gitFields.hidden = kind !== 'worktree';
    pathField.hidden = kind !== 'dir';
    const info = store.project(project.value);
    setText(kindHint, kind === 'worktree' ? t('worktreeHint') : kind === 'main' ? t('mainHint', { path: info?.path || '' }) : '');
    kindHint.hidden = kind === 'dir';
  }

  async function loadRefs() {
    refs = null;
    const info = store.project(project.value);
    if (!info) return;
    if (!baseEdited) base.value = info.defaultBase || '';
    try {
      const data = await get('projects/refs', { id: info.id }, { timeout: 15000 });
      if (project.value !== info.id) return;
      refs = data;
      // Without a commit there is nothing to make a worktree from.
      if (!data.branches?.length && !data.remotes?.length && !kindBox.hidden) { kindRadios[1].checked = true; syncKind(); }
      if (!baseEdited && !base.value) base.value = data.defaultBase || data.current || '';
      baseList.refresh();
    } catch (e) { /* free text still works */ }
  }

  const baseList = combobox(base, {
    label: t('baseBranch'),
    getOptions: () => (refs ? [...(refs.branches || []).map((value) => ({ value, group: t('localBranches') })), ...(refs.remotes || []).map((value) => ({ value, group: t('remoteBranches') }))] : []),
    onPick: () => { baseEdited = true; },
  });

  suggestFolders(path, () => state.machine);

  const models = modelPicker(model, { agent: () => agent.value + (state.machine ? '@' + state.machine : ''), mode: () => permission.value });

  fillProjects();
  fillAgents();
  kindRadios[state.kind === 'main' ? 1 : 0].checked = true;
  name.value = state.name || '';
  base.value = state.base || '';
  branch.value = state.branch || branchSlug(state.name || '');
  path.value = state.path || '';
  model.value = state.model || '';
  prompt.value = state.prompt || '';

  machine.addEventListener('change', () => {
    state.machine = machine.value;
    state.projectId = projectsOn(state.machine)[0]?.id || null;
    state.kind = 'worktree';
    state.agent = pickAgent(agent.value, state.machine);
    baseEdited = false;
    base.value = '';
    syncMachine();
    fillProjects();
    fillAgents();
    kindRadios[0].checked = true;
    syncAgent();
    syncKind();
    loadRefs();
  });
  project.addEventListener('change', () => {
    if (project.value === ADD) {
      project.value = state.projectId || '';
      dialog.close();
      addProjectDialog?.({ machine: state.machine || undefined, onAdded: (p) => openNewWorkspace({ ...current(), projectId: p.id, base: '' }), onFolder: (folder) => openNewWorkspace({ ...current(), projectId: null, kind: 'dir', path: folder }) });
      return;
    }
    state.projectId = project.value === FOLDER ? null : project.value;
    baseEdited = false;
    syncKind();
    loadRefs();
  });
  kindRadios.forEach((r) => r.addEventListener('change', syncKind));
  agent.addEventListener('change', () => { state.agent = agent.value; syncAgent(); });
  permission.addEventListener('change', () => { state.permission = permission.value; permissionNote.hidden = permission.value !== 'yolo'; models.tell(); });
  model.addEventListener('input', syncLimit);
  name.addEventListener('input', () => { if (!branchEdited) branch.value = branchSlug(name.value); });
  branch.addEventListener('input', () => { branchEdited = branch.value !== '' && branch.value !== branchSlug(name.value); });
  prompt.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); form.requestSubmit(); }
  });

  function current() {
    const kind = kindValue();
    const def = agentDef();
    const keepPrCheckout = !!prCheckout && kind === 'worktree' && project.value === state.projectId;
    return {
      machine: state.machine || undefined,
      projectId: isFolder() ? null : project.value || null,
      name: name.value.trim(),
      kind,
      base: kind === 'worktree' ? base.value.trim() : '',
      // An untouched branch is left to the server, which adds -2, -3 when it is taken.
      branch: kind === 'worktree' && branchEdited ? branch.value.trim() : '',
      path: kind === 'dir' ? path.value.trim() : '',
      agent: agent.value,
      permission: def?.permissionModes ? permission.value : undefined,
      model: modelField.hidden ? '' : model.value.trim(),
      prompt: promptField.hidden ? '' : prompt.value,
      parentId: state.parentId || undefined,
      ...(keepPrCheckout && prCheckout.fetch ? { fetch: prCheckout.fetch } : {}),
      ...(keepPrCheckout && prCheckout.start ? { start: prCheckout.start } : {}),
      ...(keepPrCheckout && prCheckout.upstream ? { upstream: prCheckout.upstream } : {}),
      ...(keepPrCheckout && prCheckout.reuseBranch ? { reuseBranch: prCheckout.reuseBranch } : {}),
    };
  }

  function showError(message, control, action) {
    setText(alert, message);
    if (action) alert.append(' ', h('button', { type: 'button', class: 'linklike', text: action.label, onclick: action.run }));
    alert.hidden = false;
    for (const el of form.querySelectorAll('[aria-invalid]')) el.removeAttribute('aria-invalid');
    if (control) {
      control.setAttribute('aria-invalid', 'true');
      control.focus();
    }
  }

  // A refused creation reopens the dialog with what was typed and says what to change.
  function showServerError(e) {
    if (e.branch) return showError(t('branchExists', { branch: state.branch }), branch);
    const other = e.id && store.workspace(e.id);
    if (other) return showError(t('folderTaken'), null, { label: t('openNamed', { name: other.name }), run: () => { dialog.close(); wb.select(other.id); } });
    return showFolderError(alert, e, { machine: state.machine, retry: () => form.requestSubmit() });
  }

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const v = current();
    if (v.kind !== 'dir' && !v.projectId) return showError(t('needProject'), project);
    if (!v.name) return showError(t('needName'), name);
    if (v.branch && !validBranch(v.branch)) return showError(t('badBranch'), branch);
    if (v.kind === 'dir' && !v.path) return showError(t('needPath'), path);
    if (v.machine && byId(v.machine)?.state !== 'online') return showError(t('mc_e_offline', { name: byId(v.machine)?.name || '' }), machine);
    saveSetting('lastProject', v.projectId);
    saveSetting('lastAgent', v.agent);
    // Skipping permission checks is chosen on purpose each time.
    if (v.permission && v.permission !== 'yolo') saveSetting('lastPermission', v.permission);
    const params = Object.fromEntries(Object.entries(v).filter(([, value]) => value !== '' && value !== undefined));
    if (v.projectId === null) {
      // A folder workspace is described by projectId null and its path.
      params.projectId = null;
      delete params.kind;
    }
    submitted = true;
    draft = null;
    dialog.close();
    createWorkspace(params, { branchHint: branchSlug(v.name) }).then((result) => {
      if (!result.ok) openNewWorkspace(v, result.error);
    });
    return undefined;
  });

  dialog.addEventListener('close', () => {
    if (!submitted && (name.value.trim() || prompt.value.trim())) draft = current();
  });

  syncAgent();
  syncKind();
  // A CLI installed or an agent added meanwhile should be offered now, not in two minutes.
  const offAgents = store.on('agents', () => {
    state.agent = pickAgent(agent.value, state.machine);
    fillAgents();
    syncAgent();
  });
  const offUsage = store.on('usage', syncLimit);
  dialog.addEventListener('close', () => { offAgents(); offUsage(); });
  refresh('agents');
  openDialog(dialog);
  loadRefs();
  if (error) showServerError(error);
  else if (!coarsePointer.matches) name.focus();
}
