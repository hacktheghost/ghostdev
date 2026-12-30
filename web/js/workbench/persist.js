// One stored layout per workspace, plus one shared by loose sessions ("sessions"): the pane
// tree, the floating windows, and which of the two is shown. The first run of ghostdev 3
// turns the ghostdev 2 tab bar into the sessions layout.
import { isOwner } from '../core/role.js';
import { readStore, writeStore, settings } from '../core/settings.js';
import { groups, nodeId, makeLayout, sanitize, tabOrder } from '../layout/tree.js';
import * as W from '../layout/windows.js';
import { displayName, sessionNameFor } from '../sessions/labels.js';

export const SESSIONS = 'sessions';
const PREFIX = 'ghost.dev.layout.';
const V2_TABS = 'ghost.dev.tabs';

export const tabId = () => 't' + nodeId().slice(1);

export const terminalTab = (session, extra = {}) => ({ id: tabId(), kind: 'terminal', session, ...extra });

const MODES = ['tiles', 'windows'];
// The mode a view opens in the first time: the setting, else the one used last.
export const defaultMode = () => (MODES.includes(settings.layoutDefault) ? settings.layoutDefault
  : MODES.includes(settings.lastLayout) ? settings.lastLayout : 'tiles');

// Tabs in the order they are shown, whichever arrangement holds them.
export function orderedTabs(layout, windowed) {
  const shown = windowed ? W.tabOrder(layout.win) : tabOrder(layout.root);
  const seen = new Set(shown);
  return [...shown, ...[...layout.tabs.keys()].filter((id) => !seen.has(id))].filter((id) => layout.tabs.has(id));
}

function fromV2() {
  const saved = readStore(V2_TABS);
  const tabs = [];
  for (const entry of (saved && Array.isArray(saved.tabs) ? saved.tabs : [])) {
    if (!entry) continue;
    const name = String(entry.name || displayName(String(entry.session || '')) || '').slice(0, 30);
    const session = entry.session || sessionNameFor(name);
    if (name && typeof session === 'string' && !tabs.some((x) => x.session === session)) tabs.push(terminalTab(session, { name }));
  }
  if (!tabs.length) tabs.push(terminalTab('g-main', { name: 'main' }));
  const active = tabs[saved && saved.active] || tabs[0];
  const layout = makeLayout(tabs.map((x) => x.id), active.id);
  return { ...layout, tabs: new Map(tabs.map((x) => [x.id, x])), closed: new Set(), mode: defaultMode(), win: W.makeWindows() };
}

export function loadLayout(key) {
  // Loose terminals are the owner's; what this browser remembers of them stays as it is.
  if (key === SESSIONS && !isOwner()) return { ...makeLayout(), tabs: new Map(), closed: new Set(), mode: defaultMode(), win: W.makeWindows() };
  const raw = readStore(PREFIX + key);
  if (raw && typeof raw === 'object') {
    const tabs = new Map();
    for (const [id, tab] of Object.entries(raw.tabs || {})) {
      if (tab?.kind === 'terminal' && typeof tab.session === 'string') tabs.set(id, { ...tab, id });
    }
    const layout = sanitize(raw, tabs);
    const win = W.sanitize(raw.win, tabs);
    // A tab may be known to one arrangement only; the other catches up when shown.
    const placed = new Set([...tabOrder(layout.root), ...W.tabOrder(win)]);
    for (const id of [...tabs.keys()]) if (!placed.has(id)) tabs.delete(id);
    // As in ghostdev 2, a reload with no loose tabs at all brings back "main".
    if (key === SESSIONS && !tabs.size) {
      const main = terminalTab('g-main', { name: 'main' });
      tabs.set(main.id, main);
      Object.assign(layout.root, { kind: 'group', tabs: [main.id], active: main.id });
    }
    // Layouts saved before windows existed were used as tiles.
    const mode = MODES.includes(raw.mode) ? raw.mode : 'tiles';
    return { ...layout, tabs, closed: new Set(Array.isArray(raw.closed) ? raw.closed : []), stored: true, mode, win };
  }
  if (key === SESSIONS) return fromV2();
  return { ...makeLayout(), tabs: new Map(), closed: new Set(), mode: defaultMode(), win: W.makeWindows() };
}

