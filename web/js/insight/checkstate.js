// What the server last said about each project's checks and each workspace's results. The
// sidebar rows and the Checks tab read the same copy, so both say the same thing.
import { subscribe } from '../core/live.js';
import * as store from '../core/store.js';
import { debounce, getJson, readyWorkspaces } from './ui.js';

const configs = new Map();  // project id -> { checks, feedback }
const statuses = new Map(); // workspace id -> GET /checks/status
const jobs = new Map();     // workspace id -> { again, promise }
const later = new Map();    // workspace id -> debounced refresh
const listeners = new Set();
let supported = true;       // false once the server says it has no checks

export const configOf = (projectId) => configs.get(projectId) || null;
export const statusOf = (wsId) => statuses.get(wsId) || null;
export const checksSupported = () => supported;
export const onChecks = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
const emit = (change) => { for (const fn of [...listeners]) fn(change); };

// Two status reads at a time: each one makes the server look at the whole folder.
const queue = [];
let busy = 0;
function slot(task) {
  return new Promise((resolve, reject) => {
    queue.push(() => task().then(resolve, reject).finally(() => { busy -= 1; pump(); }));
    pump();
  });
}
function pump() {
  while (busy < 2 && queue.length) {
    busy += 1;
    queue.shift()();
  }
}

export function loadStatus(wsId) {
  const job = jobs.get(wsId);
  if (job) {
    job.again = true;
    return job.promise;
  }
  const next = { again: false, promise: null };
  next.promise = slot(async () => {
    try {
      const data = await getJson('checks/status', { ws: wsId });
      statuses.set(wsId, data);
      configs.set(data.project, { feedback: data.feedback, checks: data.checks.map(({ last, fresh, pending, ...check }) => check) });
      emit({ ws: wsId });
      return data;
    } catch (e) {
      if (statuses.delete(wsId)) emit({ ws: wsId });
      throw e;
    }
  }).finally(() => {
    jobs.delete(wsId);
    if (next.again) loadStatus(wsId).catch(() => {});
  });
  jobs.set(wsId, next);
  return next.promise;
}

// An answer already on its way may be older than the event just received: read once more
// after it, so that the older state never stays on screen.
function outdate(wsId) {
  const job = jobs.get(wsId);
  if (job) job.again = true;
}

function refreshSoon(wsId, ms = 500) {
  let run = later.get(wsId);
  if (!run) {
    run = debounce(() => { later.delete(wsId); loadStatus(wsId).catch(() => {}); }, ms);
    later.set(wsId, run);
  }
  run();
}

export async function loadConfig(projectId) {
  const data = await getJson('checks', { project: projectId });
  configs.set(projectId, { checks: data.checks, feedback: data.feedback });
  emit({ project: projectId });
  return data;
}

const hasChecks = (projectId) => (configs.get(projectId)?.checks.length || 0) > 0;
// Statuses of every workspace whose project has checks, for the rows.
function track(projectId) {
  if (!hasChecks(projectId)) return;
  for (const ws of readyWorkspaces(projectId)) if (!statuses.has(ws.id) && !jobs.has(ws.id)) loadStatus(ws.id).catch(() => {});
}

const asked = new Set(); // projects whose checks were read
function discover() {
  if (!supported) return;
  for (const project of store.projects()) {
    if (asked.has(project.id)) { track(project.id); continue; }
    asked.add(project.id);
    loadConfig(project.id).then(() => track(project.id)).catch((e) => {
      if (e.status === 404 && (!e.code || e.code === 'request.notFound')) supported = false;
      else asked.delete(project.id);
    });
  }
}

export function startChecks() {
  subscribe('check-run', (run) => {
    outdate(run.ws);
    const current = statuses.get(run.ws);
    const check = current?.checks.find((c) => c.id === run.check);
    const open = run.status === 'queued' || run.status === 'running';
    if (check) {
      if (open) check.pending = run;
      else {
        check.pending = null;
        // Whether this result is about the current code is the server's to say: ask again.
        if (!run.canceled) Object.assign(check, { last: run, fresh: undefined });
      }
      emit({ ws: run.ws, run });
    } else emit({ run });
    if (!open || !check) refreshSoon(run.ws, open ? 1500 : 400);
  });
  subscribe('checks', ({ project }) => {
    for (const ws of readyWorkspaces(project)) outdate(ws.id);
    loadConfig(project).then(() => {
      for (const ws of readyWorkspaces(project)) refreshSoon(ws.id, 200);
    }).catch(() => {});
  });
  // The code changed: earlier results may no longer be about it.
  subscribe('git', ({ ws }) => { if (statuses.has(ws)) refreshSoon(ws, 1500); });
  subscribe('timeline', ({ ws, entry }) => {
    if (entry?.type === 'turn' && entry.end !== null && statuses.has(ws)) refreshSoon(ws, 2500);
  });
  store.on('projects', discover);
  store.on('workspaces', discover);
  store.on('removed', ({ id }) => { statuses.delete(id); later.get(id)?.cancel(); later.delete(id); });
  // Files can change without any event (an editor on another machine): look again now and then.
  setInterval(() => { if (!document.hidden) for (const id of statuses.keys()) refreshSoon(id, 0); }, 60000);
  discover();
}
