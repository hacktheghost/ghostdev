'use strict';
// A structured view of what an agent did in a session: prompts, replies, reasoning, tool calls
// with their results, file edits, questions and permission requests, read from the agent's own
// transcript. GET /chat/sessions, /chat/steps, /chat/step; SSE `chat`. See docs/chat.md.
const fsp = require('fs').promises;
const P = require('path');
const crypto = require('crypto');
const { inside } = require('../lib/paths');
const adapters = require('./chat/adapters');
const { createTail } = require('./chat/reader');
const { createLog, REF } = require('./chat/log');
const { line } = require('./chat/text');

const PARSER = 1;            // part of every cursor: raise it when steps change shape
const MAX_STEPS = 5000;      // kept per session, the newest
const MAX_OPEN = 12;         // sessions parsed and held in memory
const IDLE_MS = 15 * 60000;  // an open session nobody asked about is dropped after this
const MAX_KNOWN = 500;
const FEED_MS = 400;         // at most one `chat` event per session in this time
const SETTLE_MS = 1200;      // the transcript is written a moment after the hook
const SETTLE_TRIES = 3;
const WATCH_MS = 1000;       // open sessions without hooks are checked at this cadence
const LIMIT = 100;
const MAX_LIMIT = 500;
const DETAIL = 65536;        // characters of each field of a step's detail
const MAX_DETAIL = 524288;
const SESSION_RE = /^gw-([a-z0-9]{8})-[1-9]\d{0,5}$/;
const WS_RE = /^[a-z0-9]{8}$/;
const STEP_RE = /^[A-Za-z0-9_.~-]{1,120}$/;
const CURSOR_RE = /^([a-f0-9]{10})\.(\d{1,15})$/;
const TYPES = new Set(['user', 'assistant', 'thinking', 'tool', 'question', 'system', 'unknown']);
// Hook events after which a permission dialog of the main agent is no longer open.
const MOVED_ON = new Set(['UserPromptSubmit', 'Stop', 'StopFailure', 'Interrupt', 'SessionStart', 'SessionEnd']);
const LIVE_STATES = new Set(['busy', 'input', 'perms']);

const under = (root, file) => inside(root, file) && P.resolve(root) !== P.resolve(file);

