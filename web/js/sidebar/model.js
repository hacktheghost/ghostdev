// What the user made, as rows: workspaces by project, plain sessions, archived. What agents made
// for a mission or a company: scopes.js. Pure: no DOM, no store.
import { fold } from '../core/format.js';
import { aggregate, needsYou, statusOfSessions } from '../core/status.js';

export const FOLDERS = 'folders'; // pseudo project for workspaces without one

export function commonPrefix(names) {
  let prefix = names[0] || '';
  for (const name of names.slice(1)) {
    while (!name.startsWith(prefix)) prefix = prefix.slice(0, -1);
  }
  return prefix.replace(/[\s\-_#:./]*\d*$/, '').replace(/[\s\-_#:./]+$/, '') || names[0] || '';
}

const byCreated = (a, b) => (a.created || 0) - (b.created || 0) || String(a.id).localeCompare(String(b.id));

export function stateOfWorkspace(ws, sessions, stopped = []) {
  if (ws.status === 'creating' || ws.status === 'error' || ws.status === 'archived') return ws.status;
  if (!sessions.length && stopped.length) return 'stopped';
  return statusOfSessions(sessions);
}

/** Whether a workspace is shown when its scope shows only what is at work, or what needs the user. */
export const inView = (view, sessions, state) => !view || view === 'all'
  || sessions.some((s) => needsYou(s) || (view === 'work' && s.state === 'busy')) || (view === 'work' && state === 'creating');

/*
 * input: { projects, workspaces, sessionsOf(id), loose: [{name, label, open, info}],
 *          agents: the workspaces that are sessions of an agent to the user,
 *          stoppedOf(id): its sessions that can be started again, filter, selected, open: {collapsed:Set(projectId), groups:Set, parents:Set, archived},
 *          view: 'all' | 'work' | 'needs' }
 * returns { workspaces: rows, sessions: rows, archived: rows }
 */
export function buildSidebar({ projects, workspaces, sessionsOf, stoppedOf = () => [], loose, agents = [], filter = '', selected, open, view = 'all' }) {
  const query = fold(filter.trim());
  const matches = (...texts) => !query || texts.some((x) => x && fold(x).includes(query));
  const projectOf = new Map(projects.map((p) => [p.id, p]));
  const projectName = (id) => projectOf.get(id)?.name || '';
  const partial = !query && view !== 'all';
  const active = workspaces.filter((w) => w.status !== 'archived' && (!partial || w.id === selected || inView(view, sessionsOf(w.id), w.status)));
  const rows = [];

  const wsRow = (ws, level, extra = {}) => {
    const sessions = sessionsOf(ws.id);
    return { type: 'workspace', key: 'w:' + ws.id, ws, level, sessions, stopped: stoppedOf(ws.id), state: stateOfWorkspace(ws, sessions, stoppedOf(ws.id)), selected: selected === ws.id, ...extra };
  };

  const buckets = [...projects.map((p) => ({ id: p.id, name: p.name, project: p })), { id: FOLDERS, name: null, project: null }];
  for (const bucket of buckets) {
    const members = active.filter((w) => (bucket.id === FOLDERS ? !projectOf.has(w.projectId) : w.projectId === bucket.id)).sort(byCreated);
    if (!members.length && (!bucket.project || partial)) continue;

    const ids = new Set(members.map((w) => w.id));
    const children = new Map();
    const roots = [];
    for (const ws of members) {
      const parent = ws.parentId && ws.parentId !== ws.id && ids.has(ws.parentId) ? ws.parentId : null;
      if (!parent) roots.push(ws);
      else children.set(parent, [...(children.get(parent) || []), ws]);
    }
    // A parent cycle would hide its members: treat them as roots.
    const reached = new Set();
    const visit = (ws) => { if (reached.has(ws.id)) return; reached.add(ws.id); (children.get(ws.id) || []).forEach(visit); };
    roots.forEach(visit);
    for (const ws of members) if (!reached.has(ws.id)) { roots.push(ws); visit(ws); }

    const branchOf = (ws, seen = new Set()) => {
      seen.add(ws.id);
      const own = matches(ws.name, ws.branch, bucket.name);
      const kids = (children.get(ws.id) || []).filter((c) => !seen.has(c.id)).map((c) => branchOf(c, seen)).filter(Boolean);
      return own || kids.length ? { ws, own, kids } : null;
    };
    const tree = roots.map((ws) => branchOf(ws)).filter(Boolean);
    if (query && !tree.length && !matches(bucket.name)) continue;

    const collapsed = !query && open.collapsed.has(bucket.id);
    const allSessions = members.flatMap((w) => sessionsOf(w.id));
    rows.push({
      type: 'project', key: 'p:' + bucket.id, id: bucket.id, name: bucket.name, level: 1, expanded: !collapsed, count: members.length,
      state: aggregate(members.map((w) => stateOfWorkspace(w, sessionsOf(w.id), stoppedOf(w.id)))) || 'idle',
      unread: members.some((w) => w.unread), sessions: allSessions.length,
      // A collapsed group still says that something inside needs you.
      selected: collapsed && members.some((w) => w.id === selected),
    });
    if (collapsed) continue;

    const emit = (node, level, extra) => {
      const kids = node.kids;
      const expanded = kids.length ? query !== '' || !open.parents.has(node.ws.id) : undefined;
      rows.push(wsRow(node.ws, level, { expanded, ...extra }));
      if (expanded) kids.forEach((k) => emit(k, level + 1));
    };
    const groups = new Map();
    for (const node of tree) if (node.ws.groupId) groups.set(node.ws.groupId, [...(groups.get(node.ws.groupId) || []), node]);
    const done = new Set();
    for (const node of tree) {
      const group = node.ws.groupId;
      const fan = group && groups.get(group).length > 1 ? groups.get(group) : null;
      if (!fan) { emit(node, 2); continue; }
      if (done.has(group)) continue;
      done.add(group);
      const members2 = [...fan].sort((a, b) => a.ws.name.localeCompare(b.ws.name, undefined, { numeric: true }));
      const holdsSelection = members2.some((m) => m.ws.id === selected);
      const expanded = query !== '' || open.groups.has(group) || holdsSelection;
      const label = commonPrefix(members2.map((m) => m.ws.name));
      rows.push({
        type: 'group', key: 'g:' + group, id: group, level: 2, expanded, count: members2.length,
        label,
        state: aggregate(members2.map((m) => stateOfWorkspace(m.ws, sessionsOf(m.ws.id), stoppedOf(m.ws.id)))) || 'idle',
        unread: members2.some((m) => m.ws.unread),
      });
      const suffix = (name) => (name.startsWith(label) ? name.slice(label.length).replace(/^[\s\-_#:./]+/, '') : name);
      if (expanded) members2.forEach((m) => emit(m, 3, { fanSuffix: suffix(m.ws.name) }));
    }
  }

  const agentRows = agents
    .filter((w) => w.status !== 'archived' && matches(w.name, w.path, w.agent) && (!partial || w.id === selected || inView(view, sessionsOf(w.id), w.status)))
    .sort(byCreated).map((w) => wsRow(w, 1));
  const sessionRows = agentRows.concat(loose
    .filter((s) => matches(s.name, s.label))
    .filter((s) => !partial || s.selected || inView(view, s.info ? [s.info] : []))
    .map((s) => ({ type: 'session', key: 's:' + s.name, level: 1, ...s })));

  const archivedAll = (partial ? [] : workspaces).filter((w) => w.status === 'archived').sort((a, b) => (b.lastActive || 0) - (a.lastActive || 0));
  const archivedShown = archivedAll.filter((w) => matches(w.name, w.branch, projectName(w.projectId)));
  const archived = [];
  if (archivedShown.length) {
    const expanded = query !== '' || open.archived || archivedShown.some((w) => w.id === selected);
    archived.push({ type: 'archived', key: 'a', level: 1, expanded, count: archivedShown.length });
    if (expanded) archived.push(...archivedShown.map((w) => wsRow(w, 2, { project: projectName(w.projectId) })));
  }

  return { workspaces: rows, sessions: sessionRows, archived };
}
