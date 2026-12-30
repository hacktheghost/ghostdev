'use strict';
// Sessions that survive a reboot: the server stops, the private tmux server (or the session
// host) is killed, which is what a reboot does to every session, and the next server finds the
// agents gone.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const { createHarness, waitFor, FAKE_AGENT } = require('./helpers/server-harness');
const { buildCommand, checkOptions } = require('../lib/agents');

const box = createHarness('gdrestore-');
let app, project;

test.before(async () => {
  app = await box.boot();
  box.repo('demo', { 'README.md': '# demo\n' });
  project = (await app.post('/projects/add', { path: 'demo' })).json;
});
test.after(box.cleanup);
// Each test starts with no session and no offer left by the one before.
test.beforeEach(async () => {
  for (const s of await app.get('/sessions')) await app.post('/sessions/kill', { s: s.name });
  await app.post('/sessions/restore/dismiss', {});
});

async function ready(fields) {
  const r = await app.post('/workspaces/create', Object.assign({ projectId: project.id, name: 'task', agent: 'fake' }, fields));
  assert.strictEqual(r.status, 200, r.text);
  const ws = await app.status(r.json.id, 'ready');
  if (ws.agent) await box.fakeReport(ws.sessions[0]); // the agent is really running
  return ws;
}
const sessionsOf = async (id) => (await app.workspace(id)).sessions;
const pending = async () => (await app.get('/sessions/restore')).pending;
const forget = () => app.post('/sessions/restore/dismiss', {});

// Everything in tmux dies, as in a reboot, and a new server starts on the same state.
async function reboot(env) {
  await app.close();
  await box.terminal.killAll();
  app = await box.boot(env);
}

test('ask (the default): lost agent sessions are listed, and restored on request with the resume command', async () => {
  const ws = await ready({ name: 'survivor', permission: 'auto', model: 'big-one', prompt: 'first prompt' });
  const shell = await ready({ name: 'only a shell', agent: null });
  const [old] = ws.sessions;
  await reboot();

  const state = await app.get('/sessions/restore');
  assert.strictEqual(state.mode, 'ask');
  assert.strictEqual(state.pending.length, 2);
  const { lostAt, ...entry } = state.pending.find((p) => p.session === old);
  assert.deepStrictEqual(entry, { session: old, workspaceId: ws.id, workspace: 'survivor', agent: 'fake', agentName: 'Fake agent', resume: true, how: 'latest', reason: 'restart', cwd: null });
  assert.deepStrictEqual(state.pending.filter((p) => p !== entry && p.session !== old).map((p) => [p.workspaceId, p.agent, p.how, p.resume]), [[shell.id, 'shell', 'shell', false]]);
  await app.post('/sessions/restore/dismiss', { sessions: shell.sessions });
  assert.ok(lostAt > 0);
  assert.deepStrictEqual(await sessionsOf(ws.id), [], 'nothing is started before the user says so');

  const stream = app.subscribe();
  const r = await app.post('/sessions/restore', {});
  assert.strictEqual(r.status, 200, r.text);
  assert.deepStrictEqual(r.json.failed, []);
  assert.deepStrictEqual(r.json.pending, []);
  assert.strictEqual(r.json.restored.length, 1);
  const { session, ...restored } = r.json.restored[0];
  assert.deepStrictEqual(restored, { was: old, workspaceId: ws.id, agent: 'fake', resumed: true });
  assert.notStrictEqual(session, old, 'session names are never reused');
  assert.strictEqual(stream.events[0].type, 'restore', 'a page knows what is stopped before it reads the list of sessions');
  assert.deepStrictEqual((await stream.wait('restore', (d) => !d.pending.length)).data, { mode: 'ask', pending: [] });
  stream.close();

  const report = await box.fakeReport(session);
  assert.strictEqual(fs.realpathSync(report.cwd), fs.realpathSync(ws.path));
  assert.deepStrictEqual([report.resume, report.mode, report.model, report.prompt], [true, 'auto', 'big-one', null]);
  assert.deepStrictEqual(await sessionsOf(ws.id), [session]);
  assert.strictEqual((await app.post('/sessions/restore', {})).json.restored.length, 0, 'restoring twice starts nothing more');
});

