// The workbench: which view is shown (a workspace, or the loose sessions), its layout (panes
// or floating windows) and tabs, and the terminals behind them. Everything that opens, moves
// or closes a tab goes through here.
import { $, h } from '../core/dom.js';
import { createEmitter, schedule } from '../core/emitter.js';
import { readStore, saveSetting, writeStore } from '../core/settings.js';
import { keyLabel } from '../core/platform.js';
import * as store from '../core/store.js';
import { refresh } from '../core/live.js';
import * as T from '../layout/tree.js';
import * as W from '../layout/windows.js';
import { t } from '../i18n/index.js';
import { openMenu, menuOpen } from '../ui/menu.js';
import { anyDialogOpen } from '../ui/dialog.js';
import { inlineActive, inlineInput } from '../ui/inline.js';
import { toast } from '../ui/toast.js';
import { createContentLayer, typing } from '../terminal/frames.js';
import { attachItem } from '../drop/index.js';
import { narrow, coarsePointer } from '../terminal/keybar.js';
import { displayName, looseName, sessionTooltip, setTabNameSource, terminalLabel } from '../sessions/labels.js';
import { createRenderer } from './render.js';
import { createTabDrag } from './drag.js';
import { createStates } from './states.js';
import { createWindowView } from './windows/view.js';
import { createGestures } from './windows/gestures.js';
import { createTaskbar } from './windows/taskbar.js';
import { createWindowActions } from './windows/actions.js';
import { isOwner } from '../core/role.js';
import { SESSIONS, dropLayout, loadLayout, orderedTabs, pruneLayouts, saveLayout, succeed, tabId, terminalTab } from './persist.js';
import { machineOf } from '../machines/ids.js';
import { placeFor } from './place.js';
import { createLoose } from './loose.js';
import { isUsers } from '../workspaces/scope.js';

export { SESSIONS };

const VIEW = 'ghost.dev.view';
const WORKSPACE_NAME = /^gw-([a-z0-9]+)-\d+(@m[a-z0-9]{8})?$/;
const TASKBAR = 36; // as in css/windows.css
// Windows need room: below this the phone layout shows, and the window state waits.
const wide = window.matchMedia('(min-width: 720px)');

const events = createEmitter();
export const onWorkbench = events.on; // 'select', 'focus', 'ready', 'mode', 'rendered'

const layouts = new Map();
const justCreated = new Set(); // workspaces created here: show the agent when it starts
const lastAgents = new Map(); // workspace id -> agent session last worked with
const plain = createLoose();
const suspended = new Set();
const leftArchived = new Set(); // of those, the ones that did get archived
let recent = []; // workspaces looked at, last first
let current = SESSIONS;
let settledIn = false;
let layer = null;
let renderer = null;
let view = null; // the windows
let gestures = null;
let taskbar = null;
let windowActions = null;
let drawStates = null;
let startDrag = null;
let actions = {};
let pruned = false;

// ---- lookups ----
const workspaceIdOf = (name) => {
  const match = WORKSPACE_NAME.exec(name);
  return store.session(name)?.workspaceId || (match ? match[1] + (match[2] || '') : null);
};
// The view a session belongs to: its workspace, or the loose sessions.
export function homeOf(name) {
  const id = workspaceIdOf(name);
  return id && (store.workspace(id) || !store.data.loaded.workspaces) ? id : SESSIONS;
}

function layoutOf(key) {
  let layout = layouts.get(key);
  if (!layout) {
    layout = loadLayout(key);
    layouts.set(key, layout);
    if (key !== SESSIONS) syncWorkspace(key, layout);
  }
  return layout;
}
const save = (key = current) => saveLayout(key, layoutOf(key));
const terminalIn = (layout, session) => [...layout.tabs.values()].find((x) => x.kind === 'terminal' && x.session === session) || null;
const focusedGroup = (layout = layoutOf(current)) => T.findGroup(layout.root, layout.focus) || T.groups(layout.root)[0];
const realGroup = (layout, groupId) => T.findGroup(layout.root, groupId) || focusedGroup(layout);

const windowed = (layout) => layout.mode === 'windows' && wide.matches;
export const inWindows = () => windowed(layoutOf(current));
export const layoutMode = () => layoutOf(current).mode;
export const canUseWindows = () => wide.matches;
// The pane or window holding a tab, and the focused one. Both are { id, tabs, active }.
const containerOf = (layout, id) => (windowed(layout) ? W.byTab(layout.win, id) : T.groupOfTab(layout.root, id));
const focusedContainer = (layout = layoutOf(current)) => (windowed(layout) ? W.top(layout.win) : focusedGroup(layout));

export const currentKey = () => current;
export const currentWorkspace = () => (current === SESSIONS ? null : store.workspace(current));
export function activeTab() {
  const layout = layoutOf(current);
  return layout.tabs.get(focusedContainer(layout)?.active) || null;
}
export const activeSession = () => (activeTab()?.kind === 'terminal' ? activeTab().session : null);
export function visibleSessions() {
  if (!renderer) return [];
  const layout = layoutOf(current);
  const shown = windowed(layout)
    ? layout.win.list.filter((w) => !w.min).map((w) => w.active)
    : renderer.visibleGroups().map((r) => r.node.active);
  return shown.map((id) => layout.tabs.get(id)).filter((x) => x?.kind === 'terminal').map((x) => x.session);
}
// The terminal tabs of the layout on screen, and what other modules add to a tab's menu
// (the chat view: the other face of a session's tab).
export const terminalTabs = () => [...layoutOf(current).tabs.values()].filter((x) => x.kind === 'terminal').map((x) => ({ id: x.id, kind: x.kind, session: x.session }));
export const tabMenuItems = [];
// Open loose tabs, in order; these are what ghostdev 2 called "tabs".
export function looseTabs() {
  const layout = layoutOf(SESSIONS);
  return orderedTabs(layout, windowed(layout)).map((id) => layout.tabs.get(id)).filter((x) => x?.kind === 'terminal');
}
export const isOpen = (session) => !!terminalIn(layoutOf(homeOf(session)), session);
export const termFor = (session) => {
  for (const layout of layouts.values()) {
    const tab = terminalIn(layout, session);
    if (tab) return layer.termOf(tab.id);
  }
  return null;
};
export const activeTerm = () => (activeTab() ? layer.termOf(activeTab().id) : null);
export const liveTerminals = () => layer.liveTerminals();
export const lastAgent = (workspaceId) => lastAgents.get(workspaceId) || null;

