'use strict';
// The reported failure from end to end on a real server and terminal: an npm folder that is not
// the user's and a Node that is too old, then the plan ghostdev makes, the command it types, and
// what is found afterwards. npm, node, the registry and nodejs.org are stand-ins
// (helpers/fake-npm.js); nothing real is installed or asked.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const { createHarness, waitFor } = require('./helpers/server-harness');
const { WIN } = require('./helpers/platform');
const { writeMachine, nodeArchive, startSources, PRIVATE_VERSION } = require('./helpers/fake-npm');

// npm's folder is one of the test's own that nobody may write to. (/usr/local is writable for the
// user of a GitHub runner.) Root may write anywhere, and then nothing is wrong with it.
const skip = WIN ? 'the stand-ins are POSIX scripts' : process.getuid() === 0 ? 'root may write to any folder' : false;
const QWEN_HOST = 'qwen-code-assets.oss-cn-hangzhou.aliyuncs.com';

let h, app, sources, bin, log, locked, guarded = false;
const control = { hosts: { [QWEN_HOST]: 503 } };
const byId = (view) => Object.fromEntries(view.agents.map((a) => [a.id, a]));
const installs = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : []);
const state = () => app.get('/agents/setup-state');
const tools = (...names) => P.join(h.env.GHOSTDEV_STATE_DIR, 'tools', ...names);

// The user reads the line and presses Enter. First make sure that the npm it would run is ours.
async function pressEnter(session) {
  const screen = async () => String((await app.get(`/sessions/peek?s=${session}&lines=60`)).text);
  await waitFor(async () => (await screen()).includes('[ghostdev] exit %s'), { what: 'the typed command' });
  assert.ok(!/^\[ghostdev\] exit \d/m.test(await screen()), 'nothing ran by itself');
  assert.ok(guarded, 'no Enter before the npm of these terminals is known to be the stand-in');
  assert.strictEqual((await app.post('/sessions/send', { s: session, keys: ['Enter'] })).status, 200);
}
const ended = (session) => waitFor(async () => (await state()).runs.find((r) => r.session === session && !['open', 'checking'].includes(r.state)), { timeout: 30000, what: `the end of ${session}` });
async function setup(body) {
  const r = await app.post('/agents/setup', body);
  assert.strictEqual(r.status, 200, r.text);
  await pressEnter(r.json.session);
  return Object.assign(await ended(r.json.session), { typed: r.json.command });
}
const runtimeEnd = () => waitFor(async () => { const { runtime } = await state(); return ['ready', 'failed', 'none'].includes(runtime.status) && runtime; }, { timeout: 30000, what: 'the end of the download' });

test.before(async () => {
  if (skip) return;
  h = createHarness('gdset-');
  bin = P.join(h.tmp, 'bin');
  log = P.join(h.tmp, 'installs.log');
  fs.mkdirSync(bin);
  locked = P.join(h.tmp, 'npm-global');
  fs.mkdirSync(locked, { mode: 0o555 });
  writeMachine(bin, log, { global: locked });
  sources = await startSources(nodeArchive(P.join(h.tmp, 'dist'), log, { global: locked }), control);
  app = await h.boot({
    PATH: [bin, '/usr/bin', '/bin'].join(':'), GHOSTDEV_AGENT_PATH: bin, GHOSTDEV_AGENT_REGISTRY: sources.url, GHOSTDEV_NODE_DIST: sources.url, SHELL: '/bin/bash',
    HTTPS_PROXY: '', https_proxy: '', ALL_PROXY: '', all_proxy: ''
  });
  // Which npm and node a setup terminal finds. The typed line is wiped (Ctrl-U), never run.
  const { json } = await app.post('/agents/setup', { id: 'qwen', action: 'install', method: 'npm' });
  await app.post('/sessions/send', { s: json.session, keys: ['C-u'] });
  await app.post('/sessions/send', { s: json.session, text: 'command -v npm node', enter: true });
  const text = () => app.get(`/sessions/peek?s=${json.session}&lines=60`).then((r) => String(r.text));
  await waitFor(async () => /^\/.*\/node$/m.test(await text()), { what: 'the paths of npm and node' });
  const found = (await text()).split('\n').filter((l) => /^\/.*\/(npm|node)$/.test(l.trim())).map((l) => l.trim());
  assert.deepStrictEqual(found, [P.join(bin, 'npm'), P.join(bin, 'node')]);
  await app.post('/sessions/kill', { s: json.session });
  await app.post('/agents/setup-dismiss', { session: json.session });
  guarded = true;
});
test.after(async () => { if (skip) return; sources.close(); await h.cleanup(); });

