'use strict';
/*
 * The resource guard: it watches what the machine has left and acts before the machine falls
 * over. How it works, for the user: docs/machine-guard.md.
 *
 *   warning     says so
 *   contain     nothing new starts, automations wait, leads are told, heavy jobs get out of the way
 *   emergency   missions pause; agents are frozen one at a time, the least important first; when
 *               that is not enough, what can be started again is closed
 *
 * readings.js senses, levels.js judges, admission.js lets in, control.js acts on processes,
 * protection.js finds out what the system offers, heavy.js queues builds and test suites and
 * incidents.js remembers. This file puts them together and decides who is first.
 */
const fs = require('fs');
const { AsyncLocalStorage } = require('async_hooks');
const { HttpError } = require('../http');
const { logLimited } = require('../util');
const { run } = require('../exec');
const { createReadings, defaultSource } = require('./readings');
const { rank, defaultLimits, limitProblems, createLevels, sayReasons, MB } = require('./levels');
const { createProcessTable, treeOf, childrenOf, heavyJobs, sumOf, parseStat } = require('./processes');
const { createAdmission } = require('./admission');
const { createControl, AGENT_NICE, AGENT_OOM } = require('./control');
const { createProtection, scopeLimits } = require('./protection');
const { createIncidents } = require('./incidents');
const { createHeavyQueue } = require('./heavy');

const EVERY = { normal: 10000, warning: 4000, contain: 2000, emergency: 2000 };
const SCAN_MS = 30000;         // the processes, while all is well
const FRESH_MS = 2500;         // what the Machine panel shows
const STEP_MS = 3000;          // between two sessions frozen: long enough to see what it gave
const THAW_MS = 10000;         // between two sessions thawed
const THAW_MAX_MS = 5 * 60000; // when what is thawed keeps bringing the emergency back
const LAST_MS = 60000;         // an emergency with nobody left to freeze, before anything is closed
const CLOSE_MS = 10000;        // between two sessions closed
const SETTLE_MS = 5000;
const TYPED_MS = 120000;       // somebody who typed this recently is working there
const IDLE_CPU = 5;            // percent of a core
const GROWING = new Set(['rust', 'build', 'tests', 'containers']);

const LIMIT_KEYS = ['memWarning', 'memContain', 'memEmergency', 'loadWarning', 'loadContain', 'loadEmergency', 'diskWarning', 'diskContain'];

function fromEnv(env) {
  const list = (name, keys) => {
    const values = String(env[name] || '').split(',').map((v) => Number(v.trim()));
    return env[name] && values.length === keys.length && values.every((v) => v > 0) ? Object.fromEntries(keys.map((k, i) => [k, values[i]])) : {};
  };
  const mode = String(env.GHOSTDEV_GUARD || 'on').toLowerCase();
  const slots = Number(env.GHOSTDEV_GUARD_HEAVY);
  return {
    mode: ['on', 'watch', 'off'].includes(mode) ? mode : 'on',
    heavySlots: Number.isInteger(slots) && slots > 0 && slots <= 16 ? slots : 1,
    limits: Object.assign({}, list('GHOSTDEV_GUARD_MEM_MB', LIMIT_KEYS.slice(0, 3)), list('GHOSTDEV_GUARD_LOAD', LIMIT_KEYS.slice(3, 6)), list('GHOSTDEV_GUARD_DISK_MB', LIMIT_KEYS.slice(6)))
  };
}

// Readings from a JSON file laid over the real ones (scripts/ui-stack.sh --fake-load): how the
// levels are tried out without loading a machine. Its own keys, in MB where they are sizes.
function overlay(source, file) {
  const readings = source.sample;
  return async () => {
    const real = await readings();
    let fake;
    try { fake = JSON.parse(await fs.promises.readFile(file, 'utf8')); } catch (e) { return real; }
    const out = Object.assign({}, real);
    for (const key of ['cpu', 'load1', 'cores', 'psi', 'swapInRate', 'pids']) if (fake[key] !== undefined) out[key] = fake[key];
    for (const key of ['memTotal', 'memAvailable', 'swapTotal', 'swapUsed']) if (fake[key] !== undefined) out[key] = fake[key] * MB;
    if (fake.disks) out.disks = fake.disks.map((d) => ({ id: d.id, total: d.total * MB, free: d.free * MB }));
    return out;
  };
}

