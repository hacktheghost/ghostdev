'use strict';
// Ghost, the assistant: one session of one of the user's own agent CLIs, in a folder of its
// own below the state directory, that the user talks to about everything else. No model is
// called from here and no key is used: the agent is what the user already has.
//
// For the interface: GET /assistant, POST /assistant/open, /restart, /stop, /settings, /confirm,
// and the `assistant` event. For the Ghost session only (the assistant capability, see
// lib/agent-access.js): /agent/assistant/*. See docs/assistant.md.
const P = require('path');
const crypto = require('crypto');
const { writeHome } = require('./assistant/brief');
const { redact } = require('./shared/redact');

const ROLE = 'assistant';
const NAME = 'Ghost';
const BODY = 64 * 1024;
const PROMPT_BODY = 512 * 1024;
const CONFIRM_MS = 10 * 60 * 1000;  // an unanswered request is dropped after this
const MAX_CONFIRM = 10;             // requests waiting for the user at once
const RESUME_CHECK_MS = 6000;       // an agent that cannot resume has exited by then
const PEEK_CHARS = 12000;
const CONVERSATION_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
// Tried in this order when the user chose none: first those the chat view can read.
const PREFERRED = ['claude', 'antigravity', 'codex', 'gemini', 'opencode', 'copilot', 'qwen', 'kiro', 'pi'];
const ACTIONS = new Set(['kill', 'archive']);

const clip = (text, max) => { const s = String(text == null ? '' : text); return s.length > max ? `${s.slice(0, max - 1)}…` : s; };
const oneLine = (text) => String(text == null ? '' : text).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();