test('the plan for Qwen Code says what is wrong and how it is avoided', { skip }, async () => {
  const plan = await app.get('/agents/preflight?id=qwen&action=install');
  assert.deepStrictEqual([plan.method, plan.blocked, plan.needsRuntime], ['npm-private', false, { major: 24, mb: 60 }]);
  assert.strictEqual(plan.command, `PATH=${tools('node', 'bin')}:"$PATH" npm install -g --prefix ${tools('node-cli')} @qwen-code/qwen-code@latest`);
  assert.deepStrictEqual(plan.findings.filter((f) => f.solved).map((f) => [f.code, f.params]), [
    ['hostUnreachable', { host: QWEN_HOST }], ['nodeTooOld', { have: '20.19.2', need: '>=22.0.0' }], ['prefixNotWritable', { dir: locked }]
  ]);
  assert.deepStrictEqual([(await app.api('GET', '/agents/preflight?id=nope')).json.code, (await app.api('GET', '/agents/preflight?id=qwen&method=sudo')).json.code], ['agent.unknown', 'agentSetup.method']);
  // Without its Node the command would fail: it is not typed.
  assert.strictEqual((await app.post('/agents/setup', { id: 'qwen', action: 'install' })).json.code, 'agentSetup.needsRuntime');
  assert.deepStrictEqual(installs(), []);
});

test('the command that failed for the owner is explained, with the way out', { skip }, async () => {
  const run = await setup({ id: 'qwen', action: 'install', method: 'npm' });
  assert.strictEqual(run.typed, 'npm install -g @qwen-code/qwen-code@latest');
  assert.deepStrictEqual([run.state, run.exit, run.cause, run.params], ['failed', 243, 'permission', { path: P.join(locked, 'lib/node_modules/@qwen-code') }]);
  assert.deepStrictEqual(run.also, [{ cause: 'engine', params: { need: '>=22.0.0', have: '20.19.2' } }]);
  assert.strictEqual(run.others[0], 'npm-private');
  assert.match(run.detail, /npm ERR! code EACCES/);
  await app.post('/agents/setup-dismiss', { session: run.session });
  assert.ok(!(await state()).runs.some((r) => r.session === run.session));
});

test('only the folder is in the way of Gemini CLI: its own prefix, found at once', { skip }, async () => {
  assert.strictEqual(byId(await app.get('/agents/versions')).gemini.available, false); // now cached
  const run = await setup({ id: 'gemini', action: 'install' });
  assert.strictEqual(run.typed, `npm install -g --prefix ${tools('npm')} @google/gemini-cli@latest`);
  assert.deepStrictEqual([run.state, run.version, run.method], ['ok', '0.74.1', 'npm-user']);
  const { gemini } = byId(await app.get('/agents/versions'));
  assert.deepStrictEqual([gemini.available, gemini.installed, gemini.path], [true, '0.74.1', tools('npm', 'bin', 'gemini')]);
  assert.strictEqual((await app.get('/agents')).find((a) => a.id === 'gemini').available, true);
  // Its update goes to the same place.
  assert.strictEqual((await app.get('/agents/preflight?id=gemini&action=update')).method, 'npm-user');
});

test('a CLI that is there and cannot start is not shown as working', { skip }, async () => {
  const run = await setup({ id: 'qwen', action: 'install', method: 'npm-user' });
  assert.deepStrictEqual([run.exit, run.state, run.cause], [0, 'failed', 'engine']);
  const { qwen } = byId(await app.get('/agents/versions'));
  assert.deepStrictEqual([qwen.available, qwen.installed, qwen.problem.code, qwen.problem.params], [true, null, 'engine', { need: '22', have: '20.19.2' }]);
  // The remedy for it is a new installation, not its own updater.
  assert.strictEqual((await app.get('/agents/preflight?id=qwen&action=update')).method, 'npm-private');
});

test('a download that does not match its checksum is thrown away', { skip }, async () => {
  control.badSum = true;
  const started = await app.post('/agents/runtime', { action: 'install', id: 'qwen' });
  assert.deepStrictEqual([started.status, started.json.runtime.status], [200, 'downloading']);
  const runtime = await runtimeEnd();
  control.badSum = false;
  assert.deepStrictEqual([runtime.status, runtime.error.code, runtime.installed], ['failed', 'checksum', null]);
  assert.ok(!fs.existsSync(tools('node')));
  assert.deepStrictEqual(fs.readdirSync(tools('tmp')), []);
});

