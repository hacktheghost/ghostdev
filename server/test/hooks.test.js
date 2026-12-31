'use strict';
// Sessions of a Claude-like agent: its hooks and status line over HTTP, the screen fallback,
// and how sessions end.
const test = require('node:test');
const assert = require('node:assert');
const { WIN, assertMode } = require('./helpers/platform');
const fs = require('fs');
const P = require('path');
const { createHarness, waitFor, FAKE_AGENT } = require('./helpers/server-harness');

const box = createHarness('gdhook-');
let app, ws;

const CLAUDE_LIKE = {
  id: 'fake-claude', name: 'Fake Claude', command: process.execPath, args: [FAKE_AGENT, '--agent'], detect: 'claude-hooks',
  permissionModes: { manual: ['--mode=manual'] }, modelArg: 'flag:--model', resumeArgs: ['--resume']
};

test.before(async () => {
  app = await box.boot();
  box.repo('demo');
  const project = (await app.post('/projects/add', { path: 'demo' })).json;
  assert.strictEqual((await app.post('/agents/save', CLAUDE_LIKE)).status, 200);
  const created = (await app.post('/workspaces/create', { projectId: project.id, name: 'hooked' })).json;
  ws = await app.status(created.id, 'ready');
});
test.after(box.cleanup);

const open = async (fields) => (await app.post('/workspaces/terminal', Object.assign({ id: ws.id }, fields))).json.session;
const notices = async (session) => (await app.get('/notices')).filter((n) => n.session === session).map((n) => n.body);
const hooksFile = (session) => P.join(app.server.config.stateDir, 'hooks', `${session}.json`);

test('hooks drive the state, the notices and the unread mark; the status line feeds usage', async () => {
  const stream = app.subscribe();
  await stream.wait('sessions');
  const session = await open({ agent: 'fake-claude', prompt: 'run the tests with permission', permission: 'manual' });

  const settings = JSON.parse(fs.readFileSync(hooksFile(session), 'utf8'));
  assertMode(hooksFile(session), 0o600);
  assert.strictEqual(settings.hooks.Stop[0].hooks[0].type, 'http');
  assert.strictEqual(settings.hooks.SessionStart[0].hooks[0].type, 'command');
  assert.match(settings.statusLine.command, /ghostdev-statusline/);
  // The SessionStart hook is bin/ghostdev-hook (the fake agent runs it); nothing needs curl.
  const hookMeta = hooksFile(session).replace(/\.json$/, '.hook.json');
  const command = settings.hooks.SessionStart[0].hooks[0].command;
  if (WIN) assert.strictEqual(command, `ghostdev-hook ${session}`); // the launcher of bin/win on the session's PATH
  else assert.match(command, /^'[^']*node[^']*' '[^']*bin\/ghostdev-hook' --meta '[^']*\.hook\.json'$/);
  assertMode(hookMeta, 0o600);
  assert.deepStrictEqual(Object.keys(JSON.parse(fs.readFileSync(hookMeta, 'utf8'))), ['url', 'token']);
  assert.strictEqual(fs.existsSync(hooksFile(session).replace(/\.json$/, '.curl')), false);
  assert.strictEqual(fs.readFileSync(P.join(app.server.config.stateDir, 'run', session, 'env', 'GHOSTDEV_STATE_DIR'), 'utf8'), app.server.config.stateDir);

  const waiting = await app.session(session, (s) => s.state === 'perms');
  assert.deepStrictEqual([waiting.source, waiting.detail, waiting.claude, waiting.agent], ['hooks', 'Bash: npm test', 'perms', 'fake-claude']);
  await waitFor(async () => (await notices(session)).includes('Needs your approval: Bash: npm test'), { what: 'notice' });
  assert.strictEqual((await app.workspace(ws.id)).unread, true);
  await stream.wait('sessions', (list) => list.some((s) => s.name === session && s.state === 'perms'));

  await app.post('/sessions/send', { s: session, text: 'y', enter: true });
  const idle = await app.session(session, (s) => s.state === 'input');
  assert.strictEqual(idle.detail, 'All tests pass.');
  assert.deepStrictEqual(idle.usage, { contextPct: 12, costUsd: 0.25, model: 'Fake 1' });
  await waitFor(async () => (await notices(session)).includes('Finished: All tests pass.'), { what: 'notice' });
  const usage = await app.get('/usage');
  assert.strictEqual(usage.fiveHour.pct, 40);
  assert.ok(usage.fiveHour.resetsAt > Date.now() / 1000);

  await app.post('/sessions/send', { s: session, text: 'quit', enter: true });
  const ended = await app.session(session, (s) => s.state === 'shell');
  assert.strictEqual(ended.claude, 'shell');
  assert.strictEqual((await notices(session)).length, 2);
  stream.close();
});