/*
 * deps: cfg, store, events, notices, launches, workspaces, terminal, sessions() (made later),
 * watched(session): on somebody's screen; changed(): a session was frozen or thawed; sleep(session, idleMs): put an idle agent to sleep.
 * options (tests): source, ops, now, exec, uptime, timers: false (tick() by hand), levels (dwell times).
 */
function createGuard({ cfg, store, events, notices, launches, workspaces, terminal, sessions, watched = () => false, sleep = async () => false, changed = () => {} }, options = {}) {
  const env = cfg.env || {};
  const now = options.now || Date.now;
  const source = Object.assign({}, defaultSource, options.source, { now });
  const platform = source.platform;
  const defaults = fromEnv(env);
  const context = new AsyncLocalStorage(); // { kind, force } of the request being served
  const settings = () => Object.assign({ mode: defaults.mode, heavySlots: defaults.heavySlots, limits: {}, expendable: [] }, store.get('guard'));
  // Off in the environment is off: nothing a page says turns it on again.
  const mode = () => (defaults.mode === 'off' ? 'off' : settings().mode);
  const acting = () => mode() === 'on';

  const readings = createReadings({ source, dirs: [{ id: 'state', path: cfg.stateDir }, { id: 'worktrees', path: cfg.worktreesDir || cfg.stateDir }] });
  const sample = env.GHOSTDEV_GUARD_FAKE ? overlay(readings, env.GHOSTDEV_GUARD_FAKE) : readings.sample;
  const table = createProcessTable({ source });
  const exec = options.exec || ((cmd, args, o) => run(cmd, args, Object.assign({ baseEnv: env }, o)));
  const protection = createProtection(Object.assign({ env, platform, exec }, options.protection));
  const control = createControl({ ops: Object.assign({ now }, options.ops), runDir: launches.runDir, platform, cgroupOf: (session) => cgroups.get(session) || null });
  const incidents = createIncidents({ stateDir: cfg.stateDir, now, uptime: options.uptime });
  const admission = createAdmission({ now, learned: store.get('guardCosts') || {}, save: (costs) => store.set('guardCosts', costs) });

  const holds = new Set();
  let machineDefaults = null, reading = null, state = { level: 'normal', reasons: [], since: 0, raw: 'normal' };
  let processes = new Map(), scannedAt = -Infinity, seen = [], outside = [];
  let timer = null, stopped = false, busy = null, told = '', favoured = false, listed = [], resting = false, started = false, spared = null;
  let frozeAt = -Infinity, thawedAt = -Infinity, thawWait = THAW_MS, nobodyLeft = null, closedAt = -Infinity;
  const cgroups = new Map();
  const frozen = new Map((store.get('guardFrozen') || []).map((f) => [f.session, f]));
  const settling = [];  // thawed sessions to look at once more
  const listeners = new Set(), owners = new Set(), queues = new Set(), spares = new Set(), incidentListeners = new Set();
  const persistFrozen = () => { store.set('guardFrozen', [...frozen.values()]); if (started) changed(); };

  const limits = () => Object.assign({}, machineDefaults, defaults.limits, settings().limits);
  // What is made up does not need to be waited for.
  const fake = !!env.GHOSTDEV_GUARD_FAKE;
  const levels = createLevels(Object.assign({ limits }, fake ? { rise: { warning: 1000, contain: 1000, emergency: 1000 }, fall: { warning: 2000, contain: 2000, emergency: 2000 } } : {}, options.levels));

  const heavy = createHeavyQueue({
    now, slots: () => settings().heavySlots,
    room(job) {
      if (!acting()) return { ok: true };
      // One at a time always gets its turn on a quiet machine, however small.
      if (!heavy.view().running.length && state.level === 'normal' && !outside.some((j) => GROWING.has(j.kind))) return { ok: true };
      return admission.decide({ kind: 'heavy', agent: job.agent }, { level: state.level, reading, limits: limits() });
    },
    alive: options.alive || ((pid, start) => { try { process.kill(pid, 0); } catch (e) { return e.code === 'EPERM'; } return !start || startOf(pid) === start; }),
    startOf: (pid) => startOf(pid),
    saved: store.get('guardHeavy') || [], save: (jobs) => store.set('guardHeavy', jobs), changed: () => announce()
  });
  function startOf(pid) {
    if (options.startOf) return options.startOf(pid);
    if (platform !== 'linux') return null;
    try { return parseStat(fs.readFileSync(`/proc/${pid}/stat`, 'utf8')).start; } catch (e) { return null; }
  }

  // ---- who is there --------------------------------------------------------------

  const ownerOf = (workspaceId) => { for (const fn of owners) { const found = workspaceId && fn(workspaceId); if (found) return found; } return null; };
  const nameOf = (s) => { const ws = s.workspaceId && workspaces.get(s.workspaceId); return ws ? ws.name : s.session; };

  // The sessions with what they use. Agents are those ghostdev started; everything else is a
  // terminal of the user, which is measured and never touched.
  async function look(at) {
    // A tmux that does not answer on a machine out of memory must not keep the guard from acting.
    try { listed = await terminal.list(); } catch (e) { logLimited('guard', e); }
    const raw = listed;
    if (platform === 'linux') processes = await table.scan();
    const children = childrenOf(processes);
    const trees = platform === 'linux' ? null : await terminal.panePids().catch(() => new Map());
    const managed = heavy.pids();
    const jobs = heavyJobs([...processes.values()]);
    const under = (pid, pids) => { for (let p = processes.get(pid), n = 0; p && n < 64; p = processes.get(p.ppid), n++) if (pids.has(p.pid)) return true; return false; };
    outside = jobs.filter((j) => !under(j.pid, managed));
    seen = raw.map((s) => {
      const record = launches.get(s.name);
      const panes = s.panes.map((p) => Number(p.pid)).filter(Boolean);
      const agent = record && record.agent !== 'shell' && record.argc > 0 && record.exitCode === null ? record.agent : null;
      const tree = trees ? (trees.get(s.name) || []).map((pid) => ({ pid, ppid: 0, comm: '', rss: 0, cpu: 0 })) : treeOf(processes, panes, children);
      const own = heavyJobs(tree);
      const pids = tree.map((p) => p.pid);
      if (agent && protection.mode() === 'scope' && !cgroups.has(s.name)) { const dir = protection.cgroupOf(s.name, pids.slice(0, 6)); if (dir) cgroups.set(s.name, dir); }
      return Object.assign({ session: s.name, workspaceId: record ? record.workspaceId : null, agent, shell: !agent, age: record ? at - record.created : 0, attached: s.attached, tree, panes, jobs: own }, trees ? { rss: null, cpu: null, processes: tree.length } : sumOf(tree));
    });
    outside = outside.map((j) => Object.assign(j, { session: (seen.find((s) => s.jobs.some((x) => x.pid === j.pid)) || {}).session || null }));
    const names = new Set(raw.map((s) => s.name));
    for (const name of cgroups.keys()) if (!names.has(name)) cgroups.delete(name);
    let lost = false;
    for (const [name, kept] of [...frozen]) {
      if (!names.has(name)) { letGo(kept); lost = true; } else if (!control.holds(kept)) lost = frozen.delete(name) || lost;
    }
    if (lost) persistFrozen();

    admission.learn(seen.filter((s) => s.agent && s.rss));
    for (const s of seen) control.shield(s, processes);
    // What this server starts by itself (checks, git, the agents' browsers) goes before it too.
    const mine = treeOf(processes, [process.pid], children).filter((p) => p.pid !== process.pid);
    control.shield({ agent: 'server', tree: mine, panes: [] }, processes);
    control.forget(processes);
    scannedAt = at;
  }

  // ---- acting --------------------------------------------------------------------

  // The least important first: members and helpers of crews and plain agents by what they weigh,
  // then leads (who wait for their members anyway), then what somebody is looking at. Never: a
  // terminal of the user, the assistant, a session somebody is typing in, or one that does
  // nothing (stopping it gives nothing back).
  async function victims() {
    const typed = terminal.typedAt ? await terminal.typedAt().catch(() => null) : null;
    const list = await sessions().list().catch(() => []);
    const states = new Map(list.map((s) => [s.name, s]));
    const memory = state.reasons.some((r) => r.level === 'emergency' && r.code !== 'load');
    return seen.filter((s) => {
      if (!s.agent || !s.workspaceId || frozen.has(s.session)) return false;
      const ws = workspaces.get(s.workspaceId);
      if (!ws || ws.role) return false;
      const owner = ownerOf(s.workspaceId);
      if (owner && owner.leaving) return false; // its session is being closed: that gives more back
      const at = typed && typed.get(s.session);
      if (typed ? at && now() - at * 1000 < TYPED_MS : watched(s.session)) return false;
      const shown = states.get(s.session);
      return !(shown && ['input', 'done', 'shell'].includes(shown.state) && (s.cpu || 0) < IDLE_CPU && !s.jobs.length);
    }).map((s) => {
      const owner = ownerOf(s.workspaceId);
      return { s, tier: watched(s.session) ? 2 : owner && owner.lead ? 1 : 0, weight: memory ? s.rss || 0 : s.cpu || 0 };
    }).sort((a, b) => a.tier - b.tier || b.weight - a.weight).map((v) => v.s);
  }

  const act = (type, s, extra = {}) => incidents.act(Object.assign({ type, session: s ? s.session : null, workspaceId: s ? s.workspaceId : null, name: s ? nameOf(s) : null }, extra));

  async function freezeOne(s, by) {
    const made = await control.freeze(s, processes, async () => { processes = await table.scan(); return processes; });
    if (!made) return null;
    const kept = Object.assign(made, { by, workspaceId: s.workspaceId, order: frozen.size + 1, rss: s.rss });
    frozen.set(s.session, kept);
    persistFrozen();
    act('freeze', s, { by, rss: s.rss, cpu: s.cpu, whole: made.whole });
    return kept;
  }

  function thawOne(kept, by) {
    control.thaw(kept);
    frozen.delete(kept.session);
    persistFrozen();
    settling.push({ kept, at: now() + SETTLE_MS });
    act('thaw', { session: kept.session, workspaceId: kept.workspaceId }, { by });
  }

  // The terminal of a frozen session is gone. Its processes were sent the hangup while they were
  // stopped, and act on it the moment they are continued, before anything else of theirs runs:
  // that ends them and frees their memory, where being left stopped would keep it.
  function letGo(kept) {
    control.thaw(Object.assign({}, kept, { whole: false, leaders: [] })); // no wrapper is left to wake the agent
    frozen.delete(kept.session);
    settling.push({ kept, at: now() + SETTLE_MS });
  }

  // The last step: what can be started again, or what the user said may go. One at a time.
  async function closeOne() {
    const wanted = settings().expendable;
    for (const fn of spares) {
      const what = await fn();
      if (what) { act('close', null, { why: 'spare', name: what }); return true; }
    }
    // Idle agents whose conversation goes on when they are woken up (lib/hibernate.js).
    for (const s of seen.filter((x) => x.agent && !frozen.has(x.session)).sort((a, b) => (b.rss || 0) - (a.rss || 0))) {
      if (await sleep(s.session, LAST_MS)) { act('sleep', s, { rss: s.rss }); return true; }
    }
    const s = seen.filter((x) => x.agent && wanted.includes(x.session)).sort((a, b) => (b.rss || 0) - (a.rss || 0))[0];
    if (!s) return false;
    act('close', s, { why: 'expendable', rss: s.rss });
    notices.add({ level: 'error', workspaceId: s.workspaceId, title: nameOf(s), body: 'Closed to save the machine: freezing agents was not enough, and you had marked this session as expendable',
      code: 'machine.closed', params: { name: nameOf(s), session: s.session } });
    await end(s.session);
    return true;
  }
  async function end(session) {
    const kept = frozen.get(session);
    if (kept) thawOne(kept, 'close'); // a stopped process does not hear that its terminal is gone
    await sessions().kill(session);
  }

  async function emergency(at) {
    if (at - frozeAt < STEP_MS) return;
    // Frozen a moment ago and it is no better: what was thawed last keeps bringing it back.
    if (thawedAt > frozeAt && at - thawedAt < THAW_MS * 2) thawWait = Math.min(THAW_MAX_MS, thawWait * 2);
    if (platform === 'linux') {
      for (const s of await victims()) {
        const made = await freezeOne(s, 'guard');
        if (made) { frozeAt = now(); nobodyLeft = null; scannedAt = -Infinity; return; }
      }
    }
    if (nobodyLeft === null) nobodyLeft = at;
    if (at - nobodyLeft >= LAST_MS && at - closedAt >= CLOSE_MS) {
      closedAt = at;
      if (await closeOne()) scannedAt = -Infinity;
    }
  }

  // Out of the emergency: the most important first, one at a time, while there is room.
  function recover(at) {
    nobodyLeft = null;
    const waiting = [...frozen.values()].filter((f) => f.by === 'guard');
    if (!waiting.length) { if (state.level === 'normal') thawWait = THAW_MS; return; }
    if (state.raw === 'emergency' || at - thawedAt < thawWait || at - frozeAt < thawWait) return;
    thawedAt = at;
    thawOne(waiting.sort((a, b) => b.at - a.at)[0], 'guard');
  }

  // ---- telling ---------------------------------------------------------------------

  const summary = () => ({
    mode: mode(), level: state.level, reasons: state.reasons, since: state.since,
    frozen: frozen.size, heavy: { running: heavy.view().running.length, waiting: heavy.view().waiting.length },
    paused: paused(), incident: incidents.current() ? incidents.current().id : null
  });
  function announce() {
    const next = JSON.stringify(summary(), (key, value) => (key === 'params' ? undefined : value));
    if (next === told) return;
    told = next;
    events.emit('machine', summary());
    for (const fn of listeners) { try { fn(summary()); } catch (e) { logLimited('guard', e); } }
  }

  // One notice when it gets serious, one if it gets worse, one when it is over.
  let noticed = null;
  function notice(from) {
    const { level, reasons } = state;
    const params = { reasons: reasons.slice(0, 3).map(({ code, params: p }) => ({ code, params: p })), frozen: frozen.size };
    const up = rank(level) > rank(from);
    const phase = up && level !== 'warning' ? level : !up && noticed && rank(level) < rank('contain') ? 'recovered' : null;
    if (phase === 'recovered') {
      noticed = null;
      notices.add({ level: 'info', title: 'The machine has recovered', body: 'Agents start again; what was frozen goes on one by one', code: 'machine.recovered', params });
    } else if (phase && (!noticed || rank(phase) > rank(noticed))) {
      noticed = phase;
      const why = sayReasons(reasons);
      if (phase === 'contain') notices.add({ level: 'attention', title: 'The machine is under pressure', body: `${why}. ${acting() ? 'Nothing new is started until it is better' : 'The guard only watches'}`, code: 'machine.contain', params });
      else notices.add({ level: 'error', title: 'The machine is about to run out of resources', body: `${why}. ${acting() ? 'Missions are paused and agents are frozen, one by one, until it is better' : 'The guard only watches'}`, code: 'machine.emergency', params });
    } else if (!phase) return;
    for (const fn of incidentListeners) { try { fn({ phase, state, incident: incidents.current(), acting: acting() }); } catch (e) { logLimited('guard', e); } }
  }

  // ---- the loop ----------------------------------------------------------------------

  async function step() {
    if (mode() === 'off') {
      for (const f of [...frozen.values()]) thawOne(f, 'off');
      if (state.level !== 'normal') { state = { level: 'normal', reasons: [], since: now(), raw: 'normal' }; announce(); }
      if (!resting) { resting = true; incidents.rest(); }
      // Even then: what the unit spares the server from (a negative score) is not the terminals'.
      if (spared === null) spared = platform === 'linux' && parseInt(await source.read('/proc/self/oom_score_adj'), 10) < 0;
      if (spared && now() - scannedAt >= SCAN_MS) await look(now());
      return;
    }
    resting = false;
    reading = await sample();
    const at = reading.at;
    if (!machineDefaults) machineDefaults = defaultLimits(reading);
    const next = levels.observe(reading);
    const from = state.level;
    state = next;
    const tight = rank(next.level) > 0 || next.raw !== 'normal';
    let fresh = false;
    if (tight || at - scannedAt >= SCAN_MS) { await look(at); fresh = true; }
    incidents.observe(reading, next, fresh ? heaviest() : null);
    // After the reading, so that the incident exists; before acting, so that the notice comes first.
    if (next.changed) { act('level', null, { from, to: next.level, reasons: next.reasons.slice(0, 3) }); notice(from); }

    if (acting()) {
      const serious = rank(next.level) >= rank('contain');
      if (serious || favoured) {
        for (const s of seen) if (s.agent && !frozen.has(s.session)) control.favourUser(s, serious);
        if (serious !== favoured) act(serious ? 'favour' : 'unfavour', null);
        favoured = serious;
      }
      if (next.level === 'emergency' && next.raw === 'emergency') await emergency(at);
      else if (next.level !== 'emergency') recover(at);
    } else for (const f of [...frozen.values()]) if (f.by === 'guard') thawOne(f, 'watch');
    for (const f of frozen.values()) if (at - (f.renewedAt || f.at) >= 60000 || f.renewedAt === undefined) { f.renewedAt = at; control.renew(f); }
    for (let i = settling.length - 1; i >= 0; i--) if (settling[i].at <= at) { const { kept } = settling.splice(i, 1)[0]; if (!frozen.has(kept.session)) control.settle(kept); }
    heavy.pump();
    announce();
  }

  function tick() {
    if (busy) return busy;
    busy = step().catch((e) => logLimited('guard', e)).finally(() => { busy = null; });
    return busy;
  }
  function interval() {
    if (fake) return 1000;
    const near = reading && machineDefaults && reading.memAvailable < limits().memWarning * 1.5 * MB;
    return Math.min(EVERY[state.level], state.raw !== 'normal' || near || settling.length ? EVERY.warning : Infinity);
  }
  function arm(ms) {
    clearTimeout(timer);
    if (stopped || options.timers === false) return;
    timer = setTimeout(() => tick().then(() => arm(interval())), ms);
    timer.unref();
  }

  const heaviest = () => seen.filter((s) => s.rss || s.cpu).sort((a, b) => (b.rss || 0) - (a.rss || 0)).map((s) => {
    const owner = ownerOf(s.workspaceId);
    return { session: s.session, workspaceId: s.workspaceId, name: nameOf(s), agent: s.agent, crew: owner ? owner.crew : null, member: owner ? owner.name : null, rss: s.rss, cpu: s.cpu, jobs: s.jobs.map((j) => ({ kind: j.kind, command: j.command })).slice(0, 4) };
  });

  // ---- letting in ----------------------------------------------------------------------

  function admit(ask = {}) {
    const here = context.getStore() || {};
    const full = Object.assign({}, ask, { kind: here.kind || ask.kind || 'agent', force: ask.force === true || here.force === true });
    for (const fn of holds) { const held = fn(full); if (held) return Object.assign({ ok: false, bytes: 0, force: false }, held); }
    if (!machineDefaults) return { ok: true, bytes: 0 };
    return admission.decide(full, { level: state.level, reading, limits: limits(), enforce: acting(), heavy: outside.filter((j) => GROWING.has(j.kind)).length });
  }
  // The same, as the refusal a route answers with; what is let in is counted from here on.
  function require_(ask) {
    const answer = admit(ask);
    if (!answer.ok) throw new HttpError(409, answer.message, { code: answer.code, params: Object.assign({ reasons: state.reasons.slice(0, 3) }, answer.params), machine: { level: state.level, force: answer.force } });
    if (answer.forced && rank(state.level) >= rank('contain')) act('forced', null, { kind: ask.kind || 'agent' });
    admission.hold(answer.bytes);
    return answer;
  }

  // Missions take no work and type no messages while the machine is in an emergency, or while
  // somebody they may be waiting for is frozen by it.
  const paused = () => acting() && (state.level === 'emergency' || [...frozen.values()].some((f) => f.by === 'guard'));

  function find(session) {
    const s = seen.find((x) => x.session === session);
    if (!s) throw new HttpError(404, 'no such session', { code: 'session.notFound', params: {} });
    return s;
  }

  function view() {
    const shown = settings();
    return {
      ...summary(),
      says: sayReasons(state.reasons), acting: acting(), locked: defaults.mode === 'off',
      reading, limits: machineDefaults ? limits() : null, defaults: machineDefaults ? Object.assign({}, machineDefaults, defaults.limits) : null,
      sessions: seen.map((s) => {
        const owner = ownerOf(s.workspaceId);
        const kept = frozen.get(s.session);
        return {
          session: s.session, workspaceId: s.workspaceId, name: nameOf(s), agent: s.agent, rss: s.rss, cpu: s.cpu, processes: s.processes,
          jobs: s.jobs.map(({ kind, command, rss, cpu }) => ({ kind, command, rss, cpu: Math.round(cpu) })),
          crew: owner ? owner.crew : null, crewId: owner ? owner.crewId : null, member: owner ? owner.name : null, lead: !!(owner && owner.lead), mission: owner ? owner.mission : null, crewPaused: !!(owner && owner.paused),
          frozen: kept ? { by: kept.by, at: kept.at, whole: kept.whole } : null, expendable: shown.expendable.includes(s.session), freezable: platform === 'linux' && !!s.agent
        };
      }).sort((a, b) => (b.rss || 0) - (a.rss || 0)),
      outside: outside.filter((j) => !j.session).map(({ kind, command, rss, cpu }) => ({ kind, command, rss, cpu: Math.round(cpu) })),
      jobs: heavy.view(), waiting: [...queues].flatMap((fn) => fn()), protection: protection.view(), costs: admission.costs(),
      settings: { mode: shown.mode, heavySlots: shown.heavySlots, limits: shown.limits },
      current: incidents.current(), at: now()
    };
  }

  // ---- what the rest of the server uses ------------------------------------------------------

  const guard = {
    // Before anything is served: what the last run left, and what this system offers.
    async start() {
      started = true;
      if (mode() === 'off') { await tick(); if (spared) arm(SCAN_MS); return; }
      const crashed = incidents.recover();
      if (crashed) {
        const p = crashed.timeline[crashed.timeline.length - 1] || {};
        const gb = (n) => (n === null || n === undefined ? null : Math.round(n / 1073741824 * 10) / 10);
        const params = { incident: crashed.id, what: crashed.unclean, at: crashed.lastSeenAt, available: gb(p.mem), load: p.load === undefined ? null : p.load, cpu: p.cpu === undefined ? null : p.cpu };
        notices.add({ level: 'attention', title: crashed.unclean === 'machine' ? 'The machine went down without a clean stop' : 'ghostdev did not stop cleanly',
          body: `Last seen ${new Date(crashed.lastSeenAt).toISOString().slice(0, 16).replace('T', ' ')}Z: ${params.available} GB of memory available, load ${params.load}. The readings before it are in the Machine panel`, code: 'machine.unclean', params });
      }
      await protection.detect();
      await tick();
      arm(1500); // the second reading knows how busy the processor is
    },
    async stop() {
      stopped = true;
      clearTimeout(timer);
      heavy.stop();
      await busy;
      if (started && mode() !== 'off') await incidents.close();
    },
    tick,
    admit, require: require_,
    // run fn with every start inside it, also what it leaves running, as `kind` or against advice.
    as: (what, fn) => context.run(Object.assign({}, context.getStore(), what), fn),
    // For run-agent.sh: what an agent is started with. null: as it always was.
    launchOptions(session, agent) {
      if (mode() === 'off' || agent === 'shell' || platform === 'win32') return null;
      const sizes = reading && machineDefaults ? scopeLimits({ memTotal: reading.memTotal, limits: limits() }) : null;
      return { nice: AGENT_NICE, oom: platform === 'linux' ? AGENT_OOM : null, prefix: sizes ? protection.prefix(session, sizes) : null };
    },
    // For whoever looks at the machine: nothing older than a few seconds.
    refresh() { if (mode() === 'off' || now() - scannedAt < FRESH_MS) return Promise.resolve(); scannedAt = -Infinity; return tick(); },
    level: () => state.level,
    paused,
    // A session was closed (lib/sessions.js): nothing of it is counted, listed or held any more.
    closed(session) {
      const kept = frozen.get(session);
      if (kept) { letGo(kept); persistFrozen(); }
      seen = seen.filter((s) => s.session !== session);
      if (kept) announce();
    },
    frozen: (session) => { const f = frozen.get(session); return f ? { by: f.by, at: f.at } : null; },
    summary, view,
    incidents: () => incidents.list(),
    onChange: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    onIncident: (fn) => { incidentListeners.add(fn); return () => incidentListeners.delete(fn); },
    // owner(workspaceId) -> { crew, crewId, mission, name, lead, paused } | null; queue() -> [{ kind, title, name, ... }]
    // holds(ask) -> { code, message, params } or null: a reason that is not about resources (an
    // agent that is being updated, lib/software). whenFree(agent, ms): waits for that to be over.
    holds: (fn) => { holds.add(fn); },
    whenFree: (agent, ms) => (guard.waiter ? guard.waiter(agent, ms) : Promise.resolve()),
    provide({ owner, queue, spare }) { if (owner) owners.add(owner); if (queue) queues.add(queue); if (spare) spares.add(spare); },
    heavy,

    async freeze(session) {
      if (mode() === 'off') throw new HttpError(409, 'the machine guard is off', { code: 'machine.off', params: {} });
      if (platform !== 'linux') throw new HttpError(501, 'sessions can be frozen on Linux only', { code: 'machine.noFreeze', params: {} });
      await busy;
      await look(now());
      const s = find(session);
      if (frozen.has(session)) return view();
      const made = s.agent ? await freezeOne(s, 'user') : null;
      if (!made) throw new HttpError(409, s.agent ? 'there is nothing to freeze in this session' : 'only sessions of agents are frozen', { code: 'machine.notFreezable', params: {} });
      announce();
      return view();
    },
    thaw(session) {
      const kept = frozen.get(session);
      if (!kept) throw new HttpError(409, 'this session is not frozen', { code: 'machine.notFrozen', params: {} });
      thawOne(kept, 'user');
      thawedAt = now();
      arm(SETTLE_MS);
      announce();
      return view();
    },
    async close(session) {
      const s = find(session);
      act('close', s, { why: 'user', rss: s.rss });
      await end(session);
      seen = seen.filter((x) => x.session !== session);
      announce();
      return view();
    },
    // { mode, heavySlots, limits: { memWarning: MB | null, ... } }, { session, expendable }
    configure(body) {
      const next = settings();
      const bad = (message, field) => new HttpError(400, message, { code: 'machine.badSetting', params: { field } });
      if (body.mode !== undefined) {
        if (!['on', 'watch', 'off'].includes(body.mode)) throw bad('mode must be on, watch or off', 'mode');
        if (defaults.mode === 'off') throw new HttpError(409, 'GHOSTDEV_GUARD=off turns the guard off for good', { code: 'machine.locked', params: {} });
        next.mode = body.mode;
      }
      if (body.heavySlots !== undefined) {
        if (!Number.isInteger(body.heavySlots) || body.heavySlots < 1 || body.heavySlots > 16) throw bad('heavySlots must be from 1 to 16', 'heavySlots');
        next.heavySlots = body.heavySlots;
      }
      if (body.limits !== undefined) {
        if (!body.limits || typeof body.limits !== 'object') throw bad('limits must be an object', 'limits');
        next.limits = Object.assign({}, next.limits);
        for (const [key, value] of Object.entries(body.limits)) {
          if (!LIMIT_KEYS.includes(key)) throw bad(`there is no limit "${String(key).slice(0, 40)}"`, 'limits');
          if (value === null) delete next.limits[key]; else next.limits[key] = value;
        }
        const problem = machineDefaults && limitProblems(Object.assign({}, machineDefaults, defaults.limits, next.limits))[0];
        if (problem) throw bad(problem[1], problem[0]);
      }
      if (body.session !== undefined) {
        next.expendable = next.expendable.filter((name) => name !== body.session && launches.get(name));
        if (body.expendable === true) next.expendable.push(find(body.session).session);
      }
      store.set('guard', next);
      if (!stopped) tick().then(() => arm(interval()));
      announce();
      return view();
    }
  };
  return guard;
}

// For what is built without a guard (tests of single modules): lets everything in.
const OPEN = Object.freeze({
  admit: () => ({ ok: true, bytes: 0 }), require: () => ({ ok: true, bytes: 0 }), as: (what, fn) => fn(), level: () => 'normal', paused: () => false,
  frozen: () => null, provide() {}, holds() {}, whenFree: async () => {}, onChange: () => () => {}, onIncident: () => () => {}, launchOptions: () => null
});

module.exports = { createGuard, OPEN };