function noteAgent() {
  const name = activeSession();
  const info = name && store.session(name);
  if (info?.workspaceId && info.agent && info.agent !== 'shell') lastAgents.set(info.workspaceId, name);
}

// ---- tabs in the layout ----
// The desktop windows live on; measured from the views while tiles are shown.
function deskSize() {
  if (view?.shown()) return view.desk();
  const views = $('views');
  const banner = views.querySelector('.view-banner');
  return { w: views.clientWidth, h: views.clientHeight - (banner && !banner.hidden ? banner.offsetHeight : 0) - TASKBAR };
}

// A new tab goes into the named pane or window, else the focused pane, or a window of its own.
function insertTab(layout, id, { into, show: shown = true } = {}) {
  if (!windowed(layout)) {
    T.addTab(realGroup(layout, into), id, undefined, shown);
    return;
  }
  const win = into && W.byId(layout.win, into);
  if (win) W.addTab(win, id, undefined, shown);
  else W.addWindow(layout.win, [id], W.placeRect(layout.win, deskSize(), layout.tabs.get(id)?.size), { under: !shown });
  if (shown) delete layout.win.auto; // the user is arranging things now
}

function removeTab(layout, id) {
  T.closeTab(layout, id);
  W.removeTab(layout.win, id);
  layout.tabs.delete(id);
  layer?.remove(id);
}

// The shown arrangement catches up with tabs added or closed while it was not. Returns
// true when it moved windows nobody had placed.
function reconcile(layout) {
  if (windowed(layout)) {
    W.sync(layout.win, [...layout.tabs.keys()], deskSize());
    return !!view?.shown() && W.reflow(layout.win, deskSize());
  }
  const placed = new Set(T.tabOrder(layout.root));
  for (const id of placed) if (!layout.tabs.has(id)) T.closeTab(layout, id);
  for (const id of layout.tabs.keys()) {
    if (placed.has(id)) continue;
    // Beside its window-mates, else in the focused pane.
    const mate = W.byTab(layout.win, id)?.tabs.find((x) => placed.has(x));
    T.addTab((mate && T.groupOfTab(layout.root, mate)) || focusedGroup(layout), id, undefined, false);
    placed.add(id);
  }
}

// Make a tab the shown one of its pane or window, and focus that.
function show(layout, id) {
  const container = containerOf(layout, id);
  if (!container) return null;
  container.active = id;
  if (windowed(layout)) {
    container.min = false;
    W.raise(layout.win, container.id);
  } else {
    layout.focus = container.id;
  }
  return container;
}

// ---- tab descriptions ----
function tabInfo(id) {
  const tab = layoutOf(current).tabs.get(id);
  if (!tab) return null;
  if (tab.kind === 'panel') return { kind: 'panel', title: tab.title, icon: tab.icon, state: 'panel', tooltip: tab.dirty ? tab.title + ': ' + t('unsaved') : tab.title, dirty: !!tab.dirty };
  const info = store.session(tab.session);
  const title = workspaceIdOf(tab.session) ? terminalLabel(tab.session, info || { name: tab.session, agent: tab.agent }) : tab.name || displayName(tab.session);
  const tooltip = info ? sessionTooltip(tab.session, info).replace(/^[^:]*:/, title + ':') : title;
  // The mark of the agent, once there is one: a shell has none.
  const agent = info?.agent || (workspaceIdOf(tab.session) ? tab.agent : null);
  const stopped = store.lost(tab.session);
  if (stopped) return { kind: 'terminal', title, state: 'stopped', tooltip: title + ': ' + actions.stoppedNote([stopped]), agent: stopped.agent !== 'shell' ? stopped.agent : null };
  return { kind: 'terminal', title, state: store.sessionStatus(info), tooltip, agent: agent && agent !== 'shell' ? agent : null };
}

// What the start page offers to pick up again: plain sessions first, for they have no other place
// on screen; then the user's own workspaces, last used first.
function recents() {
  const sessions = [...store.looseSessions().map((s) => ({ name: s.name, state: store.sessionStatus(s) })), ...store.lostOf(null).map((p) => ({ name: p.session, state: 'stopped' }))]
    .map((s) => ({ id: 's:' + s.name, title: looseName(s.name), sub: t('session'), state: s.state, run: () => openSession(s.name) }));
  // A session of an agent stands with them, though it is kept like a workspace.
  const started = store.workspaces().filter((w) => w.loose && w.status === 'ready').sort((a, b) => (b.lastActive || 0) - (a.lastActive || 0))
    .map((w) => ({ id: 'w:' + w.id, title: w.name, sub: t('session'), state: store.workspaceState(w), run: () => select(w.id) }));
  const visited = (w) => (recent.indexOf(w.id) + 1 || recent.length + 1);
  const workspaces = store.workspaces().filter((w) => w.status === 'ready' && isUsers(w)).sort((a, b) => visited(a) - visited(b) || (b.lastActive || 0) - (a.lastActive || 0))
    .map((w) => ({ id: 'w:' + w.id, title: w.name, sub: [store.project(w.projectId)?.name, w.kind === 'dir' ? '' : w.branch].filter(Boolean).join(' · '), state: store.workspaceState(w), run: () => select(w.id) }));
  return [...[...started, ...sessions].slice(0, 4), ...workspaces].slice(0, 7);
}

// ---- painting ----
export function render() {
  schedule(renderNow);
}

function renderNow() {
  if (!renderer) return;
  const layout = layoutOf(current);
  if (reconcile(layout)) save();
  const windows = windowed(layout);
  document.body.classList.toggle('windows-mode', windows);
  if (windows) {
    renderer.hide();
    view.render(layout);
  } else {
    view.hide();
    const single = narrow.matches;
    const root = single
      ? { id: 'single-' + current, kind: 'group', tabs: T.tabOrder(layout.root), active: focusedGroup(layout).active }
      : layout.root;
    renderer.render({ layout, root, single });
  }
  mountVisible(layout);
  if (windows) view.place();
  else renderer.place();
  const ws = currentWorkspace();
  if (windows) taskbar.render(layout, { workspace: !!ws });
  drawStates({
    recents: current === SESSIONS && !layout.tabs.size && isOwner() ? recents() : null,
    agents: actions.canStartAgent?.(),
    key: current, ws, tabCount: layout.tabs.size, loaded: store.data.loaded.workspaces,
    closed: ws ? [...store.sessionsOf(ws.id).map((s) => s.name), ...store.lostOf(ws.id).map((p) => p.session)].filter((name) => layout.closed.has(name)).length : 0,
  });
  events.emit('rendered', current);
}

