'use strict';
/*
 * From one agent to another in the same workspace: continue its work, or review it.
 *   GET  /handoff/options?s=SESSION             who can take over, what is left of each account,
 *                                               and which one is suggested
 *   GET  /handoff/draft?s=SESSION&kind=KIND     the brief, for the user to read and change
 *   POST /handoff/start { s, kind, agent, model, permission, text }
 *   GET  /handoff/list?ws=ID                    the newest first, without their texts
 *   GET  /handoff/get?id=ID                     with both sides: what was said, what was changed
 *   POST /handoff/feed { id, text }             the review goes to the reviewed agent, once idle
 *   POST /handoff/unfeed { id }                 not sent yet: take it back
 *   POST /handoff/remove { id }
 *   POST /handoff/model { s, model }            change the model of a running session
 * KIND is `continue` or `review`; SSE `handoff`. Briefs and reviews are files in
 * <workspace>/.ghostdev/handoff, which git does not see. See docs/handoff.md.
 */
const fs = require('fs');
const P = require('path');
const { resolveIn } = require('../lib/paths');
const { newId, createValidators, refuser, oneLine } = require('./orchestration/common');
const brief = require('./handoff/brief');
const watch = require('./handoff/watch');

const fsp = fs.promises;
const FOLDER = '.ghostdev/handoff';
const EXCLUDE = '**/.ghostdev/handoff/';
const KINDS = new Set(['continue', 'review']);
const MAX_KEPT = 200;
const RETRY_MS = 2000;
const FEED_MAX = 16000;
const FILES_MAX = 2000;
const STARTING_MS = 10000; // a session not listed yet; a pause within a turn

