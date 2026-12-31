// Every action with a name: the palette lists them, shortcuts run them, Settings shows them.
import * as store from '../core/store.js';
import { t } from '../i18n/index.js';
import { atLeast, commandAllowed } from '../core/role.js';
import { copyWithToast } from '../ui/clipboard.js';
import { keyLabel } from '../core/platform.js';
import * as wb from '../workbench/index.js';
import * as panels from '../panels/host.js';
import { setPaletteSource } from '../palette/index.js';
import { backgroundText, looseName, sessionLabel, stateName } from '../sessions/labels.js';
import { allSessions, nextWaiting } from '../sessions/actions.js';
import * as actions from '../workspaces/actions.js';
import { openNewSession, startable } from '../workspaces/new-session.js';
import { openNewWorkspace } from '../workspaces/new-dialog.js';
import { openAddProject, openFolder, openProjectSettings } from '../workspaces/projects.js';
import { openAgents } from '../settings/agents.js';
import { openAccounts } from '../settings/accounts.js';
import { openInbox } from '../topbar/index.js';
import { openSetup } from '../setup/index.js';
import { openSettings } from '../settings/surface.js';
import { reportProblem } from '../settings/about.js';
import { byId, machineName, machineOf } from '../machines/index.js';
import { openMachines } from '../machines/dialog.js';
import { windowCommands } from './window-commands.js';
import { scopeOf, partOf, whereOf } from '../workspaces/scope.js';
import { toggleSidebar } from './shell.js';

const thenWorkspace = { onAdded: (p) => openNewWorkspace({ projectId: p.id }) };

/*
 * { id, title(), run(), key?: {code, shift?}, hint?, icon?, when?(), passthrough? }
 * `key` shortcuts are Alt (Option on a Mac) + physical key, so layouts and Option
 * characters agree; `hint` is how it reads here. A `passthrough` command whose `when` says
 * no leaves its keys to the terminal.
 */
export const COMMANDS = [
  { id: 'workspace.new', title: () => t('newWorkspace'), icon: 'plus', key: { code: 'KeyN', shift: true }, hint: keyLabel('Alt+Shift+N'), run: () => openNewWorkspace(), when: () => store.data.supported },
  { id: 'project.add', title: () => t('addProject'), icon: 'folder-plus', run: () => openAddProject(thenWorkspace), when: () => store.data.supported },
  { id: 'folder.open', title: () => t('br_open'), icon: 'folder', run: () => openFolder(thenWorkspace), when: () => store.data.supported },
  { id: 'terminal.new', title: () => t('newTerminal'), icon: 'terminal', key: { code: 'KeyN' }, hint: keyLabel('Alt+N'), run: () => wb.newTab() },
  { id: 'session.newAgent', title: () => t('ns_new'), icon: 'agent', run: () => openNewSession(), when: () => startable().length > 0 },
  { id: 'session.new', title: () => t('ns_terminal'), icon: 'terminal', run: () => wb.newLooseSession(), when: () => !!wb.currentWorkspace() },
  { id: 'tab.close', title: () => t('closeTabShort'), icon: 'x', key: { code: 'KeyW' }, hint: keyLabel('Alt+W'), run: () => { const tab = wb.activeTab(); if (tab) wb.closeTab(tab.id); }, when: () => !!wb.activeTab() },
  { id: 'pane.splitRight', title: () => t('splitRight'), icon: 'split-right', key: { code: 'Backslash' }, hint: keyLabel('Alt+Backslash'), run: () => wb.split('right') },
  { id: 'pane.splitDown', title: () => t('splitDown'), icon: 'split-down', key: { code: 'Minus' }, hint: keyLabel('Alt+Minus'), run: () => wb.split('bottom') },
  { id: 'pane.maximize', title: () => t('maximizeOrRestore'), icon: 'maximize', key: { code: 'KeyZ' }, hint: keyLabel('Alt+Z'), run: () => wb.toggleMaximize() },
  { id: 'view.sidebar', title: () => t('toggleSidebar'), icon: 'sidebar', key: { code: 'KeyB' }, hint: keyLabel('Alt+B'), run: toggleSidebar },
  { id: 'view.panel', title: () => t('toggleRightPanel'), icon: 'panel', run: () => panels.toggle() },
  { id: 'view.files', title: () => t('toggleFiles'), icon: 'folder', key: { code: 'KeyE' }, hint: keyLabel('Alt+E'), run: () => panels.toggle('files'), when: () => panels.hasPanel('files') },
  { id: 'view.changes', title: () => t('showChanges'), icon: 'git', key: { code: 'KeyG' }, hint: keyLabel('Alt+G'), run: () => panels.toggle('changes'), when: () => panels.hasPanel('changes') },
  { id: 'view.search', title: () => t('searchInFiles'), icon: 'search', key: { code: 'KeyF', shift: true }, hint: keyLabel('Alt+Shift+F'), run: () => panels.open('search'), when: () => panels.hasPanel('search') },
  { id: 'view.info', title: () => t('showInfo'), icon: 'info', run: () => panels.open('info') },
  { id: 'sessions.next', title: () => t('peekNextWaiting'), icon: 'eye', key: { code: 'KeyA' }, hint: keyLabel('Alt+A'), run: nextWaiting },
  { id: 'sessions.all', title: () => t('cmd_sessions'), icon: 'sessions', run: allSessions },
  { id: 'inbox.open', title: () => t('openInbox'), icon: 'inbox', run: openInbox },
  { id: 'settings.open', title: () => t('openSettings'), icon: 'settings', run: () => openSettings() },
  { id: 'setup.open', title: () => t('su_open'), icon: 'ghost', run: openSetup, when: () => store.data.supported },
  { id: 'about.open', title: () => t('about_open'), icon: 'info', run: () => openSettings('about') },
  { id: 'about.report', title: () => t('about_report'), icon: 'edit', run: reportProblem },
  { id: 'providers.manage', title: () => t('pv_title'), icon: 'globe', run: () => openSettings('providers'), when: () => store.data.supported },
  { id: 'accounts.manage', title: () => t('cmd_accounts'), icon: 'agent', run: openAccounts, when: () => store.data.supported },
  { id: 'agents.manage', title: () => t('manageAgents'), icon: 'agent', run: openAgents, when: () => store.data.supported },
  { id: 'machines.manage', title: () => t('mc_manage'), icon: 'desktop', run: () => openMachines() },
  { id: 'machines.add', title: () => t('mc_add'), icon: 'plus', run: () => openMachines({ add: true }) },
  { id: 'ws.unread', title: () => t('markUnread'), icon: 'unread', run: () => actions.setUnread(wb.currentKey(), true), when: () => !!wb.currentWorkspace() },
  { id: 'ws.copyPath', title: () => t('copyWorkspacePath'), icon: 'copy', run: () => copyWithToast(wb.currentWorkspace().path), when: () => !!wb.currentWorkspace()?.path },
  { id: 'ws.child', title: () => t('newChildWorkspace'), icon: 'branch', run: () => { const ws = wb.currentWorkspace(); openNewWorkspace({ projectId: ws.projectId, parentId: ws.id, base: ws.branch || '' }); }, when: () => wb.currentWorkspace()?.status === 'ready' && !!wb.currentWorkspace()?.projectId },
  { id: 'ws.archive', title: () => t('archiveWorkspaceNamed', { name: wb.currentWorkspace().name }), icon: 'archive', run: () => actions.archive(wb.currentKey()), when: () => wb.currentWorkspace()?.status === 'ready' && !wb.currentWorkspace().loose },
  { id: 'ws.delete', title: () => (wb.currentWorkspace().loose ? t('killSession') : t('deleteWorkspaceNamed', { name: wb.currentWorkspace().name })), icon: 'trash', run: () => actions.remove(wb.currentKey()), when: () => !!wb.currentWorkspace() },
  ...windowCommands,
];

