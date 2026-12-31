// Crews, missions, the role catalogue and templates, kept current by the server's events.
import { get, post } from '../../core/api.js';
import { subscribe } from '../../core/live.js';
import * as store from '../../core/store.js';
import { createEmitter } from '../../core/emitter.js';

const events = createEmitter();
export const on = events.on; // 'crews', 'missions', 'activity' (entry), 'resync'

export const crews = new Map();
export const missions = new Map();
export const status = { crews: 'loading', missions: 'loading', error: null };
export let catalogue = null; // { domains, roles }
export let templates = [];
const roleIndex = new Map();

export const roleOf = (id) => roleIndex.get(id) || null;

let pending = null;
export function loadCatalogue() {
  if (!pending) {
    pending = Promise.all([get('crews/roles'), get('crews/templates')]).then(([roles, list]) => {
      catalogue = roles;
      templates = list;
      for (const r of roles.roles) roleIndex.set(r.id, r);
      events.emit('crews');
      events.emit('missions');
    }).catch((e) => { pending = null; throw e; });
  }
  return pending;
}

async function load(kind, path, map) {
  try {
    const list = await get(path);
    map.clear();
    for (const item of list) map.set(item.id, item);
    status[kind] = 'ready';
  } catch (e) {
    if (status[kind] !== 'ready') { status[kind] = 'error'; status.error = e; }
  }
  events.emit(kind);
}
export const loadCrews = () => load('crews', 'crews', crews);
export const loadMissions = () => load('missions', 'crews/missions', missions);

export function upsertMission(mission) {
  // The event leaves out the tasks that `get` adds: keep the ones we had.
  const before = missions.get(mission.id);
  if (before?.tasks && !mission.tasks) mission.tasks = before.tasks;
  missions.set(mission.id, mission);
  events.emit('missions', mission.id);
}
export function upsertCrew(crew) { crews.set(crew.id, crew); events.emit('crews', crew.id); }

export async function fetchMission(id) {
  try {
    const mission = await get('crews/missions/get', { id });
    upsertMission(mission);
    return mission;
  } catch (e) {
    if (e.status === 404 && missions.delete(id)) events.emit('missions', id);
    throw e;
  }
}

export async function saveCrew(body) {
  const crew = await post(body.id ? 'crews/update' : 'crews/create', body, { timeout: 30000 });
  upsertCrew(crew);
  return crew;
}
export async function deleteCrew(id) {
  await post('crews/delete', { id });
  crews.delete(id);
  events.emit('crews', id);
}
export async function assignMission(body) {
  const mission = await post('crews/assign', body, { timeout: 60000 });
  upsertMission(mission);
  return mission;
}
export async function missionAction(action, id) {
  const result = await post('crews/missions/' + action, { id }, { timeout: 60000 });
  if (action === 'remove') { missions.delete(id); events.emit('missions', id); } else upsertMission(result);
  return result;
}
export async function answerRequest(action, mission, id, note) {
  const result = await post('crews/requests/' + action, note ? { mission, id, note } : { mission, id }, { timeout: 30000 });
  upsertMission(result);
}

/** Close the sessions of agents that are no longer needed: { which: 'finished' | 'all' } or { ws }. */
export async function releaseAgents(id, what, force = false) {
  const result = await post(what.ws ? 'crews/members/release' : 'crews/missions/release', { id, ...what, force }, { timeout: 60000 });
  upsertMission(result.mission);
  return result;
}
export async function wakeAgent(id, ws) {
  upsertMission(await post('crews/members/wake', { id, ws }, { timeout: 60000 }));
}

export const waitingApprovals = () => [...missions.values()].reduce((n, m) => n + (m.requests?.length || 0), 0);

let started = false;
export function start() {
  if (started) return;
  started = true;
  subscribe('crew', upsertCrew);
  subscribe('crew-removed', (d) => { if (crews.delete(d.id)) events.emit('crews', d.id); });
  subscribe('mission', upsertMission);
  subscribe('mission-removed', (d) => { missions.delete(d.id); events.emit('missions', d.id); });
  subscribe('mission-activity', (entry) => events.emit('activity', entry));
  const all = () => { loadCrews(); loadMissions(); events.emit('resync'); };
  let live = document.documentElement.dataset.live;
  new MutationObserver(() => {
    const next = document.documentElement.dataset.live;
    if (next !== live && next === 'events') all();
    live = next;
  }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-live'] });
  setInterval(() => { if (!document.hidden && document.documentElement.dataset.live !== 'events') all(); }, 10000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) all(); });
  store.on('online', () => { if (store.data.online) all(); });
  loadCrews();
  loadMissions();
  loadCatalogue().catch(() => {});
}
