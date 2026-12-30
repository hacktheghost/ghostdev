// The other machines whose workspaces and sessions show up here: which there are, how they are,
// and their data kept in the store next to this server's (docs/machines.md). Everything goes
// through this server (server/modules/machines.js); the page never talks to another machine.
import { h } from '../core/dom.js';
import { ApiError, get, post, setRoute } from '../core/api.js';
import { createEmitter } from '../core/emitter.js';
import { bus, subscribe } from '../core/live.js';
import * as store from '../core/store.js';
import { t, has } from '../i18n/index.js';
import { noticeTexts } from '../topbar/inbox.js';
import { failTexts } from '../ui/toast.js';
import { createLimiter, machineOf, mapAnswer, mapEvent, route } from './ids.js';
import { hueOf, initialOf, stateKey, unknownSession } from './model.js';

export { machineOf } from './ids.js';

const COUNTERS_MS = 15000, LISTS_MS = 30000; // as core/live.js while events arrive
const events = createEmitter();
export const onMachines = (fn) => events.on('change', fn);

let known = [];           // as GET machines lists them, with a hue
let view = null;          // the whole answer, for the settings
const agents = new Map(); // machine id -> its agents
const limited = createLimiter();

export const machines = () => known;
export const current = () => view;
export const byId = (id) => known.find((m) => m.id === id) || null;
/** The name of the machine something belongs to; '' for this one's. */
export const machineName = (id) => { const m = machineOf(id); return m ? byId(m)?.name || t('mc_gone') : ''; };
/** Joined to a subtitle or a label where things of every machine are listed together. */
export const withMachine = (text, id) => [machineName(id), text].filter(Boolean).join(' · ');
/** The agents of the machine an id belongs to (or of the machine `id` names). */
export const agentsFor = (id) => { const m = byId(id)?.id || machineOf(id); return m ? agents.get(m) || [] : store.data.agents; };
export const stateText = (m) => t(stateKey(m), { version: m.version || '?', name: m.name });

export function machineMark(m) {
  const el = h('span', { class: 'mc-mark', 'aria-hidden': 'true', text: initialOf(m.name) });
  el.style.setProperty('--mc-hue', m.hue);
  return el;
}

// ---- requests ----
const said = (e) => {
  const key = typeof e?.code === 'string' && e.code.startsWith('machine.') ? 'mc_e_' + e.code.slice(8) : null;
  const p = e?.params || {};
  if (key === 'mc_e_unreachable') return t('mc_e_unreachable', p) + ' ' + t(stateKey({ state: 'offline', reason: p.reason }));
  return key && has(key) ? t(key, p) : null;
};
setRoute((path, query, body) => {
  const to = route(path, query, body);
  return to && {
    path: 'machines/call', query: to.query, body: to.body,
    async run(send) {
      if (!to.shared) throw new ApiError(t('mc_e_unsupported', { name: byId(to.machine)?.name || '' }), 501, { code: 'machine.unsupported' });
      try {
        return mapAnswer(to.call, await limited(to.machine, send), to.machine);
      } catch (e) {
        // A refusal can name what is in the way, by its id there.
        if (e instanceof ApiError && typeof e.id === 'string' && !machineOf(e.id)) e.id = `${e.id}@${to.machine}`;
        const text = said(e);
        if (text) e.message = e.error = text;
        throw e;
      }
    },
  };
});

// ---- the data of one machine ----
const jobs = new Map(); // "machine list" -> { again }
const clean = (n) => ({ ...n, ts: Math.min(Number(n.ts) || 0, Date.now()) }); // its clock may be ahead
const LISTS = {
  sessions: (d, m) => store.setSessions(d, m),
  workspaces: (d, m) => store.setWorkspaces(d, m),
  projects: (d, m) => store.setProjects(d, m),
  notices: (d) => Array.isArray(d) && store.setNotices(d.map(clean)),
  agents: (d, m) => { if (Array.isArray(d)) { agents.set(m, d); events.emit('change'); } },
};
const online = (id) => byId(id)?.state === 'online';