test('background shells are reported while waiting; background subagents keep it busy', async () => {
  const session = await open({ agent: 'fake-claude', prompt: 'shells:2' });
  const waiting = await app.session(session, (s) => s.state === 'input' && s.background === 2);
  assert.strictEqual(waiting.claude, 'input');
  await waitFor(async () => (await notices(session)).includes('Finished: All tests pass.'), { what: 'notice' });
  await app.post('/sessions/send', { s: session, text: 'agents:1 shells:2', enter: true });
  const busy = await app.session(session, (s) => s.state === 'busy' && s.background === 3);
  assert.strictEqual(busy.detail, '3 background tasks');
  await app.post('/sessions/send', { s: session, text: 'all done', enter: true });
  await app.session(session, (s) => s.state === 'input' && s.background === 0);
  await app.post('/sessions/kill', { s: session });
});

test('the project\'s status line is chained, with its options', async () => {
  const main = P.join(box.root, 'demo');
  const settings = (dir, name, text, padding) => {
    fs.mkdirSync(P.join(dir, '.claude'), { recursive: true });
    fs.writeFileSync(P.join(dir, '.claude', name), JSON.stringify({ statusLine: { type: 'command', command: `echo ${text}`, padding } }));
  };
  settings(ws.path, 'settings.json', 'SHARED-LINE', 1);
  settings(main, 'settings.local.json', 'MAIN-LOCAL-LINE', 2);
  try {
    const session = await open({ agent: 'fake-claude' });
    await app.session(session, (s) => s.state === 'input');
    const meta = JSON.parse(fs.readFileSync(P.join(app.server.config.stateDir, 'hooks', `${session}.statusline.json`), 'utf8'));
    assert.deepStrictEqual(meta.projectSettings, [P.join(main, '.claude/settings.local.json'),
      P.join(ws.path, '.claude/settings.local.json'), P.join(ws.path, '.claude/settings.json')]);
    assert.strictEqual(JSON.parse(fs.readFileSync(hooksFile(session), 'utf8')).statusLine.padding, 2);
    await waitFor(async () => (await app.get(`/sessions/peek?s=${session}`)).text.includes('MAIN-LOCAL-LINE'), { what: 'status line' });
    await app.post('/sessions/kill', { s: session });
  } finally {
    fs.rmSync(P.join(main, '.claude'), { recursive: true, force: true });
    fs.rmSync(P.join(ws.path, '.claude'), { recursive: true, force: true });
  }
});

