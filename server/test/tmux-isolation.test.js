'use strict';
// Private tmux socket derivation for non-default state directories, and multi-server isolation.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const P = require('path');
const { loadConfig, resolveTmuxSocket, tmuxSocketName, tmuxSocketArgs } = require('../lib/config');
const { createHarness } = require('./helpers/server-harness');

test('resolveTmuxSocket: default directory uses default server, other directories get a stable gd-<hash>, explicit variable wins', (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(P.join(os.tmpdir(), 'gdsock-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const userHome = P.join(tmp, 'user-home');
  const defState = P.join(userHome, '.ghostdev');
  const altState = P.join(tmp, 'alt-state');
  const otherState = P.join(tmp, 'other-state');
  const fakeHome = P.join(tmp, 'fake-home');
  for (const d of [defState, altState, otherState, fakeHome]) fs.mkdirSync(d, { recursive: true });
  const linkToDefault = P.join(tmp, 'link-default');
  const linkToAlt = P.join(tmp, 'link-alt');
  fs.symlinkSync(defState, linkToDefault);
  fs.symlinkSync(altState, linkToAlt);

  // 1. Default directory of the user -> default tmux server (no extra CLI flags).
  assert.strictEqual(resolveTmuxSocket({ HOME: userHome }, defState, { userHome }), 'default');
  assert.strictEqual(resolveTmuxSocket({ HOME: userHome }, linkToDefault, { userHome }), 'default');
  assert.strictEqual(loadConfig({ HOME: userHome }, { userHome }).tmuxSocket, 'default');
  assert.strictEqual(loadConfig({ HOME: userHome }, { userHome }).tmuxSocketName, 'default');
  assert.deepStrictEqual(tmuxSocketArgs('default'), []);
  assert.strictEqual(tmuxSocketName('default'), 'default');

  // 2. Non-default state directory (explicit GHOSTDEV_STATE_DIR, or throwaway HOME) -> stable gd-<hash>.
  const derived = resolveTmuxSocket({ HOME: userHome }, altState, { userHome });
  assert.match(derived, /^gd-[0-9a-f]{12}$/);
  assert.strictEqual(resolveTmuxSocket({ HOME: userHome }, altState, { userHome }), derived, 'stable across calls');
  assert.strictEqual(resolveTmuxSocket({ HOME: userHome }, linkToAlt, { userHome }), derived, 'stable across symlinks to the same real path');
  assert.notStrictEqual(resolveTmuxSocket({ HOME: userHome }, otherState, { userHome }), derived, 'distinct per directory');
  assert.deepStrictEqual(tmuxSocketArgs(derived), ['-L', derived]);
  assert.strictEqual(tmuxSocketName(derived), derived);

  const fromFakeHome = loadConfig({ HOME: fakeHome }, { userHome });
  assert.match(fromFakeHome.tmuxSocket, /^gd-[0-9a-f]{12}$/, 'a throwaway HOME without GHOSTDEV_STATE_DIR also isolates tmux');
  assert.notStrictEqual(fromFakeHome.tmuxSocket, derived);

  // 3. Explicit GHOSTDEV_TMUX_SOCKET always wins (name, path, or "default").
  assert.strictEqual(resolveTmuxSocket({ GHOSTDEV_TMUX_SOCKET: 'my-team' }, defState, { userHome }), 'my-team');
  assert.deepStrictEqual(tmuxSocketArgs('my-team'), ['-L', 'my-team']);
  assert.strictEqual(tmuxSocketName('my-team'), 'my-team');

  const sockPath = P.join(tmp, 'nested', 'custom.sock');
  assert.strictEqual(resolveTmuxSocket({ GHOSTDEV_TMUX_SOCKET: sockPath }, altState, { userHome }), sockPath);
  assert.deepStrictEqual(tmuxSocketArgs(sockPath), ['-S', sockPath]);
  assert.strictEqual(tmuxSocketName(sockPath), 'custom.sock', 'only the basename is exposed, never the directory path');

  assert.strictEqual(resolveTmuxSocket({ GHOSTDEV_TMUX_SOCKET: 'default' }, altState, { userHome }), 'default');
  assert.deepStrictEqual(tmuxSocketArgs(resolveTmuxSocket({ GHOSTDEV_TMUX_SOCKET: 'default' }, altState, { userHome })), []);

  // 4. Host terminal backend reports null tmuxSocketName.
  assert.strictEqual(loadConfig({ GHOSTDEV_STATE_DIR: altState, GHOSTDEV_TERMINAL: 'host' }, { userHome }).tmuxSocketName, null);
});

test('two servers with different state directories use isolated tmux servers and never see each other\'s sessions', async (t) => {
  // Both servers share the same TMUX_TMPDIR and have no GHOSTDEV_TMUX_SOCKET set: only their
  // state directories differ, so without derived socket names they would share one tmux server.
  const box = createHarness('gdiso-');
  t.after(() => box.cleanup());

  fs.mkdirSync(P.join(box.root, 'dir-a'));
  fs.mkdirSync(P.join(box.root, 'dir-b'));

  const serverA = await box.boot({ GHOSTDEV_STATE_DIR: P.join(box.tmp, 'state-a') });
  const serverB = await box.boot({ GHOSTDEV_STATE_DIR: P.join(box.tmp, 'state-b') });
  t.after(async () => {
    await Promise.all([serverA.close(), serverB.close()]);
  });

  const [healthA, healthB, statsA, statsB] = await Promise.all([
    serverA.get('/healthz'), serverB.get('/healthz'),
    serverA.get('/stats'), serverB.get('/stats')
  ]);
  assert.match(healthA.tmuxSocket, /^gd-[0-9a-f]{12}$/);
  assert.match(healthB.tmuxSocket, /^gd-[0-9a-f]{12}$/);
  assert.notStrictEqual(healthA.tmuxSocket, healthB.tmuxSocket);
  assert.strictEqual(statsA.tmuxSocket, healthA.tmuxSocket);
  assert.strictEqual(statsB.tmuxSocket, healthB.tmuxSocket);

  const createA = await serverA.post('/workspaces/create', { kind: 'dir', path: 'dir-a', name: 'only-in-a', agent: 'fake' });
  assert.strictEqual(createA.status, 200, createA.text);
  const wsA = await serverA.status(createA.json.id, 'ready');
  const sessA = wsA.sessions[0];
  await serverA.session(sessA, () => true);

  // Server B creates no session yet: its tmux list must be completely empty, and A's session is 404 on B.
  assert.deepStrictEqual(await serverB.get('/sessions'), []);
  assert.strictEqual((await serverB.api('GET', `/sessions/peek?s=${encodeURIComponent(sessA)}`)).status, 404);
  assert.strictEqual((await serverB.post('/sessions/send', { s: sessA, text: 'intrude' })).status, 404);

  // Start a workspace in B too: A and B each list only their own session.
  const createB = await serverB.post('/workspaces/create', { kind: 'dir', path: 'dir-b', name: 'only-in-b', agent: 'fake' });
  assert.strictEqual(createB.status, 200, createB.text);
  const wsB = await serverB.status(createB.json.id, 'ready');
  const sessB = wsB.sessions[0];
  await serverB.session(sessB, () => true);

  const [listA, listB] = await Promise.all([serverA.get('/sessions'), serverB.get('/sessions')]);
  assert.deepStrictEqual(listA.map((s) => s.name), [sessA]);
  assert.deepStrictEqual(listB.map((s) => s.name), [sessB]);
  assert.strictEqual((await serverA.api('GET', `/sessions/peek?s=${encodeURIComponent(sessB)}`)).status, 404);
});