// A loose session that was asked for here is made by attaching to it; any other one is attached to
// only while it runs (loose.js). Workspace terminals only once the server lists them: attaching first would create a
// stray shell with a workspace session name.
const canMount = (tab) => tab.kind === 'panel' || (!WORKSPACE_NAME.test(tab.session) && plain.mayAttach(tab.session)) || (WORKSPACE_NAME.test(tab.session) && !!store.session(tab.session)
  && !suspended.has(workspaceIdOf(tab.session)) && store.workspace(workspaceIdOf(tab.session))?.status !== 'archived');

// While a workspace is being archived or deleted its terminals are detached: a ttyd left
// attached to a killed session offers to reconnect, which would create a stray shell.
export function suspendWorkspace(id) {
  suspended.add(id);
  for (const tab of layouts.get(id)?.tabs.values() || []) if (tab.kind === 'terminal') layer.remove(tab.id);
}
export function resumeWorkspace(id) {
  if (suspended.delete(id)) render();
}

function slotBox(record) {
  const base = $('layer').getBoundingClientRect();
  const box = record.slot.getBoundingClientRect();
  return { left: box.left - base.left, top: box.top - base.top, width: box.width, height: box.height };
}

function mountVisible(layout) {
  const visible = new Set();
  const shown = windowed(layout)
    ? view.visible()
    : renderer.visibleGroups().map((record) => ({ tabId: record.node.active, box: () => slotBox(record) }));
  for (const { tabId: id, box } of shown) {
    const tab = layout.tabs.get(id);
    if (!tab) continue;
    const stopped = tab.kind === 'terminal' && !!store.lost(tab.session);
    if (tab.kind === 'terminal' && layer.get(id) && !!layer.get(id).stoppedView !== stopped) layer.remove(id);
    if (stopped) {
      layer.panel(id, { mount: (el) => actions.stoppedView(el, tab.session) }, box()).stoppedView = true;
      visible.add(id);
      continue;
    }
    if (!canMount(tab)) continue;
    if (tab.kind === 'panel') {
      layer.panel(tab.id, tab, box());
    } else {
      const title = tabInfo(tab.id).title;
      layer.terminal(tab.id, { getSession: () => tab.session, title });
      const item = layer.get(tab.id);
      if (item.el.title !== title) item.el.title = title;
    }
    visible.add(tab.id);
  }
  for (const id of layer.ids()) layer.setVisible(id, visible.has(id));
  // Terminals in windows stay connected while minimised and across a switch to tiles.
  layer.evict(new Set(layout.win.list.map((w) => w.active)));
}

// ---- selection ----
const noteVisit = (key) => { recent = [key, ...recent.filter((id) => id !== key)]; };

// The view for a tab about one project, `uid` being its type:id (see openPanelTab): never among
// the tabs of a workspace of another project.
export function placeOf(projectId, uid) {
  const holds = (id) => [...(layouts.get(id)?.tabs.values() || [])].some((x) => x.kind === 'panel' && x.key === uid);
  return placeFor({ projectId, current, workspaces: store.workspaces(), recent, holds });
}

export function select(key, { focus = true } = {}) {
  let next = key;
  if (next !== SESSIONS && store.data.loaded.workspaces && !store.workspace(next)) next = SESSIONS;
  const changed = next !== current;
  if (changed) gestures?.cancel();
  current = next;
  noteVisit(next);
  writeStore(VIEW, next);
  layoutOf(next);
  if (changed) renderNow();
  if (focus) focusTerminal();
  if (changed) events.emit('select', next);
}

// Skipped on touch devices: focusing a terminal would pop up the on-screen keyboard.
export function focusTerminal() {
  if (anyDialogOpen() || menuOpen() || inlineActive()) return;
  if (coarsePointer.matches) {
    // Focus in a terminal is the phone's keyboard: only a tap asks for that. What closed must
    // still leave the focus somewhere, for a screen reader and a keyboard that is attached.
    if (document.activeElement === document.body) $('center').focus({ preventScroll: true });
    return;
  }
  const tab = activeTab();
  if (tab) layer.focus(tab.id);
}

export function activate(id, { focus = true } = {}) {
  const layout = layoutOf(current);
  reconcile(layout);
  const container = show(layout, id);
  if (!container) return;
  if (!windowed(layout) && layout.max && layout.max !== container.id) layout.max = null;
  save();
  renderNow();
  if (focus) focusTerminal();
  events.emit('focus');
}

function focusTabPane(id) {
  const layout = layoutOf(current);
  const container = containerOf(layout, id);
  if (!container || (focusedContainer(layout) === container && container.active === id)) return;
  show(layout, id);
  save();
  renderNow();
  events.emit('focus');
}

export function focusGroup(groupId, { terminal = false } = {}) {
  const layout = layoutOf(current);
  const group = T.findGroup(layout.root, groupId);
  if (!group) return;
  if (layout.focus !== group.id) {
    layout.focus = group.id;
    save();
    renderNow();
    events.emit('focus');
  }
  if (terminal) focusTerminal();
}

// Open a session in its home view (never twice), and show it.
export function openSession(name, { focus = true, groupId, title, activate: showIt = true } = {}) {
  const key = homeOf(name);
  if (key !== current) select(key, { focus: false });
  const layout = layoutOf(key);
  let tab = terminalIn(layout, name);
  if (key === SESSIONS && !tab && !plain.mayAttach(name)) {
    if (plain.over(name) && !title) {
      toast(t('scp_sessionOver'));
      return null;
    }
    // Just made by the server: its tab waits for it to be listed.
    plain.expect(name);
    setTimeout(onSessions, plain.WAIT + 50);
    refresh('sessions');
  }
  if (!tab) {
    tab = terminalTab(name, key === SESSIONS ? { name: title || looseName(name) } : { agent: store.session(name)?.agent });
    layout.tabs.set(tab.id, tab);
    layout.closed.delete(name);
    insertTab(layout, tab.id, { into: groupId, show: showIt });
  }
  if (showIt) activate(tab.id, { focus });
  else {
    save(key);
    render();
  }
  return tab.id;
}

