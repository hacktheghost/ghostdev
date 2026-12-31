// The sidebar: workspaces by project, loose sessions and archived workspaces, as trees with
// filtering, keyboard navigation and context menus.
import { $, reconcile, setText } from '../core/dom.js';
import { schedule } from '../core/emitter.js';
import * as store from '../core/store.js';
import { readStore, writeStore } from '../core/settings.js';
import { atLeast } from '../core/role.js';
import { t } from '../i18n/index.js';
import { openMenu } from '../ui/menu.js';
import { inlineInput } from '../ui/inline.js';
import { copyWithToast } from '../ui/clipboard.js';
import * as wb from '../workbench/index.js';
import { looseName, sessionTooltip, stateName } from '../sessions/labels.js';
import { allSessions, killSession, peek, renameSessionDialog } from '../sessions/actions.js';
import { resumeSessions, stoppedNote } from '../sessions/stopped.js';
import * as actions from '../workspaces/actions.js';
import { openNewWorkspace } from '../workspaces/new-dialog.js';
import { openAddProject, openFolder, openProjectSettings } from '../workspaces/projects.js';
import { openAgents } from '../settings/agents.js';
import { offerSignIn, openAccounts } from '../settings/accounts.js';
import { noAgentInstalled } from '../settings/agent-model.js';
import { buildSidebar } from './model.js';
import { createArt } from '../fx/art.js';
import { byId, machineOf, machines, onMachines } from '../machines/index.js';
import { machineRows } from '../machines/model.js';
import { machineMenu } from '../machines/dialog.js';
import { createRow, updateRow } from './rows.js';

const KEY = 'ghost.dev.sidebar';
const saved = readStore(KEY, {}) || {};
const open = {
  collapsed: new Set(saved.collapsed || []),
  groups: new Set(saved.groups || []),
  parents: new Set(saved.parents || []),
  archived: !!saved.archived,
};
let syncSignIn = null; // the first-run offer to sign in (init)
const persist = () => writeStore(KEY, { collapsed: [...open.collapsed], groups: [...open.groups], parents: [...open.parents], archived: open.archived });

let root = null;
let filter = null;
let focusKey = null;
let closeDrawer = () => {};
let lastSelection = '';

const items = () => [...root.querySelectorAll('[role="treeitem"]')];