exports.register = (app, options = {}) => {
  const { HttpError } = app;
  const refuse = (status, code, message, params = {}, flags = {}) => new HttpError(status, message, Object.assign({ code, params }, flags));
  const number = (key, fallback) => (Number(app.cfg.env[key]) >= 0 && app.cfg.env[key] !== undefined && app.cfg.env[key] !== '' ? Number(app.cfg.env[key]) : fallback);
  const resumeCheckMs = options.resumeCheckMs === undefined ? number('GHOSTDEV_ASSISTANT_RESUME_MS', RESUME_CHECK_MS) : options.resumeCheckMs;
  const confirmMs = options.confirmMs === undefined ? number('GHOSTDEV_ASSISTANT_CONFIRM_MS', CONFIRM_MS) : options.confirmMs;
  const home = P.join(app.cfg.stateDir, 'assistant', 'home');

  // { enabled, agent, permission, model, workspaceId, opened, agentUsed, conversation }
  const state = Object.assign({ enabled: true, agent: null, permission: null, model: null, workspaceId: null, opened: false, agentUsed: null, conversation: null },
    app.store.get('state') || {});
  const persist = () => app.store.set('state', Object.assign({}, state));
  const confirmations = new Map(); // id -> request
  const timers = new Set();
  let starting = false;
  let lastError = null; // { code, message } of the last start that failed
  let chain = Promise.resolve(); // one start, stop or restart at a time
  let stopped = false;
  const serial = (work) => { const run = chain.then(work); chain = run.catch(() => {}); return run; };
  const later = (ms, fn) => {
    const timer = setTimeout(() => { timers.delete(timer); if (!stopped) fn(); }, ms);
    if (timer.unref) timer.unref();
    timers.add(timer);
  };

  const own = () => {
    const ws = state.workspaceId ? app.workspaces.get(state.workspaceId) : null;
    return ws && ws.role === ROLE ? ws : null;
  };
  const isOwn = (workspaceId) => !!workspaceId && workspaceId === state.workspaceId;

  // ---- which agent ----------------------------------------------------------

  async function pickAgent() {
    const list = await app.agents.list();
    const usable = list.filter((a) => a.id !== 'shell' && a.available);
    if (state.agent) {
      const chosen = list.find((a) => a.id === state.agent);
      if (!chosen) throw refuse(409, 'assistant.agentGone', 'the agent chosen for Ghost no longer exists: choose another in the settings', {}, { agent: true });
      if (!chosen.available) throw refuse(409, 'assistant.agentMissing', `${chosen.name} is not installed: choose another agent for Ghost in the settings`, { agent: chosen.name }, { agent: true });
      return chosen;
    }
    const rank = (a) => { const i = PREFERRED.indexOf(a.id); return i < 0 ? PREFERRED.length + (a.builtin ? 0 : 1) : i; };
    const first = usable.sort((a, b) => rank(a) - rank(b))[0];
    if (!first) throw refuse(409, 'assistant.noAgent', 'no agent CLI is installed: Ghost is a session of one of your agents', {}, { agent: true });
    return first;
  }

  // ---- sessions of the home workspace -------------------------------------

  async function liveSessions() {
    if (!state.workspaceId) return [];
    return (await app.sessions.running()).filter((r) => r.workspaceId === state.workspaceId).map((r) => r.session)
      .sort((a, b) => Number(a.split('-').pop()) - Number(b.split('-').pop()));
  }
  async function allSessions() {
    if (!state.workspaceId) return [];
    return (await app.sessions.list()).filter((s) => s.workspaceId === state.workspaceId).map((s) => s.name);
  }
  async function killAll() {
    for (const name of await allSessions()) {
      try { await app.sessions.kill(name); } catch (e) { if (e.status !== 404) throw e; }
    }
  }

  async function status() {
    const ws = own();
    const live = ws ? await liveSessions() : [];
    const session = live.length ? live[live.length - 1] : null;
    let agentUsed = state.agentUsed;
    let problem = lastError;
    if (!session) {
      try { agentUsed = (await pickAgent()).id; } catch (e) { problem = { code: (e.extra && e.extra.code) || 'assistant.failed', message: e.message }; agentUsed = null; }
    }
    const phase = !state.enabled ? 'disabled' : starting ? 'starting' : session ? 'running' : state.opened ? 'stopped' : 'unopened';
    return {
      enabled: !!state.enabled, opened: !!state.opened, state: phase, name: NAME,
      agent: state.agent, agentUsed, permission: state.permission, model: state.model,
      workspaceId: ws ? ws.id : null, session,
      // The settings changed since the running session was started.
      restartNeeded: !!session && (!!state.agent && state.agent !== state.agentUsed),
      error: session || !state.enabled ? null : problem,
      confirmations: pendingConfirmations()
    };
  }
  let announcing = false;
  function announce() {
    if (announcing || stopped) return;
    announcing = true;
    setImmediate(async () => {
      announcing = false;
      if (stopped) return;
      try { app.events.emit('assistant', await status()); } catch (e) { /* the next change tells */ }
    });
  }

  // ---- lifecycle ------------------------------------------------------------

  async function begin({ fresh = false } = {}) {
    if (!state.enabled) throw refuse(409, 'assistant.disabled', 'Ghost is turned off in the settings', {}, { disabled: true });
    const agent = await pickAgent();
    await writeHome(home, { name: NAME });
    const ws = await app.workspaces.home({ role: ROLE, name: NAME, path: home, agent: agent.id });
    if (state.workspaceId !== ws.id) { state.workspaceId = ws.id; persist(); }
    if ((await liveSessions()).length) return;
    await killAll(); // a shell left behind by an agent that ended
    const resume = !fresh && state.opened && state.agentUsed === agent.id && !!agent.resumeArgs;
    const launch = { agent: agent.id, permission: state.permission || undefined, model: state.model || undefined };
    await app.agents.check(agent.id, launch);
    const started = await app.workspaces.terminal(ws.id, Object.assign({}, launch, resume ? { resume: true, conversation: state.conversation || undefined } : {}));
    Object.assign(state, { opened: true, agentUsed: agent.id });
    if (!resume) state.conversation = null;
    persist();
    // An agent told to continue a conversation it does not have exits at once: start it plain.
    if (resume && resumeCheckMs > 0) {
      later(resumeCheckMs, () => serial(async () => {
        if (!state.enabled || (await liveSessions()).length) return;
        if (!(await allSessions()).includes(started.session)) return; // the user closed it meanwhile
        await run({ fresh: true });
      }).catch(() => {}));
    }
  }

  async function run(opts) {
    starting = true;
    announce();
    try {
      await begin(opts);
      lastError = null;
    } catch (e) {
      lastError = { code: (e.extra && e.extra.code) || 'assistant.failed', message: clip(e.message, 300) };
      throw e;
    } finally {
      starting = false;
      announce();
    }
  }

  const open = () => serial(async () => { await run({}); return status(); });
  const restart = ({ fresh = false } = {}) => serial(async () => {
    if (!state.enabled) throw refuse(409, 'assistant.disabled', 'Ghost is turned off in the settings', {}, { disabled: true });
    await killAll();
    await run({ fresh: fresh === true });
    return status();
  });
  const stop = () => serial(async () => {
    await killAll();
    announce();
    return status();
  });

  async function configure(body) {
    const next = {};
    if (body.enabled !== undefined) {
      if (typeof body.enabled !== 'boolean') throw refuse(400, 'assistant.badSetting', 'enabled must be true or false', { field: 'enabled' });
      next.enabled = body.enabled;
    }
    if (body.agent !== undefined) {
      if (body.agent !== null && (typeof body.agent !== 'string' || body.agent === 'shell' || !app.agents.get(body.agent))) {
        throw refuse(400, 'assistant.badSetting', 'agent must be one of the agents, or null for the first one installed', { field: 'agent' });
      }
      next.agent = body.agent;
    }
    for (const key of ['permission', 'model']) {
      if (body[key] === undefined) continue;
      if (body[key] !== null && typeof body[key] !== 'string') throw refuse(400, 'assistant.badSetting', `${key} must be text or null`, { field: key });
      next[key] = body[key] || null;
    }
    const merged = Object.assign({}, state, next);
    // The same refusal starting it would give: an agent without that mode or model option.
    if (merged.agent && (merged.permission || merged.model)) await app.agents.check(merged.agent, { permission: merged.permission || undefined, model: merged.model || undefined });
    Object.assign(state, next);
    persist();
    if (!state.enabled) {
      for (const c of confirmations.values()) if (c.state === 'pending') Object.assign(c, { state: 'denied', decidedAt: Date.now(), result: 'Ghost was turned off' });
      return stop();
    }
    lastError = null;
    announce();
    return status();
  }

  // ---- what the Ghost session may ask for ------------------------------------

  const visible = () => app.workspaces.list().filter((w) => w.status !== 'archived');

  function findWorkspace(ref, { archived = false } = {}) {
    const all = app.workspaces.list().filter((w) => archived || w.status !== 'archived');
    if (typeof ref !== 'string' || !ref.trim()) throw refuse(400, 'assistant.noTarget', 'name a workspace (an id or a name)', { field: 'workspace' });
    const want = ref.trim();
    let matches = all.filter((w) => w.id === want);
    if (!matches.length) matches = all.filter((w) => w.name === want || w.branch === want);
    if (!matches.length) matches = all.filter((w) => w.name.toLowerCase() === want.toLowerCase());
    if (matches.length > 1) throw refuse(409, 'workspace.ambiguous', `several workspaces are called "${clip(want, 80)}"; use an id`, { to: clip(want, 80) }, { ambiguous: true, matches: matches.map((w) => w.id) });
    if (!matches.length) throw refuse(404, 'workspace.notFound', `no workspace "${clip(want, 80)}" (see: ghostdev assistant overview)`);
    return matches[0];
  }

  function findProject(ref) {
    const all = app.projects.list();
    if (typeof ref !== 'string' || !ref.trim()) throw refuse(400, 'assistant.noTarget', 'name a project (an id or a name)', { field: 'project' });
    const want = ref.trim();
    let matches = all.filter((p) => p.id === want);
    if (!matches.length) matches = all.filter((p) => p.name.toLowerCase() === want.toLowerCase());
    if (matches.length > 1) throw refuse(409, 'project.ambiguous', `several projects are called "${clip(want, 80)}"; use an id`, { name: clip(want, 80) }, { ambiguous: true, matches: matches.map((p) => p.id) });
    if (!matches.length) throw refuse(404, 'project.notFound', `no project "${clip(want, 80)}" (see: ghostdev assistant overview)`);
    return matches[0];
  }

  // A session by its name, or the agent session that speaks for a workspace.
  async function findSession(ref) {
    if (typeof ref !== 'string' || !ref.trim()) throw refuse(400, 'assistant.noTarget', 'name a session or a workspace', { field: 'session' });
    const sessions = await app.sessions.list();
    const direct = sessions.find((s) => s.name === ref.trim());
    if (direct) return direct;
    const ws = findWorkspace(ref);
    const ofWs = sessions.filter((s) => s.workspaceId === ws.id).sort((a, b) => Number(a.name.split('-').pop()) - Number(b.name.split('-').pop()));
    const found = ofWs.find((s) => s.agent && s.agent !== 'shell') || ofWs[0];
    if (!found) throw refuse(404, 'session.notFound', `the workspace "${ws.name}" has no session`);
    return found;
  }

  const sessionView = (s) => ({ name: s.name, agent: s.agent || null, state: s.state, attention: s.attention || null, asked: !!s.asked, detail: clip(oneLine(redact(s.detail || '')), 200), since: s.since || null });

  async function overview() {
    const sessions = (await app.sessions.list()).filter((s) => !isOwn(s.workspaceId));
    const projects = new Map(app.projects.list().map((p) => [p.id, p]));
    const workspaces = visible().map((w) => ({
      id: w.id, name: w.name, project: w.projectId && projects.has(w.projectId) ? projects.get(w.projectId).name : null, projectId: w.projectId || null,
      branch: w.branch || null, agent: w.agent || null, status: w.status, unread: !!w.unread, note: clip(w.note || '', 300), lastActive: w.lastActive || null,
      sessions: sessions.filter((s) => s.workspaceId === w.id).map(sessionView)
    }));
    const nameOf = (id) => { const w = workspaces.find((x) => x.id === id); return w ? w.name : null; };
    const waiting = sessions.filter((s) => s.attention === 'needs-you' || s.attention === 'error').map((s) => ({
      session: s.name, workspaceId: s.workspaceId || null, workspace: nameOf(s.workspaceId),
      kind: s.attention === 'error' ? 'error' : s.asked ? 'question' : 'approval', detail: clip(oneLine(redact(s.detail || '')), 200), since: s.since || null
    }));
    const agents = (await app.agents.list()).filter((a) => a.id !== 'shell' && a.available).map((a) => ({ id: a.id, name: a.name }));
    return {
      projects: [...projects.values()].map((p) => ({ id: p.id, name: p.name, path: p.path, workspaces: workspaces.filter((w) => w.projectId === p.id).length })),
      workspaces,
      looseSessions: sessions.filter((s) => !s.workspaceId).map(sessionView),
      needsYou: waiting,
      notices: app.notices.recent(20).filter((n) => !isOwn(n.workspaceId))
        .map((n) => ({ ts: n.ts, level: n.level, title: clip(oneLine(n.title), 120), body: clip(oneLine(redact(n.body || '')), 300), workspaceId: n.workspaceId || null, session: n.session || null })),
      agents,
      pendingConfirmations: pendingConfirmations()
    };
  }

  // ---- destructive requests: nothing happens until the user says yes ------------

  const confirmView = (c) => ({ id: c.id, action: c.action, target: c.target, reason: c.reason, requestedAt: c.requestedAt, state: c.state, decidedAt: c.decidedAt || null, result: c.result || null });
  function expire() {
    const now = Date.now();
    for (const c of confirmations.values()) {
      if (c.state === 'pending' && now - c.requestedAt >= confirmMs) Object.assign(c, { state: 'expired', decidedAt: now });
      else if (c.state !== 'pending' && now - (c.decidedAt || 0) > CONFIRM_MS) confirmations.delete(c.id);
    }
  }
  function pendingConfirmations() {
    expire();
    return [...confirmations.values()].filter((c) => c.state === 'pending').map(confirmView);
  }

  async function request(action, body) {
    if (!ACTIONS.has(action)) throw refuse(400, 'assistant.badAction', 'unknown action');
    let target;
    if (action === 'kill') {
      const s = await findSession(body.session);
      if (isOwn(s.workspaceId)) throw refuse(400, 'assistant.self', 'that is your own session');
      const ws = s.workspaceId ? app.workspaces.get(s.workspaceId) : null;
      target = { session: s.name, workspaceId: s.workspaceId || null, name: ws ? ws.name : s.name, agent: s.agent || null, state: s.state };
    } else {
      const ws = findWorkspace(body.workspace);
      if (isOwn(ws.id)) throw refuse(400, 'assistant.self', 'that is your own home');
      target = { session: null, workspaceId: ws.id, name: ws.name, agent: ws.agent || null, state: ws.status };
    }
    expire();
    const same = [...confirmations.values()].find((c) => c.state === 'pending' && c.action === action && c.target.session === target.session && c.target.workspaceId === target.workspaceId);
    if (same) return confirmView(same);
    if (pendingConfirmations().length >= MAX_CONFIRM) throw refuse(429, 'assistant.tooManyRequests', 'too many requests are waiting for the user already', { max: MAX_CONFIRM });
    const c = { id: crypto.randomBytes(6).toString('hex'), action, target, reason: clip(oneLine(redact(body.reason || '')), 300), requestedAt: Date.now(), state: 'pending' };
    confirmations.set(c.id, c);
    later(confirmMs + 50, () => { expire(); announce(); });
    // The panel may be closed: the inbox says so too.
    app.notify({
      level: 'attention', title: NAME, body: `${NAME} asks to ${action === 'kill' ? 'end the session of' : 'archive'} "${target.name}"`,
      code: 'assistant.confirm', params: { action, name: target.name, id: c.id }
    });
    announce();
    return confirmView(c);
  }

  async function decide({ id, approve }) {
    expire();
    const c = typeof id === 'string' ? confirmations.get(id) : null;
    if (!c) throw refuse(404, 'assistant.noRequest', 'no such request');
    if (c.state !== 'pending') throw refuse(409, 'assistant.decided', `this request is already ${c.state}`, { state: c.state });
    if (typeof approve !== 'boolean') throw refuse(400, 'assistant.badSetting', 'approve must be true or false', { field: 'approve' });
    c.decidedAt = Date.now();
    if (!approve) c.state = 'denied';
    else {
      try {
        if (c.action === 'kill') await app.sessions.kill(c.target.session);
        else await app.workspaces.archive(c.target.workspaceId);
        Object.assign(c, { state: 'approved', result: 'done' });
      } catch (e) {
        Object.assign(c, { state: 'failed', result: clip(e.message, 300) });
      }
    }
    announce();
    return confirmView(c);
  }

  // ---- routes ---------------------------------------------------------------

  const coded = (handler) => async (...args) => {
    try { return await handler(...args); } catch (e) {
      if (e instanceof HttpError && !(e.extra && e.extra.code)) e.extra = Object.assign({}, e.extra, { code: 'request.failed', params: { message: e.message } });
      throw e;
    }
  };
  const get = (path, handler) => app.route('GET', path, coded((req, res, query) => handler(query)));
  const post = (path, handler) => app.route('POST', path, coded(async (req) => handler(await app.readJson(req, BODY))));

  get('/assistant', () => status());
  post('/assistant/open', () => open());
  post('/assistant/restart', (body) => restart(body));
  post('/assistant/stop', () => stop());
  post('/assistant/settings', (body) => configure(body));
  post('/assistant/confirm', (body) => decide(body));

  const agentGet = (path, handler) => app.assistantRoute('GET', path, coded((req, res, query) => handler(query)));
  const agentPost = (path, handler, cap = BODY) => app.assistantRoute('POST', path, coded(async (req) => handler(await app.readJson(req, cap))));

  agentGet('/agent/assistant/overview', () => overview());
  agentGet('/agent/assistant/peek', async (query) => {
    const s = await findSession(query.get('target'));
    if (isOwn(s.workspaceId)) throw refuse(400, 'assistant.self', 'that is your own session');
    const seen = await app.sessions.peek(s.name, query.get('lines'));
    const text = String(seen.text || '').slice(-PEEK_CHARS);
    // In pieces: redact() looks at a bounded text.
    const lines = text.split('\n').map((l) => redact(l));
    return { session: s.name, workspaceId: s.workspaceId || null, state: s.state, attention: s.attention || null, text: lines.join('\n') };
  });
  // A new workspace on a project, with an agent started on the prompt.
  agentPost('/agent/assistant/open', async (body) => {
    const project = findProject(body.project);
    const prompt = typeof body.prompt === 'string' ? body.prompt : '';
    const agent = body.agent || state.agentUsed || (await pickAgent()).id;
    const name = oneLine(body.name || '') || clip(oneLine(prompt), 60) || 'New task';
    const ws = await app.workspaces.create({ projectId: project.id, name, agent, prompt: prompt || undefined, model: body.model || undefined, permission: body.permission || undefined, base: body.base || undefined });
    return { id: ws.id, name: ws.name, project: project.name, branch: ws.branch, agent: ws.agent, status: ws.status };
  }, PROMPT_BODY);
  // One more session in a workspace that exists.
  agentPost('/agent/assistant/start', async (body) => {
    const ws = findWorkspace(body.workspace);
    if (isOwn(ws.id)) throw refuse(400, 'assistant.self', 'that is your own home');
    const prompt = typeof body.prompt === 'string' && body.prompt.trim() ? body.prompt : undefined;
    const started = await app.workspaces.terminal(ws.id, { agent: body.agent || ws.agent || undefined, prompt, model: body.model || undefined, permission: body.permission || undefined });
    return { session: started.session, workspace: { id: ws.id, name: ws.name } };
  }, PROMPT_BODY);
  agentPost('/agent/assistant/kill', (body) => request('kill', body));
  agentPost('/agent/assistant/archive', (body) => request('archive', body));
  agentGet('/agent/assistant/confirm', (query) => {
    expire();
    const c = confirmations.get(query.get('id'));
    if (!c) throw refuse(404, 'assistant.noRequest', 'no such request');
    return confirmView(c);
  });

  // ---- how the rest of the server treats the home workspace -------------------

  // The user is looking at the panel: a turn that ends there is not inbox news.
  app.quietFinish.add((workspaceId) => isOwn(workspaceId));
  // Turned off, it is not started again after a reboot.
  app.keepStopped.add((workspaceId) => isOwn(workspaceId) && !state.enabled);
  // The server itself holds back what is destructive, so these need no permission prompt.
  app.agents.allowCommands((workspaceId) => (isOwn(workspaceId) ? ['assistant', 'msg send', 'notify'] : null));
  // Which conversation to continue after a restart, for the agents that say.
  app.hooks.on(({ workspaceId }, data) => {
    const id = data && data.session_id;
    if (!isOwn(workspaceId) || typeof id !== 'string' || !CONVERSATION_RE.test(id) || id === state.conversation) return;
    state.conversation = id;
    persist();
  });
  let lastLive = '';
  app.events.on('sessions', async () => {
    if (!state.workspaceId || stopped) return;
    const live = (await liveSessions().catch(() => [])).join(',');
    if (live !== lastLive) { lastLive = live; announce(); }
  });
  app.events.on('shutdown', () => {
    stopped = true;
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
  });
};