async function read(name, id) {
  const key = id + ' ' + name;
  if (jobs.has(key)) { jobs.get(key).again = true; return; }
  const job = { again: false };
  jobs.set(key, job);
  try {
    const data = await get(name, { machine: id, ...(name === 'notices' ? { limit: 100 } : {}) }, { timeout: 20000 });
    if (online(id)) LISTS[name](data, id);
  } catch (e) { /* its state says why; the next round asks again */ }
  jobs.delete(key);
  if (job.again && online(id)) read(name, id);
}
const readAll = (id) => { for (const name of Object.keys(LISTS)) read(name, id); };

const soon = new Map();
function countersSoon(id) {
  if (soon.has(id)) return;
  soon.set(id, setTimeout(() => { soon.delete(id); if (online(id)) read('workspaces', id); }, 1000));
}

const HEARD = {
  sessions: (d, m) => store.setSessions(d, m),
  workspace: (d) => store.upsertWorkspace(d),
  'workspace-removed': (d) => store.removeWorkspace(d.id),
  project: (d) => store.upsertProject(d),
  'project-removed': (d) => store.removeProject(d.id),
  notice: (d) => store.addNotice(clean(d)),
  git: (d, m) => countersSoon(m),
};
function hear({ machine, type, data }) {
  if (!byId(machine)) return;
  const mapped = mapEvent(type, data, machine);
  HEARD[type]?.(mapped, machine);
  bus.emit(type, mapped);
}

// Its tabs stay, and nothing of it claims to be working or waiting while nobody can tell.
function lose(id) {
  const mine = store.allSessions().filter((s) => machineOf(s.name) === id);
  if (mine.some((s) => unknownSession(s) !== s)) store.setSessions(mine.map(unknownSession), id);
}
function forget(id) {
  agents.delete(id);
  store.forgetMachine(id);
}

// ---- which there are ----
let loading = null, again = false;
export function load() {
  if (loading) { again = true; return loading; }
  loading = get('machines', null, { timeout: 8000 }).then((answer) => {
    const before = new Map(known.map((m) => [m.id, m.state]));
    view = answer;
    known = (answer.machines || []).map((m, i) => ({ ...m, hue: hueOf(i) }));
    const ids = new Set(known.map((m) => m.id));
    for (const id of store.machinesSeen()) if (!ids.has(id)) forget(id);
    for (const m of known) {
      if (m.state === 'online' && before.get(m.id) !== 'online') readAll(m.id);
      else if (m.state !== 'online') lose(m.id);
    }
    events.emit('change');
  }).catch(() => { /* an older server has none; a server that is down says so elsewhere */ })
    .finally(() => { loading = null; if (again) { again = false; load(); } });
  return loading;
}

// ---- what is on screen ----
let told = new Set();
/** Tells each machine which of its terminals this page shows, so it does not announce them. */
export function watching(client, names) {
  const now = new Set(names.map(machineOf).filter(Boolean));
  for (const id of new Set([...told, ...now])) {
    if (online(id)) post('sessions/watching', { machine: id, client, sessions: names.filter((n) => machineOf(n) === id).map((n) => n.slice(0, -id.length - 1)) }, { timeout: 8000 }).catch(() => {});
  }
  told = now;
}

export function init() {
  failTexts.push(said);
  noticeTexts.push((n) => (n.code === 'machine.paired' && n.params?.name ? { title: t('mc_nPaired'), body: t('mc_nPairedBody', n.params) } : null));
  subscribe('machines', load);
  subscribe('machine-event', hear);
  let ticks = 0;
  setInterval(() => {
    if (document.hidden || !known.length) return;
    ticks += 1;
    for (const m of known) {
      if (m.state !== 'online') continue;
      read('workspaces', m.id);
      if (ticks % (LISTS_MS / COUNTERS_MS) === 0) read('sessions', m.id);
    }
    if (ticks % 4 === 0) load();
  }, COUNTERS_MS);
  document.addEventListener('visibilitychange', () => { if (!document.hidden && known.length) load(); });
  store.on('online', () => { if (store.data.online) load().then(() => known.filter((m) => m.state === 'online').forEach((m) => readAll(m.id))); });
  load();
}
