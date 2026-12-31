'use strict';
// Sessions of an agent without a workspace: what POST /workspaces/create makes of `loose`, when
// they are gone, and `ghostdev agent start` typed in a terminal that is open already, with a model
// provider whose key must not be seen on the way (helpers/provider-cli.js, fake-provider.js).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const { createHarness, waitFor } = require('./helpers/server-harness');
const { nodeProgram } = require('./helpers/programs');
const { createFakeProvider } = require('./helpers/fake-provider');

const WIN = process.platform === 'win32';
const KEY = 'sk-NEVER-LEAK-this-0123456789wxyz';
const CLI = P.join(__dirname, '..', '..', 'bin', 'ghostdev');

test('an agent without a workspace', async (t) => {
  const h = createHarness('gdloose-');
  const app = await h.boot();
  t.after(h.cleanup);
  const dir = P.join(h.root, 'notes');
  fs.mkdirSync(dir);
  const start = async (body) => {
    const r = await app.post('/workspaces/create', Object.assign({ kind: 'dir', loose: true, agent: 'fake' }, body));
    assert.strictEqual(r.status, 200, r.text);
    return app.status(r.json.id, 'ready');
  };
  let one, two;

  await t.test('takes the name of its agent and no folder from anybody', async () => {
    one = await start({ path: dir });
    two = await start({ path: dir });
    assert.deepStrictEqual([one.loose, one.name.replace(/ 2$/, '') + ' 2'], [true, two.name]);
    assert.strictEqual(one.path, dir);
    assert.strictEqual((await h.fakeReport(one.sessions[0])).cwd || dir, dir);
    const own = await app.post('/workspaces/create', { kind: 'dir', path: dir });
    assert.strictEqual(own.status, 200, 'the folder can still have a workspace');
    assert.strictEqual((await app.post('/workspaces/create', { kind: 'dir', path: dir })).status, 409, 'one');
    assert.strictEqual((await start({})).path, h.root, 'without a folder: the files root');
  });

  await t.test('needs an agent, and no project', async () => {
    for (const body of [{ agent: undefined }, { agent: 'shell' }, { kind: 'main', projectId: 'x' }]) {
      const r = await app.post('/workspaces/create', Object.assign({ kind: 'dir', path: dir, loose: true, agent: 'fake' }, body));
      assert.ok(r.status >= 400, JSON.stringify(body));
    }
  });

  await t.test('is not archived: there would be no place to find it', async () => {
    const r = await app.post('/workspaces/archive', { id: one.id });
    assert.deepStrictEqual([r.status, r.json.code], [409, 'workspace.looseArchive']);
  });

  await t.test('is gone with its last session', async () => {
    await app.post('/sessions/kill', { s: one.sessions[0] });
    assert.strictEqual(await app.workspace(one.id), undefined);
    await h.terminal.kill(two.sessions[0]); // outside ghostdev
    const view = await waitFor(async () => { const r = (await app.get('/sessions/restore')); return JSON.stringify(r).includes(two.id) || !await app.workspace(two.id) ? r : null; }, { what: 'the lost session', timeout: 40000 });
    if (await app.workspace(two.id)) {
      assert.ok(JSON.stringify(view).includes(two.sessions[0]), 'kept while it can be started again');
      await app.post('/sessions/restore/dismiss', { sessions: [two.sessions[0]] });
      await waitFor(async () => !await app.workspace(two.id), { what: 'it is gone', timeout: 20000 });
    }
  });
});

test('after a reboot it is kept, and started again in the same place', async (t) => {
  const h = createHarness('gdlooseboot-');
  t.after(h.cleanup);
  let app = await h.boot();
  const dir = P.join(h.root, 'notes');
  fs.mkdirSync(dir);
  const made = (await app.post('/workspaces/create', { kind: 'dir', loose: true, agent: 'fake', path: dir })).json;
  const ws = await app.status(made.id, 'ready');
  await h.fakeReport(ws.sessions[0]);
  await app.close();
  await h.terminal.killAll();
  app = await h.boot();
  await new Promise((r) => { setTimeout(r, 7000); }); // longer than one may stand without a session
  assert.strictEqual((await app.workspace(ws.id)).loose, true, 'kept while it can be started again');
  const r = await app.post('/sessions/restore', { sessions: ws.sessions });
  assert.strictEqual(r.status, 200, r.text);
  const back = await waitFor(async () => { const w = await app.workspace(ws.id); return w && w.sessions.length && w; }, { what: 'its session' });
  assert.deepStrictEqual([back.path, back.sessions.length], [dir, 1]);
});

