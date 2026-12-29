'use strict';
// Private tmux socket derivation for non-default state directories, and multi-server isolation.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const P = require('path');
const { loadConfig, resolveTmuxSocket, tmuxSocketName, tmuxSocketArgs } = require('../lib/config');
const { createHarness } = require('./helpers/server-harness');
const { needsTmux, posixOnly } = require('./helpers/platform');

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

test('resolveTmuxSocket: root reading another user\'s tmux takes that user\'s ~/.ghostdev as the default', (t) => {
  const tmp = fs.realpathSync(fs.mkdtempSync(P.join(os.tmpdir(), 'gdsock-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const rootHome = P.join(tmp, 'root');
  const aliceHome = P.join(tmp, 'home', 'alice');
  const elsewhere = P.join(tmp, 'var', 'ghostdev');
  for (const d of [P.join(rootHome, '.ghostdev'), P.join(aliceHome, '.ghostdev'), elsewhere]) fs.mkdirSync(d, { recursive: true });
  fs.symlinkSync(P.join(aliceHome, '.ghostdev'), P.join(tmp, 'link-alice'));
  const asked = [];
  const homeOf = (user) => { asked.push(user); return user === 'alice' ? aliceHome : ''; };
  const root = { userHome: rootHome, uid: 0, homeOf };
  const env = { HOME: rootHome, GHOSTDEV_TMUX_USER: 'alice' };
  const aliceState = P.join(aliceHome, '.ghostdev');

  // The state directory in the tmux user's home: their default tmux server, not gd-<hash>.
  assert.strictEqual(resolveTmuxSocket(env, aliceState, root), 'default');
  assert.strictEqual(resolveTmuxSocket(env, P.join(tmp, 'link-alice'), root), 'default');
  assert.strictEqual(loadConfig({ ...env, GHOSTDEV_STATE_DIR: aliceState }, root).tmuxSocket, 'default');
  assert.deepStrictEqual([...new Set(asked)], ['alice']);
  // Root's own ~/.ghostdev, the default when GHOSTDEV_STATE_DIR is unset, still reads it too.
  assert.strictEqual(resolveTmuxSocket(env, P.join(rootHome, '.ghostdev'), root), 'default');
  assert.strictEqual(loadConfig(env, root).tmuxSocket, 'default');
  // Any other directory stays isolated, and an explicit socket wins as always.
  assert.match(resolveTmuxSocket(env, elsewhere, root), /^gd-[0-9a-f]{12}$/);
  assert.strictEqual(resolveTmuxSocket({ ...env, GHOSTDEV_TMUX_SOCKET: 'team' }, aliceState, root), 'team');

  // Only root runs tmux as somebody else: for anyone else, and for root naming itself or
  // nobody, another user's home means nothing.
  asked.length = 0;
  assert.match(resolveTmuxSocket(env, aliceState, { ...root, uid: 1000 }), /^gd-[0-9a-f]{12}$/);
  assert.match(resolveTmuxSocket({ HOME: rootHome, GHOSTDEV_TMUX_USER: 'root' }, aliceState, root), /^gd-[0-9a-f]{12}$/);
  assert.match(resolveTmuxSocket({ HOME: rootHome }, aliceState, root), /^gd-[0-9a-f]{12}$/);
  assert.deepStrictEqual(asked, []);
  // A user the system does not know changes nothing.
  assert.match(resolveTmuxSocket({ HOME: rootHome, GHOSTDEV_TMUX_USER: 'nobody-here' }, aliceState, root), /^gd-[0-9a-f]{12}$/);
  assert.strictEqual(resolveTmuxSocket({ HOME: rootHome, GHOSTDEV_TMUX_USER: 'nobody-here' }, P.join(rootHome, '.ghostdev'), root), 'default');
});

test('resolveTmuxSocket: the home of the tmux user comes from the system\'s user database', { skip: posixOnly('the user database of a POSIX system (getent, /etc/passwd), and a tmux socket that Windows never has') }, () => {
  // The real lookup, with this process posing as root: whoever runs the tests is a known user.
  const me = os.userInfo();
  const state = P.join(me.homedir, '.ghostdev');
  const elsewhereHome = P.join(os.tmpdir(), 'gd-no-such-home');
  const got = resolveTmuxSocket({ HOME: elsewhereHome, GHOSTDEV_TMUX_USER: me.username }, state, { userHome: elsewhereHome, uid: 0 });
  assert.strictEqual(got, me.username === 'root' ? resolveTmuxSocket({ HOME: elsewhereHome }, state, { userHome: elsewhereHome }) : 'default');
});

test('two servers with different state directories use isolated tmux servers and never see each other\'s sessions', { skip: needsTmux }, async (t) => {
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
