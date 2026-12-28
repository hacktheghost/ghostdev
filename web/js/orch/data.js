// The client's copy of the orchestration data: tasks, messages, fan-out groups and
// automations. Loaded once, kept current by server events, polled while the stream is down.
import { get, post } from '../core/api.js';
import { subscribe } from '../core/live.js';
import { createEmitter, schedule } from '../core/emitter.js';
import * as store from '../core/store.js';
import { unreadForHuman } from './model.js';

const events = createEmitter();
export const on = events.on; // 'tasks', 'messages', 'groups', 'automations', 'runs'

export const tasks = new Map();
export const messages = new Map();
export const groups = new Map();
export const automations = new Map();
export const runs = new Map(); // automation id -> runs, newest first

export const status = {
  tasks: { loaded: false, error: null },
  messages: { loaded: false, error: null },
  groups: { loaded: false, error: null },
  automations: { loaded: false, error: null },
};

// One repaint per frame, however many events arrived.
const dirty = new Set();
function announce() {
  const topics = [...dirty];
  dirty.clear();
  for (const topic of topics) events.emit(topic);
}
function changed(topic) {
  dirty.add(topic);
  schedule(announce);
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function replaceAll(map, list, topic) {
  const next = new Map(list.map((x) => [x.id, x]));
  if (status[topic].loaded && !status[topic].error && next.size === map.size && list.every((x) => same(map.get(x.id), x))) return;
  map.clear();
  for (const [id, item] of next) map.set(id, item);
  status[topic].loaded = true;
  status[topic].error = null;
  changed(topic);
}

const loading = new Map();
function load(topic, path, query, map) {
  if (loading.has(topic)) return loading.get(topic);
  const run = get(path, query, { timeout: 15000 })
    .then((list) => replaceAll(map, list, topic))
    .catch((e) => {
      status[topic].error = e;
      changed(topic);
    })
    .finally(() => loading.delete(topic));
  loading.set(topic, run);
  return run;
}

export const loadTasks = () => load('tasks', 'tasks', null, tasks);
export const loadMessages = () => load('messages', 'messages', { limit: 500 }, messages);
export const loadGroups = () => load('groups', 'fanout', null, groups);
export const loadAutomations = () => load('automations', 'automations', null, automations);
export const loadAll = () => Promise.all([loadTasks(), loadMessages(), loadGroups(), loadAutomations()]);

export async function loadRuns(id) {
  const list = await get('automations/runs', { id }, { timeout: 15000 });
  runs.set(id, list);
  changed('runs');
  return list;
}

// ---- events ----

// An event may arrive after a newer answer: older versions of a task are ignored. The same
// version with other contents is news (a dependency finished).
export function upsertTask(task) {
  const old = tasks.get(task.id);
  if (old && task.version < old.version) return;
  if (same(old, task)) return;
  tasks.set(task.id, task);
  changed('tasks');
}
function removeTask(id) {
  if (tasks.delete(id)) changed('tasks');
}
function upsert(map, item, topic) {
  if (same(map.get(item.id), item)) return;
  map.set(item.id, item);
  changed(topic);
}
function drop(map, id, topic) {
  if (map.delete(id)) changed(topic);
}
function addRun(run) {
  const list = runs.get(run.automation);
  if (!list) return;
  const at = list.findIndex((r) => r.id === run.id);
  if (at >= 0) list[at] = run;
  else list.unshift(run);
  list.splice(50);
  changed('runs');
}

let started = false;
export function start() {
  if (started) return;
  started = true;
  subscribe('task', upsertTask);
  subscribe('task-removed', (d) => removeTask(d.id));
  subscribe('message', (m) => upsert(messages, m, 'messages'));
  subscribe('fanout', (g) => upsert(groups, g, 'groups'));
  subscribe('fanout-removed', (d) => drop(groups, d.id, 'groups'));
  subscribe('automation', (a) => upsert(automations, a, 'automations'));
  subscribe('automation-removed', (d) => { runs.delete(d.id); drop(automations, d.id, 'automations'); });
  subscribe('automation-run', addRun);

  // Events emitted while the stream was down are lost: read everything again when it is back,
  // and poll while it stays down.
  let live = document.documentElement.dataset.live;
  new MutationObserver(() => {
    const next = document.documentElement.dataset.live;
    if (next === live) return;
    live = next;
    if (next === 'events') loadAll();
  }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-live'] });
  setInterval(() => {
    if (!document.hidden && document.documentElement.dataset.live !== 'events') loadAll();
  }, 10000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) loadAll(); });
  store.on('online', () => { if (store.data.online) loadAll(); });
  loadAll();
}