test('a server restart alone loses nothing, and an offer survives it', async () => {
  const ws = await ready({ name: 'still here' });
  await app.close();
  app = await box.boot();
  assert.deepStrictEqual(await pending(), [], 'the tmux sessions are alive');
  assert.deepStrictEqual(await sessionsOf(ws.id), ws.sessions);

  await reboot();
  assert.deepStrictEqual((await pending()).map((p) => p.workspaceId), [ws.id]);
  await app.close();
  app = await box.boot();
  assert.deepStrictEqual((await pending()).map((p) => p.session), ws.sessions, 'still offered after another server restart');

  const r = await app.post('/sessions/restore/dismiss', { sessions: ws.sessions });
  assert.deepStrictEqual(r.json, { ok: true, pending: [] });
  assert.deepStrictEqual(await sessionsOf(ws.id), []);
});

test('what the user closed, archived or finished on purpose does not come back', async () => {
  const killed = await ready({ name: 'killed' });
  const archived = await ready({ name: 'archived' });
  const exited = await ready({ name: 'exited', prompt: 'exit:0' });
  const later = await ready({ name: 'archived later' });
  const reopened = await ready({ name: 'reopened' });
  const kept = await ready({ name: 'kept' });
  assert.strictEqual((await app.post('/sessions/kill', { s: killed.sessions[0] })).status, 200);
  assert.strictEqual((await app.post('/workspaces/archive', { id: archived.id })).status, 200);
  await app.session(exited.sessions[0], (s) => s.state === 'done');
  await reboot();

  assert.deepStrictEqual((await pending()).map((p) => p.workspace).sort(), ['archived later', 'kept', 'reopened']);
  // Decided after the reboot, before answering the offer.
  await app.post('/workspaces/archive', { id: later.id });
  const again = (await app.post('/workspaces/terminal', { id: reopened.id, agent: 'fake' })).json.session;
  await box.fakeReport(again);
  assert.deepStrictEqual((await pending()).map((p) => p.workspace), ['kept']);

  const r = await app.post('/sessions/restore', {});
  assert.deepStrictEqual(r.json.restored.map((x) => x.workspaceId), [kept.id]);
  assert.deepStrictEqual(await sessionsOf(reopened.id), [again]);
  const live = (await app.get('/sessions')).map((s) => s.workspaceId);
  for (const ws of [killed, archived, exited, later]) assert.ok(!live.includes(ws.id), ws.name);
});

// tmux and the session host say when they started, and a session missing from one that is older
// than the session was closed there (lib/restore.js, serverStarted).
test('a session closed in tmux while the server was down was closed by the user, not lost in a reboot', async () => {
  const closed = await ready({ name: 'closed meanwhile' });
  const kept = await ready({ name: 'still running' });
  await app.close();
  // The tmux server lives on, as it does through an upgrade of ghostdev: no reboot happened.
  await box.terminal.kill(closed.sessions[0]);
  app = await box.boot({ GHOSTDEV_RESTORE_SESSIONS: 'auto' });
  assert.deepStrictEqual(await app.get('/sessions/restore'), { mode: 'auto', pending: [] });
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepStrictEqual(await sessionsOf(closed.id), [], 'not started again');
  assert.deepStrictEqual(await sessionsOf(kept.id), kept.sessions);

  await app.close();
  app = await box.boot();
  assert.deepStrictEqual(await pending(), [], 'nor offered by the next server');
});

test('two sessions of one agent in a workspace resume one conversation: only the latest comes back', async () => {
  const ws = await ready({ name: 'twice' });
  const second = (await app.post('/workspaces/terminal', { id: ws.id, agent: 'fake', permission: 'yolo' })).json.session;
  await box.fakeReport(second);
  await reboot();
  assert.deepStrictEqual((await pending()).map((p) => p.session), [second]);
  const r = await app.post('/sessions/restore', { sessions: [second, 'gw-nosuch00-1'] });
  assert.strictEqual(r.json.restored.length, 1);
  assert.strictEqual((await box.fakeReport(r.json.restored[0].session)).mode, 'yolo');
  await app.post('/sessions/kill', { s: r.json.restored[0].session });
});

