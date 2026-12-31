'use strict';
// What comes back after a restart and how: the exact command line of every agent, shells and
// their folders, sessions lost while the server runs, the setting, and agents put to sleep.
// The CLIs are stand-ins (helpers/fake-clis.js) that write down how they were started.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const { createHarness, waitFor } = require('./helpers/server-harness');
const { writeFakeClis, writeRecorders } = require('./helpers/fake-clis');
const { HOST_BACKEND, WIN } = require('./helpers/platform');

const box = createHarness('gdresume-');
const bin = P.join(box.tmp, 'cli-bin');
// Without ghostdev's own tools: their arguments have tests of their own (mcp-own-tools, below).
const ENV = { GHOSTDEV_AGENT_PATH: bin, GHOSTDEV_AGENT_MODELS: 'off', GHOSTDEV_AGENT_TOOLS: 'off', GHOSTDEV_SKILL_DIR: 'off' };
let app, project;

test.before(async () => {
  fs.mkdirSync(bin, { recursive: true });
  writeFakeClis(bin, { conversations: true });
  writeRecorders(bin, ['gemini', 'opencode', 'copilot', 'qwen', 'kiro-cli', 'pi', 'agy']);
  app = await box.boot(ENV);
  box.repo('demo', { 'README.md': '# demo\n', 'src/a.txt': 'a\n' });
  project = (await app.post('/projects/add', { path: 'demo' })).json;
});
test.after(box.cleanup);
test.beforeEach(async () => {
  for (const s of await app.get('/sessions')) await app.post('/sessions/kill', { s: s.name });
  const { pending } = await app.get('/sessions/restore');
  await app.post('/sessions/restore/dismiss', { sessions: pending.map((p) => p.session) });
  await app.post('/sessions/restore/settings', { auto: false, sleepMinutes: 0 });
});

const argv = (session) => waitFor(() => {
  try { return JSON.parse(fs.readFileSync(P.join(box.fakeDir, `${session}.argv`), 'utf8')); } catch (e) { return null; }
}, { what: `the command line of ${session}` });
async function ready(fields) {
  const r = await app.post('/workspaces/create', Object.assign({ projectId: project.id, name: 'task' }, fields));
  assert.strictEqual(r.status, 200, r.text);
  const ws = await app.status(r.json.id, 'ready');
  if (ws.agent && ws.agent !== 'shell') await argv(ws.sessions[0]);
  return ws;
}
const open = async (id, fields) => {
  const r = await app.post('/workspaces/terminal', Object.assign({ id }, fields));
  assert.strictEqual(r.status, 200, r.text);
  return r.json.session;
};
const pending = async () => (await app.get('/sessions/restore')).pending;
async function resume(sessions) {
  const r = await app.post('/sessions/restore', sessions ? { sessions } : {});
  assert.deepStrictEqual(r.json.failed, []);
  return r.json.restored;
}
async function reboot(env = {}, options) {
  await app.close();
  await box.terminal.killAll();
  app = await box.boot(Object.assign({}, ENV, env), options);
}
// Without the paths of the hook settings and the plug-in, which differ in every session.
function plain(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--settings' || args[i] === '--plugin-dir') i++;
    else out.push(args[i]);
  }
  return out;
}

test('every built-in agent is started again with the resume flag of its own CLI', async () => {
  const expected = {
    gemini: ['--resume', 'latest', '--skip-trust'], opencode: ['--continue'], kiro: ['chat', '--resume'], antigravity: ['--continue']
  };
  const made = {};
  for (const agent of Object.keys(expected)) made[agent] = await ready({ name: agent, agent });
  await reboot();
  const offered = await pending();
  assert.deepStrictEqual(offered.map((p) => [p.agent, p.how]).sort(), Object.keys(expected).map((a) => [a, 'latest']).sort());
  const restored = await resume();
  for (const agent of Object.keys(expected)) {
    const now = restored.find((r) => r.agent === agent);
    assert.deepStrictEqual([now.workspaceId, now.was], [made[agent].id, made[agent].sessions[0]]);
    assert.deepStrictEqual(plain(await argv(now.session)), expected[agent], agent);
  }
});

