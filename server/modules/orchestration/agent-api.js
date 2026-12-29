'use strict';
// /agent/*: what the `ghostdev` CLI calls from inside a workspace session. The caller is the
// workspace its token belongs to; it sees and touches its own project only.
const { stateOf, refuser, coded } = require('./common');

const BODY = 64 * 1024;

function registerAgentApi({ app, board, messages, address, crews }) {
  const { HttpError } = app;
  const refuse = refuser(HttpError);

  const me = ({ workspaceId }) => {
    const ws = app.workspaces.get(workspaceId);
    if (!ws) throw refuse(401, 'agent.workspaceGone', 'this workspace no longer exists', { auth: true });
    return ws;
  };
  const projectOf = (ws) => {
    if (!ws.projectId) {
      throw refuse(409, 'workspace.noProject', 'this workspace belongs to no project, so it has no task board or peers', { noProject: true });
    }
    return ws.projectId;
  };
  const peersOf = (ws) => app.workspaces.list()
    .filter((w) => ws.projectId && w.projectId === ws.projectId && w.id !== ws.id && w.status !== 'archived');

  const get = (path, handler) => app.agentRoute('GET', path, coded(HttpError, (req, res, query, agent) => handler(me(agent), query)));
  const post = (path, handler) => app.agentRoute('POST', path, coded(HttpError, async (req, res, query, agent) => {
    const body = await app.readJson(req, BODY);
    return handler(me(agent), body); // looked up after the body: the workspace may be gone by now
  }));

  get('/agent/status', (ws) => {
    const project = ws.projectId ? app.projects.get(ws.projectId) : null;
    const tasks = project ? board.list(project.id) : [];
    const brief = (t) => ({ id: t.id, title: t.title, status: t.status, gate: t.gate, blockedBy: t.blockedBy });
    const crew = crews.context(ws.id);
    return {
      workspace: { id: ws.id, name: ws.name, branch: ws.branch, base: ws.base, status: ws.status, groupId: ws.groupId },
      mission: crew ? { id: crew.m.id, title: crew.m.title, status: crew.m.status, name: crew.entry.name, lead: crew.m.lead === ws.id } : null,
      project: project ? { id: project.id, name: project.name } : null,
      tasks: tasks.filter((t) => t.assignee === ws.id && t.status !== 'done').map(brief),
      ready: tasks.filter((t) => !t.assignee && !t.mission && t.status === 'todo' && !t.blockedBy.length).map(brief),
      unread: messages.unreadCount(ws.id),
      peers: peersOf(ws).length
    };
  });

  get('/agent/peers', async (ws) => {
    projectOf(ws);
    const sessions = await app.sessions.list();
    const tasks = board.list(ws.projectId);
    return peersOf(ws).map((w) => ({
      id: w.id, name: w.name, branch: w.branch, agent: w.agent, status: w.status, state: stateOf(sessions, w.id), groupId: w.groupId,
      tasks: tasks.filter((t) => t.assignee === w.id && t.status !== 'done').map((t) => ({ id: t.id, title: t.title, status: t.status }))
    }));
  });

  get('/agent/tasks', (ws) => board.list(projectOf(ws)));
  get('/agent/tasks/get', (ws, query) => board.view(board.find(query.get('id'), projectOf(ws))));
  post('/agent/tasks/add', (ws, { title, body, dependsOn, gate }) => board.create(ws.id, projectOf(ws), { title, body, dependsOn, gate }));
  post('/agent/tasks/claim', (ws, { id, version }) => board.claim(ws.id, { id, version }, projectOf(ws)));
  post('/agent/tasks/done', async (ws, { id, result, version }) => {
    // The board's own refusals first, then what the project requires (its checks).
    const task = board.completable(ws.id, { id, version }, projectOf(ws));
    await app.beforeComplete.run({ task, workspaceId: ws.id });
    return board.complete(ws.id, { id, result, version }, projectOf(ws));
  });
  post('/agent/tasks/block', (ws, { id, reason, version }) => board.block(ws.id, { id, reason, version }, projectOf(ws)));
  post('/agent/tasks/release', (ws, { id, version }) => board.release(ws.id, { id, version }, projectOf(ws)));

  // Listing is reading, unless peek=1. The answer still shows which were new.
  get('/agent/inbox', (ws, query) => {
    const list = messages.inbox(ws.id, { unread: query.get('unread') === '1' });
    if (query.get('peek') !== '1') {
      const ids = new Set(list.map((m) => m.id));
      messages.mark((m, r) => r.id === ws.id && ids.has(m.id), { readAt: Date.now() });
    }
    return list;
  });
  post('/agent/inbox/read', (ws, body) => {
    const ids = new Set(Array.isArray(body.ids) ? body.ids : []);
    return { read: messages.mark((m, r) => r.id === ws.id && (body.all === true || ids.has(m.id)), { readAt: Date.now() }) };
  });
  post('/agent/msg/send', (ws, { to, body }) => messages.send(ws.id, address(ws, to), body));

  // For the assistant only: what agents wrote to the user, in every project, never marked read.
  app.assistantRoute('GET', '/agent/assistant/messages', coded(HttpError, (req, res, query) => {
    const unread = query.get('unread') === '1';
    return messages.inbox('human', { unread, limit: 50 }).map((m) => Object.assign(m, { fromWorkspace: (app.workspaces.get(m.from) || {}).name || null }));
  }));
}

module.exports = { registerAgentApi };