function looseRows() {
  const openTabs = wb.looseTabs().map((tab) => tab.session);
  const others = [...store.looseSessions().map((s) => s.name), ...store.lostOf(null).map((p) => p.session)].filter((n) => !openTabs.includes(n)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const current = wb.currentKey() === wb.SESSIONS ? wb.activeSession() : null;
  const notes = { perms: t('needsPermissionShort'), input: t('idleShort'), done: t('finishedShort'), error: t('failedShort') };
  return [...openTabs, ...others].map((name) => {
    const info = store.session(name);
    const stopped = store.lost(name);
    if (stopped) return { name, label: looseName(name), info, stopped: [stopped], open: openTabs.includes(name), selected: name === current, state: 'stopped', note: t('stoppedShort') };
    return { name, label: looseName(name), info, open: openTabs.includes(name), selected: name === current, state: store.sessionStatus(info), note: notes[store.sessionStatus(info)] || '' };
  });
}

// Other modules add entries to the context menus: each function gets the row.
export const menuExtensions = { project: [], group: [], workspace: [] };
// What only works on this machine says nothing on the rows of another: `remote` marks the rest.
const extra = (kind, row) => menuExtensions[kind].filter((entries) => !row.machine || entries.remote).flatMap((entries) => entries(row));

const api = {
  activate(row, { toggle } = {}) {
    if (row.type === 'project' || row.type === 'machine') return flip(open.collapsed, row.id);
    if (row.type === 'group') return flip(open.groups, row.id);
    if (row.type === 'archived' && row.machine) return flip(open.groups, 'archived@' + row.machine);
    if (row.type === 'archived') { open.archived = !row.expanded; persist(); return render(); }
    if (row.type === 'session') {
      wb.openSession(row.name);
      return closeDrawer();
    }
    if (toggle && row.expanded !== undefined) return flip(open.parents, row.ws.id);
    wb.select(row.ws.id);
    return closeDrawer();
  },
  menu(row, at) {
    if (row.type === 'session') return sessionMenu(row, at);
    if (row.type === 'project') return projectMenu(row, at);
    if (row.type === 'machine') return machineMenu(row.id, at);
    if (row.type === 'workspace') return workspaceMenu(row, at);
    if (row.type === 'group' && extra('group', row).length) return openMenu(extra('group', row), at);
    return null;
  },
  newWorkspace: (projectId) => openNewWorkspace({ projectId }),
  rename: (row) => renameRow(row),
  retry: (row) => actions.retry(row.ws.id),
  remove: (row) => actions.remove(row.ws.id),
  stateLabel: (row) => (row.state === 'idle' ? '' : ['creating', 'error', 'archived'].includes(row.state) ? t('ws_' + row.state) : stateName(row.state, row.sessions.find((s) => store.sessionStatus(s) === row.state))),
  sessionTitle: (row) => (row.stopped ? row.label + ': ' + stoppedNote(row.stopped) : sessionTooltip(row.name, row.info || undefined)),
};

function flip(set, id) {
  if (set.has(id)) set.delete(id);
  else set.add(id);
  persist();
  render();
}

function renameRow(row) {
  if (row.type === 'session' && row.stopped) return null;
  if (!atLeast(row.type === 'session' ? 'owner' : 'editor')) return null;
  if (row.type === 'session') return renameSessionDialog(row.name);
  if (row.type !== 'workspace' || store.isTemp(row.ws.id)) return null;
  const node = root.querySelector(`[data-key="${CSS.escape(row.key)}"] .item-name`);
  if (!node) return null;
  return inlineInput(node, row.ws.name, t('workspaceName'), (next) => {
    if (next) actions.rename(row.ws.id, next);
  });
}

function workspaceMenu(row, at) {
  const { ws } = row;
  if (store.isTemp(ws.id)) return;
  const ready = ws.status === 'ready';
  openMenu([
    { label: t('open'), icon: 'terminal', action: () => { wb.select(ws.id); closeDrawer(); } },
    row.stopped?.length > 0 && { needs: 'owner', label: t('stoppedResumeSessions'), icon: 'restore', action: () => resumeSessions(row.stopped.map((p) => p.session)) },
    ready && { needs: 'editor', label: t('newTerminalEllipsis'), icon: 'plus', action: () => openMenu(actions.terminalItems(ws.id), at) },
    ready && ws.kind !== 'dir' && ws.projectId && { needs: 'editor', label: t('newChildWorkspace'), icon: 'branch', action: () => openNewWorkspace({ projectId: ws.projectId, parentId: ws.id, base: ws.branch || '' }) },
    '-',
    { needs: 'editor', label: t('rename'), icon: 'rename', hint: 'F2', action: () => renameRow(row) },
    { needs: 'editor', label: t(ws.unread ? 'markRead' : 'markUnread'), icon: 'unread', action: () => actions.setUnread(ws.id, !ws.unread) },
    ws.path && { label: t('copyPath'), icon: 'copy', action: () => copyWithToast(ws.path) },
    ws.branch && { label: t('copyBranch'), icon: 'copy', action: () => copyWithToast(ws.branch, t('branchCopied')) },
    ...extra('workspace', row),
    '-',
    ready && { needs: 'editor', label: t('archiveWorkspace'), icon: 'archive', action: () => actions.archive(ws.id) },
    ws.status === 'archived' && { needs: 'editor', label: t('restore'), icon: 'restore', action: () => actions.restore(ws.id) },
    ws.status === 'error' && { needs: 'editor', label: t('retry'), icon: 'refresh', action: () => actions.retry(ws.id) },
    ws.status !== 'creating' && { needs: 'editor', label: t(ws.kind && ws.kind !== 'worktree' ? 'forgetWorkspace' : 'deleteWorkspace'), icon: 'trash', danger: true, action: () => actions.remove(ws.id) },
  ], at);
}

function sessionMenu(row, at) {
  openMenu([
    { label: t('open'), icon: 'terminal', action: () => { wb.openSession(row.name); closeDrawer(); } },
    row.stopped && { needs: 'owner', label: t('stoppedResume'), icon: 'restore', action: () => resumeSessions([row.name]) },
    !row.stopped && { label: t('peek'), icon: 'eye', action: () => peek(row.name) },
    !row.stopped && { needs: 'owner', label: t('rename'), icon: 'rename', action: () => renameSessionDialog(row.name) },
    '-',
    { needs: row.stopped ? 'owner' : 'editor', label: t(row.stopped ? 'stoppedForget' : 'killSession'), icon: 'trash', danger: true, action: () => killSession(row.name) },
  ], at);
}

function projectMenu(row, at) {
  const project = store.project(row.id);
  if (!project) return;
  openMenu([
    { needs: 'editor', label: t('newWorkspace'), icon: 'plus', action: () => openNewWorkspace({ projectId: row.id }) },
    { needs: 'owner', label: t('projectSettingsShort'), icon: 'settings', action: () => openProjectSettings(row.id) },
    { label: t('copyPath'), icon: 'copy', action: () => copyWithToast(project.path) },
    ...extra('project', row),
  ], at);
}

function onKeydown(e) {
  const item = e.target.closest('[role="treeitem"]');
  if (!item || e.target !== item) return;
  const all = items();
  const i = all.indexOf(item);
  const node = nodeOf(item);
  if (!node) return;
  const { row } = node;
  const focus = (el) => el?.focus();
  if (e.key === 'ArrowDown') focus(all[i + 1]);
  else if (e.key === 'ArrowUp') focus(all[i - 1] || filter);
  else if (e.key === 'Home') focus(all[0]);
  else if (e.key === 'End') focus(all[all.length - 1]);
  else if (e.key === 'ArrowRight') {
    if (row.expanded === false) api.activate(row, { toggle: true });
    else if (row.expanded) focus(all[i + 1]);
  } else if (e.key === 'ArrowLeft') {
    if (row.expanded) api.activate(row, { toggle: true });
    else focus(all.slice(0, i).reverse().find((el) => Number(el.getAttribute('aria-level')) < row.level));
  } else if (e.key === 'Enter' || e.key === ' ') api.activate(row);
  else if (e.key === 'F2') renameRow(row);
  else if (e.key === 'Delete' && atLeast('editor')) {
    if (row.type === 'workspace') actions.remove(row.ws.id);
    else if (row.type === 'session') killSession(row.name);
    else return;
  } else if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) api.menu(row, node.el);
  else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
    // Typing filters.
    filter.focus();
    return;
  } else return;
  e.preventDefault();
}