test('an agent that cannot resume is started with its normal command; one that is gone is reported', async () => {
  const plain = (await app.post('/agents/save', { name: 'Plain', command: process.execPath, args: [FAKE_AGENT, '--agent'], resumeArgs: null })).json;
  const doomed = (await app.post('/agents/save', { name: 'Doomed', command: process.execPath, args: [FAKE_AGENT, '--agent'] })).json;
  const missing = (await app.post('/agents/save', { name: 'Missing', command: process.execPath, args: [FAKE_AGENT, '--agent'] })).json;
  const a = await ready({ name: 'no resume', agent: plain.id });
  const b = await ready({ name: 'no folder', agent: doomed.id });
  const c = await ready({ name: 'no agent', agent: missing.id });
  await reboot();
  assert.deepStrictEqual((await pending()).map((p) => [p.workspace, p.resume]).sort(), [['no agent', false], ['no folder', false], ['no resume', false]]);
  await app.post('/agents/delete', { id: missing.id });
  assert.deepStrictEqual((await pending()).map((p) => p.workspace).sort(), ['no folder', 'no resume']);
  fs.rmSync(b.path, { recursive: true, force: true });

  const r = await app.post('/sessions/restore', {});
  assert.deepStrictEqual(r.json.restored.map((x) => [x.workspaceId, x.resumed]), [[a.id, false]]);
  assert.deepStrictEqual(r.json.failed.map((x) => [x.workspaceId, x.code]), [[b.id, 'workspace.folderMissing']]);
  assert.deepStrictEqual(r.json.pending, []);
  const report = await box.fakeReport(r.json.restored[0].session);
  assert.deepStrictEqual([report.resume, report.prompt], [false, null]);
  const notice = (await app.get('/notices')).find((n) => n.code === 'session.restoreFailed');
  assert.deepStrictEqual([notice.level, notice.workspaceId, notice.params.reason], ['error', b.id, 'workspace.folderMissing']);
  assert.deepStrictEqual(await sessionsOf(c.id), []);
  await app.post('/sessions/kill', { s: r.json.restored[0].session });
});

test('auto restores at startup without asking; off does nothing and forgets', async () => {
  const ws = await ready({ name: 'automatic' });
  await reboot({ GHOSTDEV_RESTORE_SESSIONS: 'auto' });
  const [session] = await waitFor(async () => { const s = await sessionsOf(ws.id); return s.length && !s.includes(ws.sessions[0]) && s; }, { what: 'the restored session' });
  assert.strictEqual((await box.fakeReport(session)).resume, true);
  assert.deepStrictEqual(await app.get('/sessions/restore'), { mode: 'auto', pending: [] });

  await reboot({ GHOSTDEV_RESTORE_SESSIONS: 'off' });
  assert.deepStrictEqual(await app.get('/sessions/restore'), { mode: 'off', pending: [] });
  assert.deepStrictEqual((await app.post('/sessions/restore', {})).json, { restored: [], failed: [], pending: [] });
  assert.ok(!(await app.get('/sessions')).some((s) => s.workspaceId === ws.id), 'nothing was started');
  await app.close();
  app = await box.boot({ GHOSTDEV_RESTORE_SESSIONS: 'nonsense' });
  assert.deepStrictEqual(await app.get('/sessions/restore'), { mode: 'ask', pending: [] }, 'an unknown value means ask; off recorded nothing');
});

test('a module can keep the agents of a workspace stopped (a finished mission)', async () => {
  const modulesDir = P.join(box.tmp, 'modules');
  fs.mkdirSync(modulesDir);
  fs.writeFileSync(P.join(modulesDir, 'veto.js'),
    "exports.register = (app) => app.keepStopped.add((id) => (app.workspaces.get(id) || {}).name === 'mission over');\n");
  const over = await ready({ name: 'mission over' });
  const open = await ready({ name: 'mission open' });
  await app.close();
  await box.terminal.killAll();
  app = await box.boot({}, { modulesDir });
  assert.deepStrictEqual((await pending()).map((p) => p.workspaceId), [open.id]);
  assert.deepStrictEqual(await sessionsOf(over.id), []);
  await forget();
});