// Go to a workspace and put one of its terminals in front, not a view that is open there.
// Returns false when it has none.
export function showTerminal(workspaceId) {
  select(workspaceId, { focus: false });
  const layout = layoutOf(current);
  if (activeTab()?.kind === 'terminal') return true;
  const id = orderedTabs(layout, windowed(layout)).find((x) => layout.tabs.get(x).kind === 'terminal');
  if (id) activate(id);
  return !!id;
}

// A terminal the server just created for a workspace: add its tab before the store
// announces it, so it lands in the intended pane or window.
export function adoptSession(workspaceId, name, agent, groupId) {
  const layout = layoutOf(workspaceId);
  let tab = terminalIn(layout, name);
  if (!tab) {
    tab = terminalTab(name, { agent });
    layout.tabs.set(tab.id, tab);
    insertTab(layout, tab.id, { into: groupId });
  }
  layout.closed.delete(name);
  store.addPendingSession({ name, workspaceId, agent: agent || 'shell', state: agent && agent !== 'shell' ? 'busy' : 'shell' });
  if (current === workspaceId) activate(tab.id);
  else save(workspaceId);
}

export function markCreated(workspaceId) {
  justCreated.add(workspaceId);
}

export function closeTab(id, { key = current, focus = true, force = false, quiet = false } = {}) {
  const layout = layouts.get(key);
  const tab = layout?.tabs.get(id);
  if (!tab) return;
  // A view with unsaved work (the editor) asks before it goes.
  const content = !force && tab.kind === 'panel' ? layer.get(id)?.instance : null;
  if (content?.canClose) {
    const may = content.canClose();
    if (may !== true) {
      Promise.resolve(may).then((yes) => { if (yes) closeTab(id, { key, focus, force: true, quiet }); });
      return;
    }
  }
  // Detaching keeps the session; remember it so it is not reopened on its own.
  if (tab.kind === 'terminal' && WORKSPACE_NAME.test(tab.session) && (store.session(tab.session) || store.lost(tab.session))) layout.closed.add(tab.session);
  const container = containerOf(layout, id);
  const back = tab.opener && container?.active === id && container.tabs.includes(tab.opener) ? tab.opener : null;
  removeTab(layout, id);
  if (back) show(layout, back);
  if (tab.kind === 'terminal' && !quiet && key === SESSIONS) {
    plain.forget(tab.session);
    // Closing a tab does not end what runs in it. Said here, with the way to do both.
    if (store.session(tab.session)) toast(t('scp_stillRuns', { name: tab.name || displayName(tab.session) }), 'info', { action: t('scp_end'), onAction: () => actions.killSession(tab.session) });
  }
  save(key);
  renderNow();
  if (focus && key === current) focusTerminal();
  events.emit('focus');
}

// Close every tab of a session, e.g. before killing it, so ttyd cannot recreate it.
export function closeSession(name) {
  plain.forget(name);
  layoutOf(homeOf(name));
  for (const [key, layout] of layouts) {
    const tab = terminalIn(layout, name);
    if (tab) closeTab(tab.id, { key, focus: false, quiet: true });
    layout.closed.delete(name);
  }
}

/** The server is about to call a session something else: its tab stays meanwhile. */
export const renaming = (name) => plain.expect(name);
export function renameSession(from, to, name, originTabId) {
  if (from !== to) plain.renamed(from, to);
  for (const [key, layout] of layouts) {
    let changed = false;
    for (const tab of layout.tabs.values()) {
      if (tab.kind !== 'terminal' || tab.session !== from) continue;
      tab.session = to;
      tab.name = tab.id === originTabId ? name.slice(0, 30) : displayName(to);
      changed = true;
    }
    if (changed) save(key);
  }
  renderNow();
}

export async function newLooseSession(groupId) {
  if (!isOwner()) return;
  if (!store.data.loaded.sessions) await refresh('sessions');
  const tabs = looseTabs();
  const taken = (n) => store.session('g-dev-' + n) || store.lost('g-dev-' + n) || tabs.some((x) => x.session === 'g-dev-' + n || x.name === 'dev-' + n);
  let n = 1;
  while (taken(n)) n += 1;
  plain.ask('g-dev-' + n);
  openSession('g-dev-' + n, { title: 'dev-' + n, groupId });
}

export function newTab(groupId, anchor) {
  const ws = currentWorkspace();
  if (current === SESSIONS) return newLooseSession(groupId);
  if (!ws || ws.status !== 'ready') {
    toast(t('notReady'), 'error');
    return null;
  }
  const at = anchor || (inWindows() ? taskbar.addButton : renderer.groups().find((r) => r.node.id === focusedGroup().id || narrow.matches)?.add) || $('views');
  return actions.terminalMenu(ws.id, at, groupId);
}

// Show two things side by side: move the tab to a new pane, or open a terminal there.
export function split(edge, { tabId: id, groupId } = {}) {
  if (inWindows()) {
    splitWindows(edge, id, groupId);
    return;
  }
  if (narrow.matches) {
    toast(t('splitNarrow'));
    return;
  }
  const layout = layoutOf(current);
  const group = T.findGroup(layout.root, groupId) || (id && T.groupOfTab(layout.root, id)) || focusedGroup(layout);
  const tab = id || group.active;
  if (tab && group.tabs.length > 1) {
    T.moveToEdge(layout, tab, group.id, edge);
    save();
    renderNow();
    focusTerminal();
    return;
  }
  if (!group.tabs.length) {
    newTab(group.id);
    return;
  }
  const ws = currentWorkspace();
  if (current !== SESSIONS && ws?.status !== 'ready') return;
  const fresh = T.splitGroup(layout, group.id, edge);
  renderNow();
  const undo = () => {
    T.collapse(layout, fresh.id);
    save();
    renderNow();
  };
  if (current === SESSIONS) newLooseSession(fresh.id);
  else actions.createTerminal(current, 'shell', { groupId: fresh.id }).then((ok) => { if (!ok) undo(); });
}