exports.register = (app) => {
  const { HttpError } = app;
  const refuse = refuser(HttpError);
  const valid = createValidators(HttpError);
  let records = app.store.get('records') || [];
  let timer = null, feeding = false, stopped = false;

  const persist = () => app.store.set('records', records);
  const view = ({ text, before, ...r }) => structuredClone(r);
  function save(record, changes = {}) {
    Object.assign(record, changes);
    persist();
    app.events.emit('handoff', view(record));
    return record;
  }
  function find(id) {
    const r = typeof id === 'string' ? records.find((x) => x.id === id) : null;
    if (!r) throw refuse(404, 'handoff.notFound', 'no such handoff');
    return r;
  }

  async function sessionOf(s) {
    const session = typeof s === 'string' ? (await app.sessions.list()).find((x) => x.name === s) : null;
    const ws = session && session.workspaceId ? app.workspaces.get(session.workspaceId) : null;
    if (!session) throw refuse(404, 'session.notFound', 'no such session');
    if (!ws || !session.agent || session.agent === 'shell') throw refuse(409, 'handoff.noAgent', 'no agent worked in this session');
    return { session, ws };
  }
  const agentNamed = (all, id) => all.find((a) => a.id === id) || { id, name: id, capabilities: {} };
  const modelOf = (session) => (session.usage && session.usage.model) || session.model || null;
  // "Claude Code (Opus 5.5)"
  const called = (agent, model) => (model ? `${agent.name} (${app.models.describe(agent.id, model).name})` : agent.name);

  const gitIn = (ws) => async (args, { cwd = ws.path, input } = {}) => {
    const r = await app.exec('git', ['-c', 'core.quotepath=off', '-c', 'core.fsmonitor=', ...args], { cwd, input, timeout: 15000, env: { GIT_OPTIONAL_LOCKS: '0' } }).catch(() => ({ code: 1, stdout: '' }));
    return r.code === 0 ? r.stdout : null;
  };

  // Changed since the base of the workspace, committed or not. null: not a repository.
  async function changes(ws) {
    const git = (...args) => gitIn(ws)(args);
    const status = await git('status', '--porcelain', '-z', '--untracked-files=all');
    if (status === null) return { files: null, base: null };
    const fork = ws.base ? await git('merge-base', '--end-of-options', ws.base, 'HEAD') : null;
    const stat = await git('diff', '--numstat', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', fork ? fork.trim() : 'HEAD', '--');
    const files = [];
    for (const entry of (stat || '').split('\0')) {
      const m = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(entry);
      if (m) files.push({ path: m[3], added: m[1] === '-' ? null : Number(m[1]), removed: m[2] === '-' ? null : Number(m[2]), untracked: false });
    }
    for (const entry of status.split('\0')) if (entry.startsWith('?? ')) files.push({ path: entry.slice(3), added: null, removed: null, untracked: true });
    return { files: files.slice(0, FILES_MAX), base: fork ? ws.base : null };
  }

  const conversationOf = async (s) => app.conversations.read(s).catch((e) => { console.error(`[handoff] ${e.message}`); return null; });
  const screenOf = async (s) => app.sessions.peek(s, 60).then((r) => r.text, () => '');

  // ---- who can take over -------------------------------------------------------

  // What the session itself was told weighs more than the last percentage read.
  function ownQuota(session) {
    const quota = app.models.quota(session.agent, modelOf(session));
    if (!session.limit) return quota;
    // Only its model is out: the agent itself goes on with another one.
    if (session.limit.exhausted && session.limit.model) return app.models.quota(session.agent, null);
    return { pct: 100, resetsAt: session.limit.resetsAt || (quota && quota.resetsAt) || null, exhausted: true };
  }

  async function options(query) {
    const { session, ws } = await sessionOf(query.get('s'));
    const all = await app.agents.list();
    const own = agentNamed(all, session.agent);
    const agents = all.filter((a) => a.id !== 'shell' && a.available).map((a) => ({
      id: a.id, name: a.name, provider: a.provider, superseded: !!a.superseded, same: a.id === own.id || (!!a.capabilities.family && a.capabilities.family === own.capabilities.family), readable: !!a.capabilities.chat, builtin: !!a.builtin,
      quota: a.id === own.id ? ownQuota(session) : app.models.quota(a.id, null)
    }));
    // The most room first; an account nothing is known about after those known to have some.
    const rank = (a) => (a.quota ? (a.quota.exhausted ? 1000 : a.quota.pct) : 90) + (a.superseded ? 500 : 0) + (a.same ? 300 : 0) + (session.limit && !session.limit.model && a.provider && a.provider === own.provider ? 400 : 0)
      + (a.readable ? 0 : 3) + (a.builtin ? 0 : 2);
    const best = agents.slice().sort((a, b) => rank(a) - rank(b))[0];
    return {
      s: session.name, ws: ws.id, agent: own.id, name: own.name, model: modelOf(session), limit: session.limit || null, state: session.state,
      change: own.capabilities.modelSwitch || null, changeSaved: !!own.capabilities.modelSaved, agents,
      suggested: best && !(best.quota && best.quota.exhausted) ? best.id : null
    };
  }

  async function draft(query) {
    const kind = kindOf(query.get('kind'));
    const { session, ws } = await sessionOf(query.get('s'));
    const from = called(agentNamed(await app.agents.list(), session.agent), modelOf(session));
    const [conversation, { files, base }] = await Promise.all([conversationOf(session.name), changes(ws)]);
    const screen = conversation ? '' : await screenOf(session.name);
    const text = brief[kind === 'review' ? 'review' : 'continuation']({ from, workspace: ws, conversation, screen, files, base, limited: !!session.limit });
    return { s: session.name, kind, from, text, source: conversation ? 'conversation' : 'terminal', files: files ? files.length : null };
  }
  function kindOf(kind) {
    if (!KINDS.has(kind)) throw refuse(400, 'handoff.kind', 'kind must be continue or review');
    return kind;
  }

  // ---- files --------------------------------------------------------------------

  let excluding = Promise.resolve();
  function exclude(root) { // before anything is written; one writer at a time (as pastes.js)
    excluding = excluding.catch(() => {}).then(async () => {
      const found = await app.exec('git', ['rev-parse', '--git-path', 'info/exclude'], { cwd: root });
      if (found.code !== 0) return;
      const file = P.resolve(root, found.stdout.replace(/\r?\n$/, ''));
      const old = await fsp.readFile(file, 'utf8').catch((e) => { if (e.code === 'ENOENT') return ''; throw e; });
      if (old.split('\n').includes(EXCLUDE)) return;
      await fsp.mkdir(P.dirname(file), { recursive: true });
      await fsp.appendFile(file, `${old && !old.endsWith('\n') ? '\n' : ''}# Briefs from one ghostdev agent to another.\n${EXCLUDE}\n`);
    });
    return excluding;
  }
  async function write(ws, name, text) {
    const root = await fsp.realpath(app.workspaces.path(ws));
    await exclude(root);
    const dir = await resolveIn(root, FOLDER); // links resolved: never outside the workspace
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(P.join(dir, name), text + '\n', { mode: 0o600, flag: 'wx' });
    return `${FOLDER}/${name}`;
  }

  // ---- what changes while somebody reviews ------------------------------------------------

  // `before` is the state when the reviewer began a turn, until that turn has ended; `changed`
  // what was different then, over all its turns: { files, head, staged }, or { unknown: true }.
  // It says that files changed, not who did it: the user and the first agent share the folder.
  const seen = new Map();   // review id -> { listed, worked, ended: { at, state } }
  const taking = new Map(); // review id -> the last step under way, one at a time
  const of = (r) => { if (!seen.has(r.id)) seen.set(r.id, { listed: false, worked: false, ended: null }); return seen.get(r.id); };
  const stateNow = (r) => { const ws = app.workspaces.get(r.ws); return ws ? watch.snapshot(gitIn(ws)).catch(() => null) : null; };
  function step(r, fn) {
    const next = (taking.get(r.id) || Promise.resolve()).then(fn).catch((e) => console.error(`[handoff] ${e.message}`));
    taking.set(r.id, next);
    return next.finally(() => { if (taking.get(r.id) === next) taking.delete(r.id); });
  }
  const settle = (r) => step(r, async () => {
    const ws = app.workspaces.get(r.ws);
    if (!r.before || !ws) return;
    const after = await stateNow(r);
    const found = after && await watch.compare(gitIn(ws), r.before, after);
    const old = r.changed && !r.changed.unknown ? r.changed : { files: [], head: false, staged: false };
    const files = found && new Map([...old.files, ...found.files].map((f) => [f.path, f]));
    Object.assign(of(r), { worked: false, ended: { at: Date.now(), state: after } });
    save(r, { before: null, changed: found ? { files: [...files.values()].slice(0, FILES_MAX), head: old.head || found.head, staged: old.staged || found.staged } : { unknown: true } });
  });
  // Another turn. One that follows at once was only a pause: nothing in between is missed.
  const reopen = (r) => step(r, async () => {
    if (r.before || r.feed || !r.changed || r.changed.unknown) return;
    const { ended } = of(r);
    r.before = ended && ended.state && Date.now() - ended.at < STARTING_MS ? ended.state : await stateNow(r);
    if (!r.before) r.changed = { unknown: true };
    persist();
  });
  function hasEnded(r, session) {
    const now = of(r);
    if (!session) return now.listed || Date.now() - r.createdAt > STARTING_MS;
    now.listed = true;
    if (session.state === 'busy' || session.state === 'perms') { now.worked = true; return false; }
    return session.state !== 'input' || session.attention === 'finished' || now.worked;
  }
  app.events.on('sessions', (list) => {
    if (stopped || !Array.isArray(list)) return;
    for (const r of records) {
      if (r.kind !== 'review' || (!r.before && !r.changed)) continue;
      const session = list.find((s) => s.name === r.to.s);
      if (r.before) { if (hasEnded(r, session)) settle(r); }
      else if (session && session.state === 'busy') { of(r).worked = true; reopen(r); }
    }
  });

  // ---- starting -------------------------------------------------------------------

  async function start(body) {
    const kind = kindOf(body.kind);
    const { session, ws } = await sessionOf(body.s);
    const text = valid.text(body.text, 'text', { max: brief.MAX * 2, required: true });
    const all = await app.agents.list();
    const to = all.find((a) => a.id === body.agent);
    if (!to || to.id === 'shell') throw refuse(400, 'agent.notFound', 'no such agent');
    const model = body.model || null;
    // A reviewer that nobody gave a mode gets the one that cannot edit, or the one that asks.
    const careful = to.capabilities.readOnly ? 'readonly' : to.capabilities.permissionModes.includes('manual') ? 'manual' : null;
    const permission = body.permission || (kind === 'review' ? careful : null);
    const takesPrompt = !!to.capabilities.prompt;
    await app.agents.check(to.id, { model, permission, prompt: takesPrompt ? 'x' : undefined });

    const id = newId();
    const file = await write(ws.id, `${id}.md`, text);
    const prompt = kind === 'review'
      ? `Review the work of another agent as described in ${file}: read that file first, and change nothing.`
      : `Continue the work of another agent as described in ${file}: read that file first.`;
    const before = kind === 'review' ? await watch.snapshot(gitIn(ws)).catch(() => null) : null;
    let started;
    try {
      started = await app.workspaces.terminal(ws.id, { agent: to.id, model, permission, prompt: takesPrompt ? prompt : undefined });
    } catch (e) {
      await fsp.rm(P.join(app.workspaces.path(ws.id), ...file.split('/')), { force: true }).catch(() => {});
      throw e;
    }
    const record = {
      id, ws: ws.id, kind, createdAt: Date.now(), file,
      from: { s: session.name, agent: session.agent, model: modelOf(session) }, to: { s: started.session, agent: to.id, model },
      limited: !!session.limit, prompt: takesPrompt ? null : prompt, result: null, feed: null,
      ...(kind === 'review' ? { permission, before, changed: before ? null : { unknown: true } } : {})
    };
    records.push(record);
    while (records.length > MAX_KEPT) records.shift();
    save(record);
    arm();
    return view(record);
  }

  // ---- both sides -------------------------------------------------------------------

  // The last answer in a session: { text, source, at }, or null while there is none.
  async function answerOf(s, live) {
    const conversation = await conversationOf(s);
    if (conversation) {
      const said = conversation.steps.filter((x) => x.type === 'assistant' && x.text && !x.sidechain).slice(-1)[0];
      if (!said) return null;
      const full = said.truncated ? await app.conversations.text(s, said.id).catch(() => null) : null;
      return { text: full || said.text, source: 'conversation', at: said.at };
    }
    if (!live) return null;
    const text = await screenOf(s);
    return text.trim() ? { text, source: 'terminal', at: null } : null;
  }

  async function detail(query) {
    const record = find(query.get('id'));
    const ws = app.workspaces.get(record.ws);
    const sessions = await app.sessions.list();
    const live = (s) => sessions.find((x) => x.name === s) || null;
    const a = live(record.from.s), b = live(record.to.s);
    const [work, answer, changed] = await Promise.all([answerOf(record.from.s, a), answerOf(record.to.s, b), ws ? changes(ws) : { files: null, base: null }]);
    const state = b ? b.state : 'ended';
    if (record.before && hasEnded(record, b)) await settle(record);
    // Kept, so that the answer outlives the session it was given in.
    if (answer && state !== 'busy' && (!record.result || record.result.text !== answer.text)) { record.result = answer; persist(); }
    return Object.assign(view(record), {
      from: Object.assign({}, record.from, { state: a ? a.state : 'ended', said: work }),
      to: Object.assign({}, record.to, { state, detail: b ? b.detail : '' }),
      result: answer || record.result, done: state !== 'busy' && state !== 'perms' && !!(answer || record.result),
      files: changed.files, base: changed.base
    });
  }

  // ---- back to the reviewed agent ------------------------------------------------------

  async function feed(body) {
    const record = find(body.id);
    if (record.kind !== 'review') throw refuse(409, 'handoff.notReview', 'only a review can be sent back');
    if (record.feed && !record.feed.deliveredAt) throw refuse(409, 'handoff.feeding', 'the review is already on its way');
    const text = valid.text(body.text, 'text', { max: FEED_MAX, required: true });
    await sessionOf(record.from.s); // still there
    if (record.before) await settle(record); // what the first agent does next is not the reviewer's
    const file = await write(record.ws, `${record.id}-review-${newId()}.md`, text);
    save(record, { feed: { file, at: Date.now(), deliveredAt: null, readAt: null, waiting: null } });
    await pump();
    return view(record);
  }
  function unfeed(body) {
    const record = find(body.id);
    if (record.feed && record.feed.deliveredAt) throw refuse(409, 'handoff.fed', 'the review was already sent');
    return view(save(record, { feed: null }));
  }

  const quoted = (text) => `'${oneLine(text).replace(/'/g, '’')}'`; // one word, should it ever reach a shell
  // When each session last began a turn: a quick agent begins before deliver() has answered.
  const prompted = new Map();
  // Lines that wait for an idle agent: reviews, and the brief of an agent that takes no prompt.
  async function pump() {
    if (feeding || stopped) return;
    feeding = true;
    try {
      const all = await app.agents.list();
      const sessions = await app.sessions.list();
      for (const r of records) {
        if (r.prompt) {
          const target = sessions.find((s) => s.name === r.to.s);
          if (!target || target.state === 'shell') { save(r, { prompt: null }); continue; }
          if ((await app.sessions.deliver({ s: r.to.s, text: quoted(r.prompt) })).delivered) save(r, { prompt: null });
        }
        if (r.feed && !r.feed.deliveredAt) {
          const by = called(agentNamed(all, r.to.agent), r.to.model);
          const typedAt = Date.now();
          const res = await app.sessions.deliver({ s: r.from.s, text: quoted(`[ghostdev] ${by} reviewed your work at the request of your user. Read ${r.feed.file}, fix what is right in it, and say what you disagree with.`) });
          if (res.delivered) save(r, { feed: Object.assign({}, r.feed, { deliveredAt: Date.now(), readAt: prompted.get(r.from.s) >= typedAt ? prompted.get(r.from.s) : null, waiting: null }) });
          else if (r.feed.waiting !== res.reason) save(r, { feed: Object.assign({}, r.feed, { waiting: res.reason }) });
        }
      }
    } catch (e) { console.error(`[handoff] ${e.message}`); }
    finally { feeding = false; arm(); }
  }
  const pending = () => records.some((r) => r.prompt || (r.feed && !r.feed.deliveredAt && r.feed.waiting !== 'gone'));
  function arm() {
    clearTimeout(timer);
    timer = !stopped && pending() ? setTimeout(pump, RETRY_MS).unref() : null;
  }
  app.sessions.onPrompt((session) => {
    prompted.set(session, Date.now());
    for (const r of records) if (r.kind === 'review' && r.to.s === session && r.changed) reopen(r);
    for (const r of records) if (r.from.s === session && r.feed && r.feed.deliveredAt && !r.feed.readAt) save(r, { feed: Object.assign({}, r.feed, { readAt: Date.now() }) });
  });

  // ---- the model of a running session -----------------------------------------------------

  async function changeModel(body) {
    const { session } = await sessionOf(body.s);
    const how = app.agents.trait(session.agent, 'modelSwitch');
    const name = agentNamed(await app.agents.list(), session.agent).name;
    if (!how) throw refuse(409, 'handoff.noModelSwitch', `${name} has no documented way to change the model of a running session`, {}, { agent: name });
    const model = body.model || null;
    if (!how.menu) {
      if (!model) throw refuse(400, 'agent.model', 'invalid model name');
      await app.agents.check(session.agent, { model });
    }
    // A command, not a message: typed as it is.
    const res = await app.sessions.deliver({ s: session.name, text: how.menu ? how.command : how.command.replace('{model}', () => app.agents.cliModel(session.agent, model)), also: ['error'] });
    if (!res.delivered) throw refuse(409, 'handoff.modelBusy', `${name} is not at its prompt: try again when it is idle`, { reason: res.reason }, { agent: name });
    return { ok: true, menu: !!how.menu, saved: !!how.savesDefault };
  }

  const get = (path, fn) => app.route('GET', path, (req, res, query) => fn(query));
  const post = (path, fn) => app.route('POST', path, async (req) => fn(await app.readJson(req, 256 * 1024)));
  get('/handoff/options', options);
  get('/handoff/draft', draft);
  get('/handoff/list', (query) => records.filter((r) => !query.get('ws') || r.ws === query.get('ws')).reverse().map(view));
  get('/handoff/get', detail);
  post('/handoff/start', start);
  post('/handoff/feed', feed);
  post('/handoff/unfeed', unfeed);
  post('/handoff/remove', (body) => { const r = find(body.id); records = records.filter((x) => x !== r); persist(); app.events.emit('handoff-removed', { id: r.id, ws: r.ws }); return { ok: true }; });
  post('/handoff/model', changeModel);

  // Messages to a workspace go to the agent that has the work now.
  app.succeeded.add((s) => records.some((r) => r.kind === 'continue' && r.from.s === s));

  // A review under way, or one on its way back to the agent that did the work.
  app.inUse.add((ws) => records.some((r) => r.ws === ws && ((r.kind === 'review' && !!r.before) || !!r.prompt || (r.feed && !r.feed.deliveredAt && r.feed.waiting !== 'gone'))));

  app.events.on('workspace-removed', ({ id }) => {
    if (!records.some((r) => r.ws === id)) return;
    records = records.filter((r) => r.ws !== id);
    persist();
  });
  app.events.on('shutdown', () => { stopped = true; clearTimeout(timer); });
  arm();
};