test('ghostdev agent start, in a terminal that is open', { skip: WIN && 'typed in a POSIX shell' }, async (t) => {
  const h = createHarness('gdhere-');
  const fake = createFakeProvider({ key: KEY });
  const url = await fake.start();
  const bin = P.join(h.tmp, 'bin');
  const source = `process.argv[1] = ${JSON.stringify('NAME')}; require(${JSON.stringify(P.join(__dirname, 'helpers', 'provider-cli.js'))});`;
  for (const name of ['claude', 'qwen']) nodeProgram(bin, name, source.replace('NAME', name));
  const app = await h.boot({ GHOSTDEV_AGENT_PATH: bin, GHOSTDEV_PROVIDERS_ORIGIN: url, GHOSTDEV_AGENT_UPDATES: 'off' });
  t.after(async () => { await h.cleanup(); await fake.stop(); });
  const state = app.env.GHOSTDEV_STATE_DIR;
  const type = (session, words) => h.terminal.type(session, `cd ${h.root} && ${process.execPath} ${CLI} ${words} --state-dir ${state}`);
  const cli = (session) => waitFor(() => { try { return JSON.parse(fs.readFileSync(P.join(h.fakeDir, `${session}.cli.json`), 'utf8')); } catch (e) { return null; } }, { what: `the stand-in of ${session}` });
  const screen = async (session) => (await app.get(`/sessions/peek?s=${encodeURIComponent(session)}&lines=200`)).text;
  const says = (session, what) => waitFor(async () => what.test(await screen(session)), { what: `${what} on the screen of ${session}` });
  assert.strictEqual((await app.post('/providers/save', { preset: 'deepseek', key: KEY, peak: null })).status, 200);
  let mine;

  await t.test('a plain terminal becomes a session of that agent, with the provider\'s environment', async () => {
    await h.terminal.start('g-dev-7');
    await waitFor(async () => (await app.get('/sessions')).some((s) => s.name === 'g-dev-7'), { what: 'the terminal' });
    await type('g-dev-7', 'agent start DeepSeek --mode auto');
    mine = await waitFor(async () => (await app.get('/workspaces')).find((w) => w.loose && w.sessions.length), { what: 'the session of the agent' }).catch(async (e) => { throw new Error(`${e.message}\n${await screen('g-dev-7')}`); });
    const session = mine.sessions[0];
    const { argv, env } = await cli(session);
    assert.strictEqual(env.ANTHROPIC_BASE_URL, `${url}/anthropic`);
    assert.strictEqual(env.ANTHROPIC_AUTH_TOKEN, KEY);
    assert.strictEqual(argv[argv.indexOf('--permission-mode') + 1], 'acceptEdits');
    assert.ok(!argv.join(' ').includes(KEY));
    assert.ok(!(await screen(session)).includes(KEY), 'nor on the screen');
    assert.strictEqual(await h.terminal.has('g-dev-7'), false, 'the same terminal under the name of a session');
    const seen = await app.session(session, (s) => s.agent === 'deepseek');
    assert.deepStrictEqual([seen.was, mine.agent, mine.path], [['g-dev-7'], 'deepseek', h.root]);
  });

  await t.test('not where an agent is at work, and not outside ghostdev', async () => {
    const pid = Number(h.tmux('list-panes', '-t', `=${mine.sessions[0]}`, '-F', '#{pane_pid}').trim());
    const { token, url: at } = JSON.parse(fs.readFileSync(P.join(state, 'here.json'), 'utf8'));
    assert.strictEqual(Number(new URL(at).port), app.port);
    assert.strictEqual(fs.statSync(P.join(state, 'here.json')).mode & 0o777, 0o600);
    const ask = (pids, headers = { 'X-Ghostdev-Here': token }) => app.api('POST', '/agent/start-here', { body: { agent: 'claude', cwd: h.root, pids }, headers });
    const stranger = await ask([pid], {});
    assert.deepStrictEqual([stranger.status, stranger.json.code], [403, 'here.refused']);
    const busy = await ask([pid]);
    assert.deepStrictEqual([busy.status, busy.json.code], [409, 'here.busy']);
    const none = await ask([process.pid]);
    assert.deepStrictEqual([none.status, none.json.code], [409, 'here.noTerminal']);
    assert.ok(!busy.text.includes(KEY) && !none.text.includes(KEY));
  });

  await t.test('after it ended, another one in the same terminal: nothing of the provider is left', async () => {
    const session = mine.sessions[0];
    await h.terminal.type(session, 'exit');
    await app.session(session, (s) => s.exitCode === 0 || s.state === 'done' || s.state === 'shell' || s.ended, { timeout: 20000 }).catch(() => {});
    await waitFor(() => fs.existsSync(P.join(state, 'run', session, 'exit')), { what: 'its end' });
    fs.rmSync(P.join(h.fakeDir, `${session}.cli.json`));
    await type(session, 'agent start claude');
    const { env } = await cli(session);
    assert.ok(!JSON.stringify(env).includes(KEY), JSON.stringify(Object.keys(env)));
    assert.ok(!env.ANTHROPIC_BASE_URL);
    await app.session(session, (s) => s.agent === 'claude');
  });

  await t.test('refused: no such agent, a spent cap', async () => {
    await h.terminal.start('g-dev-8');
    await type('g-dev-8', 'agent start nobody');
    await says('g-dev-8', /there is no agent "nobody" here/);
    assert.strictEqual((await app.post('/providers/test', { id: 'deepseek' })).json.ok, true); // costs something
    assert.strictEqual((await app.post('/providers/save', { id: 'deepseek', caps: { day: 0.0000001 } })).status, 200);
    await type('g-dev-8', 'agent start deepseek');
    await says('g-dev-8', /has reached its daily cap/);
    assert.strictEqual(await h.terminal.has('g-dev-8'), true, 'and it is the terminal it was');
  });
});
