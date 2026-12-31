'use strict';
// Observability: a timeline per workspace of turns, tool calls, permission dialogs, subagents,
// files touched and usage. GET /timeline, /timeline/summary, /timeline/overview; SSE `timeline`.
const P = require('path');
const { createJournal } = require('./shared/journal');
const { createRecorder } = require('./timeline/recorder');
const { summarize } = require('./timeline/summary');

const KEEP = 4000;          // entries per workspace
const PER_SESSION = 1500;
const DAYS = 14;
const FEED_MS = 500;        // updates of an entry within this are sent once
const LIMIT = 200;
const MAX_LIMIT = 1000;
const WS_RE = /^[a-z0-9]{8}$/;
const SESSION_RE = /^gw-([a-z0-9]{8})-\d+$/;

// A busy span still open in the file belongs to a server that stopped meanwhile.
const repair = (items) => {
  for (const e of items) if (e.type === 'span' && e.end === null) Object.assign(e, { end: e.updated, durationMs: e.updated - e.at });
};

exports.register = (app, options = {}) => {
  const days = Number(app.cfg.env.GHOSTDEV_TIMELINE_DAYS) > 0 ? Number(app.cfg.env.GHOSTDEV_TIMELINE_DAYS) : DAYS;
  const journal = createJournal(P.join(app.cfg.stateDir, 'timeline'), {
    keep: KEEP, maxAgeMs: days * 24 * 3600 * 1000, group: { field: 's', max: PER_SESSION }, repair
  });

  const pending = new Map(); // entry -> event not yet sent
  let timer = null;
  function send() {
    timer = null;
    for (const event of pending.values()) app.events.emit('timeline', event);
    pending.clear();
  }
  function publish(entry) {
    pending.set(`${entry.ws} ${entry.id}`, { ws: entry.ws, s: entry.s, entry });
    if (!timer) timer = setTimeout(send, options.feedMs === undefined ? FEED_MS : options.feedMs).unref();
  }

  const paths = new Map(); // workspace -> its folder
  const pathOf = (ws) => {
    let path = paths.get(ws);
    if (!path) {
      const found = app.workspaces.get(ws);
      path = found && found.path;
      if (path) paths.set(ws, path);
    }
    return path || null;
  };
  const recorder = createRecorder({ journal, publish, pathOf });

  app.hooks.on((session, event) => recorder.hook(session, event));
  app.hooks.onStatusline((session, data) => recorder.statusline(session, data));
  app.events.on('sessions', (list) => recorder.sessions(list));
  app.events.on('workspace-removed', ({ id }) => {
    recorder.forget(id);
    paths.delete(id);
    return recorder.settled().then(() => journal.drop(id));
  });
  app.events.on('shutdown', ({ waitUntil }) => {
    recorder.close();
    clearTimeout(timer);
    pending.clear();
    waitUntil(recorder.settled().then(() => journal.flush()));
  });
  // Workspaces deleted while the server was not looking.
  journal.keys().then((keys) => Promise.all(keys.filter((id) => !app.workspaces.get(id)).map((id) => journal.drop(id))))
    .catch((e) => console.error(`[timeline] ${e.message}`));

  const fail = (status, message, code) => new app.HttpError(status, message, { code, params: {} });
  function workspace(id) {
    if (!id) throw fail(400, 'ws is required', 'timeline.wsRequired');
    const ws = WS_RE.test(id) ? app.workspaces.get(id) : null;
    if (!ws) throw fail(404, 'no such workspace', 'workspace.notFound');
    return ws;
  }
  async function entries(ws) {
    await recorder.settled();
    const log = await journal.open(ws);
    log.prune();
    return log.items;
  }
  // Map workspace -> Map session -> state, of what runs now.
  async function live() {
    const states = new Map();
    for (const s of await app.sessions.list()) {
      if (!s.workspaceId) continue;
      if (!states.has(s.workspaceId)) states.set(s.workspaceId, new Map());
      states.get(s.workspaceId).set(s.name, s.state);
    }
    return states;
  }

  app.route('GET', '/timeline', async (req, res, query) => {
    const session = query.get('s');
    const match = session ? SESSION_RE.exec(session) : null;
    if (session && !match) throw fail(400, 'invalid session name', 'timeline.session');
    const ws = workspace(match ? match[1] : query.get('ws')).id;
    const since = Number(query.get('since')) || 0;
    const limit = Math.min(Math.max(parseInt(query.get('limit'), 10) || LIMIT, 1), MAX_LIMIT);
    const types = query.get('types') ? new Set(query.get('types').split(',')) : null;
    const wanted = (e) => (!session || e.s === session) && e.updated > since && (!types || types.has(e.type));
    return (await entries(ws)).filter(wanted).slice(-limit);
  });

  app.route('GET', '/timeline/summary', async (req, res, query) => {
    const ws = workspace(query.get('ws')).id;
    const [items, states] = await Promise.all([entries(ws), live()]);
    return Object.assign({ ws }, summarize(items, { live: states.get(ws), waits: app.humanWaits.of(ws) }));
  });

  // One row per active workspace of a project (or of all of them), for a dashboard.
  app.route('GET', '/timeline/overview', async (req, res, query) => {
    const project = query.get('project');
    const list = app.workspaces.list()
      .filter((w) => w.status !== 'archived' && (!project || project === 'all' || w.projectId === project));
    const states = await live();
    return Promise.all(list.map(async (w) => {
      const s = summarize(await entries(w.id), { live: states.get(w.id), waits: app.humanWaits.of(w.id) });
      return {
        ws: w.id, name: w.name, projectId: w.projectId, agent: w.agent, status: w.status, source: s.source,
        lastActivity: s.lastActivity, turns: s.turns.total, failures: s.tools.failed + s.turns.error, filesTouched: s.filesTouched,
        costUsd: s.usage.costUsd, busyMs: s.busyMs, waitingMs: s.waitingMs, idleMs: s.idleMs, waitingNow: s.waitingNow,
        waitingFor: s.waitingFor
      };
    }));
  });

  return { recorder, journal };
};
