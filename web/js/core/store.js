// The client's copy of the server: sessions, workspaces, projects, agents, notices,
// usage and machine stats. Views subscribe to topics and repaint what changed.
import { nameOf } from '../agents/model.js';
import { createEmitter } from './emitter.js';
import { readStore, writeStore } from './settings.js';
import { toMs } from './format.js';
import { statusOfSessions } from './status.js';
import { machineOf } from '../machines/ids.js';
import { pickServices } from '../topbar/limits-model.js';

const events = createEmitter();
export const on = events.on;
const emit = events.emit;

const CACHE = 'ghost.dev.cache';
const WORKSPACE_SESSION = /^gw-([a-z0-9]+)-(\d+)(@m[a-z0-9]{8})?$/;

export const data = {
  sessions: new Map(),
  workspaces: new Map(),
  projects: new Map(),
  agents: [],
  usage: null,
  stats: null,
  notices: [],
  online: true,
  supported: true, // false when the backend has no workspace API (ghostdev 2)
  loaded: { sessions: false, workspaces: false, projects: false, agents: false },
};

const temps = new Map();     // optimistic, not yet created workspaces
const overrides = new Map(); // id -> optimistic field changes still in flight
const pending = new Map();   // sessions we created but the list does not show yet

// Paint the last known tree before the first answer arrives.
const cached = readStore(CACHE);
if (cached) {
  for (const p of cached.projects || []) data.projects.set(p.id, p);
  for (const w of cached.workspaces || []) data.workspaces.set(w.id, w);
}
let cacheTimer = null;
function saveCache() {
  clearTimeout(cacheTimer);
  cacheTimer = setTimeout(() => writeStore(CACHE, { projects: [...data.projects.values()], workspaces: [...data.workspaces.values()] }), 500);
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---- other machines (web/js/machines) ----
// Their things live in the same maps under ids that end in @machine. A list is one machine's:
// it replaces what that one had and leaves the others alone.
const heard = new Set(); // machines whose sessions are known
const mergeList = (map, entries, machine) => new Map([...[...map].filter(([id]) => (machineOf(id) || '') !== machine), ...entries]);
const sameMap = (a, b) => a.size === b.size && [...b].every(([id, v]) => same(a.get(id), v));
export const sessionsKnown = (id) => (machineOf(id) ? heard.has(machineOf(id)) : data.loaded.sessions);
export const machinesSeen = () => new Set([...data.workspaces.keys(), ...data.projects.keys(), ...data.sessions.keys()].map(machineOf).filter(Boolean));
export function forgetMachine(machine) {
  setSessions([], machine);
  setWorkspaces([], machine);
  setProjects([], machine);
  heard.delete(machine);
  data.notices = data.notices.filter((n) => machineOf(n.id) !== machine);
  emit('notices');
}

// ---- sessions ----
export function normalizeSession(s) {
  const match = WORKSPACE_SESSION.exec(s.name);
  const state = s.state || s.claude || 'unknown';
  return { ...s, state, workspaceId: s.workspaceId !== undefined ? s.workspaceId : match ? match[1] + (match[3] || '') : null };
}
export function sessionNumber(name) {
  const match = WORKSPACE_SESSION.exec(name);
  return match ? Number(match[2]) : 0;
}

export function setSessions(list, machine = '') {
  if (!Array.isArray(list)) return;
  const previous = data.sessions;
  const next = mergeList(previous, list.map((s) => [s.name, normalizeSession(s)]), machine);
  for (const [name, entry] of pending) if (next.has(name) || Date.now() - entry.at > 15000) pending.delete(name);
  const first = machine ? !heard.has(machine) : !data.loaded.sessions;
  if (machine) heard.add(machine); else data.loaded.sessions = true;
  const changed = first || !sameMap(previous, next);
  data.sessions = next;
  if (changed) emit('sessions', { previous, first });
}

export function session(name) {
  return data.sessions.get(name) || pending.get(name)?.info || null;
}
export function allSessions() {
  const out = [...data.sessions.values()];
  for (const [name, entry] of pending) if (!data.sessions.has(name)) out.push(entry.info);
  return out;
}
export const isPending = (name) => pending.has(name);
export function addPendingSession(info) {
  if (data.sessions.has(info.name)) return;
  pending.set(info.name, { at: Date.now(), info: normalizeSession({ state: 'busy', claude: 'busy', detail: '', usage: null, since: Date.now(), ...info }) });
  emit('sessions', { previous: data.sessions, first: false });
}
export function renameSessionLocally(from, to) {
  const info = data.sessions.get(from);
  if (info) {
    data.sessions.delete(from);
    data.sessions.set(to, { ...info, name: to });
  }
  emit('sessions', { previous: data.sessions, first: false });
}
export function dropSession(name) {
  const had = data.sessions.delete(name);
  pending.delete(name);
  if (had) emit('sessions', { previous: data.sessions, first: false });
}

// Sessions of one workspace, in creation order.
export function sessionsOf(workspaceId) {
  return allSessions().filter((s) => s.workspaceId === workspaceId).sort((a, b) => sessionNumber(a.name) - sessionNumber(b.name));
}
export function sessionsByWorkspace() {
  const map = new Map();
  for (const s of allSessions()) {
    if (!s.workspaceId) continue;
    if (!map.has(s.workspaceId)) map.set(s.workspaceId, []);
    map.get(s.workspaceId).push(s);
  }
  for (const list of map.values()) list.sort((a, b) => sessionNumber(a.name) - sessionNumber(b.name));
  return map;
}
export const looseSessions = () => allSessions().filter((s) => !s.workspaceId);

// ---- sessions that are not running and can be started again (sessions/stopped.js) ----
const LEAVING = 15000;
let lostList = new Map(); // session -> { session, workspaceId, agent, reason, how, ... }, this server's only
let lostHeard = false;
// Just started again or forgotten elsewhere: a tab waits this long for the session that takes
// its place before it goes.
const leaving = new Map();
/** `dropped`: names the user forgot here, which nothing will replace. */
export function setLost(list, dropped = []) {
  if (!Array.isArray(list)) return;
  const next = new Map(list.map((p) => [p.session, p]));
  const changed = !lostHeard || !sameMap(lostList, next) || dropped.length > 0;
  for (const name of lostList.keys()) if (!next.has(name)) leaving.set(name, Date.now());
  for (const name of dropped) leaving.delete(name);
  lostList = next;
  lostHeard = true;
  if (!changed) return;
  if (leaving.size) setTimeout(() => { if (keepsPlaces()) return; emit('sessions', { previous: data.sessions, first: false }); }, LEAVING + 50);
  emit('sessions', { previous: data.sessions, first: false });
}
function keepsPlaces() {
  for (const [name, at] of leaving) if (Date.now() - at >= LEAVING) leaving.delete(name);
  return leaving.size > 0;
}
export const lostKnown = () => lostHeard;
export const allLost = () => [...lostList.values()].filter((p) => !session(p.session));
export const lost = (name) => (session(name) ? null : lostList.get(name) || null);
export const lostOf = (workspaceId) => allLost().filter((p) => p.workspaceId === workspaceId).sort((a, b) => sessionNumber(a.session) - sessionNumber(b.session));
/** Whether the tab of a session that is not listed keeps its place. */
export const keepsPlace = (name) => lostList.has(name) || (keepsPlaces() && leaving.has(name));

// ---- state helpers ----
export { aggregate, agentAtWork, needsYou, rank, sessionStatus } from './status.js';
export function workspaceState(ws, sessions = sessionsOf(ws.id)) {
  if (ws.status === 'creating' || ws.status === 'error' || ws.status === 'archived') return ws.status;
  return statusOfSessions(sessions);
}

// ---- workspaces ----
function withOverrides(ws) {
  const patch = overrides.get(ws.id);
  return patch ? { ...ws, ...patch } : ws;
}
export function workspace(id) {
  const ws = data.workspaces.get(id) || temps.get(id);
  return ws ? withOverrides(ws) : null;
}
export function workspaces() {
  const out = [];
  for (const ws of data.workspaces.values()) out.push(withOverrides(ws));
  for (const ws of temps.values()) out.push(ws);
  return out;
}

function match(temp, ws) {
  return temp.projectId === (ws.projectId || null) && temp.name === ws.name && machineOf(temp.id) === machineOf(ws.id);
}
function adoptMatching(ws) {
  if (data.workspaces.has(ws.id)) return;
  for (const [tempId, temp] of temps) {
    if (match(temp, ws)) {
      temps.delete(tempId);
      emit('adopted', { from: tempId, to: ws.id });
      return;
    }
  }
}

export function setWorkspaces(list, machine = '') {
  if (!Array.isArray(list)) return;
  for (const ws of list) adoptMatching(ws);
  const next = mergeList(data.workspaces, list.map((w) => [w.id, w]), machine);
  const changed = (!machine && !data.loaded.workspaces) || !sameMap(data.workspaces, next);
  const removed = [...data.workspaces.keys()].filter((id) => !next.has(id));
  data.workspaces = next;
  if (!machine) data.loaded.workspaces = data.supported = true;
  for (const id of removed) emit('removed', { id });
  if (changed) { saveCache(); emit('workspaces'); }
}
export function upsertWorkspace(ws) {
  if (!ws || !ws.id) return;
  adoptMatching(ws);
  const old = data.workspaces.get(ws.id);
  // Events may omit what only the list endpoint computes.
  const next = { ...old, ...ws };
  if (old && ws.git === undefined) next.git = old.git;
  if (old && ws.sessions === undefined) next.sessions = old.sessions;
  if (same(old, next)) return;
  data.workspaces.set(ws.id, next);
  saveCache();
  emit('workspaces');
}
export function removeWorkspace(id) {
  const had = data.workspaces.delete(id) || temps.delete(id);
  overrides.delete(id);
  if (!had) return;
  saveCache();
  emit('removed', { id });
  emit('workspaces');
}
export function addTemp(ws) {
  temps.set(ws.id, ws);
  emit('workspaces');
}
export const isTemp = (id) => temps.has(id);
export function dropTemp(id) {
  if (temps.delete(id)) emit('workspaces');
}
export function adopt(tempId, ws) {
  const had = temps.delete(tempId);
  upsertWorkspace(ws);
  if (had) { emit('adopted', { from: tempId, to: ws.id }); emit('workspaces'); }
}
// Show a change at once; keep it until the server confirms or refuses it.
export function optimistic(id, patch) {
  overrides.set(id, { ...overrides.get(id), ...patch });
  emit('workspaces');
  const release = () => {
    const current = overrides.get(id);
    if (!current) return;
    for (const key of Object.keys(patch)) if (current[key] === patch[key]) delete current[key];
    if (!Object.keys(current).length) overrides.delete(id);
  };
  return {
    commit(server) {
      release();
      const base = data.workspaces.get(id);
      if (base) data.workspaces.set(id, { ...base, ...patch });
      if (server && server.id) upsertWorkspace(server);
      saveCache();
      emit('workspaces');
    },
    rollback() { release(); emit('workspaces'); },
  };
}

// ---- projects, agents ----
export const allProjects = () => [...data.projects.values()].sort((a, b) => a.name.localeCompare(b.name));
export const projects = () => allProjects().filter((p) => !machineOf(p.id)); // of this server
export const project = (id) => data.projects.get(id) || null;
export function setProjects(list, machine = '') {
  if (!Array.isArray(list)) return;
  const next = mergeList(data.projects, list.map((p) => [p.id, p]), machine);
  const changed = (!machine && !data.loaded.projects) || !sameMap(data.projects, next);
  data.projects = next;
  if (!machine) data.loaded.projects = true;
  if (changed) { saveCache(); emit('projects'); }
}
export function upsertProject(p) {
  if (!p || !p.id || same(data.projects.get(p.id), p)) return;
  data.projects.set(p.id, p);
  saveCache();
  emit('projects');
}
export function removeProject(id) {
  if (data.projects.delete(id)) { saveCache(); emit('projects'); }
}
export function setAgents(list) {
  if (!Array.isArray(list)) return;
  data.loaded.agents = true;
  if (same(data.agents, list)) return;
  data.agents = list;
  emit('agents');
}
export function agentName(id) {
  if (!id) return '';
  return nameOf(data.agents, id);
}

// ---- usage, stats, notices, connection ----
const pick = (o) => (o && typeof o.pct === 'number' ? { pct: Math.round(o.pct), resetsAt: toMs(o.resetsAt) } : null);
const pickGroup = (g) => {
  if (!g) return null;
  const fiveHour = pick(g.fiveHour);
  const sevenDay = pick(g.sevenDay);
  return fiveHour || sevenDay ? { fiveHour, sevenDay } : null;
};
const pickAntigravity = (a) => {
  if (!a) return null;
  const gemini = pickGroup(a.gemini);
  const other = pickGroup(a.other);
  return gemini || other ? { gemini, other } : null;
};
export function setUsage(raw) {
  const source = raw?.usage || raw;
  const fiveHour = pick(source?.fiveHour);
  const sevenDay = pick(source?.sevenDay);
  const antigravity = pickAntigravity(source?.antigravity);
  const services = pickServices(source);
  const next = services.length ? { fiveHour, sevenDay, antigravity, services } : null;
  if (same(data.usage, next)) return;
  data.usage = next;
  emit('usage');
}
export function setStats(stats) {
  data.stats = stats;
  emit('stats');
}
const noticeTs = (n) => ({ ...n, ts: toMs(n.ts) });
let noticesLoaded = false;
export function setNotices(list) {
  if (!Array.isArray(list)) return;
  const known = new Map(data.notices.map((n) => [n.id, n]));
  // Polling and reconnects bring notices the event stream did not: announce the recent ones.
  const missed = noticesLoaded ? list.filter((n) => !known.has(n.id)).map(noticeTs).filter((n) => Date.now() - n.ts < 60000) : [];
  noticesLoaded = true;
  for (const n of list) known.set(n.id, noticeTs(n));
  data.notices = [...known.values()].sort((a, b) => b.ts - a.ts).slice(0, 200);
  emit('notices');
  for (const n of missed) emit('notice', n);
}
export function addNotice(n) {
  if (!n || !n.id || data.notices.some((x) => x.id === n.id)) return;
  const notice = noticeTs(n);
  data.notices = [notice, ...data.notices].slice(0, 200);
  emit('notices');
  emit('notice', notice);
}
export const latestNoticeTs = ({ local = false } = {}) => (local ? data.notices.find((n) => !machineOf(n.id)) : data.notices[0])?.ts || 0;

let failures = 0;
export function setOnline(ok) {
  failures = ok ? 0 : failures + 1;
  const online = failures < 2;
  if (online === data.online) return;
  data.online = online;
  emit('online');
}
export function setUnsupported() {
  if (!data.supported) return;
  data.supported = false;
  data.workspaces = new Map();
  data.projects = new Map();
  data.loaded.workspaces = data.loaded.projects = true;
  saveCache();
  emit('workspaces');
  emit('projects');
}