const nodes = new Map(); // tree element -> Map(key -> node)
function nodeOf(el) {
  const map = nodes.get(el.parentElement);
  return map?.get(el.dataset.key) || null;
}

function renderTree(tree, rows) {
  nodes.set(tree, reconcile(tree, rows, (r) => r.key, (r) => createRow(r, api), (node, r) => updateRow(node, r, api)));
}

function renderNow() {
  if (!root) return;
  const loose = looseRows();
  const selected = wb.currentKey() === wb.SESSIONS ? null : wb.currentKey();
  const projects = store.projects();
  const workspaces = store.workspaces();
  // A tab can outlive the machine it was on: it is then listed with this one's.
  const here = (id) => !byId(machineOf(id));
  const common = { sessionsOf: store.sessionsOf, stoppedOf: store.lostOf, filter: filter.value, selected, open };
  const model = buildSidebar({ projects, workspaces: workspaces.filter((w) => here(w.id)), loose: loose.filter((s) => here(s.name)), ...common });
  const others = machineRows({ machines: machines(), projects: store.allProjects(), workspaces, loose, ...common });
  const supported = store.data.supported;
  $('side-workspaces').hidden = !supported;
  renderTree($('ws-tree'), supported ? model.workspaces : []);
  renderTree($('session-tree'), model.sessions);
  renderTree($('machine-tree'), others);
  $('side-machines').hidden = !others.length;
  renderTree($('archived-tree'), supported ? model.archived : []);
  $('side-archived').hidden = !model.archived.length;

  const hint = $('side-empty');
  const firstRun = store.data.loaded.projects && store.data.loaded.workspaces && !workspaces.length;
  hint.hidden = !firstRun || !!filter.value;
  if (!hint.hidden) {
    if (!hint.querySelector('.fx-art')) {
      const art = createArt('first-run', 'fx-art is-compact is-alive');
      if (art) hint.prepend(art);
    }
    setText($('side-empty-text'), t(projects.length ? 'noWorkspacesHint' : 'firstRunHint'));
    $('side-empty-project').hidden = projects.length > 0;
    $('side-empty-folder').hidden = projects.length > 0;
    $('side-empty-workspace').classList.toggle('primary', projects.length > 0);
    $('side-empty-project').classList.toggle('primary', !projects.length);
    // First run on a machine without any agent CLI: offer to install one.
    const noAgent = store.data.loaded.agents && noAgentInstalled(store.data.agents);
    $('side-empty-agents').hidden = $('side-empty-install').hidden = !noAgent;
    syncSignIn?.();
  }
  $('side-nomatch').hidden = !filter.value || !!(others.length || model.workspaces.length || model.sessions.length || model.archived.length);

  // One tab stop for the whole sidebar.
  const all = items();
  const selectedKey = selected ? 'w:' + selected : 's:' + wb.activeSession();
  const selection = selectedKey;
  if (selection !== lastSelection) {
    lastSelection = selection;
    focusKey = selectedKey;
    const el = all.find((x) => x.dataset.key === selectedKey);
    el?.scrollIntoView({ block: 'nearest' });
  }
  const current = all.find((x) => x === document.activeElement) || all.find((x) => x.dataset.key === focusKey) || all[0];
  for (const el of all) {
    const tab = el === current ? '0' : '-1';
    if (el.getAttribute('tabindex') !== tab) el.setAttribute('tabindex', tab);
  }
}