// The same with windows: snap this one to one half and put the tab, or a new terminal, on
// the other.
function splitWindows(edge, id, groupId) {
  const key = current;
  const layout = layoutOf(key);
  const win = (id && W.byTab(layout.win, id)) || (groupId && W.byId(layout.win, groupId)) || W.top(layout.win);
  if (!win) {
    newTab();
    return;
  }
  const opposite = { left: 'right', right: 'left', top: 'bottom', bottom: 'top' }[edge];
  const before = { snap: win.snap, max: win.max };
  const snapTo = (target, zone) => {
    Object.assign(target, { snap: zone, max: false, min: false });
    layout.win.touched = true;
    save(key);
    renderNow();
    focusTerminal();
  };
  if (win.tabs.length > 1) {
    const fresh = W.detachTab(layout.win, id || win.active, W.zoneRect(edge, deskSize()));
    Object.assign(win, { snap: opposite, max: false });
    snapTo(fresh, edge);
    return;
  }
  const ws = currentWorkspace();
  if (key !== SESSIONS && ws?.status !== 'ready') return;
  snapTo(win, opposite);
  const placeNew = () => {
    const made = W.top(layout.win);
    if (current === key && made && made !== win) snapTo(made, edge);
  };
  if (key === SESSIONS) {
    newLooseSession().then(placeNew);
    return;
  }
  actions.createTerminal(key, 'shell', {}).then((ok) => {
    if (ok) {
      placeNew();
      return;
    }
    Object.assign(win, before);
    save(key);
    renderNow();
  });
}

export function toggleMaximize(groupId) {
  if (inWindows()) {
    windowActions.toggleMax(groupId);
    return;
  }
  if (narrow.matches) return;
  const layout = layoutOf(current);
  const group = realGroup(layout, groupId);
  if (T.groups(layout.root).length < 2) return;
  layout.max = layout.max === group.id ? null : group.id;
  layout.focus = group.id;
  save();
  renderNow();
  focusTerminal();
}

export function cycle(step) {
  const layout = layoutOf(current);
  const order = orderedTabs(layout, windowed(layout));
  if (!order.length) return;
  const i = order.indexOf(activeTab()?.id);
  activate(order[(i + step + order.length) % order.length]);
}

// The nth tab; among windows, the nth taskbar button.
export function goto(n) {
  const layout = layoutOf(current);
  const id = windowed(layout) ? layout.win.list[n - 1]?.active : T.tabOrder(layout.root)[n - 1];
  if (id) activate(id);
}

export function moveActiveTab(delta) {
  const tab = activeTab();
  if (tab) moveTabBy(tab.id, delta);
}
function moveTabBy(id, delta) {
  const layout = layoutOf(current);
  if (windowed(layout)) {
    const win = W.byTab(layout.win, id);
    if (!win || !W.moveWithin(win, id, win.tabs.indexOf(id) + delta)) return;
  } else if (!T.moveBy(layout, id, delta)) {
    return;
  }
  save();
  renderNow();
  focusTerminal();
}

// Nearest pane or window in a direction. Returns false when there is none, so the key can
// reach the terminal instead (Alt+arrows mean word jumps in shells).
export function focusDirection(dir) {
  if (inWindows()) return windowActions.focusDirection(dir);
  if (narrow.matches) return false;
  const records = renderer.visibleGroups();
  const layout = layoutOf(current);
  const from = records.find((r) => r.node.id === layout.focus);
  if (!from || records.length < 2) return false;
  const a = from.el.getBoundingClientRect();
  const horizontal = dir === 'left' || dir === 'right';
  let best = null;
  for (const record of records) {
    if (record === from) continue;
    const b = record.el.getBoundingClientRect();
    const gap = dir === 'left' ? a.left - b.right : dir === 'right' ? b.left - a.right : dir === 'up' ? a.top - b.bottom : b.top - a.bottom;
    if (gap < -2) continue;
    const overlap = horizontal ? Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) : Math.min(a.right, b.right) - Math.max(a.left, b.left);
    const off = horizontal ? Math.abs(a.top + a.height / 2 - (b.top + b.height / 2)) : Math.abs(a.left + a.width / 2 - (b.left + b.width / 2));
    const score = gap + off / 10 + (overlap > 0 ? 0 : 10000);
    if (!best || score < best.score) best = { record, score };
  }
  if (!best) return false;
  focusGroup(best.record.node.id, { terminal: true });
  return true;
}

export function reopenAll(workspaceId) {
  const layout = layoutOf(workspaceId);
  layout.closed.clear();
  syncWorkspace(workspaceId, layout);
  renderNow();
  focusTerminal();
}

// Window sizes of views that do not say themselves.
const VIEW_SIZES = { diff: { w: 880, h: 660, minW: 360, minH: 240 } };

// A view from a panel (a diff, a preview) as a tab of its workspace, in a pane or a window.
// `size` {w, h, minW, minH} is how large its floating window starts and how small it gets.
export function openPanelTab({ type, id, title, icon, mount, split: side, size }, workspaceId) {
  if (workspaceId && workspaceId !== current) select(workspaceId, { focus: false });
  const key = current; // a workspace that is gone leaves the loose sessions on screen
  const layout = layoutOf(key);
  const uid = type + ':' + id;
  let tab = [...layout.tabs.values()].find((x) => x.kind === 'panel' && x.key === uid);
  if (!tab) {
    // Closing it goes back to the tab it was opened from.
    const opener = focusedContainer(layout)?.active;
    tab = { id: tabId(), kind: 'panel', key: uid, title: title || type, icon: icon || 'file', mount, size: size || VIEW_SIZES[type], opener };
    layout.tabs.set(tab.id, tab);
    if (windowed(layout)) {
      insertTab(layout, tab.id);
    } else {
      let group = focusedGroup(layout);
      if (side && !narrow.matches) {
        const edge = side === 'down' || side === 'bottom' ? 'bottom' : 'right';
        group = T.groups(layout.root).find((g) => g.id !== group.id) || T.splitGroup(layout, group.id, edge);
      }
      T.addTab(group, tab.id);
    }
  }
  activate(tab.id, { focus: false });
  layer.focus(tab.id);
  return {
    close: () => closeTab(tab.id, { key }),
    focus: () => { select(key, { focus: false }); activate(tab.id, { focus: false }); layer.focus(tab.id); },
    setTitle: (text) => { tab.title = text; render(); },
    // Unsaved work: a mark on its tab (closing asks first, see closeTab).
    setDirty: (dirty) => { if (!!tab.dirty !== dirty) { tab.dirty = dirty; render(); } },
  };
}

