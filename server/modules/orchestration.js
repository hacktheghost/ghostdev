'use strict';
// Agents working together: fan-out (/fanout*), a task board per project (/tasks*), messages
// between agents and the user (/messages*), crews and their missions (/crews*), and the
// /agent/* routes the `ghostdev` CLI uses.
const { createValidators, refuser, coded, clip } = require('./orchestration/common');
const { createBoard } = require('./orchestration/board');
const { createMessages } = require('./orchestration/messages');
const { createDelivery } = require('./orchestration/delivery');
const { createFanout } = require('./orchestration/fanout');
const { registerAgentApi } = require('./orchestration/agent-api');
const { createCrewSystem } = require('./orchestration/crew-api');

const BODY = 64 * 1024;
const PROMPT_BODY = 512 * 1024;

exports.register = (app) => {
  const { HttpError } = app;
  const refuse = refuser(HttpError);
  const valid = createValidators(HttpError);

  const name = (id) => {
    if (id === 'human') return 'the user';
    const ws = app.workspaces.get(id);
    return ws ? ws.name : 'a deleted workspace';
  };
  const requireProject = (id) => {
    const project = app.projects.get(id);
    if (!project) throw refuse(404, 'project.notFound', 'no such project');
    return project.id;
  };
  // A workspace that can take work or messages in `project`.
  function member(id, project) {
    const ws = typeof id === 'string' ? app.workspaces.get(id) : null;
    if (!ws || (project !== undefined && ws.projectId !== project)) throw refuse(404, 'workspace.notFound', 'no such workspace in this project');
    if (ws.status === 'archived') throw refuse(409, 'workspace.archived', `the workspace "${ws.name}" is archived`, { archived: true }, { name: ws.name });
    return ws;
  }

  const messages = createMessages({ app, valid, name });
  let crews = null; // made below, once the board exists
  const isAssistant = (ws) => !!ws && ws.role === 'assistant';
  const delivery = createDelivery({
    app, messages, name, held: (m) => crews.held(m),
    // The user talks to the assistant, and the assistant writes for them.
    sender: (id) => (isAssistant(app.workspaces.get(id)) ? `"${clip(name(id), 40)}", the assistant your user talks to in ghostdev, on the user's behalf` : null)
  });
  messages.onSend(() => delivery.kick());

  // A note from the board to an agent; `from` is whoever caused it.
  function tell(from, to, text, code, params) {
    const ws = app.workspaces.get(to);
    if (from === to || !ws || ws.status === 'archived') return;
    messages.add({ project: ws.projectId, from, to, recipients: [to], body: text, kind: 'task', code, params });
  }

  const board = createBoard({
    app, valid, member, name, tell,
    changed: (task, from, by) => crews.taskChanged(task, from, by),
    removed: (task) => crews.taskRemoved(task),
    beforeComplete: (task, by) => crews.beforeComplete(task, by),
    delegated: (task) => crews.delegated(task)
  });
  const fanout = createFanout({ app, valid });
  if (app.access) app.access.provide('task', (id, view) => { try { return view.project(board.find(id).project); } catch (e) { return false; } });

  const others = (project, except) => app.workspaces.list()
    .filter((w) => w.projectId === project && w.id !== except && w.status !== 'archived' && !crews.released(w.id)).map((w) => w.id);

  // Who an agent in `ws` means by `to`: the user, everyone, or a peer by id, name or branch.
  function addressFromAgent(ws, to) {
    if (to === 'human') return { to, project: ws.projectId, recipients: ['human'] };
    if (isAssistant(ws)) return addressFromAssistant(ws, to);
    if (!ws.projectId) {
      throw refuse(409, 'workspace.noProject', 'this workspace belongs to no project: you can only write to "human"', { noProject: true });
    }
    if (to === 'all') {
      const recipients = others(ws.projectId, ws.id);
      if (!recipients.length) throw refuse(409, 'message.noRecipients', 'there is nobody else in this project', { noRecipients: true });
      return { to, project: ws.projectId, recipients };
    }
    const peers = app.workspaces.list().filter((w) => w.projectId === ws.projectId && w.id !== ws.id);
    // An id, then the name of a member of the same crew mission, then a workspace name or branch.
    let matches = peers.filter((w) => w.id === to);
    if (!matches.length) {
      const crewmate = crews.resolveName(ws.id, to);
      matches = peers.filter((w) => w.id === crewmate);
    }
    if (!matches.length) matches = peers.filter((w) => w.status !== 'archived' && (w.name === to || w.branch === to));
    if (matches.length > 1) {
      throw refuse(409, 'workspace.ambiguous', `several workspaces are called "${to}"; use an id`,
        { ambiguous: true, matches: matches.map((w) => w.id) }, { to: String(to) });
    }
    if (!matches.length) throw refuse(404, 'peer.notFound', 'no such workspace in this project (see: ghostdev peers)', {}, { to: String(to) });
    const target = member(matches[0].id, ws.projectId);
    if (crews.released(target.id)) {
      throw refuse(409, 'message.released', `"${target.name}" was released: its session is closed and nobody would read this. Its lead wakes it by delegating to it again`,
        { released: true }, { name: target.name });
    }
    return { to: target.id, project: ws.projectId, recipients: [target.id], mission: crews.missionOf(ws.id, target.id) };
  }

  // The assistant (the workspace with that role, see lib/agent-access.js) may write to any
  // workspace of any project, one at a time: by id, or by a name or branch that is unique.
  function addressFromAssistant(ws, to) {
    if (to === 'all') throw refuse(400, 'message.assistantAll', 'name one workspace: the assistant writes to one agent at a time', { field: 'to' });
    const all = app.workspaces.list().filter((w) => w.id !== ws.id);
    let matches = all.filter((w) => w.id === to);
    if (!matches.length) matches = all.filter((w) => w.status !== 'archived' && (w.name === to || w.branch === to));
    if (matches.length > 1) {
      throw refuse(409, 'workspace.ambiguous', `several workspaces are called "${to}"; use an id`,
        { ambiguous: true, matches: matches.map((w) => w.id) }, { to: String(to) });
    }
    if (!matches.length) throw refuse(404, 'peer.notFound', 'no such workspace (see: ghostdev assistant overview)', {}, { to: String(to) });
    const target = member(matches[0].id);
    return { to: target.id, project: target.projectId, recipients: [target.id] };
  }

  function addressFromHuman({ to, project }) {
    if (to === 'all') {
      const id = requireProject(project);
      const recipients = others(id);
      if (!recipients.length) throw refuse(409, 'message.noRecipients', 'the project has no active workspace', { noRecipients: true });
      return { to, project: id, recipients };
    }
    if (to === 'human') throw refuse(400, 'message.toHuman', 'choose an agent to write to', { field: 'to' });
    const ws = member(to, project || undefined);
    return { to: ws.id, project: ws.projectId, recipients: [ws.id] };
  }

  const get = (path, handler) => app.route('GET', path, coded(HttpError, (req, res, query) => handler(query)));
  const post = (path, handler, cap = BODY) => app.route('POST', path, coded(HttpError, async (req) => handler(await app.readJson(req, cap))));

  get('/fanout', (query) => fanout.list(query.get('project')));
  get('/fanout/get', (query) => fanout.detail(query.get('id')));
  post('/fanout/create', fanout.create, PROMPT_BODY);
  post('/fanout/pick', fanout.pick);
  post('/fanout/remove', fanout.ungroup);

  get('/tasks', (query) => board.list(query.get('project')));
  get('/tasks/get', (query) => board.view(board.find(query.get('id'))));
  post('/tasks/create', (body) => board.create('human', requireProject(body.project), body));
  // The user marking a task done is held to its workspace's checks too, unless they force it.
  async function gate(body) {
    const task = board.find(body.id);
    if (body.force === true || !task.assignee || task.status === 'done' || task.status === 'review') return;
    await app.beforeComplete.run({ task: board.view(task), workspaceId: task.assignee });
  }
  post('/tasks/update', async (body) => {
    if (body.status === 'done') await gate(body);
    return board.update(body);
  });
  // The user putting an agent on a task: the agent has to hear about it.
  post('/tasks/claim', (body) => {
    const task = board.find(body.id);
    const ws = member(body.ws, task.project).id;
    const before = task.version;
    const claimed = board.claim(ws, body);
    if (claimed.version !== before) {
      tell('human', ws, `Task ${claimed.id} "${clip(claimed.title, 80)}" is now yours. Read it with: ghostdev task show ${claimed.id}`,
        'task.claimed', { task: claimed.id, title: claimed.title });
    }
    return claimed;
  });
  post('/tasks/release', (body) => board.release(null, body));
  post('/tasks/complete', async (body) => {
    board.completable(null, body);
    await gate(body);
    return board.complete(null, body);
  });
  post('/tasks/approve', (body) => board.approve(body));
  post('/tasks/delete', (body) => board.remove(body));

  get('/messages', (query) => messages.list({ project: query.get('project'), ws: query.get('ws'), since: query.get('since'), limit: query.get('limit') }));
  post('/messages/send', (body) => messages.send('human', addressFromHuman(body), body.body));
  // The user has seen messages addressed to them: by id, or all of them (of one project).
  post('/messages/read', ({ ids, all, project }) => {
    if (all !== true && !Array.isArray(ids)) throw refuse(400, 'message.idsRequired', 'give ids or all:true', { field: 'ids' });
    const wanted = new Set(ids || []);
    return {
      read: messages.mark((m, r) => r.id === 'human' && (all === true ? !project || m.project === project : wanted.has(m.id)), { readAt: Date.now() })
    };
  });

  // A message on its way is typed into the agent: it has to be there.
  app.keepAwake.add((workspaceId) => messages.counts(workspaceId).queued > 0);
  crews = createCrewSystem({ app, board, messages, valid, tell });
  registerAgentApi({ app, board, messages, address: addressFromAgent, crews });

  // Keep references to workspaces and projects honest.
  const gone = (id) => {
    board.abandon(id);
    messages.dropRecipient(id);
    fanout.memberRemoved(id);
  };
  app.events.on('workspace-removed', ({ id }) => gone(id));
  // What waited for an archived workspace is set aside, and queued again if it comes back.
  const archived = (id) => {
    board.abandon(id);
    messages.undeliverable(id, 'workspace.archived');
  };
  app.events.on('workspace', (ws) => {
    if (ws.status === 'archived') return archived(ws.id);
    messages.revive(ws.id);
    delivery.kick();
  });
  app.events.on('project-removed', ({ id }) => {
    board.dropProject(id);
    messages.dropProject(id);
    fanout.dropProject(id);
  });
  app.events.on('sessions', () => delivery.kick());
  app.events.on('shutdown', () => delivery.stop());

  // Anything that changed while the server was not looking.
  for (const id of new Set([...board.assignees(), ...messages.recipients(), ...fanout.memberIds()])) {
    const ws = app.workspaces.get(id);
    if (!ws) gone(id);
    else if (ws.status === 'archived') archived(id);
    else messages.revive(id);
  }
  crews.start();
  delivery.kick();
};