/** Whether a command applies now, and to whoever is signed in. */
export const applies = (command) => commandAllowed(command.id) && (!command.when || command.when());

// The heading a command is listed under, by the start of its id; the first that fits. What is
// new and unknown here goes under "Open".
const GROUPS = [
  ['create', /^(workspace\.new|project\.add|folder\.open|terminal\.new|session\.new(Agent)?|or\.(fanout|task|automation|crew\.\w+)|fg\.fromIssue)$/],
  ['here', /^(ws\.|in\.(activity|checkpoints?|checks|runChecks)$|fg\.pr$|or\.compare$|files\.attach$)/],
  ['agents', /^(agent\.|chat\.|session\.face|ghost\.)/],
  ['panels', /^(view\.(panel|files|changes|search|info)$|browser\.)/],
  ['windows', /^(tab\.|pane\.|win\.|view\.(sidebar|mode)$)/],
  ['settings', /^(settings|setup|about|accounts|agents|machines|plugins)\./],
];
const groupOf = (id) => GROUPS.find(([, fits]) => fits.test(id))?.[0] || 'open';
// Panels with a command (and a shortcut) of their own are not listed twice.
const OWN_COMMAND = new Set(['files', 'changes', 'search', 'info', 'agent-browser']);

const keys = (...specs) => specs.map(keyLabel).join('  ');
export const shortcutList = () => [
  [keys('Mod+K', 'Alt+K'), t('sc_palette')],
  [keyLabel('Alt+1–9'), t('sc_tab')], [keys('Alt+[', 'Alt+]'), t('sc_cycle')], [keys('Alt+N'), t('sc_new')], [keys('Alt+W'), t('sc_close')],
  [keys('Alt+Backslash', 'Alt+Minus'), t('sc_split')], [keyLabel('Alt+←↑↓→'), t('sc_focus')], [keys('Alt+Z'), t('sc_max')],
  [keys('Alt+B'), t('sc_sidebar')], [keys('Alt+E'), t('sc_files')], [keys('Alt+G'), t('sc_changes')],
  [keys('Alt+Shift+P'), t('sc_pr')], [keys('Alt+Shift+I'), t('sc_issues')],
  [keys('Alt+A'), t('sc_attention')], [keys('Alt+Shift+N'), t('sc_workspace')],
  [keys('Alt+Shift+W'), t('sc_winMode')],
  [keyLabel('Ctrl+Alt+←↑↓→'), t('sc_winSnap')],
  [keys('Alt+Backquote', 'Alt+Shift+Backquote'), t('sc_winCycle')],
  [keys('Alt+Shift+D', 'Alt+Shift+C', 'Alt+Shift+G'), t('sc_winArrange')],
  [keys('Alt+Shift+X'), t('win_close')],
  [keys('Alt+Shift+M'), t('win_menu')],
];