// What Qwen Code leaves on disk (0.34.0): `said` for one in which something was said.
function qwenChat(session, id, said) {
  const chats = P.join(box.env.HOME, '.qwen', 'projects', `-${session}`, 'chats');
  fs.mkdirSync(chats, { recursive: true });
  fs.writeFileSync(P.join(chats, `${id}.runtime.json`), '{}');
  if (said) fs.writeFileSync(P.join(chats, `${id}.jsonl`), '{}\n');
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

test('Qwen Code, Copilot and Pi are started with an id and continue that very conversation', async () => {
  const back = { qwen: '--resume', copilot: '--session-id', pi: '--session-id' };
  for (const agent of Object.keys(back)) {
    const ws = await ready({ name: agent + ' talks', agent });
    const sessions = [ws.sessions[0], await open(ws.id, { agent })];
    const ids = [];
    for (const session of sessions) {
      const args = await argv(session);
      assert.deepStrictEqual([args.length, args[0]], [2, '--session-id'], agent);
      assert.match(args[1], UUID);
      ids.push(args[1]);
      if (agent === 'qwen') qwenChat(session, args[1], true);
    }
    assert.notStrictEqual(ids[0], ids[1]);
    await reboot();
    assert.deepStrictEqual((await pending()).map((p) => p.how), ['conversation', 'conversation'], agent);
    const restored = await resume();
    for (const [i, session] of sessions.entries()) assert.deepStrictEqual(await argv(restored.find((r) => r.was === session).session), [back[agent], ids[i]], agent);
    // And once more: the id goes on with the conversation.
    await reboot();
    const again = await resume();
    assert.deepStrictEqual(await argv(again.find((r) => restored.find((x) => x.session === r.was).was === sessions[0]).session), [back[agent], ids[0]], agent);
    for (const s of await app.get('/sessions')) await app.post('/sessions/kill', { s: s.name });
  }
});

test('the id comes with the other options; asking for the latest conversation takes none', async () => {
  const ws = await ready({ name: 'options', agent: 'qwen', permission: 'auto', model: 'qwen4-max', prompt: 'hello' });
  const first = await argv(ws.sessions[0]);
  assert.deepStrictEqual([first[0], ...first.slice(2)], ['--session-id', '--approval-mode', 'auto-edit', '--model', 'qwen4-max', '--prompt-interactive', 'hello']);
  assert.deepStrictEqual(await argv(await open(ws.id, { agent: 'qwen', resume: true })), ['--continue']);
});

test('a Qwen Code session in which nothing was said starts empty; one whose files are elsewhere continues the latest', async () => {
  const ws = await ready({ name: 'silent', agent: 'qwen' });
  const silent = (await argv(ws.sessions[0]))[1];
  qwenChat(ws.sessions[0], silent, false);
  const other = await ready({ name: 'elsewhere', agent: 'qwen' });
  await reboot();
  assert.deepStrictEqual(Object.fromEntries((await pending()).map((p) => [p.session, p.how])), { [ws.sessions[0]]: 'new', [other.sessions[0]]: 'latest' });
  const restored = await resume();
  const args = await argv(restored.find((r) => r.was === ws.sessions[0]).session);
  assert.strictEqual(args[0], '--session-id');
  assert.notStrictEqual(args[1], silent, 'an id is for one conversation');
  assert.deepStrictEqual(await argv(restored.find((r) => r.was === other.sessions[0]).session), ['--continue']);
});

test('a version that knows the option for tools gets it, together with the conversation', async () => {
  await reboot({ GHOSTDEV_AGENT_TOOLS: 'on' });
  try {
    const got = await argv((await ready({ name: 'with tools', agent: 'qwen' })).sessions[0]);
    assert.deepStrictEqual([got[0], got[2], P.basename(got[3]), got.length], ['--session-id', '--mcp-config', 'mcp.json', 4]);
  } finally { await reboot(); }
});

test('a version without the option is started without it, and continues the latest', async () => {
  const old = P.join(box.tmp, 'old-bin');
  fs.mkdirSync(old, { recursive: true });
  writeRecorders(old, ['qwen', 'copilot', 'pi'], { version: '0.10.0' });
  await app.close();
  app = await box.boot(Object.assign({}, ENV, { GHOSTDEV_AGENT_PATH: old }));
  try {
    for (const agent of ['qwen', 'copilot', 'pi']) {
      const ws = await ready({ name: `old ${agent}`, agent });
      assert.deepStrictEqual(await argv(ws.sessions[0]), [], agent);
    }
    // Nor with an option for tools that it may not know.
    await reboot({ GHOSTDEV_AGENT_PATH: old, GHOSTDEV_AGENT_TOOLS: 'on', GHOSTDEV_SKILL_DIR: '' });
    assert.deepStrictEqual((await pending()).map((p) => p.how), ['latest', 'latest', 'latest']);
    for (const r of await resume()) assert.deepStrictEqual(await argv(r.session), ['--continue']);
  } finally { await app.close(); app = await box.boot(ENV); }
});

test('Claude Code sessions of one workspace each resume their own conversation, one at a time', async () => {
  const ws = await ready({ name: 'two talks', agent: 'claude', permission: 'auto', model: 'opus', prompt: 'first' });
  const [one] = ws.sessions;
  const two = await open(ws.id, { agent: 'claude', prompt: 'second' });
  const silent = await open(ws.id, { agent: 'claude' });
  for (const s of [one, two]) await app.session(s, (x) => x.detail === 'All tests pass.', { timeout: 15000 });
  await app.session(silent, (x) => x.state === 'input' && x.source === 'hooks', { timeout: 15000 });
  await reboot();
  const how = Object.fromEntries((await pending()).map((p) => [p.session, p.how]));
  assert.deepStrictEqual(how, { [one]: 'conversation', [two]: 'conversation', [silent]: 'new' }, 'nothing was said in the third: there is nothing to resume');

  const [first] = await resume([one]);
  const a = plain(await argv(first.session));
  assert.strictEqual(a[0], '--resume');
  assert.match(a[1], /^[0-9a-f-]{36}$/);
  assert.ok(a.includes('auto') && a.includes('opus'), a.join(' '));
  assert.ok(!a.includes('first'), 'the first prompt is not sent again');
  assert.deepStrictEqual((await pending()).map((p) => p.session).sort(), [silent, two].sort(), 'the others are still offered');
  await app.session(first.session, (s) => Array.isArray(s.was) && s.was[0] === one, { what: 'its earlier name' });

  const rest = await resume();
  const b = plain(await argv(rest.find((r) => r.was === two).session));
  assert.strictEqual(b[0], '--resume');
  assert.notStrictEqual(b[1], a[1], 'each its own conversation');
  assert.deepStrictEqual(plain(await argv(rest.find((r) => r.was === silent).session)), []);

  // Lost again before anything more is said: the same conversation, and the name goes on.
  await app.session(first.session, (s) => s.source === 'hooks' && s.state === 'input', { timeout: 15000 });
  await reboot();
  const [again] = await resume([first.session]);
  assert.deepStrictEqual(plain(await argv(again.session)).slice(0, 2), a.slice(0, 2));
  await app.session(again.session, (s) => (s.was || []).join() === [first.session, one].join(), { what: 'both earlier names' });
});

test('Codex resumes the session its own record names', async () => {
  const ws = await ready({ name: 'codex', agent: 'codex', prompt: 'hello' });
  await app.session(ws.sessions[0], (s) => s.source === 'log' && s.state === 'input', { timeout: 15000 });
  await reboot();
  assert.deepStrictEqual((await pending()).map((p) => p.how), ['conversation']);
  const [r] = await resume();
  const args = await argv(r.session);
  assert.strictEqual(args[0], 'resume');
  assert.match(args[1], /^[0-9a-f-]{36}$/);
});

test('shells come back empty in the folder they were in, those of no workspace under their name', async () => {
  const ws = await ready({ name: 'shells', agent: null });
  const inside = P.join(ws.path, 'src');
  const elsewhere = P.join(box.root, 'demo', 'src');
  await box.terminal.shell('g-1');
  // Typed at the prompt, as a user does: a shell that is still starting may lose it.
  const atPrompt = (s) => waitFor(async () => /[$#%>]\s*$/.test(((await app.get(`/sessions/peek?s=${s}`)) || {}).text || ''), { timeout: 30000, what: `the prompt of ${s}` });
  await atPrompt(ws.sessions[0]);
  await atPrompt('g-1');
  await box.terminal.type(ws.sessions[0], `cd "${inside}"`);
  await box.terminal.type('g-1', `cd "${elsewhere}"`);
  const real = (p) => { try { return fs.realpathSync.native(p); } catch (e) { return null; } };
  await app.session(ws.sessions[0], (s) => s.cwd && real(s.cwd) === real(inside), { timeout: 15000 });
  await app.session('g-1', (s) => s.cwd && real(s.cwd) === real(elsewhere), { timeout: 15000 });
  await reboot();
  assert.deepStrictEqual((await pending()).map((p) => [p.session, p.workspaceId, p.how]).sort(), [['g-1', null, 'shell'], [ws.sessions[0], ws.id, 'shell']].sort());
  const restored = await resume();
  const mine = restored.find((r) => r.workspaceId === ws.id);
  assert.strictEqual(restored.find((r) => r.was === 'g-1').session, 'g-1');
  await app.session(mine.session, (s) => s.cwd && real(s.cwd) === real(inside), { timeout: 15000 });
  await app.session('g-1', (s) => s.cwd && real(s.cwd) === real(elsewhere), { timeout: 15000 });
  assert.deepStrictEqual(await pending(), []);
});

// On Windows the test above runs in the real one.
test('the shell of a workspace tells its folder as Git Bash does', { skip: (!HOST_BACKEND || WIN) && 'needs the session host, and a stand-in for Git Bash' }, async () => {
  const dir = P.join(box.tmp, 'git-bash');
  fs.mkdirSync(dir);
  fs.writeFileSync(P.join(dir, 'rc'), 'pwd() { [ "$1" = -W ] && echo "C:/drive$PWD"; }\nPS1="$ "\n');
  fs.writeFileSync(P.join(dir, 'bash.exe'), `#!/bin/sh\nexec bash --rcfile '${P.join(dir, 'rc')}' -i\n`, { mode: 0o755 });
  const other = await box.boot(Object.assign({}, ENV, { GHOSTDEV_STATE_DIR: P.join(box.tmp, 'state-git-bash'), GHOSTDEV_DEFAULT_SHELL: P.join(dir, 'bash.exe') }));
  try {
    const added = (await other.post('/projects/add', { path: 'demo' })).json;
    const made = await other.post('/workspaces/create', { projectId: added.id, name: 'folder', agent: null });
    assert.strictEqual(made.status, 200, made.text);
    const ws = await other.status(made.json.id, 'ready');
    await other.session(ws.sessions[0], (s) => s.cwd === `C:\\drive${ws.path.replace(/\//g, '\\')}`);
  } finally { await other.close(); }
});

test('sessions that die with the terminal backend while the server runs are offered too, closed ones are not', async () => {
  const ws = await ready({ name: 'crash', agent: 'pi' });
  const shell = await open(ws.id, { agent: 'shell' });
  const closed = await open(ws.id, { agent: 'shell' });
  await box.terminal.start('g-2');
  for (const s of [shell, closed, 'g-2']) await app.session(s, () => true);
  const stream = app.subscribe();
  await stream.wait('sessions', (l) => l.length === 4);
  await box.terminal.kill(closed); // closed in tmux itself, by the user
  await stream.wait('sessions', (l) => l.length === 3);
  assert.deepStrictEqual(await pending(), []);
  await new Promise((r) => setTimeout(r, 1100)); // tmux tells whole seconds
  await box.terminal.killAll();
  if (HOST_BACKEND) (await box.hostDriver()).close(); // the desktop application starts it again
  const told = await stream.wait('restore', (d) => d.pending.length === 3, { timeout: 15000 });
  assert.deepStrictEqual(told.data.pending.map((p) => p.session).sort(), [ws.sessions[0], shell, 'g-2'].sort());
  const at = stream.events.indexOf(told);
  assert.ok(!stream.events.slice(0, at).some((e) => e.type === 'sessions' && !e.data.length), 'told before the sessions leave the list');
  stream.close();
  const restored = await resume([shell]);
  assert.deepStrictEqual(restored.map((r) => r.was), [shell]);
  // Opened again by hand (attaching to a name makes it): it is no longer lost.
  await box.terminal.start('g-2');
  await waitFor(async () => !(await pending()).some((p) => p.session === 'g-2'), { what: 'g-2 to leave the list' });
});

test('what the user closes or renames in ghostdev is not a loss', async () => {
  await box.terminal.start('g-3');
  await box.terminal.start('g-4');
  await app.session('g-4', () => true);
  await app.session('g-3', () => true);
  assert.strictEqual((await app.post('/sessions/rename', { s: 'g-3', to: 'mine' })).status, 200);
  await app.session('mine', () => true);
  await app.post('/sessions/kill', { s: 'g-4' });
  await app.post('/sessions/kill', { s: 'mine' });
  await waitFor(async () => !(await app.get('/sessions?fresh=1')).length, { what: 'an empty list' });
  assert.deepStrictEqual(await pending(), []);
});

test('the setting: resume everything when the server starts', async () => {
  assert.deepStrictEqual((await app.get('/sessions/restore/settings')).auto, false, 'off unless asked for');
  for (const body of [{ auto: 'yes' }, { sleepMinutes: 7 }]) assert.strictEqual((await app.post('/sessions/restore/settings', body)).status, 400);
  assert.strictEqual((await app.post('/sessions/restore/settings', { auto: true })).json.auto, true);
  const ws = await ready({ name: 'by itself', agent: 'opencode' });
  await reboot();
  const now = await waitFor(async () => { const s = (await app.workspace(ws.id)).sessions; return s.length && s[0] !== ws.sessions[0] && s[0]; }, { what: 'the session' });
  assert.deepStrictEqual(await argv(now), ['--continue']);
  // The configuration has the last word.
  await reboot({ GHOSTDEV_RESTORE_SESSIONS: 'off' });
  assert.deepStrictEqual(await app.get('/sessions/restore'), { mode: 'off', pending: [] });
  const settings = await app.get('/sessions/restore/settings');
  assert.deepStrictEqual([settings.auto, settings.fixed], [false, true]);
  assert.strictEqual((await app.post('/sessions/restore/settings', { auto: true })).status, 409);
  await reboot();
});

test('an idle agent is put to sleep when the user wants it, and wakes with its conversation', async () => {
  await reboot({}, { minuteMs: 100 }); // 15 "minutes" are 1.5 s
  const ws = await ready({ name: 'sleepy', agent: 'claude', prompt: 'hello' });
  const draft = await ready({ name: 'draft', agent: 'claude', prompt: 'hello' });
  const silent = await ready({ name: 'silent', agent: 'claude' });
  const asking = await ready({ name: 'asking', agent: 'claude', prompt: 'ask:question' });
  const busy = await ready({ name: 'busy', agent: 'claude', prompt: 'busy:60' });
  const unknown = await ready({ name: 'unknown', agent: 'pi' });
  await app.session(ws.sessions[0], (s) => s.detail === 'All tests pass.', { timeout: 15000 });
  await app.session(asking.sessions[0], (s) => s.state === 'perms', { timeout: 15000 });
  const { server } = app;
  await server.app.terminal.send({ s: draft.sessions[0], text: 'half a thou', enter: false });
  await new Promise((r) => setTimeout(r, 2500));
  assert.deepStrictEqual(await pending(), [], 'off by default');

  await app.post('/sessions/restore/settings', { sleepMinutes: 15 });
  await waitFor(async () => (await pending()).length, { timeout: 20000, what: 'one asleep' });
  await new Promise((r) => setTimeout(r, 4000));
  assert.deepStrictEqual((await pending()).map((p) => [p.session, p.reason, p.how]), [[ws.sessions[0], 'sleep', 'conversation']],
    'not the one with a draft, nor without a conversation, asking, working, or whose conversation is not known');
  const live = (await app.get('/sessions')).map((s) => s.name);
  for (const w of [draft, silent, asking, busy, unknown]) assert.ok(live.includes(w.sessions[0]), w.name);

  // It sleeps through a restart, and "forget what the restart stopped" is not about it.
  await app.post('/sessions/restore/settings', { sleepMinutes: 0 });
  await app.close();
  app = await box.boot(ENV);
  await app.post('/sessions/restore/dismiss', {});
  assert.deepStrictEqual((await pending()).map((p) => p.session), ws.sessions);
  const [woken] = await resume(ws.sessions);
  assert.strictEqual(plain(await argv(woken.session))[0], '--resume');
});
