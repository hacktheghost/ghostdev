'use strict';
// Crews, put together: the routes the UI calls (/crews*), the ones the CLI calls from inside a
// mission (/agent/crew*), and what they listen to.
const { coded, refuser } = require('./common');
const { createRoles } = require('./roles');
const { createCrews } = require('./crews');
const { createActivity } = require('./activity');
const { createMissions } = require('./missions');
const { createDispatch } = require('./dispatch');
const { createPresence } = require('./presence');
const { createRelease } = require('./release');
const { createUnused } = require('./unused');
const { createCompanySystem } = require('./company/api');
const { createPressure } = require('./pressure');
const { createAgentFiles } = require('./agent-files');
const { createProposals } = require('./proposals');
const { parse: parseData } = require('./yaml');

const BODY = 64 * 1024;
const CREW_BODY = 512 * 1024; // twelve members with long instructions

// ctx: { app, board, messages, valid, tell }
function createCrewSystem({ app, board, messages, valid, tell }) {
  const roles = createRoles();
  const activity = createActivity(app);
  const files = createAgentFiles({ app, roles });
  // Where the agent files of a crew may be: its projects, and their workspaces for a file that was
  // only on a branch.
  const rootsOf = (projects) => {
    const ids = projects === 'all' ? app.projects.list().map((p) => p.id) : projects;
    return [...ids.map((id) => app.projects.get(id)).filter(Boolean).map((p) => p.path),
      ...app.workspaces.list().filter((w) => ids.includes(w.projectId) && w.path && w.status !== 'archived').map((w) => w.path)];
  };
  let missions = null, dispatch = null, presence = null, companies = null, release = null;
  const crews = createCrews({
    app, roles,
    busy: (crew) => missions.busy(crew),
    usedBy: (crew) => companies.uses(crew),
    link: (source, crew) => files.link(source, rootsOf(crew.projects), crew.members),
    changed: () => { if (dispatch) dispatch.kick(); if (release) release.kick(); }
  });
  missions = createMissions({ app, board, messages, crews, roles, activity, valid });
  dispatch = createDispatch({ app, board, messages, crews, roles, valid, missions });
  presence = createPresence({
    app,
    tracked: () => missions.tracked(),
    changed: (ids) => missions.observed(ids),
    logState: (ws, facts) => missions.logState(ws, facts),
    logTool: (ws, tool) => missions.logTool(ws, tool)
  });
  release = missions.parts.release = createRelease({ app, board, messages, crews, missions, dispatch });
  const unused = createUnused({ app, messages, missions, release });
  companies = createCompanySystem({
    app, crews, missions, messages, roles,
    conclude: (ws, text) => dispatch.conclude(ws, text),
    kickQueue: () => dispatch.kick(),
    // An agent of a company is no longer in use: release.js decides, as for every crew. The chief
    // changed nothing and there is one per cycle: its workspace is archived too.
    unused(ws, { role }) {
      if (role !== 'chief') { release.kick(); return; }
      if (release.retire(ws)) return;
      // Its mission was removed from the list.
      if ((app.workspaces.get(ws) || {}).status === 'ready') app.workspaces.archive(ws).catch((e) => console.error(`[companies] archiving the chief's workspace: ${e.message}`));
    }
  });
  Object.assign(missions.parts, { dispatch, presence, pressure: createPressure({ app, crews, missions, dispatch }), company: companies.forMissions });

  const { HttpError } = app;
  const route = (method, path, handler) => app.route(method, path, coded(HttpError, handler));
  const get = (path, handler) => route('GET', path, (req, res, query) => handler(query));
  const post = (path, handler, cap = BODY) => route('POST', path, async (req) => handler(await app.readJson(req, cap)));
  // With what the agents are doing right now.
  const fresh = async (build) => {
    await presence.refresh();
    return build();
  };

  const missionView = (m) => Object.assign(missions.view(m), { tasks: board.list(m.project).filter((t) => t.mission === m.id) });

  // What each member of a crew is doing, in every mission it is on. No instance: never started.
  function crewRoster(id) {
    const crew = crews.find(id);
    const open = missions.all().filter((m) => m.crew === crew.id && (missions.isOpen(m) || m.status === 'stopped'));
    const rows = open.flatMap((m) => missions.roster(m).filter((r) => r.ws).map((r) => Object.assign({ mission: m.id, missionStatus: m.status }, r)));
    return {
      crew: crew.id,
      members: crew.members.map((member) => ({
        member: member.id, name: member.name, role: member.role, roleTitle: roles.title(member.role), avatar: member.avatar, lead: member.lead,
        instances: rows.filter((r) => r.member === member.id)
      })),
      helpers: rows.filter((r) => r.adhoc),
      at: Date.now()
    };
  }

  // Somebody the server is shared with sees the missions of their projects, and the crews that
  // are on one or could be given one there.
  if (app.access) {
    app.access.provide('mission', (id, view) => { const m = missions.peek(id); return !!m && view.project(m.project); });
    app.access.provide('crew', (id, view) => {
      const crew = crews.peek(id);
      return !!crew && (crew.projects === 'all' || crew.projects.some(view.project) || missions.all().some((m) => m.crew === id && view.project(m.project)));
    });
  }

  get('/crews', () => crews.list());
  get('/crews/get', (query) => crews.view(crews.find(query.get('id'))));
  get('/crews/roles', () => roles.all());
  get('/crews/templates', () => crews.templates());
  get('/crews/roster', (query) => fresh(() => crewRoster(query.get('id'))));
  post('/crews/create', crews.create, CREW_BODY);
  post('/crews/update', crews.update, CREW_BODY);
  post('/crews/delete', crews.remove);
  post('/crews/assign', (body) => missions.assign(body));

  // ---- proposed by an agent, and imported from the agent files of other tools ----

  const refuse = refuser(HttpError);
  const proposals = createProposals({ app, crews, missions, companies: () => companies, roles, valid, tell, files });
  // The Owner's (access.js), and never of a request that carries an agent's token.
  const own = (handler) => async (req, res, query) => {
    if (req.headers['x-ghostdev-agent'] !== undefined) throw refuse(403, 'proposal.agent', 'only the user answers a proposal');
    return handler(req, query);
  };
  route('GET', '/crews/proposals', own(() => proposals.list()));
  route('POST', '/crews/proposals/accept', own(async (req) => proposals.accept(await app.readJson(req, 4 * CREW_BODY))));
  route('POST', '/crews/proposals/decline', own(async (req) => proposals.decline(await app.readJson(req, BODY))));

  const projectOf = (id) => {
    const project = app.projects.get(id);
    if (!project) throw refuse(404, 'project.notFound', 'no such project');
    return project;
  };
  get('/crews/import', (query) => files.sources([projectOf(query.get('project')).path]));
  post('/crews/import/read', ({ project, paths, lead }) => {
    if (!Array.isArray(paths) || !paths.length || paths.length > 60 || !paths.every((p) => typeof p === 'string' && p)) throw refuse(400, 'import.paths', 'choose the files to import', { field: 'paths' });
    return files.toCrew(paths, rootsOf([projectOf(project).id]), { lead: typeof lead === 'string' ? lead : '' });
  });
  // Whether the files a crew came from changed, and what the changed ones say now.
  get('/crews/source', async (query) => {
    const crew = crews.find(query.get('id'));
    const found = await files.compare(crew.source, rootsOf(crew.projects));
    for (const f of found.filter((x) => x.state === 'changed')) {
      try { const read = await files.toCrew([f.path], rootsOf(crew.projects)); f.now = read.members[read.added ? 1 : 0]; } catch (e) { f.now = null; f.problem = e.message; }
    }
    return { files: found, at: crew.source ? crew.source.at : null };
  });
  post('/crews/export', async ({ id, project, overwrite }) => {
    const crew = crews.find(id);
    const out = await files.exportTo(crew, projectOf(project).path, { overwrite: overwrite === true });
    // Written over the files the crew came from: they say what the crew says, so they did not "change".
    const left = crew.source ? (await files.compare(crew.source, rootsOf(crew.projects))).filter((f) => f.state !== 'same') : [];
    if (left.length && left.every((f) => out.written.includes(f.path))) {
      await crews.update({ id, source: { files: crew.source.files.map((f) => ({ path: f.path, member: (crew.members.find((m) => m.id === f.member) || {}).name })) } });
    }
    return out;
  });

  get('/crews/missions', (query) => fresh(() => missions.list({ crew: query.get('crew'), project: query.get('project') })));
  get('/crews/missions/get', (query) => {
    const id = query.get('id');
    missions.find(id);
    return fresh(() => missionView(missions.find(id)));
  });
  get('/crews/missions/activity', (query) => {
    const m = missions.find(query.get('id'));
    return activity.list(m.id, { since: query.get('since'), limit: query.get('limit') });
  });
  post('/crews/missions/stop', missions.stop);
  post('/crews/missions/resume', missions.resume);
  post('/crews/missions/remove', missions.remove);
  // Closing agents that are no longer in use, and starting one again (release.js, unused.js).
  post('/crews/missions/release', release.several);
  post('/crews/members/release', release.one);
  post('/crews/members/wake', release.wakeByUser);
  // The first hour on a server that had missions before it knew of releases.
  get('/crews/release/first', release.firstView);
  post('/crews/release/keep', release.keep);
  post('/crews/release/dismiss', release.dismissFirst);
  get('/sessions/unused', unused.list);
  post('/sessions/unused/close', unused.close);

  get('/crews/requests', (query) => (query.get('mission') ? [missions.find(query.get('mission'))] : missions.all())
    .flatMap((m) => missions.view(m).requests.map((r) => Object.assign({ mission: m.id, crew: m.crew }, r))));
  post('/crews/requests/approve', dispatch.approve);
  post('/crews/requests/deny', dispatch.deny);
  post('/crews/delegations/start', dispatch.startAnyway);

  // ---- inside a mission ------------------------------------------------------
  // The token says which workspace is calling; nothing in a request can name another mission.

  // What the caller sees: its own mission, itself, the others and the limits.
  async function agentView(workspaceId) {
    await presence.refresh();
    const { m, entry, crew } = dispatch.locate(workspaceId);
    const depth = entry.depth;
    const maxDepth = crew ? crew.limits.maxDepth : depth;
    const deeper = !!crew && !crew.paused && missions.isOpen(m) && depth < maxDepth;
    const view = missions.view(m);
    return {
      mission: { id: m.id, title: m.title, status: m.status, paused: view.paused, rootTask: m.rootTask },
      you: {
        member: entry.member, name: entry.name, role: entry.role, depth, lead: m.lead === workspaceId,
        canDelegate: deeper && !entry.adhoc, canSpawn: deeper && dispatch.canSpawn(crew, entry)
      },
      members: view.members.map((r) => ({
        member: r.member, name: r.name, role: r.role, roleTitle: r.roleTitle, lead: r.lead, adhoc: r.adhoc, ws: r.ws, branch: r.branch,
        state: r.state, stateSource: r.stateSource, task: r.task,
        idleSince: r.idleSince, released: r.released, releaseAt: r.releaseAt, releaseHold: r.releaseHold
      })),
      waiting: m.delegations.filter((d) => d.from === workspaceId && missions.UNFINISHED.includes(d.state))
        .map((d) => ({ task: d.task, name: d.name, title: d.title, state: d.state })),
      limits: crew ? {
        active: view.limits.active, maxActive: crew.limits.maxActive, spawns: m.spawns,
        maxSpawns: crew.limits.maxSpawnsPerMission, depth, maxDepth
      } : null
    };
  }

  // Every refusal is a fact of the mission too.
  function refused(workspaceId, action, e) {
    let here;
    try { here = dispatch.locate(workspaceId); } catch (x) { return; }
    const { m } = here;
    if (!missions.isOpen(m) && m.status !== 'stopped') return;
    const extra = e.extra || {};
    missions.log(m, 'refused', { member: missions.ref(m, workspaceId), action, reason: extra.code || 'request.failed', params: extra.params || {} });
  }

  // Before the mission's own: any session may propose, and only its workspace is ever asked about.
  for (const kind of ['crew', 'company']) {
    app.agentRoute('POST', `/agent/${kind}/propose`, coded(HttpError, async (req, res, query, agent) => {
      const { text, ...body } = await app.readJson(req, CREW_BODY);
      if (text === undefined) return proposals.propose(kind, agent, body);
      // A file as it was written, JSON or YAML; what was given next to it wins.
      let read;
      try { read = parseData(text); } catch (e) { throw refuse(400, 'proposal.file', `the file cannot be read: ${e.message}`, {}, { detail: e.message }); }
      if (!read || typeof read !== 'object' || Array.isArray(read)) throw refuse(400, 'proposal.body', `the file describes no ${kind}`);
      return proposals.propose(kind, agent, Object.assign({}, read, body));
    }));
  }
  app.agentRoute('GET', '/agent/crew/templates', coded(HttpError, async (req, res, query, agent) => proposals.templates(agent, query.get('id'))));
  app.agentRoute('GET', '/agent/crew/proposals', coded(HttpError, async (req, res, query, agent) => proposals.ofAgent(agent, query.get('id'))));

  app.agentRoute('GET', '/agent/crew', coded(HttpError, (req, res, query, agent) => agentView(agent.workspaceId)));
  const act = (path, action, handler) => app.agentRoute('POST', path, coded(HttpError, async (req, res, query, agent) => {
    const body = await app.readJson(req, BODY);
    try { return await handler(agent.workspaceId, body); } catch (e) {
      if (e instanceof HttpError) refused(agent.workspaceId, action, e);
      throw e;
    }
  }));
  act('/agent/crew/delegate', 'delegate', (ws, { to, brief, title, depends, fromBase }) =>
    dispatch.request('delegate', ws, { to, brief, title, depends, fromBase }));
  act('/agent/crew/spawn', 'spawn', (ws, { brief, title, depends, fromBase, agent, model }) =>
    dispatch.request('spawn', ws, { brief, title, depends, fromBase, agent, model }));
  act('/agent/crew/report', 'report', (ws, { text, task, uncommitted, force }) => dispatch.report(ws, { text, task, uncommitted, force }));
  act('/agent/crew/release', 'release', (ws, { to, which, force }) => release.byLead(ws, { to, which, force }));
  act('/agent/crew/say', 'say', (ws, { body }) => dispatch.say(ws, { text: body }));

  // Members of a mission that is running (or stopped, and still to report) coordinate without
  // a permission prompt, unless their crew says no. Asked when a session is started.
  app.agents.allowCrewCommands((workspaceId) => missions.all().some((m) => {
    const crew = (missions.isOpen(m) || m.status === 'stopped') && missions.entryOf(m, workspaceId) && crews.peek(m.crew);
    return !!crew && crew.autoAllowCrewCommands !== false;
  }));

  // An idle member is not waiting for the user unless the mission says so, and finishing a
  // turn is not news when the report goes to another agent.
  app.humanWaits.add((workspaceId) => missions.humanWaits(workspaceId));
  app.quietFinish.add((workspaceId) => missions.quietFinish(workspaceId));
  // After a reboot the agents of a finished or stopped mission stay stopped.
  app.keepStopped.add((workspaceId) => missions.settled(workspaceId));
  app.keepAwake.add((workspaceId) => missions.engaged(workspaceId));
  app.unattended.add((workspaceId) => missions.tracked().has(workspaceId));

  // ---- what happens elsewhere ------------------------------------------------

  app.events.on('workspace', (ws) => {
    if (ws.status === 'archived') missions.workspaceLost(ws.id, 'archived');
    else if (ws.status === 'error') missions.workspaceLost(ws.id, 'create.failed');
    else presence.kick();
  });
  app.events.on('workspace-removed', ({ id }) => {
    missions.workspaceLost(id, 'removed');
    presence.forget(id);
  });
  app.events.on('sessions', () => {
    presence.kick();
    dispatch.kick();
  });
  app.events.on('message', (message) => missions.messageSeen(message));
  app.events.on('check-run', (run) => missions.logCheck(run));
  app.events.on('project-removed', ({ id }) => {
    missions.dropProject(id);
    crews.dropProject(id);
  });
  app.events.on('shutdown', () => {
    dispatch.stop();
    release.stop();
    presence.stop();
    activity.stop();
  });

  // The mission (and member) names, for `ghostdev msg send <name>` and the status of a caller.
  function context(workspaceId) {
    try {
      const { m, entry } = dispatch.locate(workspaceId);
      return missions.isOpen(m) || m.status === 'stopped' ? { m, entry } : null;
    } catch (e) { return null; }
  }

  return {
    start() {
      missions.reconcile();
      presence.kick();
      dispatch.kick();
      release.kick();
      companies.start();
    },
    context,
    // Its agent was released: nobody reads what is typed there until it is woken.
    released: (ws) => release.entries(ws).some(({ entry }) => !!entry.released) && !release.reopened(ws),
    // A member of the caller's mission by name -> workspace id, or null.
    resolveName(workspaceId, name) {
      const here = context(workspaceId);
      if (!here) return null;
      const key = String(name).toLowerCase();
      const found = here.m.agents.find((a) => a.ws !== workspaceId && a.name.toLowerCase() === key);
      return found ? found.ws : null;
    },
    // The mission both are on, to file a direct message under it.
    missionOf(from, to) {
      const here = context(from);
      return here && missions.entryOf(here.m, to) ? here.m.id : null;
    },
    held: missions.held,
    delegated: missions.delegated,
    taskChanged: missions.taskChanged,
    taskRemoved: missions.taskRemoved,
    beforeComplete: missions.beforeComplete
  };
}

module.exports = { createCrewSystem };