const GROUP_OF = { workspaces: 'workspace', sessions: 'session', missions: 'mission', companies: 'company' };
function workspaceItems(current) {
  return store.workspaces()
    .filter((ws) => !store.isTemp(ws.id))
    .sort((a, b) => (b.lastActive || 0) - (a.lastActive || 0))
    .map((ws) => {
      const archived = ws.status === 'archived';
      const state = store.workspaceState(ws);
      const project = store.project(ws.projectId);
      return {
        id: 'ws:' + ws.id, group: archived ? 'archived' : GROUP_OF[scopeOf(ws)], title: ws.name,
        agent: ws.agent && ws.agent !== 'shell' ? store.agentAtWork(ws, store.sessionsOf(ws.id)) : null,
        subtitle: [machineName(ws.id), archived ? t('archived') : null, whereOf(ws), project?.name, ws.branch].filter(Boolean).join(' · '),
        keywords: [ws.path, ws.origin && partOf(ws).title, ws.origin?.name].filter(Boolean).join(' '), dot: archived ? 'shell' : state,
        urgent: !archived && state === 'perms', failed: !archived && state === 'error', current: current === ws.id,
        run: () => wb.select(ws.id),
      };
    });
}

function sessionItems(current) {
  const active = current === wb.SESSIONS ? wb.activeSession() : null;
  const open = wb.looseTabs().map((tab) => tab.session);
  const loose = store.looseSessions().map((s) => s.name);
  const names = [...new Set([...open, ...loose])];
  const items = names.map((name) => {
    const info = store.session(name);
    return {
      id: 's:' + name, group: 'session', title: looseName(name),
      subtitle: [machineName(name), t('session'), info && stateName(store.sessionStatus(info), info), backgroundText(info)].filter(Boolean).join(' · '), keywords: name + ' ' + (info?.cwd || ''),
      dot: store.sessionStatus(info), urgent: store.needsYou(info), failed: store.sessionStatus(info) === 'error', current: name === active,
      run: () => wb.openSession(name),
    };
  });
  for (const s of store.allSessions()) {
    if (!s.workspaceId) continue;
    items.push({
      agent: s.agent && s.agent !== 'shell' ? s.agent : null,
      id: 's:' + s.name, group: 'terminal', title: sessionLabel(s.name, s), subtitle: [machineName(s.name), t('terminal'), whereOf(store.workspace(s.workspaceId)), stateName(store.sessionStatus(s), s), backgroundText(s)].filter(Boolean).join(' · '),
      keywords: s.name, dot: store.sessionStatus(s), current: s.name === wb.activeSession(), run: () => wb.openSession(s.name),
    });
  }
  return items;
}

export function paletteItems() {
  const current = wb.currentKey();
  const projects = store.allProjects().filter((p) => !machineOf(p.id) || byId(machineOf(p.id))?.state === 'online').flatMap((p) => [
    atLeast('editor') && { id: 'project:new:' + p.id, group: 'project', title: t('newWorkspaceIn', { name: p.name }), subtitle: [machineName(p.id), t('project')].filter(Boolean).join(' · '), icon: 'plus', run: () => openNewWorkspace({ projectId: p.id }) },
    atLeast('owner') && { id: 'project:settings:' + p.id, group: 'project', title: t('projectSettings', { name: p.name }), subtitle: [machineName(p.id), t('project')].filter(Boolean).join(' · '), icon: 'settings', run: () => openProjectSettings(p.id) },
  ].filter(Boolean));
  // One for each agent, found by its name; with nothing typed the command above is enough.
  const starts = startable().map((a) => ({ id: 'start:' + a.id, group: 'start', title: t('ns_with', { agent: a.name }), subtitle: t('sessions'), agent: a.id, run: () => openNewSession({ agent: a.id }) }));
  const panelItems = panels.panelList().filter((p) => !OWN_COMMAND.has(p.id)).map((p) => ({ id: 'panel:' + p.id, group: 'action', section: 'panels', title: t('showPanelNamed', { name: p.title(t) }), icon: p.icon, run: () => panels.open(p.id) }));
  const commands = COMMANDS.filter(applies).map((c) => ({ id: 'cmd:' + c.id, group: 'action', section: groupOf(c.id), title: c.title(), icon: c.icon, hint: c.hint, run: c.run }));
  return [...workspaceItems(current), ...sessionItems(current), ...projects, ...starts, ...commands, ...panelItems];
}

export function init() {
  setPaletteSource(paletteItems);
}