// The terminal a reload brings back in front where a view was: the one it was opened from, or
// the one beside it.
function behind(layout, { tabs, active }) {
  const terminal = (id) => tabs.includes(id) && layout.tabs.get(id)?.kind === 'terminal';
  const seen = new Set();
  let id = active;
  while (id && !terminal(id) && !seen.has(id)) { seen.add(id); id = layout.tabs.get(id)?.opener; }
  if (terminal(id)) return id;
  const at = tabs.indexOf(active);
  return tabs.slice(0, Math.max(at, 0)).reverse().find(terminal) || tabs.find(terminal) || active;
}

export function saveLayout(key, layout) {
  if (key.startsWith('tmp-') || (key === SESSIONS && !isOwner())) return;
  // Panel tabs hold live mount functions; they are not restored after a reload.
  const tabs = {};
  for (const [id, tab] of layout.tabs) if (tab.kind === 'terminal') tabs[id] = { kind: 'terminal', session: tab.session, name: tab.name, agent: tab.agent };
  const known = new Set(Object.keys(tabs));
  const plain = JSON.parse(JSON.stringify({ root: layout.root, focus: layout.focus, max: layout.max, win: layout.win }));
  for (const holder of [...groups(plain.root), ...plain.win.list]) holder.active = behind(layout, holder);
  const kept = sanitize(plain, known);
  const win = W.sanitize(plain.win, known);
  writeStore(PREFIX + key, { root: kept.root, focus: kept.focus, max: kept.max, tabs, closed: [...layout.closed], mode: layout.mode, win });
  // Keep the ghostdev 2 key current, so going back to 2.x restores the same tabs.
  if (key === SESSIONS) {
    const windowed = layout.mode === 'windows';
    const list = orderedTabs(layout, windowed).map((id) => layout.tabs.get(id)).filter((x) => x?.kind === 'terminal');
    const shownId = windowed ? W.top(layout.win)?.active : focusedActive(layout);
    const activeId = layout.tabs.has(shownId) ? shownId : list[0]?.id;
    writeStore(V2_TABS, { tabs: list.map((x) => ({ name: x.name || displayName(x.session), session: x.session })), active: Math.max(0, list.findIndex((x) => x.id === activeId)) });
  }
}

function focusedActive(layout) {
  const find = (node) => (node.kind === 'group' ? (node.id === layout.focus ? node.active : null) : find(node.a) || find(node.b));
  return find(layout.root);
}

// `s` is a session started in place of one that ended; `s.was` are the names that had, newest
// first. Its tab, or the mark of its closed tab, passes on. Returns the id of the tab, or null.
// A tab the new session has already (added by another page of this browser) wins.
export function succeed(layout, s) {
  const before = new Set(s.was);
  if ([...layout.closed].some((name) => before.has(name))) {
    for (const name of before) layout.closed.delete(name);
    layout.closed.add(s.name);
  }
  const tabs = [...layout.tabs.values()].filter((x) => x.kind === 'terminal');
  if (tabs.some((x) => x.session === s.name)) return null;
  for (const name of s.was) {
    const tab = tabs.find((x) => x.session === name);
    if (!tab) continue;
    tab.session = s.name;
    return tab.id;
  }
  return null;
}

export const dropLayout = (key) => writeStore(PREFIX + key, undefined);

// Forget layouts of workspaces that no longer exist.
export function pruneLayouts(ids) {
  if (!isOwner()) return; // the others exist, and are not shared
  try {
    for (const name of Object.keys(localStorage)) {
      if (!name.startsWith(PREFIX)) continue;
      const key = name.slice(PREFIX.length);
      if (key !== SESSIONS && !ids.has(key)) localStorage.removeItem(name);
    }
  } catch (e) { /* storage blocked */ }
}
