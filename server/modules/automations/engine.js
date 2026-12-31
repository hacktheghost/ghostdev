'use strict';
/*
 * State and behaviour of automations: one timer for all of them, the event triggers, the
 * limits and the run history. Runs are executed one at a time, so that checking a limit and
 * creating the workspace cannot interleave with another run.
 */
const crypto = require('crypto');
const { nextDue, stamp, MAX_PROMPT } = require('./model');
const { localZone } = require('./cron');

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const TICK_MS = 10000;
const START_DELAY_MS = 3000;   // the server must be listening before agents can report to it
const GRACE_MS = 60000;        // a new workspace counts as running while its agent starts
const REPEAT_MS = 10 * 60000;  // an identical skip or failure is not recorded again within this
const NOTICE_MS = HOUR;        // nor announced again within this
const KEEP_RUNS = 50;
const KEEP_SPAWNED = 2000;
const MAX_QUEUE = 100;
const MAX_NOTICED = 500;
const DEFAULT_GLOBAL_MAX = 4;
const KEEP_INPLACE = 200;
const NAME_CHARS = 120;

// The automation's prompt followed by what the event brought, cut so that both fit.
function withContext(prompt, context) {
  if (!context) return prompt;
  let room = MAX_PROMPT - Buffer.byteLength(prompt) - 64;
  if (room < 200) return prompt;
  let text = context;
  while (Buffer.byteLength(text) > room) text = text.slice(0, Math.floor(text.length * 0.9));
  return `${prompt}\n\n${text}${text.length < context.length ? '\n[cut: the event was longer]' : ''}`;
}

const newId = () => crypto.randomInt(36 ** 8).toString(36).padStart(8, '0');
const short = (error) => String((error && error.message) || error).replace(/\s+/g, ' ').slice(0, 300);
const timed = (a) => a.trigger.type === 'schedule' || a.trigger.type === 'interval';

function globalMax(env) {
  const raw = env.GHOSTDEV_AUTO_MAX;
  const n = Number(raw);
  return raw !== undefined && raw !== '' && Number.isInteger(n) && n >= 0 ? n : DEFAULT_GLOBAL_MAX;
}