test('Claude Code resumes the conversation of the lost session when it is known', () => {
  const claude = { id: 'claude', name: 'Claude Code', path: '/bin/claude', args: [], promptArg: 'positional', resumeArgs: ['--continue'], resumeSessionArgs: ['--resume', '{id}'], permissionModes: { auto: ['--permission-mode', 'auto'] }, modelArg: 'flag:--model' };
  const argv = (def, options) => buildCommand(def, checkOptions(def, options), null).argv;
  const id = '0b5c1c1e-7d7e-4f0a-9c55-0f6f3a3c9d11';
  assert.deepStrictEqual(argv(claude, { resume: true, conversation: id, permission: 'auto' }), ['/bin/claude', '--resume', id, '--permission-mode', 'auto']);
  assert.deepStrictEqual(argv(claude, { resume: true }), ['/bin/claude', '--continue']);
  assert.deepStrictEqual(argv(claude, { resume: true, conversation: '--dangerous' }), ['/bin/claude', '--continue'], 'never an option of its own');
  assert.deepStrictEqual(argv(claude, { conversation: id }), ['/bin/claude'], 'only when resuming');
  const codex = Object.assign({}, claude, { id: 'codex', resumeArgs: ['resume', '--last'], resumeSessionArgs: undefined });
  assert.deepStrictEqual(argv(codex, { resume: true, conversation: id }), ['/bin/claude', 'resume', '--last']);
});

test('tmux not answering at startup drops no record and offers nothing', async () => {
  const { createRestore } = require('../lib/restore');
  const records = new Map([['gw-aaaaaaaa-1', { session: 'gw-aaaaaaaa-1', workspaceId: 'aaaaaaaa', agent: 'fake', argc: 1, exitCode: null, created: Date.now() - 60000 }]]);
  const removed = [];
  const saved = new Map();
  const restore = createRestore({
    cfg: { canLaunch: true, restoreSessions: 'auto' },
    store: { get: (key) => saved.get(key), set: (key, value) => saved.set(key, value) },
    events: { emit() {} },
    launches: { refreshExits: async () => {}, all: () => [...records.values()], ofWorkspace: () => [], remove: async (name) => { removed.push(name); records.delete(name); } },
    tmux: { list: async () => { throw new Error('tmux unavailable'); }, serverStarted: async () => null },
    workspaces: { get: () => ({ status: 'ready', name: 'w' }), terminal: async () => { throw new Error('nothing may be started'); } },
    agents: { get: () => ({ name: 'Fake agent', resumeArgs: ['--resume'] }) },
    notices: { add() {} }
  });
  await assert.rejects(restore.scan(), /tmux unavailable/);
  assert.deepStrictEqual([removed, records.size], [[], 1], 'the record of a session that may well be alive stays');
  assert.deepStrictEqual((await restore.view()).pending, []);
  assert.deepStrictEqual(await restore.run({}), { restored: [], failed: [], pending: [] });
});

test('a tmux server that runs but lists no session forgets no record at startup', async () => {
  const { createRestore } = require('../lib/restore');
  const created = Date.now() - 3600000;
  const records = new Map([['gw-aaaaaaaa-1', { session: 'gw-aaaaaaaa-1', workspaceId: 'aaaaaaaa', agent: 'fake', argc: 1, exitCode: null, created }]]);
  const gone = [];
  const saved = new Map();
  let listing = [];
  const restore = createRestore({
    cfg: { canLaunch: true, restoreSessions: 'ask' },
    store: { get: (key) => saved.get(key), set: (key, value) => saved.set(key, value) },
    events: { emit() {} },
    launches: {
      refreshExits: async () => {}, all: () => [...records.values()], ofWorkspace: () => [],
      remove: async (name) => { gone.push('removed ' + name); records.delete(name); },
      retire: (name) => { gone.push('retired ' + name); records.delete(name); }
    },
    // Running since before the session was started, and (wrongly) listing nothing.
    tmux: { list: async () => listing, serverStarted: async () => Math.floor(created / 1000) - 600 },
    workspaces: { get: () => ({ status: 'ready', name: 'w' }), terminal: async () => { throw new Error('nothing may be started'); } },
    agents: { get: () => ({ name: 'Fake agent', resumeArgs: ['--resume'] }) },
    notices: { add() {} }
  });
  await restore.scan();
  assert.deepStrictEqual([gone, records.size], [[], 1], 'an empty listing of a running tmux proves nothing');
  assert.deepStrictEqual((await restore.view()).pending, []);

  // With another session listed the answer is real: this one was closed there. Its record is
  // set aside, never destroyed.
  listing = [{ name: 'gw-bbbbbbbb-1', created: Math.floor(created / 1000) }];
  await restore.scan();
  assert.deepStrictEqual(gone, ['retired gw-aaaaaaaa-1']);
});