// ---- counts for badges ----
export function reviewCount(project) {
  let n = 0;
  for (const t of tasks.values()) if (t.status === 'review' && t.project === project) n += 1;
  return n;
}
export function unreadCount({ project, from } = {}) {
  let n = 0;
  for (const m of messages.values()) {
    if (project !== undefined && m.project !== project) continue;
    if (from !== undefined && m.from !== from) continue;
    if (unreadForHuman(m)) n += 1;
  }
  return n;
}

export const upsertGroup = (group) => upsert(groups, group, 'groups');

export const projectTasks = (project) => [...tasks.values()].filter((t) => t.project === project);
export const projectGroups = (project) => [...groups.values()].filter((g) => !project || g.project === project).sort((a, b) => b.createdAt - a.createdAt);
export const groupOf = (workspaceId) => [...groups.values()].find((g) => g.members.some((m) => m.ws === workspaceId)) || null;

// ---- task changes ----

// Changes to one task go one after another, each on top of the version the last one returned,
// so two quick moves of a card cannot conflict with each other.
const queues = new Map();
function queued(id, fn) {
  const next = (queues.get(id) || Promise.resolve()).then(fn, fn);
  queues.set(id, next.catch(() => {}));
  return next;
}

/*
 * Show `patch` at once, then ask the server. `version` pins the version the user was looking
 * at (an editor); without it the latest known one is used. Resolves { ok, task, error }.
 */
export function changeTask(path, id, body, { patch, version } = {}) {
  return queued(id, async () => {
    const before = tasks.get(id);
    if (!before) return { ok: false, error: null, gone: true };
    let shown = null;
    if (patch) {
      shown = { ...before, ...patch };
      tasks.set(id, shown);
      changed('tasks');
    }
    try {
      const task = await post(path, { id, version: version ?? before.version, ...body }, { timeout: 15000 });
      if (task && task.id) upsertTask(task);
      return { ok: true, task };
    } catch (error) {
      // Put back what was there unless something newer arrived meanwhile.
      if (shown && tasks.get(id) === shown) {
        tasks.set(id, before);
        changed('tasks');
      }
      if (error.task) upsertTask(error.task);
      if (error.status === 404) removeTask(id);
      return { ok: false, error, task: error.task || null, gone: error.status === 404 };
    }
  });
}

export async function createTask(body) {
  const task = await post('tasks/create', body, { timeout: 15000 });
  upsertTask(task);
  return task;
}
export async function deleteTask(id, version) {
  await post('tasks/delete', { id, version }, { timeout: 15000 });
  removeTask(id);
}

// ---- messages ----
export async function sendMessage(body) {
  const message = await post('messages/send', body, { timeout: 15000 });
  // The event may have brought a newer state already.
  if (!messages.has(message.id)) upsert(messages, message, 'messages');
  return message;
}
export async function markRead(body) {
  await post('messages/read', body, { timeout: 15000 });
  await loadMessages();
}

// ---- automations ----
export async function saveAutomation(body) {
  const automation = await post('automations/save', body, { timeout: 20000 });
  upsert(automations, automation, 'automations');
  return automation;
}
export async function toggleAutomation(id, enabled) {
  const before = automations.get(id);
  if (before) upsert(automations, { ...before, enabled, nextRun: null }, 'automations');
  try {
    upsert(automations, await post('automations/' + (enabled ? 'enable' : 'disable'), { id }), 'automations');
  } catch (e) {
    if (before) upsert(automations, before, 'automations');
    throw e;
  }
}
export async function deleteAutomation(id) {
  await post('automations/delete', { id });
  runs.delete(id);
  drop(automations, id, 'automations');
}
export async function runAutomation(id) {
  const run = await post('automations/run', { id }, { timeout: 90000 });
  addRun(run);
  return run;
}