// ---- switching between panes and windows ----
// Converts the current arrangement; nothing closes and no terminal reconnects.
export function setMode(mode) {
  const layout = layoutOf(current);
  if (layout.mode === mode) return;
  if (mode === 'windows' && !wide.matches) {
    toast(t('win_tooNarrow'));
    return;
  }
  gestures.cancel();
  const activeId = activeTab()?.id;
  reconcile(layout);
  if (wide.matches) {
    const convert = mode === 'windows' ? W.fromTree : W.toTree;
    convert(layout.win, layout, [...layout.tabs.keys()], deskSize());
  }
  layout.mode = mode;
  layout.win.touched = false;
  saveSetting('lastLayout', mode);
  save();
  renderNow();
  if (activeId && layout.tabs.has(activeId)) activate(activeId);
  events.emit('mode', mode);
}
export const toggleMode = () => setMode(layoutMode() === 'windows' ? 'tiles' : 'windows');

function showInTiles(id) {
  setMode('tiles');
  activate(id);
}

// Crossing the width where windows stop fitting keeps the same tab in front.
function onWidth() {
  const layout = layoutOf(current);
  gestures.cancel();
  if (layout.mode === 'windows') {
    const id = wide.matches ? focusedGroup(layout).active : W.top(layout.win)?.active;
    reconcile(layout);
    if (id) show(layout, id);
  }
  renderNow();
  events.emit('mode', layout.mode);
}

// ---- menus ----
function renameTab(id) {
  const tab = layoutOf(current).tabs.get(id);
  if (!tab || tab.kind !== 'terminal' || WORKSPACE_NAME.test(tab.session) || store.lost(tab.session)) return;
  activate(id, { focus: false });
  const main = (inWindows() ? view : renderer).tabElement(id)?.querySelector('.tab-main');
  if (!main) return;
  inlineInput(main, tab.name || displayName(tab.session), t('sessionName'), (next) => {
    if (next) actions.renameSession(tab.session, next, id);
    else focusTerminal();
  });
}

// The entries about a tab's session, shared by the window menus.
function tabItems(id) {
  const tab = layoutOf(current).tabs.get(id);
  const terminal = tab?.kind === 'terminal';
  const stopped = terminal && !!store.lost(tab.session);
  const loose = terminal && !stopped && !WORKSPACE_NAME.test(tab.session);
  return {
    rename: loose && { label: t('rename'), icon: 'edit', action: () => renameTab(id) },
    peek: terminal && !stopped && { label: t('peek'), icon: 'eye', action: () => actions.peek(tab.session) },
    attach: terminal && !stopped && attachItem(tab.session),
    kill: terminal && { needs: stopped ? 'owner' : 'editor', label: t(stopped ? 'stoppedForget' : 'killSession'), icon: 'trash', danger: true, action: () => actions.killSession(tab.session) },
    newHere: current === SESSIONS || currentWorkspace()?.status === 'ready',
  };
}

function tabMenu(id, ...at) {
  const layout = layoutOf(current);
  const tab = layout.tabs.get(id);
  if (!tab) return;
  const group = T.groupOfTab(layout.root, id);
  const order = T.tabOrder(layout.root);
  const i = order.indexOf(id);
  const terminal = tab.kind === 'terminal';
  const stopped = terminal && !!store.lost(tab.session);
  const loose = terminal && !stopped && !WORKSPACE_NAME.test(tab.session);
  const wideEnough = !narrow.matches;
  // A narrow screen shows the tabs of every pane as one strip.
  const beside = (wideEnough ? group.tabs : order).filter((x) => x !== id);
  openMenu([
    loose && { needs: 'owner', label: t('rename'), icon: 'edit', action: () => renameTab(id) },
    terminal && !stopped && { label: t('peek'), icon: 'eye', action: () => actions.peek(tab.session) },
    terminal && !stopped && attachItem(tab.session),
    '-',
    ...(stopped ? [] : tabMenuItems.map((item) => item(tab))),
    '-',
    wideEnough && { needs: 'editor', label: t('splitRight'), icon: 'split-right', hint: keyLabel('Alt+Backslash'), action: () => split('right', { tabId: id }) },
    wideEnough && { needs: 'editor', label: t('splitDown'), icon: 'split-down', hint: keyLabel('Alt+Minus'), action: () => split('bottom', { tabId: id }) },
    wideEnough && T.groups(layout.root).length > 1 && { label: t(layout.max === group.id ? 'restorePane' : 'maximizePane'), icon: layout.max === group.id ? 'minimize' : 'maximize', hint: keyLabel('Alt+Z'), action: () => toggleMaximize(group.id) },
    i > 0 && { label: t('moveLeft'), icon: 'left', action: () => moveTabBy(id, -1) },
    i < order.length - 1 && { label: t('moveRight'), icon: 'right', action: () => moveTabBy(id, 1) },
    '-',
    { label: t(terminal ? 'closeTab' : 'closeTabShort'), icon: 'x', hint: keyLabel('Alt+W'), action: () => closeTab(id) },
    beside.length > 0 && { label: t('closeOtherTabs'), icon: 'blank', action: () => beside.forEach((x) => closeTab(x)) },
    terminal && { needs: stopped ? 'owner' : 'editor', label: t(stopped ? 'stoppedForget' : 'killSession'), icon: 'trash', danger: true, action: () => actions.killSession(tab.session) },
  ], ...at);
}

function groupMenu(groupId, anchor) {
  const layout = layoutOf(current);
  const group = realGroup(layout, groupId);
  const many = T.groups(layout.root).length > 1;
  openMenu([
    { needs: 'editor', label: t('splitRight'), icon: 'split-right', hint: keyLabel('Alt+Backslash'), action: () => split('right', { groupId: group.id }) },
    { needs: 'editor', label: t('splitDown'), icon: 'split-down', hint: keyLabel('Alt+Minus'), action: () => split('bottom', { groupId: group.id }) },
    many && { label: t(layout.max === group.id ? 'restorePane' : 'maximizePane'), icon: layout.max === group.id ? 'minimize' : 'maximize', hint: keyLabel('Alt+Z'), action: () => toggleMaximize(group.id) },
    '-',
    group.tabs.length > 0 && { label: t('closeAllTabs'), icon: 'x', action: () => [...group.tabs].forEach((x) => closeTab(x)) },
    current === SESSIONS && { label: t('allSessions'), icon: 'sessions', action: () => actions.allSessions() },
  ], anchor);
}