test('hook endpoints need the session token and a direct local connection', async () => {
  const session = await open({ agent: 'fake-claude' });
  await app.session(session, (s) => s.state === 'input');
  const { headers } = JSON.parse(fs.readFileSync(hooksFile(session), 'utf8')).hooks.Stop[0].hooks[0];
  const hook = (query, extra, body = { hook_event_name: 'UserPromptSubmit' }) =>
    app.api('POST', `/hooks/claude?s=${query}`, { body, headers: Object.assign({ 'X-Ghostdev': '' }, extra) });

  assert.strictEqual((await hook(session, {})).status, 403);
  assert.strictEqual((await hook(session, { 'X-Ghostdev-Hook': 'x'.repeat(32) })).status, 403);
  // A session the server has no record of (the record was lost): its hooks are answered with an
  // empty 2xx and ignored, told once, and still refused when they do not come from this machine.
  for (let i = 0; i < 3; i++) {
    const orphan = await hook('gw-00000000-1', headers);
    assert.deepStrictEqual([orphan.status, orphan.text], [200, '']);
  }
  assert.strictEqual((await hook('gw-00000000-1', {})).status, 403);
  assert.strictEqual((await hook('gw-00000000-1', Object.assign({}, headers, { 'X-Forwarded-For': '10.0.0.9' }))).status, 403);
  assert.strictEqual((await hook('not-a-session', headers)).status, 403);
  const told = (await app.get('/notices')).filter((n) => n.session === 'gw-00000000-1');
  assert.deepStrictEqual(told.map((n) => n.code), ['session.unregistered']);
  assert.strictEqual((await app.get('/sessions')).some((x) => x.name === 'gw-00000000-1'), false);
  for (const forwarded of [{ 'X-Forwarded-For': '10.0.0.9' }, { 'X-Real-IP': '10.0.0.9' }, { Forwarded: 'for=10.0.0.9' }]) {
    assert.strictEqual((await hook(session, Object.assign({}, headers, forwarded))).status, 403);
  }
  assert.strictEqual((await app.api('POST', '/hooks/statusline?s=' + session, { body: {} })).status, 403);
  assert.strictEqual((await app.api('GET', '/hooks/claude')).status, 405);

  const ok = await hook(session, headers);
  assert.deepStrictEqual([ok.status, ok.text], [200, '']);
  await app.session(session, (s) => s.state === 'busy' && s.source === 'hooks');
  await app.post('/sessions/kill', { s: session });
  await waitFor(() => !fs.existsSync(hooksFile(session)), { timeout: 20000, what: 'token file removed' });
});

test('without hooks the screen is read instead', async () => {
  const fixture = P.join(__dirname, 'fixtures/screens/trust-repository.txt');
  // An agent that prints the screen and then waits, without ever sending a hook.
  const silent = P.join(box.tmp, 'silent.js');
  fs.writeFileSync(silent, 'process.stdout.write(require("fs").readFileSync(process.argv[2])); setTimeout(() => {}, 60000);\n');
  await app.post('/agents/save', { id: 'silent', name: 'Silent', command: process.execPath, args: [silent, fixture], detect: 'claude-hooks' });
  const session = await open({ agent: 'silent' });
  const seen = await app.session(session, (s) => s.state === 'perms');
  assert.strictEqual(seen.source, 'screen');
  await app.post('/sessions/kill', { s: session });
});

test('other agents: busy while printing, then waiting; exit status decides done or error', async () => {
  const session = await open({ agent: 'fake', prompt: 'busy:3 please' });
  const busy = await app.session(session, (s) => s.state === 'busy');
  assert.strictEqual(busy.source, 'activity');
  const idle = await app.session(session, (s) => s.state === 'input', { timeout: 20000 });
  assert.strictEqual(idle.claude, 'input');
  await waitFor(async () => (await notices(session)).includes('Finished'), { timeout: 20000, what: 'notice' });

  for (const [code, state, body] of [[0, 'done', 'Finished'], [3, 'error', 'Stopped with an error: exit status 3']]) {
    const exiting = await open({ agent: 'fake', prompt: `exit:${code}` });
    const ended = await app.session(exiting, (s) => s.state === state);
    assert.strictEqual(ended.claude, 'input');
    await app.session(exiting, (s) => /sh(\.exe)?$/.test(s.cmd)); // the pane stays open on a shell
    await waitFor(async () => (await notices(exiting)).includes(body), { what: body });
  }
});