test('a download that is cut continues where it was; a cancelled one leaves nothing', { skip }, async () => {
  control.cutAt = 100000;
  await app.post('/agents/runtime', { action: 'install', id: 'qwen' });
  assert.strictEqual((await runtimeEnd()).error.code, 'network');
  assert.strictEqual(fs.statSync(tools('tmp', fs.readdirSync(tools('tmp'))[0])).size, 100000);

  control.slow = 200;
  await app.post('/agents/runtime', { action: 'install', id: 'qwen' });
  await waitFor(async () => (await state()).runtime.received > 100000, { what: 'progress' });
  assert.strictEqual(sources.requests.filter((r) => r.range).pop().range, 'bytes=100000-');
  const after = (await app.post('/agents/runtime', { action: 'cancel' })).json;
  control.slow = 0;
  assert.deepStrictEqual([after.runtime.status, after.runtime.error], ['none', null]);
  assert.ok(!fs.existsSync(tools('tmp')));
});

test('the private Node, and Qwen Code on it', { skip }, async () => {
  const events = app.subscribe();
  control.cutAt = 50000; // and once more, to install from a continued file
  await app.post('/agents/runtime', { action: 'install', id: 'qwen' });
  await runtimeEnd();
  await app.post('/agents/runtime', { action: 'install', id: 'qwen' });
  const runtime = await runtimeEnd();
  assert.deepStrictEqual([runtime.status, runtime.installed], ['ready', { version: PRIVATE_VERSION }]);
  assert.ok(!fs.existsSync(tools('tmp')));
  await events.wait('agent-setup', (d) => d.runtime.status === 'ready');

  const run = await setup({ id: 'qwen', action: 'install' });
  assert.deepStrictEqual([run.state, run.version, run.method], ['ok', '0.34.0', 'npm-private']);
  await events.wait('agent-setup', (d) => d.runs.some((r) => r.session === run.session && r.state === 'ok'));
  events.close();
  assert.ok(installs().pop().startsWith(`node ${PRIVATE_VERSION} npm install -g --prefix`), 'npm ran on the private Node');
  const { qwen } = byId(await app.get('/agents/versions'));
  assert.deepStrictEqual([qwen.installed, qwen.problem, qwen.path], ['0.34.0', null, tools('bin', 'qwen')]);
  // Qwen runs on the private Node, and what it starts finds the machine's own.
  const seen = require('child_process').execFileSync(qwen.path, ['--which-node'], { env: { PATH: `${bin}:/usr/bin:/bin` }, encoding: 'utf8' });
  assert.strictEqual(seen, `v20.19.2\n${PRIVATE_VERSION}\n`);
  // The PATH of the sessions has both folders in front.
  assert.deepStrictEqual((await state()).runtime.agents, [{ id: 'qwen', name: 'Qwen Code', sessions: [] }]);
});

test('removing the private Node removes what ran on it, and the other copy is seen again', { skip }, async () => {
  const after = (await app.post('/agents/runtime', { action: 'remove' })).json;
  assert.deepStrictEqual([after.runtime.status, after.runtime.agents], ['none', []]);
  for (const dir of ['node', 'node-cli', 'bin']) assert.ok(!fs.existsSync(tools(dir)), dir);
  const all = byId(await app.get('/agents/versions'));
  assert.strictEqual(all.qwen.problem.code, 'engine');
  assert.strictEqual(all.gemini.installed, '0.74.1', 'the other prefix is left alone');
  assert.strictEqual((await app.post('/agents/runtime', { action: 'nope' })).json.code, 'agentRuntime.action');
});

test('a terminal closed before anything ran claims nothing', { skip }, async () => {
  const { json } = await app.post('/agents/setup', { id: 'claude', action: 'install' });
  await app.post('/sessions/kill', { s: json.session });
  assert.strictEqual((await ended(json.session)).state, 'closed');
});

test('nothing outside the folders of the test was touched, and only loopback was asked', { skip }, () => {
  assert.ok(sources.requests.length);
  assert.deepStrictEqual(fs.readdirSync(locked), []);
  for (const line of installs()) assert.ok(!line.includes('--prefix') || line.includes(h.tmp), line);
});
