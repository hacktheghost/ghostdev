// Live data: server-sent events from GET /events, with polling while they are unavailable
// and a slow reconciliation pass while they work (git counters are only computed on GET).
import { get } from './api.js';
import { createEmitter } from './emitter.js';
import * as store from './store.js';
import { isOwner } from './role.js';

// Events forwarded to panels, including those of feature modules.
export const bus = createEmitter();

const CORE_EVENTS = {
  restore: (d) => store.setLost(d?.pending),
  sessions: (d) => store.setSessions(Array.isArray(d) ? d : d.sessions),
  workspace: (d) => store.upsertWorkspace(d.workspace || d),
  'workspace-removed': (d) => store.removeWorkspace(d.id),
  project: (d) => store.upsertProject(d.project || d),
  'project-removed': (d) => store.removeProject(d.id),
  usage: (d) => store.setUsage(d),
  notice: (d) => store.addNotice(d),
  git: () => refresh('workspaces', 400),
};

const types = new Set(Object.keys(CORE_EVENTS));
let source = null;
let streaming = false;
let retryDelay = 2000;
let retryTimer = null;

function listen(type) {
  source.addEventListener(type, (e) => {
    let payload;
    try { payload = JSON.parse(e.data); } catch (err) { return; }
    CORE_EVENTS[type]?.(payload);
    bus.emit(type, payload);
  });
}

// Panels may wait for events of their own module, e.g. "git".
export function subscribe(type, fn) {
  if (!types.has(type)) {
    types.add(type);
    if (source) listen(type);
  }
  return bus.on(type, fn);
}

function setStreaming(on) {
  if (streaming === on) return;
  streaming = on;
  document.documentElement.dataset.live = on ? 'events' : 'polling';
  for (const name of Object.keys(loops)) reschedule(name);
}

function connect() {
  clearTimeout(retryTimer);
  source?.close();
  if (!('EventSource' in window)) return;
  source = new EventSource('api/events');
  for (const type of types) listen(type);
  source.addEventListener('open', () => {
    retryDelay = 2000;
    setStreaming(true);
    store.setOnline(true);
    bus.emit('stream-open'); // ours, not the server's
    // Anything emitted while disconnected is gone; read the current state again.
    for (const name of ['sessions', 'workspaces', 'projects', 'usage', 'notices']) refresh(name);
  });
  source.addEventListener('error', () => {
    setStreaming(false);
    // EventSource retries dropped connections itself, but gives up on an HTTP error.
    if (source && source.readyState === EventSource.CLOSED) {
      source = null;
      retryTimer = setTimeout(connect, retryDelay);
      retryDelay = Math.min(retryDelay * 2, 60000);
      refresh('sessions');
    }
  });
}

const hidden = () => document.hidden;
// The list, and then what is missing from it but can be started again: in this order nothing
// that was lost in between is taken for closed.
async function loadSessions() {
  const list = await get('sessions', null, { timeout: 8000 });
  try { store.setLost((await get('sessions/restore', null, { timeout: 8000 })).pending); } catch (e) {
    if (!store.lostKnown() && e.status) store.setLost([]); // a server without it
  }
  store.setSessions(list);
}
const loops = {
  sessions: { every: () => (streaming ? 30000 : hidden() ? 15000 : 3000), run: loadSessions, health: true },
  workspaces: { every: () => (streaming ? (hidden() ? 120000 : 15000) : hidden() ? 30000 : 5000), run: async () => store.setWorkspaces(await get('workspaces', null, { timeout: 15000 })), v3: true },
  projects: { every: () => (streaming ? 120000 : 30000), run: async () => store.setProjects(await get('projects', null, { timeout: 8000 })), v3: true },
  agents: { every: () => 120000, run: async () => store.setAgents(await get('agents', null, { timeout: 8000 })), v3: true },
  usage: { every: () => (streaming ? 120000 : 30000), run: async () => store.setUsage(await get('usage', null, { timeout: 8000 })), v3: true },
  notices: { every: () => (streaming ? 0 : 10000), run: async () => store.setNotices(await get('notices', { since: store.latestNoticeTs({ local: true }) || undefined, limit: 100 }, { timeout: 8000 })), v3: true },
  stats: { every: () => (hidden() ? 0 : 5000), run: async () => store.setStats(await get('stats', null, { timeout: 8000 })), health: true },
};

function reschedule(name) {
  const loop = loops[name];
  clearTimeout(loop.timer);
  const ms = loop.every();
  if (ms) loop.timer = setTimeout(() => refresh(name), ms);
}

async function run(name) {
  const loop = loops[name];
  if (loop.v3 && !store.data.supported) return;
  if (name === 'usage' && !isOwner()) return; // the limits are of the owner's accounts
  try {
    await loop.run();
    if (loop.health) store.setOnline(true);
  } catch (e) {
    if (loop.v3 && e.status === 404 && name !== 'usage' && name !== 'notices') store.setUnsupported();
    if (loop.health) store.setOnline(false);
    // Confirm a failure quickly instead of waiting a full interval.
    if (loop.health && streaming) setTimeout(() => refresh(name), 2500);
  }
}

// Fetch now (optionally after `delay` ms). Calls while a fetch runs coalesce into one more.
export function refresh(name, delay = 0) {
  const loop = loops[name];
  if (delay) {
    clearTimeout(loop.soon);
    loop.soon = setTimeout(() => refresh(name), delay);
    return Promise.resolve();
  }
  if (loop.busy) {
    loop.again = true;
    return loop.busy;
  }
  clearTimeout(loop.timer);
  loop.busy = run(name).finally(() => {
    loop.busy = null;
    if (loop.again) { loop.again = false; refresh(name); } else reschedule(name);
  });
  return loop.busy;
}

export function refreshAll() {
  return Promise.all(Object.keys(loops).map((name) => refresh(name)));
}

// A terminal of an agent added elsewhere (another device): fetch the list instead of showing
// the agent's id as its name.
const asked = new Set();
function learnAgents() {
  if (!store.data.loaded.agents) return;
  const unknown = store.allSessions().map((s) => s.agent).filter((id) => id && !asked.has(id) && !store.data.agents.some((a) => a.id === id));
  if (!unknown.length) return;
  unknown.forEach((id) => asked.add(id));
  refresh('agents');
}

export function startLive() {
  document.documentElement.dataset.live = 'polling';
  store.on('sessions', learnAgents);
  refreshAll();
  connect();
  document.addEventListener('visibilitychange', () => {
    if (hidden()) { for (const name of Object.keys(loops)) reschedule(name); return; }
    for (const name of ['sessions', 'workspaces', 'stats', 'usage']) refresh(name);
    if (!source) connect();
  });
  window.addEventListener('online', () => { if (!source) connect(); refreshAll(); });
}