export const render = () => schedule(renderNow);

export function focus() {
  // With no workspace yet, what to do first: on a short screen the row of a session is below it.
  const first = $('side-empty').hidden ? null : $('side-empty').querySelector('.primary:not([hidden])');
  const current = items().find((x) => x.getAttribute('tabindex') === '0');
  (first || current || filter).focus();
  if (first) $('side-empty').scrollIntoView({ block: 'nearest' });
}

export function init({ onNavigate }) {
  root = $('sidebar');
  filter = $('side-filter');
  closeDrawer = onNavigate;
  root.addEventListener('keydown', onKeydown);
  root.addEventListener('focusin', (e) => {
    const item = e.target.closest('[role="treeitem"]');
    if (!item) return;
    focusKey = item.dataset.key;
    for (const el of items()) el.setAttribute('tabindex', el === item ? '0' : '-1');
  });
  filter.addEventListener('input', renderNow);
  filter.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); items()[0]?.focus(); }
    else if (e.key === 'Enter') {
      const first = items().find((x) => nodeOf(x)?.row.type === 'workspace' || nodeOf(x)?.row.type === 'session');
      if (first && filter.value) { e.preventDefault(); api.activate(nodeOf(first).row); }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      if (filter.value) { filter.value = ''; renderNow(); }
      else wb.focusTerminal();
    }
  });
  $('side-new-workspace').addEventListener('click', () => openNewWorkspace());
  for (const id of ['side-open-folder', 'side-empty-folder']) $(id).addEventListener('click', () => openFolder({ onAdded: (p) => openNewWorkspace({ projectId: p.id }) }));
  $('side-add-project').addEventListener('click', () => openAddProject({ onAdded: (p) => openNewWorkspace({ projectId: p.id }) }));
  $('side-empty-project').addEventListener('click', () => openAddProject({ onAdded: (p) => openNewWorkspace({ projectId: p.id }) }));
  $('side-empty-workspace').addEventListener('click', () => openNewWorkspace());
  syncSignIn = offerSignIn($('side-empty-accounts'), () => store.data.loaded.agents && !$('side-empty').hidden && !noAgentInstalled(store.data.agents));
  $('side-empty-accounts').addEventListener('click', () => { closeDrawer(); openAccounts(); });
  $('side-empty-install').addEventListener('click', () => { closeDrawer(); openAgents(); });
  $('side-all-sessions').addEventListener('click', () => { closeDrawer(); allSessions(); });
  $('side-new-session').addEventListener('click', () => { closeDrawer(); wb.newLooseSession(); });
  store.on('sessions', render);
  store.on('workspaces', render);
  store.on('projects', render);
  store.on('agents', render);
  onMachines(render);
  wb.onWorkbench('select', render);
  wb.onWorkbench('focus', render);
  wb.onWorkbench('rendered', render);
  render();
}
