'use strict';
// Missions: a piece of work a crew is on. This is their record and what can be seen of it,
// the user's controls (assign, stop, resume, remove) and what happens when the board, a
// workspace or an agent changes. Starting and directing agents is in dispatch.js.
const { newId, clip } = require('./common');
const { summaryLine } = require('../shared/redact');
const briefings = require('./briefings');

const OPEN = ['planning', 'running', 'review'];
const UNFINISHED = ['pending', 'queued', 'starting', 'open']; // delegation states
const MAX_MISSIONS = 200;
const DEFAULT_GLOBAL_MAX = 12;

// ctx: { app, board, messages, crews, roles, activity, valid }; `parts.presence`, `parts.dispatch`
// and `parts.company` (company/index.js) are filled in by crew-api.js.
//
// A mission that a company assigned has `company`: { id, cycle, item, objective, department, by },
// ids only, and `chief: true` when it is the cycle itself (its lead decides, see company/).
function createMissions(ctx) {
  const { app, board, messages, crews, roles, activity, valid } = ctx;
  const { HttpError } = app;
  const parts = {};
  const missions = new Map((app.store.get('missions') || []).map((m) => [m.id, m]));
  const restarting = new Map(); // workspace id -> restarts currently in flight
  const beginRestart = (id) => restarting.set(id, (restarting.get(id) || 0) + 1);
  const endRestart = (id) => {
    const left = (restarting.get(id) || 1) - 1;
    if (left > 0) restarting.set(id, left); else restarting.delete(id);
  };
  const persist = () => app.store.set('missions', [...missions.values()]);
  const configured = app.cfg.env.GHOSTDEV_CREW_MAX;
  const globalMax = configured !== undefined && configured !== '' && Number.isInteger(Number(configured)) && Number(configured) >= 0
    ? Number(configured) : DEFAULT_GLOBAL_MAX;

  const refuse = (status, code, message, extra = {}, params = {}) => new HttpError(status, message, Object.assign({ code, params }, extra));
  const isOpen = (m) => OPEN.includes(m.status);
  const unfinished = (m) => m.delegations.filter((d) => UNFINISHED.includes(d.state));
  const entryOf = (m, ws) => m.agents.find((a) => a.ws === ws) || null;
  const holding = (id) => [...missions.values()].filter((m) => m.agents.some((a) => a.ws === id));
  const project = (m) => { const p = app.projects.get(m.project); return p ? p.name : 'unknown'; };

  // Who an activity entry is about.
  function ref(m, ws) {
    if (ws === 'human' || ws === 'server' || !ws) return ws || null;
    const a = entryOf(m, ws);
    if (a) return { member: a.member, name: a.name, ws };
    const other = app.workspaces.get(ws);
    return { member: null, name: other ? other.name : 'a deleted workspace', ws };
  }
  const refTarget = (d) => ({ member: d.member, name: d.name, ws: d.ws });
  const log = (m, type, data) => activity.add(m.id, type, data);

  function find(id) {
    const m = typeof id === 'string' ? missions.get(id) : null;
    if (!m) throw refuse(404, 'mission.notFound', 'no such mission');
    return m;
  }
  const taskOf = (id) => { try { return board.view(board.find(id)); } catch (e) { return null; } };
  // Unfinished tasks of the agent in `ws`, oldest first.
  const openTasks = (m, ws) => board.list(m.project).filter((t) => t.mission === m.id && t.assignee === ws && t.status !== 'done' && t.status !== 'review');

  // ---- limits ----------------------------------------------------------------

  // Agents with work: the lead of an open mission, everyone on an unfinished delegation and
  // every start under way. Who has reported no longer counts.
  function activeAgents(crew, company = null) {
    const seen = new Set();
    let starting = 0;
    for (const m of missions.values()) {
      if (!isOpen(m) || (crew && m.crew !== crew) || (company && !(m.company && m.company.id === company))) continue;
      if (!m.lead) starting++;
      else if (!m.leadGone && !(entryOf(m, m.lead) || {}).released) seen.add(m.lead);
      for (const d of m.delegations) {
        if (d.state === 'open') seen.add(d.ws);
        else if (d.state === 'starting') { if (d.ws) seen.add(d.ws); else starting++; }
      }
      for (const a of m.agents) if (a.awake) seen.add(a.ws); // woken by the user (release.js)
    }
    return seen.size + starting;
  }
  const isWorking = (m, ws) => ws === m.lead || m.delegations.some((d) => d.ws === ws && d.state === 'open');

  // The company's own limit on agents at work: { id, max } for its missions, else null.
  const companyCap = (origin) => (origin && parts.company ? parts.company.cap(origin.id) : null);
  // Why nothing new may start for this mission now (company/brakes.js), or null.
  const brake = (m, spec) => (m.company && parts.company ? parts.company.brake(m, spec) : null);

  // `origin` is the `company` of the mission the agent is for.
  function needSlot(crew, origin = null) {
    const cap = companyCap(origin);
    if (cap && activeAgents(null, cap.id) >= cap.max) {
      throw refuse(409, 'crew.limit.company', `limit reached: ${cap.max} agents of this company are at work. Do it yourself, or wait for a member to report and delegate again`,
        { limit: 'company' }, { max: cap.max });
    }
    const max = crew.limits.maxActive;
    if (activeAgents(crew.id) >= max) {
      throw refuse(409, 'crew.limit.active', `limit reached: ${max} agents of this crew are at work. Wait for a member to report, then delegate again`,
        { limit: 'active' }, { max });
    }
    if (activeAgents(null) >= globalMax) {
      throw refuse(409, 'crew.limit.global', `limit reached: ${globalMax} crew agents are at work on this server. Wait for one to report, then try again`,
        { limit: 'global' }, { max: globalMax });
    }
  }
  const hasSlot = (crew, origin = null) => {
    const cap = companyCap(origin);
    return activeAgents(crew.id) < crew.limits.maxActive && activeAgents(null) < globalMax && (!cap || activeAgents(null, cap.id) < cap.max);
  };
  // Whether the machine has room for a lead (lib/guard), before anything is written down.
  function roomFor(agent) {
    const room = app.machine.admit({ kind: 'mission', agent });
    if (!room.ok) throw refuse(409, room.code, room.message, { machine: { level: app.machine.level(), force: room.force } }, room.params);
  }

  // ---- what can be seen ------------------------------------------------------

  const paused = (m) => { const crew = crews.peek(m.crew); return (!!crew && crew.paused) || app.machine.paused(); };

  function row(m, crewMember, entry, counts) {
    const ws = entry && app.workspaces.get(entry.ws);
    const id = entry ? entry.ws : null;
    const spec = crewMember || (entry && entry.adhoc) || {};
    const member = entry ? entry.member : crewMember.id;
    const tasks = id ? openTasks(m, id) : [];
    const starting = m.delegations.some((d) => d.state === 'starting' && !d.ws && d.member === member && member) || (!id && spec.lead && !m.lead && isOpen(m));
    const facts = id ? parts.presence.of(id) : Object.assign({}, parts.presence.of(null),
      starting ? { state: 'starting', stateSource: 'mission', agentRunning: false } : { state: 'not-started', stateSource: 'mission', agentRunning: false });
    const count = id ? counts(id) : { unread: 0, queued: 0 };
    const use = id ? parts.release.of(m, entry) : { released: null, idleSince: null, releaseAt: null, releaseHold: null, merged: false, wakeWaits: null };
    if (use.released && ws && ws.status === 'ready') Object.assign(facts, { state: 'released', stateSource: 'mission', agentRunning: false, session: null });
    return Object.assign({
      member, name: entry ? entry.name : crewMember.name, role: entry ? entry.role : crewMember.role,
      roleTitle: roles.title(entry ? entry.role : crewMember.role), avatar: (crewMember && crewMember.avatar) || (entry && entry.adhoc ? 'helper' : ''),
      adhoc: !!(entry && entry.adhoc), lead: id ? id === m.lead : !!spec.lead, canSpawn: !!spec.canSpawn,
      ws: id, depth: entry ? entry.depth : null, parent: entry ? entry.parent : null, branch: ws ? ws.branch : null,
      task: tasks[0] ? { id: tasks[0].id, title: tasks[0].title, status: tasks[0].status } : null,
      tasks: tasks.map((t) => t.id), unread: count.unread, queued: count.queued, summary: entry ? entry.summary : ''
    }, use, facts);
  }

  // Every crew member, started or not, then helpers and members since removed from the crew.
  function roster(m) {
    const crew = crews.peek(m.crew);
    const counts = (id) => messages.counts(id);
    const members = crew ? crew.members : [];
    const rows = members.map((member) => row(m, member, m.agents.find((a) => a.member === member.id) || null, counts));
    for (const entry of m.agents) {
      if (!entry.member || !members.some((x) => x.id === entry.member)) rows.push(row(m, null, entry, counts));
    }
    return rows;
  }

  const delegationView = (d) => ({
    id: d.id, kind: d.kind, from: d.from, to: d.ws, member: d.member, name: d.name, role: d.role, task: d.task, title: d.title,
    state: d.state, createdAt: d.createdAt, updatedAt: d.updatedAt
  });

  function view(m) {
    const crew = crews.peek(m.crew);
    return {
      id: m.id, crew: m.crew, crewName: m.crewName, project: m.project, title: m.title, body: m.body, base: m.base, gate: m.gate,
      status: m.status, reason: m.reason, paused: paused(m), pausedBy: app.machine.paused() ? 'machine' : null, leadGone: m.leadGone, rootTask: m.rootTask, lead: m.lead,
      members: roster(m),
      delegations: m.delegations.map(delegationView),
      requests: m.delegations.filter((d) => d.state === 'pending').map((d) => Object.assign(delegationView(d), { brief: d.brief })),
      spawns: m.spawns,
      limits: crew ? Object.assign({ active: activeAgents(m.crew) }, crew.limits) : null,
      summary: m.summary, sessionsClosed: m.sessionsClosed || 0, createdAt: m.createdAt, updatedAt: m.updatedAt, company: m.company ? Object.assign({}, m.company) : null
    };
  }
  // What is written on the workspace of an agent, so that it is listed under its mission or company
  // for good, also when either is removed later (docs/design/scopes.md).
  const originOf = (m, { name, adhoc, lead }) => ({
    mission: m.id, title: m.title, crew: m.crew, crewName: m.crewName, name,
    role: m.company && m.company.chief ? 'chief' : lead ? 'lead' : adhoc ? 'helper' : 'member',
    company: m.company ? Object.assign({ id: m.company.id, cycle: m.company.cycle }, parts.company ? parts.company.label(m.company) : { name: null, n: null }) : null
  });
  const emit = (m) => { if (missions.has(m.id)) app.events.emit('mission', view(m)); };

  function touch(m) {
    m.updatedAt = Date.now();
    persist();
    emit(m);
  }

  function setStatus(m, status, by, reason = null) {
    const from = m.status;
    m.status = status;
    m.reason = reason;
    // Everybody on a mission that is over is released, and is the crew's again when it goes on.
    if (isOpen(m)) parts.release.resumed(m); else if (OPEN.includes(from) || !m.over) parts.release.endedAt(m);
    if (from !== status) log(m, 'status', { from, to: status, by: ref(m, by), reason });
  }

  // ---- messages --------------------------------------------------------------

  // A message of the mission, from the server or from one of its agents.
  function send(m, from, to, text, code, params = {}) {
    const ws = app.workspaces.get(to);
    if (!ws || ws.status === 'archived' || from === to) return;
    messages.add({
      project: m.project, from, to, recipients: [to], body: text, kind: 'task', code,
      params: Object.assign({ mission: m.id }, params), mission: m.id
    });
  }

  // Give up unfinished delegations. Their tasks leave the queue; members at work are told.
  function cancel(m, list, why) {
    for (const d of list) {
      const was = d.state;
      d.state = 'cancelled';
      d.updatedAt = Date.now();
      const task = taskOf(d.task);
      if (task && task.status !== 'done') {
        if (was === 'open') {
          board.set(d.task, { status: 'blocked', result: `cancelled: ${why}` }, 'human');
          send(m, 'human', d.ws, briefings.messages.cancelled(task, why), 'crew.cancelled', { task: d.task, title: task.title, reason: why });
        } else board.drop(d.task);
      }
      log(m, 'cancelled', { task: d.task, member: refTarget(d), reason: why });
    }
  }

  function prune() {
    if (missions.size <= MAX_MISSIONS) return;
    const old = [...missions.values()].filter((m) => !isOpen(m)).sort((a, b) => a.updatedAt - b.updatedAt);
    for (const m of old.slice(0, missions.size - MAX_MISSIONS)) drop(m);
  }

  function drop(m) {
    parts.release.farewell(m);
    missions.delete(m.id);
    activity.remove(m.id);
    persist();
    app.events.emit('mission-removed', { id: m.id, crew: m.crew, project: m.project });
  }

  // ---- the user's controls ---------------------------------------------------

  // A member as a briefing describes them: the role as it reads, what it delivers.
  function described(member) {
    const catalogued = roles.get(member.role);
    const own = catalogued && member.instructions.startsWith(catalogued.instructions) ? roles.summary(member.role) : '';
    return {
      name: member.name, role: roles.title(member.role), instructions: member.instructions,
      deliverables: catalogued ? catalogued.deliverables : [], about: own || member.instructions
    };
  }

  function leadBriefing(m, crew, self, resumed) {
    // The chief of a company is told about the company, not to run a mission.
    const own = m.company && m.company.chief && parts.company ? parts.company.briefing(m, described(self), resumed) : null;
    if (own) return own;
    return briefings.lead({
      crew: crew.name, project: project(m), base: m.base, self: described(self), resumed,
      mission: { id: m.id, title: m.title, body: m.body, rootTask: m.rootTask, gate: m.gate },
      roster: crew.members.filter((x) => x.id !== self.id).map(described), limits: crew.limits, approveSpawns: crew.approveSpawns,
      origin: m.company && parts.company ? parts.company.origin(m) : null,
      cheap: app.providers ? app.providers.briefing().map((p) => `${p.id}: ${p.text}`) : []
    });
  }

  // Where the money of a model provider goes, and its caps: the leads of open missions hear of
  // one that is near or reached, whoever spent it (lib/providers).
  if (app.providers) {
    app.providers.setMissionOf((ws) => { const m = [...missions.values()].reverse().find((x) => isOpen(x) && entryOf(x, ws)) || [...missions.values()].reverse().find((x) => entryOf(x, ws)); return m ? { id: m.id, title: m.title } : null; });
    app.providers.onBudget((b) => {
      const { spent, cap } = b[b.by];
      const text = briefings.messages.budget({ name: b.name, state: b.state, by: b.by, spent, cap });
      for (const m of missions.values()) {
        if (isOpen(m) && m.lead) send(m, 'human', m.lead, text, b.state === 'reached' ? 'crew.budgetReached' : 'crew.budgetNear', { provider: b.name, period: b.by, spent, cap });
      }
    });
  }

  // `origin`: the `company` of a mission a company starts, never taken from a request.
  async function assign(body, origin = null) {
    const crew = crews.find(body.crew);
    if (crew.paused) throw refuse(409, 'crew.paused', 'the crew is paused', { paused: true });
    const target = app.projects.get(body.project);
    if (!target) throw refuse(404, 'project.unknown', 'no such project');
    if (crew.projects !== 'all' && !crew.projects.includes(target.id)) {
      throw refuse(409, 'crew.notInProject', 'this crew is not assigned to that project', { project: true });
    }
    const lead = crew.members.find((x) => x.lead);
    await app.agents.check(lead.agent, { prompt: 'x', model: lead.model, permission: lead.permission });
    // A lead whose agent is being updated starts on the new version; past this, roomFor() says why not.
    if (app.machine.whenFree) await app.machine.whenFree(lead.agent, 90000);

    // Everything from here to the workspace being asked for happens at once.
    let task = null;
    if (body.task !== undefined && body.task !== null) {
      task = board.view(board.find(body.task, target.id));
      if (task.status === 'done' || task.status === 'review') throw refuse(409, 'crew.taskStatus', `the task is already in ${task.status}`, { taskStatus: task.status }, { status: task.status });
      if (task.mission && missions.has(task.mission) && isOpen(missions.get(task.mission))) {
        throw refuse(409, 'crew.inMission', 'the task is already part of a mission', { mission: task.mission });
      }
      if (task.assignee) throw refuse(409, 'crew.claimed', 'somebody is already on this task', { claimed: true, assignee: task.assignee });
      if (task.blockedBy.length) throw refuse(409, 'crew.dependencies', `waiting for ${task.blockedBy.join(', ')}`, { dependencies: task.blockedBy }, { ids: task.blockedBy });
    }
    const title = task ? task.title : valid.title(body.title, 'title', 200);
    const text = task ? task.body : valid.text(body.body, 'body', { max: 8000 });
    const gate = body.gate === undefined || body.gate === null ? (task ? task.gate : 'none') : body.gate;
    if (gate !== 'none' && gate !== 'human') throw new HttpError(400, 'gate must be none or human', { field: 'gate', code: 'mission.gate', params: {} });
    const base = valid.text(body.base, 'base', { max: 250 }) || null;
    needSlot(crew, origin);
    roomFor(lead.agent);

    const now = Date.now();
    const m = {
      id: newId(), crew: crew.id, crewName: crew.name, project: target.id, title, body: text, base, gate,
      status: 'planning', reason: null, leadGone: false, rootTask: null, lead: null, leadSince: now,
      agents: [], delegations: [], spawns: 0, summary: '', createdAt: now, updatedAt: now, company: origin ? Object.assign({}, origin) : null
    };
    missions.set(m.id, m);
    try {
      if (task) {
        m.rootTask = task.id;
        board.set(task.id, { mission: m.id, gate }, 'human');
      } else m.rootTask = board.create('human', target.id, { title, body: text, gate }, { mission: m.id }).id;
      const ws = await app.workspaces.create({
        projectId: target.id, kind: 'worktree', name: clip(`${lead.name} · ${title}`, 100), base: base || undefined,
        agent: lead.agent, model: lead.model, permission: lead.permission, prompt: leadBriefing(m, crew, lead, false)
      }, { origin: originOf(m, { name: lead.name, lead: true }) });
      m.lead = ws.id;
      m.base = ws.base;
      m.leadSince = Date.now();
      m.agents.push({ member: lead.id, ws: ws.id, name: lead.name, role: lead.role, adhoc: null, depth: 0, parent: null, summary: '' });
    } catch (e) {
      missions.delete(m.id);
      activity.remove(m.id);
      if (task) board.set(task.id, { mission: task.mission || null, gate: task.gate }, 'human');
      else if (m.rootTask) board.drop(m.rootTask);
      persist();
      throw e;
    }
    log(m, 'assigned', { by: origin ? 'company' : 'human', crew: crew.id, task: m.rootTask, title, to: ref(m, m.lead) });
    log(m, 'started', { member: ref(m, m.lead), ws: m.lead, depth: 0, restarted: false, task: m.rootTask });
    board.assign(m.rootTask, m.lead, 'doing', 'human');
    prune();
    touch(m);
    parts.presence.kick();
    return view(m);
  }

  function stop(body) {
    const m = find(body.id);
    if (!isOpen(m)) throw refuse(409, 'mission.notRunning', `the mission is already ${m.status}`, { status: m.status }, { status: m.status });
    setStatus(m, 'stopped', 'human');
    log(m, 'stopped', { by: 'human' });
    for (const a of m.agents) if (!a.released) send(m, 'human', a.ws, briefings.messages.stop(m.title), 'crew.stop', { title: m.title });
    touch(m);
    return view(m);
  }

  // Stop it and end its agents' sessions, without asking them for a summary: the kill switch of a
  // company. What they wrote stays in their workspaces, and the mission can be resumed.
  async function kill(m) {
    if (isOpen(m)) {
      setStatus(m, 'stopped', 'human', 'company.killed');
      log(m, 'stopped', { by: 'human' });
    }
    m.killed = true;
    touch(m);
    await endAgents(m, m.agents.map((a) => a.ws));
  }

  // End the agent sessions of `ids`. One whose workspace is still being made is waited for.
  async function endAgents(m, ids, deadline = Date.now() + 120000) {
    const agentsOf = async (id) => (await app.sessions.list()).filter((s) => s.workspaceId === id && s.agent && s.agent !== 'shell');
    const waiting = [];
    for (const id of ids) {
      const making = (app.workspaces.get(id) || {}).status === 'creating';
      for (const s of await agentsOf(id)) await app.sessions.kill(s.name).catch((e) => { if (e.status !== 404) console.error(`[crews] ending ${s.name}: ${e.message}`); });
      if (making) waiting.push(id);
    }
    if (waiting.length && m.killed && Date.now() < deadline) {
      setTimeout(() => { if (m.killed) endAgents(m, waiting, deadline).catch((e) => console.error(`[crews] ${e.message}`)); }, 500).unref();
    }
  }

  async function resume(body) {
    const m = find(body.id);
    const state = () => {
      if (isOpen(m) && !m.leadGone) throw refuse(409, 'mission.notStopped', 'the mission is running', { status: m.status }, { status: m.status });
      if (m.status === 'done') throw refuse(409, 'mission.done', 'the mission is finished', { status: m.status }, { status: m.status });
      const crew = crews.peek(m.crew);
      if (!crew) throw refuse(409, 'crew.gone', 'the crew of this mission was deleted', { gone: true });
      if (crew.paused) throw refuse(409, 'crew.paused', 'the crew is paused', { paused: true });
      const ws = m.lead && app.workspaces.get(m.lead);
      if (!ws || ws.status !== 'ready') throw refuse(409, 'mission.noLead', 'the lead\'s workspace is gone or archived; restore it first', { leadGone: true });
      const root = taskOf(m.rootTask);
      if (!root || root.status === 'done') throw refuse(409, 'mission.done', 'the root task is gone or done', { status: m.status }, { status: m.status });
      return { crew, root };
    };
    const { crew: crew0 } = state();
    await parts.release.quiet(m); // who is being closed is closed before it is started again
    if (app.machine.whenFree) await app.machine.whenFree((crew0.members.find((x) => x.lead) || {}).agent, 90000);
    const live = await parts.dispatch.liveAgents();
    const { crew, root } = state();
    if (!isOpen(m)) needSlot(crew, m.company);
    if (!live.has(m.lead)) roomFor((crew.members.find((x) => x.lead) || {}).agent);
    const wanted = [...new Set([m.lead, ...m.delegations.filter((d) => d.state === 'open').map((d) => d.ws)])];
    const toRestart = wanted.filter((id) => !live.has(id));
    // Hold exit checks while resume brings stopped sessions back, so a concurrent presence poll
    // cannot flip leadGone back on or fail an open delegation mid-restart.
    for (const id of toRestart) beginRestart(id);
    try {
      m.leadGone = false;
      delete m.killed;
      setStatus(m, root.status === 'review' ? 'review' : m.delegations.length ? 'running' : 'planning', 'human');
      log(m, 'resumed', { by: 'human' });
      if (root.assignee !== m.lead) board.assign(m.rootTask, m.lead, 'doing', 'human');

      for (const id of wanted) {
        if (live.has(id)) send(m, 'human', id, briefings.messages.resume(m.title), 'crew.resume', { title: m.title });
        else await parts.dispatch.restart(m, id);
      }
    } finally {
      for (const id of toRestart) endRestart(id);
    }
    touch(m);
    parts.dispatch.kick();
    parts.presence.kick();
    return view(m);
  }

  function remove(body) {
    const m = find(body.id);
    if (isOpen(m)) throw refuse(409, 'mission.running', 'stop the mission first', { status: m.status }, { status: m.status });
    drop(m);
    return { ok: true };
  }

  // ---- what happens elsewhere ------------------------------------------------

  function complete(m, task, by) {
    cancel(m, unfinished(m), 'the mission is finished');
    m.summary = task.result || m.summary;
    setStatus(m, 'done', by);
    if (m.company && m.company.chief) return; // the cycle has a report of its own
    app.notify({
      level: 'info', workspaceId: m.lead, title: `Mission done: ${clip(m.title, 90)}`, body: clip(m.summary, 200),
      code: 'mission.done', params: { mission: m.id, crew: m.crew, title: m.title }
    });
  }

  function fail(m, reason) {
    cancel(m, unfinished(m), 'the mission failed');
    setStatus(m, 'failed', 'server', reason);
    if (m.company && m.company.chief) return; // the company says it (company/cycles.js)
    app.notify({
      level: 'error', workspaceId: null, title: `Mission failed: ${clip(m.title, 90)}`, body: 'The lead can no longer work on it.',
      code: 'mission.failed', params: { mission: m.id, crew: m.crew, title: m.title, reason }
    });
  }

  // A task changed. `from` is its previous status (null when new), `by` who did it.
  function taskChanged(task, from, by) {
    const m = task.mission && missions.get(task.mission);
    if (!m) return;
    if (from !== task.status) log(m, 'task', { task: task.id, title: task.title, from, to: task.status, by: ref(m, by) });
    if (from === null || from === task.status) return;
    if (task.id === m.rootTask) {
      if (task.status === 'done' && m.status !== 'done' && m.status !== 'failed') complete(m, task, by);
      else if (task.status === 'review' && isOpen(m)) setStatus(m, 'review', by);
      else if (from === 'review' && m.status === 'review') setStatus(m, m.delegations.length ? 'running' : 'planning', by);
    } else {
      const d = m.delegations.find((x) => x.task === task.id);
      if (d && task.status === 'done' && UNFINISHED.includes(d.state)) {
        d.state = 'done';
        d.updatedAt = Date.now();
        parts.dispatch.finished(m, d);
      } else if (d && task.status === 'blocked' && d.state === 'open') {
        send(m, d.ws, parts.dispatch.receiver(m, d), briefings.messages.blocked(d.name, task), 'crew.blocked',
          { task: task.id, title: task.title, member: d.member, name: d.name, reason: clip(task.result, 200) });
      } else if (d && d.state === 'done' && task.status !== 'done' && task.status !== 'review' && d.ws) {
        const entry = entryOf(m, d.ws);
        d.state = entry && entry.released && isOpen(m) ? 'queued' : 'open'; // the queue wakes it
        d.reported = false;
        d.updatedAt = Date.now();
      }
    }
    touch(m);
    parts.dispatch.kick();
  }

  function taskRemoved(task) {
    const m = task.mission && missions.get(task.mission);
    if (!m) return;
    log(m, 'task', { task: task.id, title: task.title, from: task.status, to: 'deleted', by: 'human' });
    if (task.id === m.rootTask && isOpen(m)) {
      cancel(m, unfinished(m), 'the mission task was deleted');
      setStatus(m, 'stopped', 'human', 'task.deleted');
    } else {
      cancel(m, unfinished(m).filter((d) => d.task === task.id), 'the task was deleted');
    }
    touch(m);
    parts.dispatch.kick();
  }

  // An agent finishing a mission task must not leave delegations of its own running.
  function beforeComplete(task, ws) {
    const m = task.mission && missions.get(task.mission);
    if (!m) return;
    const own = unfinished(m).filter((d) => d.from === ws);
    if (!own.length || openTasks(m, ws).some((t) => t.id !== task.id)) return;
    const open = own.map((d) => d.task);
    throw refuse(409, 'crew.openDelegations',
      `${own.length} delegation(s) of yours are still open (${open.join(', ')}): end your turn and wait for the reports, or cancel them with ghostdev report --force "<text>"`,
      { open }, { open });
  }

  // A delegation whose agent will not finish it: the task is blocked and the delegator told.
  function lost(m, d, why) {
    d.state = 'failed';
    d.updatedAt = Date.now();
    const task = taskOf(d.task);
    log(m, 'lost', { task: d.task, member: refTarget(d), reason: why });
    if (!task || task.status === 'done') return;
    board.set(d.task, { status: 'blocked', assignee: null, result: `${d.name} stopped without finishing it (${why})` }, 'human');
    send(m, d.ws || d.from, parts.dispatch.receiver(m, d), briefings.messages.lost(d.name, task, why), 'crew.memberLost',
      { task: d.task, title: task.title, member: d.member, name: d.name, reason: why });
  }

  // why: archived | removed | create.failed
  function workspaceLost(id, why) {
    for (const m of holding(id)) {
      if (!isOpen(m) && m.status !== 'stopped') continue;
      const own = m.delegations.filter((d) => d.ws === id && d.state === 'open');
      if (m.lead === id) fail(m, `lead.${why}`);
      else if (!own.length) { emit(m); continue; } else for (const d of own) lost(m, d, why);
      touch(m);
      parts.dispatch.kick();
    }
  }

  // After the agents were looked at: who has exited, and who is back.
  function observed(ids) {
    for (const m of missions.values()) {
      const seen = m.agents.some((a) => ids.includes(a.ws));
      let changed = false;
      if (isOpen(m)) {
        const facts = m.lead && parts.presence.of(m.lead);
        const ready = (id) => (app.workspaces.get(id) || {}).status === 'ready';
        if (facts && facts.state === 'ended' && facts.observedAt > m.leadSince && !m.leadGone && !restarting.has(m.lead) && ready(m.lead)) {
          m.leadGone = true;
          changed = true;
          log(m, 'lead-gone', { member: ref(m, m.lead) });
          if (!(m.company && m.company.chief)) app.notify({
            level: 'attention', workspaceId: m.lead, title: `The lead stopped: ${clip(m.title, 90)}`, body: 'Resume the mission to start it again.',
            code: 'mission.leadGone', params: { mission: m.id, crew: m.crew, title: m.title }
          });
        } else if (facts && facts.agentRunning && m.leadGone) {
          m.leadGone = false;
          changed = true;
        }
        for (const d of m.delegations) {
          if (d.state !== 'open' || restarting.has(d.ws)) continue;
          const own = parts.presence.of(d.ws);
          if (own.state !== 'ended' || !(own.observedAt > d.updatedAt) || !ready(d.ws)) continue;
          lost(m, d, 'exited');
          changed = true;
          parts.dispatch.kick();
        }
      }
      if (changed) touch(m);
      else if (seen) emit(m);
    }
  }

  // ---- facts for the activity log --------------------------------------------

  const lastState = new Map(); // "mission ws" -> state last written
  const seenMessages = new Map(); // mission -> Map "message recipient" -> state last written

  function logState(ws, facts) {
    for (const m of holding(ws)) {
      if (!isOpen(m) && m.status !== 'stopped') continue;
      const key = `${m.id} ${ws}`;
      if (!lastState.has(key)) {
        const last = activity.all(m.id).filter((e) => e.type === 'member-state' && e.member.ws === ws).pop();
        lastState.set(key, last ? last.state : null);
      }
      if (lastState.get(key) === facts.state) continue;
      lastState.set(key, facts.state);
      log(m, 'member-state', { member: ref(m, ws), state: facts.state, stateSource: facts.stateSource });
    }
  }

  function logTool(ws, tool) {
    for (const m of holding(ws)) {
      if (isOpen(m) || m.status === 'stopped') log(m, 'tool', { member: ref(m, ws), name: tool.name, summary: tool.summary, subagent: tool.subagent });
    }
  }

  // A finished check of a mission agent (from the checks module, when it is there).
  const seenChecks = new Set();
  function logCheck(run) {
    if (!run || run.status === 'queued' || run.status === 'running' || run.canceled) return;
    for (const m of holding(run.ws)) {
      if (!isOpen(m) && m.status !== 'stopped') continue;
      const key = `${m.id} ${run.id}`;
      if (seenChecks.has(key) || activity.all(m.id).some((e) => e.type === 'check' && e.run === run.id)) continue;
      seenChecks.add(key);
      log(m, 'check', {
        member: ref(m, run.ws), name: run.name, state: run.status === 'passed' ? 'passed' : 'failed', status: run.status,
        exitCode: run.exitCode, run: run.id, trigger: run.trigger
      });
    }
  }

  // Each change of a message to one recipient is its own entry: queued, delivered, read,
  // or undeliverable (and queued again when the workspace is restored).
  function messageSeen(message) {
    const m = message.mission && missions.get(message.mission);
    if (!m) return;
    let seen = seenMessages.get(m.id);
    if (!seen) {
      seen = new Map(activity.all(m.id).filter((e) => e.type === 'message').map((e) => [`${e.id} ${e.recipient}`, e.state]));
      seenMessages.set(m.id, seen);
    }
    let changed = false;
    for (const r of message.recipients) {
      const state = r.readAt ? 'read' : r.deliveredAt ? 'delivered' : r.undeliverableAt ? 'undeliverable' : 'queued';
      const key = `${message.id} ${r.id}`;
      if (seen.get(key) === state) continue;
      seen.set(key, state);
      changed = true;
      log(m, 'message', {
        id: message.id, from: ref(m, message.from), to: ref(m, r.id), recipient: r.id, state, kind: message.kind,
        code: message.code, text: summaryLine(message.body, 200)
      });
    }
    if (changed) emit(m);
  }

  // ---- for the rest of the module --------------------------------------------

  // Not typed into a terminal for now: agents' messages of a stopped or paused mission.
  function held(message) {
    const m = message.mission && message.from !== 'human' && missions.get(message.mission);
    return !!m && (m.status === 'stopped' || paused(m));
  }

  function reconcile() {
    // Workspaces from before their origin was written down.
    for (const m of missions.values()) for (const a of m.agents) app.workspaces.setOrigin(a.ws, originOf(m, { name: a.name, adhoc: a.adhoc, lead: a.ws === m.lead }));
    for (const m of missions.values()) {
      if (!isOpen(m) && m.status !== 'stopped') continue;
      if (!m.lead) { fail(m, 'interrupted'); touch(m); continue; }
      for (const d of m.delegations) {
        if (d.state === 'starting' && !d.ws) lost(m, d, 'interrupted by a server restart');
        else if (d.state === 'starting') d.state = 'open';
        else if (d.state === 'done' && !d.reported) parts.dispatch.finished(m, d);
      }
      for (const id of new Set(m.agents.map((a) => a.ws))) {
        const ws = app.workspaces.get(id);
        if (!ws) workspaceLost(id, 'removed');
        else if (ws.status === 'archived') workspaceLost(id, 'archived');
      }
      persist();
    }
  }

  function dropProject(id) {
    for (const m of [...missions.values()].filter((x) => x.project === id)) drop(m);
  }

  // A turn that ends in `ws` is not news to the user: the report goes to another agent (a member
  // or helper), or the lead is waiting for others, or the mission's own review notice says it.
  // Every mission this workspace worked for is over: its agent is not started again.
  const settled = (ws) => holding(ws).length > 0 && !holding(ws).some(isOpen);
  // It works for one that is not: an idle member may be needed any moment.
  const engaged = (ws) => holding(ws).some(isOpen);
  const quietFinish = (ws) => holding(ws).some((m) => isOpen(m) &&
    (m.lead !== ws || m.status === 'review' || unfinished(m).length > 0));

  // A delegated task that is blocked is told to whoever delegated it, not to the user.
  const delegated = (task) => {
    const m = task.mission && missions.get(task.mission);
    return !!m && isOpen(m) && task.id !== m.rootTask && m.delegations.some((d) => d.task === task.id && d.state === 'open');
  };

  // When the user owed the agent in `ws` an answer (see app.humanWaits): null when it is in no
  // mission. A member or helper owes nothing by ending its turn, a lead only while its mission
  // waits for review or its own task is blocked; anyone while a question to the user or a
  // delegation request of theirs is unanswered.
  function humanWaits(ws) {
    const mine = holding(ws);
    if (!mine.length) return null;
    const windows = [];
    for (const m of mine) {
      const lead = m.lead === ws;
      const since = new Map(); // what is owed -> from when
      const open = (what, at) => { if (!since.has(what)) since.set(what, at); };
      const close = (what, at) => {
        if (since.has(what)) windows.push([since.get(what), at]);
        since.delete(what);
      };
      for (const e of activity.all(m.id)) {
        if (lead && e.type === 'status') (e.to === 'review' ? open : close)('review', e.at);
        else if (lead && e.type === 'task' && e.task === m.rootTask) (e.to === 'blocked' ? open : close)('blocked', e.at);
        else if (e.type === 'approval' && e.state !== 'requested') close(e.request, e.at);
        else if (e.type === 'approval' && e.from && e.from.ws === ws) open(e.request, e.at);
      }
      for (const [what, at] of since) {
        const d = m.delegations.find((x) => x.id === what);
        // A request that was dropped, or a mission that ended meanwhile, is no longer owed.
        windows.push([at, d && d.state !== 'pending' ? d.updatedAt : isOpen(m) ? null : m.updatedAt]);
      }
    }
    const traffic = messages.list({ ws, limit: 500 });
    const asks = traffic.filter((x) => x.from === ws && x.recipients.some((r) => r.id === 'human')).map((x) => {
      const reply = traffic.find((y) => y.from === 'human' && y.createdAt >= x.createdAt && y.recipients.some((r) => r.id === ws));
      return [x.createdAt, reply ? reply.createdAt : null];
    });
    return { windows, asks };
  }

  return {
    parts, OPEN, UNFINISHED, humanWaits, quietFinish, settled, engaged, delegated,
    originOf, find, view, emit, touch, persist, setStatus, refuse, isOpen, unfinished, entryOf, ref, refTarget, log, taskOf, openTasks,
    beginRestart, endRestart, // held while an agent is started again: its end is not a loss
    needSlot, hasSlot, brake, activeAgents, endAgents, kill, isWorking, paused, send, cancel, lost, roster, leadBriefing, described, project,
    all: () => [...missions.values()],
    peek: (id) => missions.get(id) || null,
    list: ({ crew, project: id } = {}) => [...missions.values()]
      .filter((m) => (!crew || m.crew === crew) && (!id || m.project === id))
      .sort((a, b) => b.createdAt - a.createdAt).map(view),
    busy: (crew) => [...missions.values()].filter((m) => m.crew === crew && isOpen(m)).map((m) => m.id),
    // Those of missions that go on, and those of the others whose sessions are still there.
    tracked: () => new Set([...missions.values()].flatMap((m) => (isOpen(m) || m.status === 'stopped' ? m.agents
      : m.agents.filter((a) => !a.released || parts.release.reopened(a.ws))).map((a) => a.ws))),
    assign, stop, resume, remove, taskChanged, taskRemoved, beforeComplete, workspaceLost, observed, logState, logTool,
    messageSeen, logCheck, held, reconcile, dropProject
  };
}

module.exports = { createMissions };