// options (tests): now(), tickMs, startDelayMs, graceMs.
function createEngine(app, options = {}) {
  const now = options.now || Date.now;
  const tickMs = options.tickMs || TICK_MS;
  const graceMs = options.graceMs === undefined ? GRACE_MS : options.graceMs;
  const max = globalMax(app.cfg.env);

  const items = new Map(Object.entries(app.store.get('automations') || {}));
  const runs = new Map(Object.entries(app.store.get('runs') || {}));
  const starts = new Map(Object.entries(app.store.get('starts') || {})); // id -> times, last 24 h
  // Workspaces that exist because of an automation (and their children): they never trigger one.
  const spawned = new Map(Object.entries(app.store.get('spawned') || {}));
  const statuses = new Map(app.workspaces.list().map((w) => [w.id, w.status]));
  // Sessions that an automation started in a workspace that was already there.
  const inplace = new Map(Object.entries(app.store.get('inplace') || {}));

  const queued = new Set();
  const noticed = new Map(); // "automation kind" -> time
  let chain = Promise.resolve();
  let timer = null, closed = false, lastTick = now();
  let announcing = false;

  const persist = () => app.store.set('automations', Object.fromEntries(items));
  const persistRuns = () => {
    app.store.set('runs', Object.fromEntries(runs));
    app.store.set('starts', Object.fromEntries(starts));
  };
  const persistSpawned = () => app.store.set('spawned', Object.fromEntries(spawned));
  const persistInplace = () => app.store.set('inplace', Object.fromEntries(inplace));

  const view = (a) => {
    const { lastSlot, ...rest } = a;
    return structuredClone(rest);
  };
  const emit = (a) => app.events.emit('automation', view(a));

  function computeNext(a, at) {
    if (!a.enabled || !timed(a)) return null;
    // After the clock moves back, the slot that already ran must not run again.
    const done = a.trigger.type === 'schedule' && a.lastSlot > at && a.lastSlot - at < DAY ? a.lastSlot : at;
    return nextDue(a.trigger, done);
  }

  // ---- notices ---------------------------------------------------------------

  // `code` and `params` translate the notice; title and body are the English fallback.
  function notify(a, level, kind, body, code, run) {
    const key = `${a.id} ${kind}`;
    if (now() - (noticed.get(key) || -Infinity) < NOTICE_MS) return;
    noticed.set(key, now());
    if (noticed.size > MAX_NOTICED) noticed.delete(noticed.keys().next().value);
    announcing = true; // listeners run inside the call: our own notices trigger nothing
    const params = { automationId: a.id, name: a.name, runId: run.id, reasonCode: run.reasonCode, reasonParams: run.reasonParams };
    try { app.notify({ level, title: a.name, body, code, params }); } finally { announcing = false; }
  }

  // ---- runs ------------------------------------------------------------------

  function summary(run) {
    const { automation, ...rest } = run;
    return rest;
  }

  // why: [code, params, English text], for runs that were not started.
  function record(a, source, status, { workspace = null, why = null, session = null } = {}) {
    const [reasonCode, reasonParams, reason] = why || [null, null, null];
    const list = runs.get(a.id) || [];
    const last = list[list.length - 1];
    if (status !== 'started' && source !== 'manual' && last && last.status === status && last.reason === reason &&
      now() - last.startedAt < REPEAT_MS) return last;
    const run = { id: newId(), automation: a.id, startedAt: now(), workspace, status, reason, reasonCode, reasonParams, trigger: source };
    if (session) run.session = session;
    list.push(run);
    runs.set(a.id, list.slice(-KEEP_RUNS));
    a.lastRun = summary(run);
    persistRuns();
    persist();
    app.events.emit('automation-run', structuredClone(run));
    emit(a);
    return run;
  }

  // A workspace that was started and then could not be set up.
  function failRun(workspaceId, error) {
    const entry = spawned.get(workspaceId);
    const a = entry && items.get(entry.automation);
    if (!a) return;
    const run = (runs.get(a.id) || []).find((r) => r.workspace === workspaceId && r.status === 'started');
    if (!run) return;
    run.status = 'failed';
    run.reason = short(error || 'the workspace could not be created');
    run.reasonCode = 'workspace.failed';
    run.reasonParams = { message: run.reason };
    if (a.lastRun && a.lastRun.id === run.id) a.lastRun = summary(run);
    persistRuns();
    persist();
    app.events.emit('automation-run', structuredClone(run)); // the core has already sent a notice
    emit(a);
  }

  // Workspaces of automations that are still working, per automation.
  async function running() {
    const per = new Map();
    let total = 0;
    const direct = [...spawned].filter(([, e]) => !e.child);
    if (!direct.length && !inplace.size) return { per, total };
    const workspaces = new Map(app.workspaces.list().map((w) => [w.id, w]));
    let sessions = null;
    try { sessions = await app.sessions.list(); } catch (e) { /* count what we cannot see */ }
    let forgotten = false;
    for (const [session, entry] of inplace) {
      const live = sessions && sessions.find((s) => s.name === session);
      if (sessions && !live && now() - entry.at >= graceMs) { inplace.delete(session); forgotten = true; continue; }
      if (sessions && live && now() - entry.at >= graceMs && live.state !== 'busy' && live.state !== 'perms') continue;
      total++;
      per.set(entry.automation, (per.get(entry.automation) || 0) + 1);
    }
    if (forgotten) persistInplace();
    for (const [id, entry] of direct) {
      const ws = workspaces.get(id);
      if (!ws || !['creating', 'ready'].includes(ws.status)) continue;
      const working = ws.status === 'creating' || now() - entry.at < graceMs || !sessions ||
        sessions.some((s) => s.workspaceId === id && (s.state === 'busy' || s.state === 'perms'));
      if (!working) continue;
      total++;
      per.set(entry.automation, (per.get(entry.automation) || 0) + 1);
    }
    return { per, total };
  }

  function remember(workspaceId, entry) {
    spawned.set(workspaceId, entry);
    if (spawned.size > KEEP_SPAWNED) {
      for (const id of spawned.keys()) {
        if (spawned.size <= KEEP_SPAWNED) break;
        if (!statuses.has(id)) spawned.delete(id);
      }
    }
    persistSpawned();
  }

  function fromAutomation(workspaceId) {
    let id = workspaceId;
    for (let depth = 0; id && depth < 32; depth++) {
      if (spawned.has(id)) return true;
      const ws = app.workspaces.get(id);
      id = ws && ws.parentId;
    }
    return false;
  }

  // `event`, from a forge or webhook trigger: { key, title?, context?, workspace?, create? }.
  // `context` is added to the prompt; with `workspace` the agent starts in that workspace
  // instead of a new one; `create` adds fields to the request for a new one.
  async function execute(a, source, event) {
    const skip = (code, params, reason) => {
      const run = record(a, source, 'skipped', { why: [code, params, reason] });
      notify(a, 'info', code, `Automation run skipped: ${reason}`, 'automation.skipped', run);
      return run;
    };
    const fail = (code, params, reason) => {
      const run = record(a, source, 'failed', { why: [code, params, reason] });
      notify(a, 'error', `failed ${reason}`, `Automation run failed: ${reason}`, 'automation.failed', run);
      return run;
    };

    const recent = (starts.get(a.id) || []).filter((t) => now() - t < DAY);
    starts.set(a.id, recent);
    if (recent.length >= a.limits.maxPerDay) {
      return skip('limit.daily', { max: a.limits.maxPerDay, hours: 24 }, `daily limit reached (${a.limits.maxPerDay} in 24 hours)`);
    }
    const active = await running();
    if ((active.per.get(a.id) || 0) >= a.limits.maxConcurrent) {
      return skip('limit.concurrent', { max: a.limits.maxConcurrent }, `concurrency limit reached (${a.limits.maxConcurrent} still working)`);
    }
    if (active.total >= max) return skip('limit.global', { max }, `global limit of ${max} working automation workspaces reached`);
    if (closed || !items.has(a.id)) return null;
    const room = app.machine.admit({ kind: 'automation', agent: a.agent }); // lib/guard
    if (!room.ok) return skip(room.code, room.params, room.message);
    const budget = app.providers ? app.providers.budget(a.agent) : null;
    if (budget && budget.state === 'reached') {
      const { spent, cap, resetsAt } = budget[budget.by];
      return skip(budget.by === 'day' ? 'provider.capDay' : 'provider.capMonth', { provider: budget.name, spent, cap, resetsAt }, `${budget.name} has reached its ${budget.by === 'day' ? 'daily' : 'monthly'} cap`);
    }
    if (!app.projects.get(a.project)) return fail('project.gone', {}, 'the project no longer exists');

    const prompt = withContext(a.prompt, event && event.context);
    if (event && event.workspace) {
      const target = app.workspaces.get(event.workspace);
      if (!target || target.status !== 'ready') return skip('target.notReady', {}, 'the workspace of the event is not ready any more');
      const options = { agent: a.agent, prompt };
      for (const key of ['model', 'permission']) if (a[key]) options[key] = a[key];
      let started;
      try { started = await app.workspaces.terminal(target.id, options); }
      catch (e) { return fail('start.failed', { message: short(e) }, short(e)); }
      inplace.set(started.session, { automation: a.id, workspace: target.id, at: now() });
      while (inplace.size > KEEP_INPLACE) inplace.delete(inplace.keys().next().value);
      persistInplace();
      recent.push(now());
      return record(a, source, 'started', { workspace: target.id, session: started.session });
    }

    const label = event && event.title ? event.title : stamp(now(), a.trigger.tz);
    const request = { projectId: a.project, name: Array.from(`${a.name} ${label}`).slice(0, NAME_CHARS).join('').trim(), agent: a.agent, prompt };
    for (const key of ['model', 'base', 'permission']) if (a[key]) request[key] = a[key];
    if (event && event.create) Object.assign(request, event.create);
    let ws;
    try { ws = await app.workspaces.create(request); }
    catch (e) { return fail('create.failed', { message: short(e) }, short(e)); }
    remember(ws.id, { automation: a.id, at: now() });
    recent.push(now());
    return record(a, source, 'started', { workspace: ws.id });
  }

  // Queue a run of automation `id`; `source` is manual, schedule, interval or event.
  // `cause` is the workspace an event came from.
  function enqueue(id, source, cause, event) {
    const key = `${id} ${source} ${cause || ''} ${event ? event.key : ''}`;
    if (source !== 'manual') {
      if (queued.has(key) || queued.size >= MAX_QUEUE) return Promise.resolve(null);
      queued.add(key);
    }
    const task = chain.then(async () => {
      queued.delete(key);
      const a = items.get(id);
      if (closed || !a || (source !== 'manual' && !a.enabled)) return null;
      // Checked here, after earlier runs have recorded the workspaces they created.
      if (cause && fromAutomation(cause)) return null;
      return execute(a, source, event);
    });
    chain = task.catch((e) => console.error(`[automations] ${short(e)}`));
    return task;
  }

  // ---- event triggers --------------------------------------------------------

  function matches(filter, ws, text) {
    if (!filter) return true;
    if (filter.project && (!ws || ws.projectId !== filter.project)) return false;
    if (filter.agent && (!ws || ws.agent !== filter.agent)) return false;
    return !filter.contains || text.toLowerCase().includes(filter.contains.toLowerCase());
  }

  function fire(on, ws, text, level) {
    for (const a of items.values()) {
      const t = a.trigger;
      if (!a.enabled || t.type !== 'event' || t.on !== on) continue;
      if (t.filter && t.filter.level && t.filter.level !== level) continue;
      if (matches(t.filter, ws, text)) enqueue(a.id, 'event', ws && ws.id).catch(() => {});
    }
  }

  function onWorkspace(ws) {
    if (!ws || typeof ws.id !== 'string') return;
    const before = statuses.get(ws.id);
    statuses.set(ws.id, ws.status);
    const parent = ws.parentId && spawned.get(ws.parentId);
    if (parent && !spawned.has(ws.id)) remember(ws.id, { automation: parent.automation, at: now(), child: true });
    if (ws.status === before) return;
    if (ws.status === 'error') failRun(ws.id, ws.error);
    if (before === 'creating' && ws.status === 'ready') fire('workspace-ready', ws, ws.name || '');
    if (before && ws.status === 'archived') fire('workspace-archived', ws, ws.name || '');
  }

  function onRemoved({ id } = {}) {
    statuses.delete(id);
    if (spawned.delete(id)) persistSpawned();
  }

  function onNotice(notice) {
    if (announcing || !notice) return;
    const ws = notice.workspaceId ? app.workspaces.get(notice.workspaceId) : null;
    // A notice of a workspace that is gone cannot be traced: never start from it.
    if (notice.workspaceId && !ws) return;
    fire('notice', ws, `${notice.title || ''} ${notice.body || ''}`, notice.level);
  }

  // ---- the timer -------------------------------------------------------------

  // Handle every timed automation that is due: run it once, or record why not.
  function tick() {
    const at = now();
    const wentBack = at < lastTick - 60000;
    lastTick = at;
    for (const a of items.values()) {
      if (!a.enabled || !timed(a)) continue;
      if (wentBack || !a.nextRun) {
        delete a.deferred;
        a.nextRun = computeNext(a, at);
        persist();
        emit(a);
      }
      if (!a.nextRun || a.nextRun > at) continue;
      // Its model provider is cheaper later today, and the user prefers that: the slot waits.
      const wait = app.providers ? app.providers.deferUntil(a.agent, at) : null;
      if (wait) {
        a.deferred = a.deferred || a.nextRun;
        a.nextRun = wait;
        persist();
        emit(a);
        continue;
      }
      const deferred = a.deferred;
      if (deferred) delete a.deferred;
      // Several slots may have passed: only the latest matters, and only for an hour.
      let latest;
      if (deferred && at - a.nextRun <= HOUR) latest = at;
      else if (a.trigger.type === 'interval') {
        const period = a.trigger.minutes * 60000;
        latest = a.nextRun + Math.floor((at - a.nextRun) / period) * period;
        if (at - latest > HOUR) latest = null;
      } else {
        latest = nextDue(a.trigger, Math.max(a.nextRun, at - HOUR) - 1);
        if (latest === null || latest > at) latest = null;
      }
      const missed = a.nextRun;
      const source = a.trigger.type;
      a.lastSlot = latest === null ? at : latest;
      a.nextRun = source === 'interval' && latest !== null ? latest + a.trigger.minutes * 60000 : computeNext(a, at);
      persist();
      if (latest === null) {
        record(a, source, 'skipped', {
          why: ['missed', { due: missed, tz: a.trigger.tz || localZone(), graceMinutes: HOUR / 60000 },
            `missed: due ${stamp(missed, a.trigger.tz)}, more than 1 hour ago (server not running or clock changed)`]
        });
      } else {
        emit(a);
        enqueue(a.id, source).catch(() => {});
      }
    }
  }

  function arm(delay) {
    clearTimeout(timer);
    if (closed) return;
    timer = setTimeout(() => {
      try { tick(); } catch (e) { console.error(`[automations] ${short(e)}`); }
      arm(untilNext());
    }, delay).unref();
  }
  function untilNext() {
    let soonest = Infinity;
    for (const a of items.values()) if (a.enabled && a.nextRun) soonest = Math.min(soonest, a.nextRun);
    return Math.max(200, Math.min(tickMs, soonest - now()));
  }

  const unsubscribe = [
    app.events.on('workspace', onWorkspace),
    app.events.on('workspace-removed', onRemoved),
    app.events.on('notice', onNotice),
    app.events.on('shutdown', () => close())
  ];
  arm(options.startDelayMs === undefined ? START_DELAY_MS : options.startDelayMs);

  function close() {
    closed = true;
    clearTimeout(timer);
    for (const off of unsubscribe) off();
  }

  return {
    view,
    tick,
    now,
    list: () => [...items.values()].sort((a, b) => a.createdAt - b.createdAt).map(view),
    get: (id) => (typeof id === 'string' ? items.get(id) : undefined),
    count: () => items.size,

    // `fields` come from cleanAutomation(); `old` is the stored object when updating.
    save(fields, old) {
      const at = now();
      const retimed = !old || old.enabled !== fields.enabled || JSON.stringify(old.trigger) !== JSON.stringify(fields.trigger);
      const a = old || { id: newId(), lastRun: null, nextRun: null, createdAt: at };
      Object.assign(a, fields, { updatedAt: at });
      if (retimed) {
        a.lastSlot = undefined;
        delete a.deferred;
        a.nextRun = computeNext(a, at);
      }
      items.set(a.id, a);
      persist();
      emit(a);
      arm(untilNext());
      return view(a);
    },

    remove(id) {
      items.delete(id);
      runs.delete(id);
      starts.delete(id);
      persist();
      persistRuns();
      app.events.emit('automation-removed', { id });
    },

    run: (id) => enqueue(id, 'manual'),
    // A run caused by something outside (`source` is forge or webhook); see execute() for `event`.
    trigger: (id, source, event) => enqueue(id, source, null, event),
    // A run that was not started, in the history (and, once an hour, as a notice).
    skipped(id, source, why) {
      const a = items.get(id);
      return a ? record(a, source, 'skipped', { why }) : null;
    },
    // Fields kept on the automation by another part of the module (the poller's status).
    patch(id, fields) {
      const a = items.get(id);
      if (!a) return;
      Object.assign(a, fields);
      persist();
      emit(a);
    },
    closed: () => closed,
    runs: (id) => structuredClone(runs.get(id) || []).reverse(),
    // Resolves when the queued runs are done (tests).
    idle: () => chain,
    close
  };
}

module.exports = { createEngine };