exports.register = (app, options = {}) => {
  const feedMs = options.feedMs === undefined ? FEED_MS : options.feedMs;
  const settleMs = options.settleMs === undefined ? SETTLE_MS : options.settleMs;
  const watchMs = options.watchMs === undefined ? WATCH_MS : options.watchMs;
  const maxSteps = options.maxSteps || MAX_STEPS;
  const maxOpen = options.maxOpen || MAX_OPEN;
  const fail = (status, message, code, params = {}) => new app.HttpError(status, message, { code, params });

  // session -> { ws, agent, adapter, path, id, at }: learnt from hooks or workspace records.
  const known = new Map(Object.entries(app.store.get('transcripts') || {}));
  const open = new Map();     // session -> what was read of its transcript
  const asking = new Map();   // session -> permission requests on screen
  const feeds = new Map();    // session -> { timer, tries, size, version, pending }
  let watchTimer = null;
  let closed = false;

  function persist() {
    while (known.size > MAX_KNOWN) known.delete(known.keys().next().value);
    app.store.set('transcripts', Object.fromEntries(known));
  }
  function forget(session) {
    const feed = feeds.get(session);
    if (feed) clearTimeout(feed.timer);
    feeds.delete(session);
    open.delete(session);
    asking.delete(session);
    return known.delete(session);
  }

  const workspacePath = (wsId) => {
    if (app.workspaces.path) {
      try { return app.workspaces.path(wsId); } catch (e) { return null; }
    }
    const ws = app.workspaces.get(wsId);
    return (ws && ws.path) || null;
  };

  // ---- where a session's transcript is --------------------------------------

  // Claude Code sessions of an extra account (lib/accounts.js) keep their transcripts in that
  // account's folder: <state>/accounts/claude/<account>/projects.
  const accountsDir = P.join(P.resolve(app.cfg.stateDir || '.'), 'accounts');
  const providersDir = P.join(P.resolve(app.cfg.stateDir || '.'), 'providers');
  function rootOf(adapter, path) {
    const [id, account, folder] = P.relative(accountsDir, path).split(P.sep);
    if (adapter.id === 'claude' && id === 'claude' && /^[a-z0-9]{8}$/.test(account || '') && folder === 'projects') return P.join(accountsDir, id, account, folder);
    // Those of a model provider (lib/providers), in the folder it has for the CLI.
    const [provider, driver, own] = P.relative(providersDir, path).split(P.sep);
    if (adapter.id === 'claude' && driver === 'claude' && own === 'projects' && app.providers && app.providers.has(provider)) return P.join(providersDir, provider, driver, own);
    return adapter.root(app.cfg.env);
  }

  // Only a path under the agent's own directory is ever remembered, and it is checked again,
  // with links resolved, each time it is opened.
  function remember({ session, workspaceId, agent }, adapter, found) {
    const path = P.resolve(found.path);
    if (!P.isAbsolute(found.path) || !under(rootOf(adapter, path), path)) return false;
    const before = known.get(session);
    if (before && before.path === path) return false;
    known.delete(session);
    known.set(session, { ws: workspaceId, agent: line(agent, 60), adapter: adapter.id, path, id: found.id, at: Date.now() });
    open.delete(session); // /clear and --resume continue in another file
    persist();
    return true;
  }

  async function confined(record) {
    const adapter = adapters.byId(record.adapter);
    if (!adapter) return null;
    try {
      const [root, file] = await Promise.all([fsp.realpath(rootOf(adapter, record.path)), fsp.realpath(record.path)]);
      return under(root, file) && file.endsWith('.jsonl') ? { adapter, file } : null;
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR' || e.code === 'EACCES' || e.code === 'ELOOP') return null;
      throw e;
    }
  }

  function adapterForInfo(info) {
    if (!info || (!info.agent && !info.cmd)) return null;
    const def = info.agent && app.agents && app.agents.get ? app.agents.get(info.agent) : (info.agent ? { id: info.agent } : null);
    return adapters.forAgent(def, info.cmd);
  }

  async function listSessions() {
    if (!app.sessions || typeof app.sessions.list !== 'function') return [];
    try { return (await app.sessions.list()) || []; } catch (e) { return []; }
  }

  const ofWorkspace = (list, wsId) => list.filter((s) => s && (s.workspaceId === wsId || String(s.name).startsWith(`gw-${wsId}-`)));
  const polledIn = (items) => {
    const matched = [];
    for (const info of items) {
      const adapter = adapterForInfo(info);
      if (adapter && adapter.locate && SESSION_RE.test(String(info.name))) matched.push({ info, adapter });
    }
    return matched;
  };

  // Discovers or updates non-hook transcripts (such as Antigravity) for a workspace's sessions.
  // `hint` is a session list the caller already has: it only says which adapters to ask.
  //
  // Which conversation a folder is on is read first and the sessions are listed after it, one
  // run at a time per workspace. The other order pairs a session list from before a second
  // session started with a conversation that second session has just begun, and hands that
  // conversation to the first session for good: nothing corrects a remembered session that is
  // no longer the newest live one. This order can at worst give a new session the previous
  // conversation until the next look, which does correct it.
  const syncing = new Map(); // workspace id -> the run in flight
  function syncNonHook(wsId, hint) {
    const run = () => syncOnce(wsId, hint);
    const next = (syncing.get(wsId) || Promise.resolve()).then(run, run);
    syncing.set(wsId, next);
    const done = () => { if (syncing.get(wsId) === next) syncing.delete(wsId); };
    next.then(done, done);
    return next;
  }
  async function syncOnce(wsId, hint) {
    const cwd = workspacePath(wsId);
    if (!cwd) return false;
    const asked = new Set(polledIn(ofWorkspace(hint || await listSessions(), wsId)).map((m) => m.adapter));
    if (!asked.size) return false;
    const located = new Map();
    for (const adapter of asked) located.set(adapter.id, await adapter.locate({ env: app.cfg.env, cwd }));
    const matched = polledIn(ofWorkspace(await listSessions(), wsId)).filter((m) => located.has(m.adapter.id));
    let changed = false;
    // The state of the session is read from the same record: when that one is known, it is the one.
    for (const { info, adapter } of matched.slice()) {
      const where = app.sessions && app.sessions.transcript ? app.sessions.transcript(info.name) : null;
      if (!where || where.adapter !== adapter.id) continue;
      if (!closed && remember({ session: info.name, workspaceId: wsId, agent: info.agent || adapter.id }, adapter, where)) changed = true;
      matched.splice(matched.findIndex((m) => m.info === info), 1);
    }
    // If several sessions share one workspace, only an unremembered one or the newest live one updates.
    const newestLive = new Map();
    for (const m of matched) {
      if (LIVE_STATES.has(m.info.state)) newestLive.set(m.adapter.id, m.info.name);
    }
    for (const { info, adapter } of matched) {
      if (closed) break;
      if (known.has(info.name) && newestLive.get(adapter.id) !== info.name) continue;
      const found = located.get(adapter.id);
      if (found && remember({ session: info.name, workspaceId: wsId, agent: info.agent || adapter.id }, adapter, found)) changed = true;
    }
    return changed;
  }

  // ---- reading --------------------------------------------------------------

  function evict(now) {
    for (const [session, state] of open) {
      if (open.size > maxOpen || now - state.used > IDLE_MS) open.delete(session);
      else break; // the map is kept in order of use
    }
  }

  function fresh(state) {
    state.log = createLog({ max: maxSteps });
    state.parser = state.adapter.createParser({ cwd: workspacePath(state.record.ws) || '' });
    state.lines = {};
    state.metaChecked = false;
    state.generation++;
  }

  // Reads what was appended since the last time. One read at a time per session.
  function refresh(state) {
    const run = async () => {
      const started = process.hrtime.bigint();
      const result = await state.tail.read({
        onReset: () => fresh(state),
        onLine(buffer, ref) {
          const kind = state.parser.line(buffer, ref, state.log);
          state.lines[kind] = (state.lines[kind] || 0) + 1;
        }
      });
      if (!result) { state.missing = true; return state; }
      state.missing = false;
      state.size = result.size;
      state.epoch = crypto.createHash('sha1').update(`${PARSER}\n${state.file}\n${result.ident}\n${state.generation}\n${maxSteps}`).digest('hex').slice(0, 10);
      if (result.bytes) state.read = { bytes: result.bytes, ms: Math.round(Number(process.hrtime.bigint() - started) / 1e4) / 100 };
      if (state.adapter.meta && !state.log.meta.title && state.record.id && (result.bytes || !state.metaChecked)) {
        state.metaChecked = true;
        const extra = await state.adapter.meta({ env: app.cfg.env, id: state.record.id }).catch(() => null);
        if (extra && extra.title) state.log.meta.title = extra.title;
      }
      return state;
    };
    state.busy = state.busy.then(run, run);
    return state.busy;
  }

  function ensureWatch() {
    if (closed || watchTimer || !(watchMs > 0)) return;
    const anyPolled = [...open.values()].some((st) => !!st.adapter.locate);
    if (!anyPolled) return;
    watchTimer = setTimeout(async () => {
      watchTimer = null;
      if (closed) return;
      evict(Date.now());
      const watched = [...open.values()].filter((st) => !!st.adapter.locate);
      if (!watched.length) return;
      const wsIds = new Set(watched.map((st) => st.record.ws));
      const list = await listSessions();
      for (const wsId of wsIds) await syncNonHook(wsId, list);
      for (const st of watched) poke(st.session);
      ensureWatch();
    }, watchMs);
    if (watchTimer.unref) watchTimer.unref();
  }

  // The session's state, read up to now; null when it has no transcript (yet).
  async function load(session, { touch = true } = {}) {
    const record = known.get(session);
    if (!record) return null;
    let state = open.get(session);
    if (!state) {
      if (!touch) return null;
      const where = await confined(record);
      if (!where) return null;
      state = open.get(session);
      if (!state) {
        state = { session, record, adapter: where.adapter, file: where.file, tail: createTail(where.file, options.tail), busy: Promise.resolve(), generation: 0, used: 0 };
        fresh(state);
        open.set(session, state);
      }
    }
    if (touch) {
      state.used = Date.now();
      open.delete(session);
      open.set(session, state);
      evict(state.used);
    }
    await refresh(state);
    if (touch && !state.missing && state.adapter.locate) {
      const feed = feedOf(session);
      if (feed.version === null) {
        Object.assign(feed, { epoch: state.epoch, version: state.log.version, pending: pendingOf(session, state).length });
      }
      ensureWatch();
    }
    return state.missing ? null : state;
  }

  // ---- what waits for the user ------------------------------------------------

  function pendingOf(session, state) {
    const out = [];
    const taken = new Set();
    const steps = state ? state.log.steps : [];
    const list = asking.get(session) || [];
    for (const p of list.slice()) {
      let step = p.stepId && state ? state.log.get(p.stepId) : null;
      if (!step && state) {
        for (let i = steps.length - 1; i >= 0 && i >= steps.length - 300 && !step; i--) {
          const s = steps[i];
          if ((s.type === 'tool' || s.type === 'question') && s.tool === p.tool && !taken.has(s.id)
            && (s.status === 'running' || s.status === 'pending') && s[REF].key === p.key) step = s;
        }
        if (step) p.stepId = step.id;
      }
      // The call has a result: the dialog was answered, whatever the hooks said.
      if (step && step.status !== 'running' && step.status !== 'pending') { list.splice(list.indexOf(p), 1); continue; }
      if (step) taken.add(step.id);
      out.push({ kind: p.kind, tool: p.tool, title: p.title, at: p.at, stepId: step ? step.id : null, subagent: p.agent !== null });
    }
    // Questions the hooks did not tell about (the server started after they were asked).
    if (state && known.get(session) && !state.ended) {
      for (let i = steps.length - 1; i >= 0 && steps[i].turn === state.log.turn; i--) {
        const s = steps[i];
        if (s.type === 'question' && s.status === 'pending' && !taken.has(s.id)) {
          out.push({ kind: s.kind, tool: s.tool, title: s.kind === 'plan' ? line(s.plan, 160) : line(s.questions[0] && s.questions[0].question, 160), at: s.at, stepId: s.id, subagent: false });
        }
      }
    }
    return out.sort((a, b) => a.at - b.at);
  }

  // ---- telling the browser, a few times a second at most -----------------------

  function feedOf(session) {
    let feed = feeds.get(session);
    if (!feed) { feed = { timer: null, tries: 0, size: null, version: null, pending: 0, dirty: false }; feeds.set(session, feed); }
    return feed;
  }
  function poke(session, { dirty = false } = {}) {
    if (closed || !known.has(session)) return;
    const feed = feedOf(session);
    feed.tries = SETTLE_TRIES;
    if (dirty) feed.dirty = true;
    if (!feed.timer) feed.timer = setTimeout(() => report(session), feedMs).unref();
  }
  async function report(session) {
    const feed = feeds.get(session);
    const record = known.get(session);
    if (!feed || !record || closed) return;
    let changed = feed.dirty;
    feed.dirty = false;
    const event = { s: session, ws: record.ws, cursor: null, changed: 0, pending: 0 };
    try {
      const state = await load(session, { touch: false });
      if (state) {
        // Somebody is looking at this one: say how much is new.
        const version = state.log.version;
        const since = feed.epoch === state.epoch && feed.version !== null ? feed.version : 0;
        if (feed.epoch !== state.epoch || version !== feed.version) changed = true;
        event.cursor = `${state.epoch}.${version}`;
        event.changed = state.log.steps.reduce((n, s) => n + (s.rev > since ? 1 : 0), 0);
        event.pending = pendingOf(session, state).length;
        Object.assign(feed, { epoch: state.epoch, version });
      } else {
        // Nobody is: whether the file grew is all that is worth finding out.
        const size = await fsp.stat(record.path).then((st) => st.size, () => null);
        if (size !== feed.size) changed = true;
        feed.size = size;
        event.pending = pendingOf(session, null).length;
      }
      if (event.pending !== feed.pending) changed = true;
      feed.pending = event.pending;
    } catch (e) { console.error(`[chat] ${session}: ${e.message}`); }
    if (closed || feeds.get(session) !== feed) return;
    // Keep looking while it changes, then a few more times: the file lags behind the hooks.
    if (changed) app.events.emit('chat', event);
    feed.tries = changed ? SETTLE_TRIES : feed.tries - 1;
    feed.timer = feed.tries > 0 ? setTimeout(() => report(session), changed ? feedMs : settleMs).unref() : null;
  }

  // ---- hooks and non-hook session updates ------------------------------------

  app.hooks.on((who, event) => {
    if (!event || typeof event !== 'object' || !SESSION_RE.test(String(who.session))) return;
    const adapter = adapters.forHooks();
    const found = adapter.fromHook(event);
    if (found) remember(who, adapter, found);
    const name = event.hook_event_name;
    const agent = typeof event.agent_id === 'string' ? event.agent_id : null;
    const list = asking.get(who.session) || [];
    let dirty = false;
    if (name === 'PermissionRequest' && typeof event.tool_name === 'string') {
      const tool = line(event.tool_name, 100);
      const key = adapter.callKey(tool, event.tool_input);
      const kind = tool === 'AskUserQuestion' ? 'question' : tool === 'ExitPlanMode' ? 'plan' : 'permission';
      if (!list.some((p) => p.key === key && p.tool === tool && p.agent === agent)) {
        const i = event.tool_input && typeof event.tool_input === 'object' ? event.tool_input : {};
        const subject = [i.description, i.command, i.file_path, i.url, i.pattern, i.query].find((v) => typeof v === 'string' && v) || '';
        list.push({ kind, tool, key, agent, title: line(subject, 160), at: Date.now(), stepId: null });
        asking.set(who.session, list.slice(-20));
        dirty = true;
      }
    } else if (list.length) {
      let left = list;
      if (name === 'PostToolUse' || name === 'PostToolUseFailure' || name === 'PermissionDenied') {
        const key = adapter.callKey(line(event.tool_name, 100), event.tool_input);
        left = list.filter((p) => !(p.key === key && p.agent === agent));
      } else if (name === 'SubagentStop') left = list.filter((p) => p.agent !== agent);
      // The main agent went on: its dialogs are gone, those of its subagents may not be.
      else if (!agent && MOVED_ON.has(name)) left = name.startsWith('Session') ? [] : list.filter((p) => p.agent !== null);
      if (left.length !== list.length) {
        dirty = true;
        if (left.length) asking.set(who.session, left); else asking.delete(who.session);
      }
    }
    if (name === 'SessionEnd' && !agent) { const state = open.get(who.session); if (state) state.ended = true; }
    poke(who.session, { dirty });
  });

  app.events.on('sessions', (list) => {
    if (closed || !Array.isArray(list)) return;
    const wsIds = new Set();
    for (const s of list) {
      if (!s || !s.workspaceId || !SESSION_RE.test(String(s.name))) continue;
      const adapter = adapterForInfo(s);
      if (adapter && adapter.locate) wsIds.add(s.workspaceId);
    }
    if (!wsIds.size) return;
    Promise.all([...wsIds].map(async (wsId) => {
      await syncNonHook(wsId, list);
      for (const s of list) {
        const rec = s && known.get(s.name);
        const ad = rec && adapters.byId(rec.adapter);
        if (ad && ad.locate) poke(s.name);
      }
    })).catch(() => {});
  });

  app.events.on('workspace-removed', ({ id }) => {
    let any = false;
    for (const [session, record] of known) if (record.ws === id) any = forget(session) || any;
    if (any) persist();
  });
  app.events.on('shutdown', () => {
    closed = true;
    clearTimeout(watchTimer);
    watchTimer = null;
    for (const feed of feeds.values()) clearTimeout(feed.timer);
    feeds.clear();
  });
  // Workspaces deleted while the server was not looking.
  {
    let any = false;
    for (const [session, record] of known) if (!record || !app.workspaces.get(record.ws)) any = forget(session) || any;
    if (any) persist();
  }

  // ---- routes ----------------------------------------------------------------

  function sessionOf(query) {
    const session = query.get('s');
    const match = session ? SESSION_RE.exec(session) : null;
    if (!match) throw fail(400, 'invalid session name', 'chat.session');
    const ws = app.workspaces.get(match[1]);
    if (!ws) throw fail(404, 'no such workspace', 'workspace.notFound');
    return { session, ws };
  }
  async function stateOf(query) {
    const { session, ws } = sessionOf(query);
    await syncNonHook(ws.id);
    const state = await load(session);
    if (!state) throw fail(404, 'this session has no transcript', known.has(session) ? 'chat.transcriptMissing' : 'chat.noTranscript');
    return { session, ws, state };
  }

  // The sessions of a workspace that have a transcript, newest first.
  app.route('GET', '/chat/sessions', async (req, res, query) => {
    const id = query.get('ws');
    if (!id) throw fail(400, 'ws is required', 'chat.wsRequired');
    if (!WS_RE.test(id) || !app.workspaces.get(id)) throw fail(404, 'no such workspace', 'workspace.notFound');
    await syncNonHook(id);
    const mine = [...known].filter(([, record]) => record.ws === id).reverse();
    return Promise.all(mine.map(async ([session, record]) => {
      const where = await confined(record);
      const stat = where ? await fsp.stat(where.file).catch(() => null) : null;
      return {
        s: session, agent: record.agent, adapter: record.adapter, available: !!stat, size: stat ? stat.size : null,
        updated: stat ? Math.round(stat.mtimeMs) : null, pending: pendingOf(session, open.get(session) || null).length
      };
    }));
  });

  app.route('GET', '/chat/steps', async (req, res, query) => {
    const { session, ws, state } = await stateOf(query);
    const log = state.log;
    const limit = Math.min(Math.max(parseInt(query.get('limit'), 10) || LIMIT, 1), MAX_LIMIT);
    const types = query.get('types') ? new Set(query.get('types').split(',').filter((t) => TYPES.has(t))) : null;
    const wanted = (s) => !types || types.has(s.type);
    const cursor = (version) => `${state.epoch}.${version}`;
    const after = query.get('after');
    const before = query.get('before');
    const out = {
      s: session, ws: ws.id, agent: state.record.agent, adapter: state.adapter.id, cursor: cursor(log.version), reset: false,
      steps: [], more: false, total: log.seq, first: log.steps.length ? log.steps[0].seq : null,
      pending: pendingOf(session, state), // What Claude Code says a provider's model cost is Anthropic's price: ours instead.
      usage: Object.assign({ costUsd: app.providers && app.providers.has(state.record.agent) ? app.providers.sessionCost(state.record.agent, session) : log.meta.costUsd }, log.usage),
      meta: { title: log.meta.title, model: log.meta.model, permissionMode: log.meta.permissionMode },
      transcript: { size: state.size, lines: state.lines }
    };
    const match = after ? CURSOR_RE.exec(after) : null;
    if (after && !match) throw fail(400, 'invalid cursor', 'chat.cursor');
    if (match && match[1] === state.epoch && Number(match[2]) <= log.version) {
      // What changed since the cursor, oldest change first.
      const since = Number(match[2]);
      const changed = log.steps.filter((s) => s.rev > since && wanted(s)).sort((a, b) => a.rev - b.rev);
      out.steps = changed.slice(0, limit);
      out.more = changed.length > limit;
      if (out.more) out.cursor = cursor(out.steps[out.steps.length - 1].rev);
      return out;
    }
    // The cursor is of another transcript, or of steps as an older server made them.
    if (match) out.reset = true;
    let upTo = log.steps.length;
    if (before && !match) {
      const seq = parseInt(before, 10);
      if (!(seq > 0) || String(seq) !== before) throw fail(400, 'invalid before', 'chat.before');
      upTo = log.steps.findIndex((s) => s.seq >= seq);
      if (upTo === -1) upTo = log.steps.length;
      out.cursor = null; // a page of history says nothing about what is new
    }
    const page = [];
    let i = upTo - 1;
    for (; i >= 0 && page.length < limit; i--) if (wanted(log.steps[i])) page.push(log.steps[i]);
    for (; i >= 0 && !out.more; i--) if (wanted(log.steps[i])) out.more = true;
    out.steps = page.reverse();
    return out;
  });

  app.route('GET', '/chat/step', async (req, res, query) => {
    const { session, state } = await stateOf(query);
    const id = query.get('id');
    if (!id || !STEP_RE.test(id)) throw fail(400, 'invalid step id', 'chat.stepId');
    const step = state.log.get(id);
    if (!step) throw fail(404, 'no such step', 'chat.stepNotFound');
    const max = Math.min(Math.max(parseInt(query.get('max'), 10) || DETAIL, 1), MAX_DETAIL);
    const full = await state.adapter.detail(step, (ref) => state.tail.range(ref), max);
    return Object.assign({ s: session }, step, { detail: full });
  });

  if (app.conversations) {
    const reading = async (session) => {
      const info = known.has(session) ? null : (await listSessions()).find((s) => s.name === session);
      if (info && info.workspaceId) await syncNonHook(info.workspaceId);
      return load(session);
    };
    app.conversations.provide({
      async read(session) {
        const state = await reading(session);
        return state && { steps: structuredClone(state.log.steps), model: state.log.meta.model, title: state.log.meta.title };
      },
      async text(session, id) {
        const state = await reading(session);
        const step = state && state.log.get(id);
        const found = step && await state.adapter.detail(step, (ref) => state.tail.range(ref), DETAIL);
        return found && found.text ? found.text.text : null;
      }
    });
  }

  return { known, open, poke };
};
