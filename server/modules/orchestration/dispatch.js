'use strict';
// Starting and directing a mission's agents: delegate, spawn, report, say, the user's answer to
// a delegation that needs it, and the queue of delegations that wait for something.
// Limits are checked and the record made in one synchronous step, so that parallel calls
// cannot pass them together.
const { newId, oneLine, clip } = require('./common');
const { createGit } = require('../../lib/git');
const briefings = require('./briefings');
const { isMachine } = require('./pressure');

const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX = 10;                  // delegations and spawns one agent may make per window
const REPEAT_MS = 10 * 60 * 1000;     // the same brief to the same member
const MAX_PER_MISSION = 100;
const MAX_BRIEF = 6000;
const HELPER_INSTRUCTIONS = 'Do the one self-contained task you are given, check your work and report.';
const GIT = ['-c', 'core.fsmonitor=false', '--no-optional-locks'];

const briefKey = (text) => oneLine(text).toLowerCase();

// ctx: { app, board, messages, crews, roles, valid, missions }
function createDispatch(ctx) {
  const { app, board, messages, crews, roles, valid, missions } = ctx;
  const { refuse, isOpen, entryOf, ref, refTarget, log, taskOf, openTasks, send, unfinished, cancel, parts } = missions;
  const git = createGit(app.cfg);
  const rates = new Map(); // caller workspace -> times
  let pumping = null, again = false, soon = null, stopped = false;

  const liveAgents = async () => new Set((await app.sessions.running()).map((r) => r.workspaceId));

  // ---- the member's checkout -------------------------------------------------

  async function inWorkspace(id, args) {
    try { return await git.query(app.workspaces.path(id), GIT.concat(args)); } catch (e) { return null; }
  }
  // Files changed or new and not committed; null when git cannot say.
  async function uncommitted(id) {
    const out = await inWorkspace(id, ['status', '--porcelain', '--untracked-files=normal']);
    return out === null ? null : out.split('\n').filter(Boolean).length;
  }
  const currentBranch = async (id) => inWorkspace(id, ['symbolic-ref', '-q', '--short', 'HEAD']);
  async function branchInfo(id) {
    const ws = app.workspaces.get(id);
    const info = { branch: null, base: null, files: null, insertions: null, deletions: null, uncommitted: null };
    if (!ws) return info;
    info.base = ws.base;
    info.branch = await currentBranch(id) || ws.branch;
    const out = ws.base ? await inWorkspace(id, ['diff', '--shortstat', '--no-ext-diff', '--no-textconv', `${ws.base}...HEAD`, '--']) : null;
    if (out !== null) {
      const number = (re) => Number((re.exec(out) || [0, 0])[1]);
      Object.assign(info, {
        files: number(/(\d+) files? changed/), insertions: number(/(\d+) insertions?/), deletions: number(/(\d+) deletions?/)
      });
    }
    info.uncommitted = await uncommitted(id);
    return info;
  }

  // ---- who is who ------------------------------------------------------------

  // The mission the agent in `ws` is part of: an open one first, then a stopped one.
  function locate(ws) {
    const rank = (m) => (isOpen(m) ? 0 : m.status === 'stopped' ? 1 : 2);
    const m = missions.all().filter((x) => entryOf(x, ws)).sort((a, b) => rank(a) - rank(b) || b.createdAt - a.createdAt)[0];
    if (!m) throw refuse(409, 'crew.noMission', 'you are not part of a crew mission (for your own tasks: ghostdev task, ghostdev msg)', { noMission: true });
    return { m, entry: entryOf(m, ws), crew: crews.peek(m.crew) };
  }
  function requireOpen({ m, crew }) {
    if (m.status === 'stopped') {
      throw refuse(409, 'mission.stopped', 'the user stopped this mission: do not delegate or spawn; send a short summary with ghostdev report "<summary>"', { stopped: true });
    }
    if (!isOpen(m)) throw refuse(409, 'mission.closed', `the mission is ${m.status}: there is nothing left to delegate`, { closed: true }, { status: m.status });
    if (!crew) throw refuse(409, 'crew.gone', 'the crew was deleted: finish your task and report', { gone: true });
  }
  const specOf = (crew, entry) => (entry.adhoc || (crew && crew.members.find((x) => x.id === entry.member)) || null);
  const canSpawn = (crew, entry) => !entry.adhoc && !!(specOf(crew, entry) || {}).canSpawn;

  // Everyone waiting, directly or not, for work of the agent in `ws`.
  function ancestors(m, ws) {
    const seen = new Set();
    const queue = [ws];
    while (queue.length) {
      const cur = queue.pop();
      const entry = entryOf(m, cur);
      const above = entry && entry.parent ? [entry.parent] : [];
      for (const d of m.delegations) if (d.ws === cur && (d.state === 'open' || d.state === 'starting')) above.push(d.from);
      for (const up of above) if (!seen.has(up)) { seen.add(up); queue.push(up); }
    }
    return seen;
  }

  // The entry a delegation is for, if that agent was ever started.
  const targetEntry = (m, d) => (d.member ? m.agents.find((a) => a.member === d.member) : d.helper ? entryOf(m, d.helper) : null) || null;
  // Whether it can simply be given more work (perhaps after being started again).
  function usable(entry) {
    const ws = entry && app.workspaces.get(entry.ws);
    return !!ws && ws.status !== 'archived' && ws.status !== 'error';
  }
  function needsAgent(entry, live) {
    if (!usable(entry)) return true;
    return app.workspaces.get(entry.ws).status === 'ready' && !live.has(entry.ws);
  }

  // A member (by name, then role id or title) or a running helper (by name) that `entry` may hand work to.
  function resolve(m, crew, entry, to) {
    const key = oneLine(to).toLowerCase();
    const asTarget = (x) => ({ member: x.id, name: x.name, role: x.role, entry: m.agents.find((a) => a.member === x.id) || null });
    let matches = crew.members.filter((x) => x.name.toLowerCase() === key).map(asTarget);
    if (!matches.length) {
      matches = m.agents.filter((a) => a.adhoc && a.name.toLowerCase() === key && usable(a))
        .map((a) => ({ member: null, helper: a.ws, name: a.name, role: a.role, entry: a }));
    }
    if (!matches.length) {
      matches = crew.members.filter((x) => x.role.toLowerCase() === key || roles.title(x.role).toLowerCase() === key).map(asTarget);
    }
    if (!matches.length) {
      const names = crew.members.filter((x) => x.id !== entry.member).map((x) => `${x.name} (${roles.title(x.role)})`);
      throw refuse(404, 'crew.noMember', `nobody in the crew is called or has the role "${clip(to, 40)}". The crew: ${names.join(', ') || 'only you'}`, {}, { to: clip(to, 40) });
    }
    const above = ancestors(m, entry.ws);
    const me = (x) => (!!x.entry && x.entry.ws === entry.ws) || (!!x.member && x.member === entry.member);
    const waiting = (x) => !!x.entry && above.has(x.entry.ws);
    const allowed = matches.filter((x) => !me(x) && !waiting(x));
    if (!allowed.length) {
      if (matches.every(me)) throw refuse(409, 'crew.self', 'you cannot delegate to yourself: do it, or give it to somebody else', { loop: true });
      throw refuse(409, 'crew.loop', `"${matches[0].name}" is waiting for your work: you cannot delegate back to them. Do it yourself, or ask with ghostdev msg send`,
        { loop: true }, { name: matches[0].name });
    }
    // Somebody free and running, then somebody not started, then whoever has least to do.
    const load = (x) => (usable(x.entry) ? openTasks(m, x.entry.ws).length : -1);
    const rank = (x) => (load(x) === 0 ? 0 : load(x) < 0 ? 1 : 1 + load(x));
    return allowed.sort((a, b) => rank(a) - rank(b))[0];
  }

  // ---- starting agents -------------------------------------------------------

  // The finished tasks a delegation builds on, with the branch each one is in.
  function builtOn(m, d) {
    const task = taskOf(d.task);
    return (task ? task.dependsOn : []).map((id) => {
      const dep = taskOf(id);
      const by = dep && dep.assignee ? app.workspaces.get(dep.assignee) : null;
      return dep && { task: id, title: dep.title, by: by ? ref(m, by.id).name : 'somebody', branch: by ? by.branch : null };
    }).filter(Boolean);
  }

  function memberBriefing(m, crew, d, spec, resumed) {
    const sender = entryOf(m, d.from);
    return briefings.member({
      crew: crew.name, project: missions.project(m), base: d.base, resumed, helper: !!d.adhoc, brief: d.brief,
      self: d.adhoc ? { name: d.name, role: 'helper', instructions: spec.instructions } : Object.assign(missions.described(spec), { name: d.name }),
      mission: { id: m.id, title: m.title }, task: { id: d.task, title: d.title },
      from: sender ? { name: sender.name, role: roles.title(sender.role) } : { name: 'lead', role: 'lead' }, builtOn: builtOn(m, d),
      canDelegate: !d.adhoc && d.depth < crew.limits.maxDepth,
      canSpawn: !d.adhoc && !!spec.canSpawn && d.depth < crew.limits.maxDepth,
      done: resumed && entryOf(m, d.ws) ? parts.release.doneBy(m, entryOf(m, d.ws)) : []
    });
  }

  const agentOf = (crew, to, adhoc) => (adhoc || (to && crew.members.find((x) => x.id === to.member)) || {}).agent || null;
  const options = (spec) => ({ agent: spec.agent, model: spec.model, permission: spec.permission });
  const gone = (code, message) => refuse(409, code, message);

  // d.state is 'starting': the caller reserved the slot.
  async function start(m, d, live) {
    try {
      const crew = crews.peek(m.crew);
      if (!crew) throw gone('crew.gone', 'the crew was deleted');
      const spec = d.adhoc || crew.members.find((x) => x.id === d.member);
      if (!spec) throw gone('crew.memberGone', 'that member is no longer in the crew');
      let entry = targetEntry(m, d);
      if (usable(entry)) {
        const ws = app.workspaces.get(entry.ws);
        const asleep = ws.status === 'ready' && await parts.release.asleep(entry);
        const restarted = ws.status === 'ready' && (asleep || !(live.has(entry.ws) || (await liveAgents()).has(entry.ws)));
        const lines = () => [...new Set(builtOn(m, d).map((b) => b.branch).filter((b) => b && b !== ws.branch))];
        if (asleep) {
          d.base = ws.base;
          d.ws = entry.ws;
          const task = taskOf(d.task) || { id: d.task, title: d.title };
          await parts.release.wake(m, entry, {
            options: options(spec), by: d.from, task: d.task,
            line: briefings.messages.wake(task, ref(m, d.from).name, lines()), briefing: () => memberBriefing(m, crew, d, spec, true)
          });
          Object.assign(d, { state: 'open', updatedAt: Date.now() });
          board.assign(d.task, entry.ws, 'doing', d.from);
          log(m, 'started', { member: ref(m, entry.ws), ws: entry.ws, depth: entry.depth, restarted: true, task: d.task });
        } else if (restarted) {
          d.base = ws.base;
          d.ws = entry.ws;
          // Keep state as 'starting' until the session exists, so presence cannot mark it exited mid-start.
          await app.workspaces.terminal(entry.ws, Object.assign(options(spec), { prompt: memberBriefing(m, crew, d, spec, true) }));
          Object.assign(d, { state: 'open', updatedAt: Date.now() });
          board.assign(d.task, entry.ws, 'doing', d.from);
          log(m, 'started', { member: ref(m, entry.ws), ws: entry.ws, depth: entry.depth, restarted: true, task: d.task });
        } else {
          Object.assign(d, { ws: entry.ws, state: 'open', updatedAt: Date.now() });
          board.assign(d.task, entry.ws, 'todo', d.from);
          const from = ref(m, d.from).name;
          send(m, d.from, entry.ws, briefings.messages.task(taskOf(d.task), from, lines()), 'crew.task', { task: d.task, title: d.title, from });
        }
      } else {
        const sender = app.workspaces.get(d.from);
        d.base = (!d.fromBase && sender && await currentBranch(d.from)) || m.base;
        const ws = await app.workspaces.create(Object.assign({
          projectId: m.project, kind: 'worktree', name: clip(`${d.name} · ${d.title}`, 100), base: d.base || undefined,
          parentId: sender ? sender.id : undefined, prompt: memberBriefing(m, crew, d, spec, false)
        }, options(spec)), { origin: missions.originOf(m, d) });
        d.base = ws.base;
        entry = { member: d.member, ws: ws.id, name: d.name, role: d.role, adhoc: d.adhoc, depth: d.depth, parent: d.from, summary: '' };
        if (d.member) m.agents = m.agents.filter((a) => a.member !== d.member);
        m.agents.push(entry);
        Object.assign(d, { ws: ws.id, state: 'open' });
        log(m, 'started', { member: ref(m, ws.id), ws: ws.id, depth: d.depth, restarted: false, task: d.task });
        board.assign(d.task, ws.id, 'doing', d.from);
        // The mission was stopped while the workspace was being made.
        if (m.killed) missions.endAgents(m, [ws.id]).catch((e) => console.error(`[crews] ${e.message}`));
        else if (m.status === 'stopped') send(m, 'human', ws.id, briefings.messages.stop(m.title), 'crew.stop', { title: m.title });
      }
      d.updatedAt = Date.now();
      missions.touch(m);
    } catch (e) {
      // No room on the machine after all (lib/guard): it waits, nothing has failed.
      if (isMachine(e)) { missions.parts.pressure.refused(d, e); d.state = 'queued'; d.updatedAt = Date.now(); missions.touch(m); return; }
      d.state = 'failed';
      d.updatedAt = Date.now();
      const task = taskOf(d.task);
      if (task && task.status !== 'done') board.set(d.task, { status: 'blocked', assignee: null, result: `could not start ${d.name}: ${e.message}` }, 'human');
      log(m, 'start-failed', { task: d.task, member: refTarget(d), message: clip(e.message, 300) });
      missions.touch(m);
      throw e;
    }
  }

  // Bring a mission agent whose process ended back in its workspace (resume).
  async function restart(m, ws) {
    const crew = crews.peek(m.crew);
    const entry = entryOf(m, ws);
    const spec = entry && specOf(crew, entry);
    if (!spec) return;
    const open = m.delegations.filter((x) => x.ws === ws && x.state === 'open');
    const d = open[0];
    const prompt = ws === m.lead ? missions.leadBriefing(m, crew, spec, true) : d && memberBriefing(m, crew, d, spec, true);
    if (!prompt) return;
    if (await parts.release.asleep(entry)) {
      const line = briefings.messages.resume(m.title) + (d ? ` Yours: ${d.task} "${clip(d.title, 80)}".` : '');
      await parts.release.wake(m, entry, { options: options(spec), by: 'human', task: d ? d.task : null, line, briefing: () => prompt });
    } else await app.workspaces.terminal(ws, Object.assign(options(spec), { prompt }));
    const now = Date.now();
    if (ws === m.lead) m.leadSince = now;
    for (const item of open) item.updatedAt = now;
    log(m, 'started', { member: ref(m, ws), ws, depth: entry.depth, restarted: true, task: d ? d.task : m.rootTask });
  }

  // ---- delegate and spawn ----------------------------------------------------

  function rateLimit(ws) {
    const now = Date.now();
    const recent = (rates.get(ws) || []).filter((t) => now - t < RATE_WINDOW_MS);
    if (recent.length >= RATE_MAX) {
      const retryAfter = Math.ceil((recent[0] + RATE_WINDOW_MS - now) / 1000);
      throw refuse(429, 'crew.rate', `you delegated ${RATE_MAX} times in ten minutes: wait ${retryAfter} s, and meanwhile work on what you have`,
        { rate: true, retryAfter }, { retryAfter });
    }
    recent.push(now);
    rates.set(ws, recent);
  }

  // input: { to, brief, title?, depends?, fromBase?, agent?, model? } ('spawn' has no `to`).
  async function request(kind, workspaceId, input) {
    let spawnSpec = null;
    const first = locate(workspaceId);
    requireOpen(first);
    if (kind === 'spawn') {
      const own = specOf(first.crew, first.entry);
      if (!canSpawn(first.crew, first.entry)) {
        throw refuse(409, 'crew.cannotSpawn', 'you are not allowed to start helpers: do it yourself, or delegate to a crew member (ghostdev crew)', { canSpawn: false });
      }
      const agent = valid.text(input.agent, 'agent', { max: 40 }) || own.agent;
      const model = valid.text(input.model, 'model', { max: 101 }) || (agent === own.agent ? own.model : null);
      // Never more rights than whoever starts it.
      const helper = roles.get('helper');
      spawnSpec = {
        agent, model, permission: own.permission, canSpawn: false, instructions: helper ? helper.instructions : HELPER_INSTRUCTIONS
      };
      try { await app.agents.check(agent, { prompt: 'x', model, permission: own.permission }); } catch (e) {
        throw refuse(400, 'crew.agent', e.message, { field: 'agent' }, { agent, message: e.message });
      }
    }
    const [live, dirty] = await Promise.all([liveAgents(), uncommitted(workspaceId)]);

    // From here to the record: no waiting.
    const here = locate(workspaceId);
    requireOpen(here);
    const { m, entry, crew } = here;
    if (crew.paused) throw refuse(409, 'crew.paused', 'the user paused the crew: do what you can yourself and delegate later', { paused: true });
    const depth = entry.depth + 1;
    const maxDepth = crew.limits.maxDepth;
    if (depth > maxDepth) {
      throw refuse(409, 'crew.limit.depth', `limit reached: you are at delegation depth ${entry.depth} of ${maxDepth}. Do this yourself, or ask with ghostdev msg send`,
        { limit: 'depth' }, { max: maxDepth });
    }
    const brief = valid.text(input.brief, 'brief', { max: MAX_BRIEF, required: true });
    const title = input.title ? valid.title(input.title, 'title', 200) : clip(oneLine(brief), 80);
    const target = kind === 'delegate' ? resolve(m, crew, entry, valid.title(input.to, 'to', 80)) : null;
    const key = briefKey(brief);
    const now = Date.now();
    const same = m.delegations.find((d) => d.briefKey === key && now - d.createdAt < REPEAT_MS && d.state !== 'failed' &&
      (kind === 'spawn' ? d.kind === 'spawn' && d.from === entry.ws : d.kind === 'delegate' && d.member === target.member && d.name === target.name));
    if (same) {
      throw refuse(409, 'crew.duplicate', `you already sent this exact brief as task ${same.task}: wait for its report instead of sending it again`,
        { duplicate: true, task: same.task }, { task: same.task });
    }
    if (m.delegations.length >= MAX_PER_MISSION) {
      throw refuse(409, 'crew.limit.tasks', `limit reached: this mission already had ${MAX_PER_MISSION} delegations. Finish the work yourself and report`,
        { limit: 'tasks' }, { max: MAX_PER_MISSION });
    }

    const targetNow = target && target.entry;
    const startsAgent = kind === 'spawn' || needsAgent(targetNow, live);
    // One that was released was counted when it was started first; waking it takes a slot only.
    const counted = startsAgent && !(targetNow && targetNow.released && usable(targetNow));
    if (counted && m.spawns >= crew.limits.maxSpawnsPerMission) {
      throw refuse(409, 'crew.limit.spawns', 'limit reached: no more agents can be started in this mission. Give the work to a member who is already running (ghostdev crew), or do it yourself',
        { limit: 'spawns' }, { max: crew.limits.maxSpawnsPerMission });
    }
    const depends = valid.ids(input.depends, 'depends', 20);
    const waitsFor = depends.filter((id) => { const t = taskOf(id); return t && t.status !== 'done'; });
    const memberStarting = !!target && !!target.member && m.delegations.some((d) => d.member === target.member && d.state === 'starting');
    // A company that is paused or over its budget starts nothing new: the work waits.
    const held = missions.brake(m, spawnSpec || crew.members.find((x) => x.id === target.member) || null);
    let state = 'starting';
    if (crew.approveSpawns) state = 'pending';
    else if (memberStarting || waitsFor.length || held) state = 'queued';
    if (state === 'starting' && (startsAgent || !missions.isWorking(m, targetNow.ws))) missions.needSlot(crew, m.company);
    const id = newId();
    if (state === 'starting' && startsAgent && !missions.parts.pressure.fits({ id }, agentOf(crew, target, spawnSpec)).ok) state = 'queued';
    rateLimit(workspaceId);

    const name = target ? target.name : `${entry.name}-helper${m.delegations.filter((d) => d.kind === 'spawn').length + 1}`;
    const role = target ? target.role : 'helper';
    // Throws for an unknown dependency before anything is counted.
    const task = board.create(workspaceId, m.project, { title, body: brief, dependsOn: depends }, { mission: m.id });
    const d = {
      id, kind, from: workspaceId, member: target ? target.member : null, helper: target ? target.helper || null : null,
      name, role, adhoc: spawnSpec, depth, title, brief, briefKey: key, task: task.id, fromBase: input.fromBase === true,
      state, ws: null, base: null, reported: false, createdAt: now, updatedAt: now
    };
    m.delegations.push(d);
    if (counted) m.spawns++;
    const actor = { member: entry.member, name: entry.name, ws: entry.ws };
    if (m.status === 'planning') missions.setStatus(m, 'running', workspaceId);
    if (kind === 'spawn') log(m, 'spawned', { from: actor, child: refTarget(d), depth, task: task.id, brief: clip(brief, 1000) });
    else log(m, 'delegated', { from: actor, to: refTarget(d), task: task.id, title, brief: clip(brief, 1000), depth });

    if (state === 'pending') {
      log(m, 'approval', { state: 'requested', request: d.id, task: task.id, from: actor, to: refTarget(d) });
      app.notify({
        level: 'attention', workspaceId, title: `Approve delegation: ${clip(title, 90)}`, body: clip(`${entry.name} wants ${name} to: ${brief}`, 200),
        code: 'crew.approve', params: { mission: m.id, request: d.id, crew: m.crew, from: entry.name, to: name, title }
      });
    }
    missions.touch(m);
    if (state === 'starting') await start(m, d, live);
    const out = d.ws && app.workspaces.get(d.ws);
    return {
      task: { id: task.id, title }, to: { member: d.member, name, role }, state: d.state, ws: d.ws,
      branch: out ? out.branch : null, waitsFor, held: held && d.state === 'queued' ? held.message : null, uncommitted: dirty,
      machine: d.state === 'queued' ? missions.parts.pressure.why(d) : null
    };
  }

  // Delegations that wait for a dependency, a free slot or a member being started.
  async function drain() {
    for (const m of missions.all().filter(isOpen).sort((a, b) => a.createdAt - b.createdAt)) {
      for (const d of m.delegations.filter((x) => x.state === 'queued')) {
        if (stopped) return;
        const live = await liveAgents();
        if (stopped) return;
        // Looked at only now: all of this may have changed while waiting.
        const crew = crews.peek(m.crew);
        if (!crew || crew.paused || !isOpen(m)) break;
        const task = taskOf(d.task);
        if (d.state !== 'queued' || !task || task.blockedBy.length) continue;
        if (d.member && m.delegations.some((x) => x.member === d.member && x.state === 'starting')) continue;
        if (missions.brake(m, d.adhoc || crew.members.find((x) => x.id === d.member) || null)) continue;
        const entry = targetEntry(m, d);
        const working = !needsAgent(entry, live) && missions.isWorking(m, entry.ws);
        if (!working && !missions.hasSlot(crew, m.company)) continue;
        if (needsAgent(entry, live) && !missions.parts.pressure.fits(d, agentOf(crew, d, d.adhoc)).ok) continue;
        d.state = 'starting';
        await app.machine.as({ force: !!d.anyway }, () => start(m, d, live)).catch((e) => {
          send(m, 'human', receiver(m, d), briefings.messages.lost(d.name, taskOf(d.task) || { id: d.task, title: d.title }, e.message),
            'crew.memberLost', { task: d.task, title: d.title, member: d.member, name: d.name, reason: clip(e.message, 200) });
        });
      }
    }
  }

  function pump() {
    if (stopped) return Promise.resolve();
    if (pumping) { again = true; return pumping; }
    pumping = drain().catch((e) => console.error(`[crews] queue: ${e.message}`)).finally(() => {
      pumping = null;
      if (again) { again = false; kick(); }
    });
    return pumping;
  }
  function kick() {
    if (stopped || soon) return;
    soon = setTimeout(() => { soon = null; pump(); }, 20).unref();
  }

  // ---- the user's answer -----------------------------------------------------

  function pending({ mission, id }) {
    const m = missions.find(mission);
    const d = m.delegations.find((x) => x.id === id);
    if (!d || d.state !== 'pending') throw refuse(409, 'crew.notPending', 'there is no such request waiting', { pending: false });
    return { m, d };
  }

  function approve(body) {
    const { m, d } = pending(body);
    const crew = crews.peek(m.crew);
    if (!isOpen(m) || !crew) throw refuse(409, 'mission.notRunning', 'the mission is not running', {}, { status: m.status });
    if (crew.paused) throw refuse(409, 'crew.paused', 'the crew is paused', { paused: true });
    d.state = 'queued';
    d.updatedAt = Date.now();
    log(m, 'approval', { state: 'granted', request: d.id, task: d.task, by: 'human' });
    send(m, 'human', d.from, briefings.messages.approved(taskOf(d.task) || { id: d.task, title: d.title }, d.name), 'crew.approved',
      { task: d.task, title: d.title, name: d.name });
    missions.touch(m);
    kick();
    return missions.view(m);
  }

  // The user does not want a queued one to wait for the machine. Limits of the crew still hold.
  function startAnyway({ mission, id }) {
    const m = missions.find(mission);
    const d = m.delegations.find((x) => x.id === id && x.state === 'queued');
    if (!d) throw refuse(409, 'crew.notQueued', 'that delegation is not waiting');
    if (app.machine.level() === 'emergency') throw refuse(409, 'machine.emergency', 'nothing is started while the machine is in an emergency');
    d.anyway = true;
    missions.touch(m);
    kick();
    return missions.view(m);
  }

  function deny(body) {
    const { m, d } = pending(body);
    const note = valid.text(body.note, 'note', { max: 2000 });
    d.state = 'rejected';
    d.updatedAt = Date.now();
    if (d.kind === 'spawn' || !usable(targetEntry(m, d))) m.spawns = Math.max(0, m.spawns - 1); // nothing was started
    board.drop(d.task);
    log(m, 'approval', { state: 'denied', request: d.id, task: d.task, by: 'human', note });
    send(m, 'human', d.from, briefings.messages.denied(d.title, d.name, note), 'crew.denied', { title: d.title, name: d.name, note });
    missions.touch(m);
    return missions.view(m);
  }

  // ---- report and say --------------------------------------------------------

  // Who hears about a delegation: whoever made it, or the lead when that one is gone.
  function receiver(m, d) {
    const from = app.workspaces.get(d.from);
    const entry = entryOf(m, d.from);
    return from && from.status !== 'archived' && !(entry && entry.released) ? d.from : m.lead;
  }

  // A delegated task is done: tell the delegator what came of it.
  async function finished(m, d) {
    if (d.reported) return;
    d.reported = true;
    const task = taskOf(d.task);
    const info = await branchInfo(d.ws);
    if (stopped || !task || !missions.peek(m.id)) return;
    const to = receiver(m, d);
    const branch = info.branch;
    log(m, 'reported', {
      member: refTarget(d), to: ref(m, to), task: d.task, result: clip(task.result, 2000), branch,
      stat: { files: info.files, insertions: info.insertions, deletions: info.deletions, uncommitted: info.uncommitted }
    });
    send(m, d.ws, to, briefings.messages.report({ name: d.name, task, result: task.result, branch, info }), 'crew.report', {
      task: d.task, title: task.title, member: d.member, name: d.name, result: clip(task.result, 200), branch,
      files: info.files, insertions: info.insertions, deletions: info.deletions, uncommitted: info.uncommitted
    });
    missions.touch(m);
    kick();
  }

  // input: { text, task?, uncommitted?, force? }
  async function report(workspaceId, input) {
    const text = valid.text(input.text, 'text', { max: 4000, required: true });
    const pick = () => {
      const { m, entry, crew } = locate(workspaceId);
      if (m.status === 'stopped') return { m, entry, crew, stopped: true };
      if (!isOpen(m)) throw refuse(409, 'mission.closed', `the mission is ${m.status}: nothing left to report`, { closed: true }, { status: m.status });
      const open = openTasks(m, workspaceId);
      const task = input.task ? open.find((t) => t.id === input.task) : open[0];
      if (!task) {
        if (input.task) throw refuse(404, 'crew.noTask', 'that is not an open task of yours', { noTask: true });
        throw refuse(409, 'crew.noTask', 'you have no open task to report; write to your lead with ghostdev msg send <name> "..."', { noTask: true });
      }
      return { m, entry, crew, task, open };
    };
    let now = pick();
    // The chief of a company ends its cycle: it changed no files, so no checks are run for it.
    if (!now.stopped && now.m.company && now.m.company.chief && now.task.id === now.m.rootTask) return conclude(workspaceId, text);
    if (now.stopped) {
      // The summary of where the work stood; no task is finished by it.
      const { m, entry } = now;
      messages.send(workspaceId, { to: 'human', project: m.project, recipients: ['human'], mission: m.id }, text);
      Object.assign(entry, { summary: clip(text, 500), toldAt: Date.now() });
      if (workspaceId === m.lead) m.summary = text;
      log(m, 'reported', { member: ref(m, workspaceId), to: 'human', task: null, result: clip(text, 2000), branch: await currentBranch(workspaceId), stat: null });
      missions.touch(m);
      return { recorded: true, stopped: true };
    }
    if (now.task.id !== now.m.rootTask && input.uncommitted !== true) {
      const count = await uncommitted(workspaceId);
      if (count) {
        throw refuse(409, 'crew.uncommitted', `you have ${count} uncommitted file(s), which your branch does not contain: commit them and report again (or ghostdev report --uncommitted when they must stay uncommitted)`,
          { uncommitted: count }, { count });
      }
      now = pick();
      if (now.stopped) return report(workspaceId, input);
    }
    // Refused for delegations still open before any check is run for nothing.
    if (input.force !== true) missions.beforeComplete(board.view(now.task), workspaceId);
    // Like `ghostdev task done`: the project's checks have to pass before the work counts.
    await app.beforeComplete.run({ task: board.view(now.task), workspaceId });
    now = pick();
    if (now.stopped) return report(workspaceId, input);
    const { m, entry, task, open } = now;
    if (input.force === true && open.length === 1) {
      cancel(m, unfinished(m).filter((d) => d.from === workspaceId), `cancelled by ${entry.name}`);
    }
    if (task.status === 'todo') board.claim(workspaceId, { id: task.id }, m.project);
    const done = board.complete(workspaceId, { id: task.id, result: text }, m.project);
    entry.summary = clip(text, 500);
    missions.touch(m);
    const d = m.delegations.find((x) => x.task === task.id);
    return {
      task: { id: done.id, title: done.title, status: done.status }, to: d ? ref(m, receiver(m, d)).name : 'the user',
      missionDone: m.status === 'done', remaining: openTasks(m, workspaceId).map((t) => t.id)
    };
  }

  // Finish the mission of `workspaceId` with `text` as its result, as it stands.
  function conclude(workspaceId, text) {
    const { m, entry } = locate(workspaceId);
    const task = board.find(m.rootTask, m.project);
    if (task.status === 'todo') board.claim(workspaceId, { id: task.id }, m.project);
    entry.summary = clip(text, 500);
    const done = board.complete(workspaceId, { id: task.id, result: text }, m.project);
    missions.touch(m);
    return { task: { id: done.id, title: done.title, status: done.status }, to: 'the user', missionDone: m.status === 'done', remaining: [] };
  }

  // One message to everyone else on the mission.
  function say(workspaceId, input) {
    const { m } = locate(workspaceId);
    if (m.status === 'stopped') throw refuse(409, 'mission.stopped', 'the mission is stopped: write your summary with ghostdev report', { stopped: true });
    if (!isOpen(m)) throw refuse(409, 'mission.closed', `the mission is ${m.status}`, { closed: true }, { status: m.status });
    const recipients = [...new Set(m.agents.map((a) => a.ws))].filter((id) => {
      const ws = id !== workspaceId && app.workspaces.get(id);
      return ws && ws.status !== 'archived' && !entryOf(m, id).released;
    });
    if (!recipients.length) throw refuse(409, 'crew.noRecipients', 'nobody else is on this mission yet', { noRecipients: true });
    return messages.send(workspaceId, { to: 'crew', project: m.project, recipients, mission: m.id }, input.text);
  }

  return {
    liveAgents, inWorkspace, uncommitted, locate, resolve, specOf, canSpawn, request, restart, pump, kick, approve, deny, startAnyway, finished, receiver, report, conclude, say,
    stop() {
      stopped = true;
      clearTimeout(soon);
    }
  };
}

module.exports = { createDispatch };