// ---- dropping dragged tabs ----
function canDrop(id, target) {
  const layout = layoutOf(current);
  const from = T.groupOfTab(layout.root, id);
  if (!from) return false;
  if (target.type === 'center') return target.groupId !== from.id;
  if (target.type === 'edge') return target.groupId !== from.id || from.tabs.length > 1;
  return true;
}
function drop(id, target) {
  const layout = layoutOf(current);
  if (target.type === 'edge') T.moveToEdge(layout, id, target.groupId, target.edge);
  else {
    const group = realGroup(layout, target.groupId);
    T.moveTab(layout, id, group.id, target.type === 'strip' ? target.index : undefined);
  }
  save();
  renderNow();
  focusTerminal();
}

// ---- keeping layouts in step with the server ----
function syncWorkspace(key, layout) {
  if (!store.sessionsKnown(key) || store.isTemp(key) || (!machineOf(key) && !store.lostKnown())) return;
  const live = [...store.sessionsOf(key), ...store.lostOf(key).map((p) => ({ name: p.session, agent: p.agent, lost: true }))];
  const names = new Set(live.map((s) => s.name));
  let changed = false;
  // Started again after a restart: the tab stays where it was and shows the new session.
  for (const s of live) {
    if (!s.was) continue;
    const heir = succeed(layout, s);
    if (heir) { layer?.remove(heir); changed = true; }
  }
  for (const [id, tab] of [...layout.tabs]) {
    if (tab.kind === 'terminal' && !names.has(tab.session) && !store.keepsPlace(tab.session)) { removeTab(layout, id); changed = true; }
  }
  const known = new Set([...layout.tabs.values()].map((x) => x.session));
  const fresh = live.filter((s) => !known.has(s.name) && !layout.closed.has(s.name));
  if (fresh.length) {
    const wasEmpty = !focusedContainer(layout)?.active;
    const added = fresh.map((s) => {
      const tab = terminalTab(s.name, { agent: s.agent });
      layout.tabs.set(tab.id, tab);
      if (!windowed(layout)) T.addTab(focusedGroup(layout), tab.id, undefined, false);
      return [tab, s];
    });
    // Windows the user did not ask for open under the focused one.
    reconcile(layout);
    const agent = added.find(([, s]) => s.agent && s.agent !== 'shell');
    if (wasEmpty) show(layout, (agent || added[0])[0].id);
    if (agent && justCreated.delete(key)) show(layout, agent[0].id);
    changed = true;
  }
  for (const name of [...layout.closed]) {
    if (!names.has(name) && !store.keepsPlace(name)) { layout.closed.delete(name); changed = true; }
  }
  if (changed) saveLayout(key, layout);
}

// An agent was started in an open terminal (`ghostdev agent start`): the terminal goes on as a session
// of that agent. Its tab leaves with it, and who was looking at it still is.
function followAgents(layout) {
  for (const s of store.allSessions()) {
    if (!s.was || !store.workspace(s.workspaceId)?.loose) continue;
    const tab = [...layout.tabs.values()].find((x) => x.kind === 'terminal' && s.was.includes(x.session));
    if (!tab) continue;
    const watched = current === SESSIONS && activeTab()?.id === tab.id;
    layer?.remove(tab.id);
    removeTab(layout, tab.id);
    saveLayout(SESSIONS, layout);
    if (watched) setTimeout(() => select(s.workspaceId), 0);
  }
}

function syncLoose(layout) {
  followAgents(layout);
  const stale = plain.stale(layout.tabs.values());
  for (const id of stale) removeTab(layout, id);
  if (stale.length) saveLayout(SESSIONS, layout);
}

function onSessions() {
  for (const [key, layout] of layouts) {
    if (key !== SESSIONS) syncWorkspace(key, layout);
    else syncLoose(layout);
    // A terminal in the background of a session that is gone: its tab shows what can be done.
    for (const tab of layout.tabs.values()) {
      const item = tab.kind === 'terminal' && layer?.get(tab.id);
      if (item && !!item.stoppedView !== !!store.lost(tab.session)) layer.remove(tab.id);
    }
  }
  render();
}

function onWorkspaces() {
  // Archived here and since restored from somewhere else: its terminals may attach again.
  for (const id of suspended) {
    const status = store.workspace(id)?.status;
    if (status === 'archived') leftArchived.add(id);
    else if (leftArchived.delete(id)) suspended.delete(id);
  }
  if (store.data.loaded.workspaces) {
    if (current !== SESSIONS && !store.workspace(current)) {
      select(SESSIONS, { focus: false });
      return;
    }
    // Nobody but the owner has loose sessions: the first shared workspace, then.
    if (!isOwner() && current === SESSIONS && !settledIn) {
      const first = store.workspaces().find((w) => w.status === 'ready');
      if (first) { settledIn = true; select(first.id, { focus: false }); return; }
    }
    if (!pruned && store.data.supported) {
      pruned = true;
      pruneLayouts(new Set(store.workspaces().map((w) => w.id)));
    }
  }
  render();
}

function onRemoved({ id }) {
  const layout = layouts.get(id);
  if (layout) for (const tab of layout.tabs.keys()) layer.remove(tab);
  layouts.delete(id);
  dropLayout(id);
  if (current === id) select(SESSIONS, { focus: false });
}

function onAdopted({ from, to }) {
  layouts.delete(from);
  if (justCreated.delete(from)) justCreated.add(to);
  if (current !== from) return;
  current = to;
  noteVisit(to);
  writeStore(VIEW, to);
  renderNow();
  events.emit('select', to);
}

function createWindows() {
  const desktop = h('div', { class: 'desktop' });
  const bar = h('div', { class: 'taskbar', role: 'toolbar' });
  $('views').append(desktop, bar);
  windowActions = createWindowActions({
    layout: () => layoutOf(current),
    desk: deskSize,
    commit: () => { save(); renderNow(); events.emit('focus'); },
    focusContent: focusTerminal,
    closeTab: (id) => closeTab(id, { focus: false }),
    newTabIn: (winId) => newTab(winId, view.menuButton(winId)),
    tabItems,
    showInTiles,
    keyboard: (id, kind) => gestures.keys(id, kind),
  });
  view = createWindowView({
    desktop,
    layerRoot: $('layer'),
    layer,
    api: {
      info: tabInfo,
      activate: (id) => activate(id),
      closeTab: (id) => closeTab(id),
      rename: renameTab,
      toggleMaxTab: (id) => windowActions.toggleMax(W.byTab(layoutOf(current).win, id)?.id),
      tabMenu: (id, ...at) => windowActions.tabMenu(id, ...at),
      dragTab: (e, id) => gestures.dragTab(e, id),
      windowMenu: (id, ...at) => windowActions.windowMenu(id, ...at),
      minimize: (id) => windowActions.minimize(id),
      toggleMax: (id) => windowActions.toggleMax(id),
      closeWindow: (id) => windowActions.close(id),
      raise: (id) => windowActions.raise(id),
      move: (e, id) => gestures.move(e, id),
      resize: (e, id, dir) => gestures.resize(e, id, dir),
      focusContent: focusTerminal,
      resized: render,
    },
  });
  gestures = createGestures({
    view,
    api: {
      layout: () => layoutOf(current),
      info: tabInfo,
      render: renderNow,
      changed: () => { layoutOf(current).win.touched = true; save(); renderNow(); },
      merge: (tab, win, index) => windowActions.merge(tab, win, index),
      detach: (tab, rect) => windowActions.detachAt(tab, rect),
      reorder: (tab, index) => windowActions.reorder(tab, index),
      focusContent: focusTerminal,
      host: () => $('layer'),
      minSize: (win) => {
        const sizes = win.tabs.map((id) => layoutOf(current).tabs.get(id)?.size);
        return { w: Math.max(W.MIN_W, ...sizes.map((s) => s?.minW || 0)), h: Math.max(W.MIN_H, ...sizes.map((s) => s?.minH || 0)) };
      },
    },
  });
  taskbar = createTaskbar({
    root: bar,
    api: {
      info: tabInfo,
      toggle: (id) => windowActions.toggle(id),
      close: (id) => windowActions.close(id),
      menu: (id, x, y) => windowActions.windowMenu(id, x, y),
      newTerminal: (anchor) => newTab(undefined, anchor),
      showDesktop: () => windowActions.showDesktop(),
    },
  });
}

// What the palette and the keyboard can ask of the windows.
const onTop = () => W.top(layoutOf(current).win);
export const windows = {
  has: () => inWindows() && !!onTop(),
  any: () => inWindows() && layoutOf(current).win.list.length > 0,
  snap: (dir) => windowActions.snapKey(dir),
  cycle: (step) => windowActions.cycle(step),
  showDesktop: () => windowActions.showDesktop(),
  cascade: () => windowActions.cascade(),
  grid: () => windowActions.grid(),
  close: () => windowActions.close(),
  minimize: () => windowActions.minimize(),
  menu: () => {
    const win = onTop();
    if (win) windowActions.windowMenu(win.id, view.menuButton(win.id));
  },
  move: () => windowActions.keyboard('move'),
  resize: () => windowActions.keyboard('resize'),
};

export function init({ actions: injected, terminalHooks }) {
  actions = injected;
  layer = createContentLayer($('layer'), {
    key: terminalHooks.key,
    stickyKey: terminalHooks.stickyKey,
    stickyInput: terminalHooks.stickyInput,
    pointerDown: (id) => { terminalHooks.pointerDown(); focusTabPane(id); },
    focus: (id) => focusTabPane(id),
    ready: (id) => { if (activeTab()?.id === id && !typing(document.activeElement)) focusTerminal(); events.emit('ready', id); },
    isActive: (id) => activeTab()?.id === id,
    // After the grabbing focus() call has finished, or it would win over this one.
    stray: (frame, held) => setTimeout(() => {
      if (document.activeElement !== frame) return;
      frame.blur();
      if (held && held !== frame && held !== document.body && held.tagName !== 'IFRAME' && held.isConnected) held.focus({ preventScroll: true });
      else focusTerminal();
    }, 0),
    isWatched: (id) => !document.hidden && activeTab()?.id === id,
    gone: () => refresh('sessions'),
  });
  renderer = createRenderer({
    viewRoot: $('views'), layerRoot: $('layer'), topSlot: $('topbar-tabs'), layer,
    api: {
      info: tabInfo,
      activate: (id) => activate(id),
      close: (id) => closeTab(id),
      rename: renameTab,
      menu: tabMenu,
      drag: (e, id) => startDrag(e, id),
      newTab: (groupId, anchor) => newTab(groupId, anchor),
      groupMenu,
      toggleMaximize,
      focusGroup,
      layoutChanged: () => { save(); renderer.place(); },
    },
  });
  startDrag = createTabDrag({ renderer, layerRoot: $('layer'), info: tabInfo, canDrop, drop, single: () => narrow.matches });
  drawStates = createStates(renderer.state, renderer.banner, {
    newTab, reopenAll,
    allSessions: () => actions.allSessions(),
    newWorkspace: () => actions.newWorkspace(),
    newSession: () => actions.newSession(),
    addProject: () => actions.addProject(),
    setup: () => actions.setup(),
    openFolder: () => actions.openFolder(),
    palette: () => actions.palette(),
    retry: (id) => actions.retry(id),
    remove: (id) => actions.remove(id),
    restore: (id) => actions.restore(id),
  });
  createWindows();
  setTabNameSource((session) => (layouts.has(SESSIONS) ? terminalIn(layouts.get(SESSIONS), session)?.name : null));

  events.on('focus', noteAgent);
  events.on('select', noteAgent);
  const saved = readStore(VIEW);
  current = typeof saved === 'string' ? saved : SESSIONS;
  noteVisit(current);
  if (current !== SESSIONS && store.data.loaded.workspaces && !store.workspace(current)) current = SESSIONS;
  layoutOf(SESSIONS);
  if (store.data.loaded.sessions) syncLoose(layoutOf(SESSIONS));
  store.on('sessions', onSessions);
  store.on('workspaces', onWorkspaces);
  store.on('removed', onRemoved);
  store.on('adopted', onAdopted);
  store.on('projects', render);
  store.on('agents', render);
  narrow.addEventListener('change', () => renderNow());
  wide.addEventListener('change', onWidth);
  renderNow();
}

export const relabel = () => { $('layer').querySelector('.drop-marker')?.remove(); renderNow(); };
export const applyFontSize = () => layer.applyFontSize();
