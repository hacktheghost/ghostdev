'use strict';
// Ghost, the assistant: off until it is opened, one session in a home of its own, a capability
// no other agent token has, and destructive requests that wait for the user.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const { spawn } = require('child_process');
const { createProjectBox, waitFor } = require('./helpers/orch-harness');
const { needsTmux } = require('./helpers/platform');

const CLI = P.join(__dirname, '..', '..', 'bin', 'ghostdev');
let t, a, b, other, far, empty;
const app = () => t.app();
const ok = (promise) => t.ok(promise);
const status = () => app().get('/assistant');
const stateDir = () => app().server.config.stateDir;

// Ghost's session and token, as the CLI in that session has them.
async function ghost() {
  const s = await status();
  assert.ok(s.session, `Ghost is not running: ${JSON.stringify(s)}`);
  return { session: s.session, id: s.workspaceId, token: t.envFile(s.session, 'GHOSTDEV_TOKEN') };
}
const running = (options) => waitFor(async () => { const s = await status(); return s.state === 'running' && s; }, Object.assign({ what: 'Ghost running' }, options));

function cli(who, args) {
  const env = { PATH: process.env.PATH, GHOSTDEV_URL: `http://127.0.0.1:${app().port}`, GHOSTDEV_WS: who.id, GHOSTDEV_TOKEN: who.token };
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('close', (code) => {
      let json = null;
      try { json = JSON.parse(stdout || stderr); } catch (e) { /* text */ }
      resolve({ code, stdout, stderr, json });
    });
  });
}

test.before(async () => {
  // No agent CLI of this machine is ever found: only the stand-ins, which are absolute paths.
  empty = fs.mkdtempSync(P.join(require('os').tmpdir(), 'gdasst-path-'));
  t = await createProjectBox('gdasst-', { GHOSTDEV_DELIVERY: 'off', GHOSTDEV_AGENT_PATH: empty, GHOSTDEV_ASSISTANT_RESUME_MS: '1500' });
  [a, b] = [await t.make('alpha'), await t.make('beta')];
  other = await t.addProject('second');
  const made = await ok(app().post('/workspaces/create', { projectId: other.id, name: 'gamma', agent: 'fake' }));
  const ws = await app().status(made.id, 'ready');
  far = { id: ws.id, name: ws.name, session: ws.sessions[0], token: t.envFile(ws.sessions[0], 'GHOSTDEV_TOKEN') };
});
test.after(async () => {
  await t.cleanup();
  fs.rmSync(empty, { recursive: true, force: true });
});

test('before it is opened there is no session, no workspace and no folder', async () => {
  const s = await status();
  assert.strictEqual(s.state, 'unopened');
  assert.strictEqual(s.enabled, true);
  assert.strictEqual(s.session, null);
  assert.strictEqual(s.workspaceId, null);
  assert.strictEqual(s.agentUsed, 'fake', 'the built-in one installed here, before the user\'s own agents');
  assert.ok(!fs.existsSync(P.join(stateDir(), 'assistant')));
  const names = (await app().get('/sessions')).map((x) => x.name).sort();
  assert.deepStrictEqual(names, [a.session, b.session, far.session].sort());
});

test('no other agent token has the assistant capability', async () => {
  const calls = [
    ['GET', '/agent/assistant/overview'], ['GET', '/agent/assistant/messages'], ['GET', `/agent/assistant/peek?target=${b.session}`],
    ['GET', '/agent/assistant/confirm?id=x'],
    ['POST', '/agent/assistant/open', { project: 'demo', prompt: 'hi' }], ['POST', '/agent/assistant/start', { workspace: b.id }],
    ['POST', '/agent/assistant/kill', { session: b.session }], ['POST', '/agent/assistant/archive', { workspace: b.id }]
  ];
  for (const [method, path, body] of calls) {
    const res = await t.agent(a, method, path, body);
    assert.strictEqual(res.status, 403, `${method} ${path}: ${res.text}`);
    assert.strictEqual(res.json.code, 'agent.capability');
    // Without a token, or with a browser's header instead of one, it is not even that.
    assert.strictEqual((await app().api(method, path, { body, headers: { 'X-Ghostdev': '0' } })).status, 401, path);
    assert.strictEqual((await app().api(method, path, { body })).status, 401, path);
  }
  // Messages stay inside the project for everybody else.
  const across = await t.agent(a, 'POST', '/agent/msg/send', { to: far.id, body: 'hello over there' });
  assert.strictEqual(across.status, 404, across.text);
  assert.strictEqual((await cli(a, ['assistant', 'overview'])).code, 3);
  // Nothing of it changed anything.
  assert.strictEqual((await status()).state, 'unopened');
  assert.ok((await app().get('/sessions')).some((x) => x.name === b.session));
});

test('no request can give a workspace the role', async () => {
  const made = await ok(app().post('/workspaces/create', { projectId: t.project.id, name: 'pretender', agent: 'fake', role: 'assistant' }));
  const ws = await app().status(made.id, 'ready');
  assert.strictEqual(ws.role, undefined);
  await ok(app().post('/workspaces/update', { id: ws.id, role: 'assistant', name: 'still a pretender' }));
  assert.strictEqual((await app().workspace(ws.id)).role, undefined);
  const res = await t.agent({ token: t.envFile(ws.sessions[0], 'GHOSTDEV_TOKEN') }, 'GET', '/agent/assistant/overview');
  assert.strictEqual(res.status, 403);
  await ok(app().post('/workspaces/delete', { id: ws.id, force: true, deleteBranch: true }));
});

test('the first open starts one session in a home below the state directory, hidden from the workspace list', async () => {
  const stream = app().subscribe();
  const opened = await ok(app().post('/assistant/open', {}));
  assert.strictEqual(opened.state, 'running');
  assert.match(opened.session, /^gw-[a-z0-9]{8}-1$/);
  assert.strictEqual(opened.agentUsed, 'fake');
  const g = await ghost();
  const report = await t.box.fakeReport(g.session);
  const home = P.join(stateDir(), 'assistant', 'home');
  assert.strictEqual(report.cwd, home);
  assert.ok(!report.argv.includes('--resume'));
  assert.ok(!report.prompt, 'no prompt is sent: an agent nobody spoke to has spent nothing');
  for (const name of ['CLAUDE.md', 'AGENTS.md', 'GEMINI.md']) {
    const text = fs.readFileSync(P.join(home, name), 'utf8');
    assert.match(text, /You are \*\*Ghost\*\*/);
    assert.match(text, /ghostdev assistant overview/);
    assert.match(text, /Nothing destructive without the user/);
  }
  assert.ok(!(await app().get('/workspaces')).some((w) => w.id === g.id || w.role), 'not one of the user\'s workspaces');
  assert.ok(!stream.events.some((e) => e.type === 'workspace' && e.data.id === g.id), 'and never announced as one');
  await stream.wait('assistant', (s) => s.state === 'running' && s.session === g.session);
  stream.close();
  // Opening again finds it.
  assert.strictEqual((await ok(app().post('/assistant/open', {}))).session, g.session);
  assert.strictEqual((await app().get('/sessions')).filter((x) => x.workspaceId === g.id).length, 1);
  // An ordinary agent does not see it among its peers, and cannot write to it by id.
  assert.ok(!(await ok(t.agent(a, 'GET', '/agent/peers'))).some((p) => p.id === g.id));
  assert.strictEqual((await t.agent(a, 'POST', '/agent/msg/send', { to: g.id, body: 'psst' })).status, 404);
});

test('Ghost sees every project, workspace and session, and not itself', async () => {
  const g = await ghost();
  const o = await ok(t.agent(g, 'GET', '/agent/assistant/overview'));
  assert.deepStrictEqual(o.projects.map((p) => p.name).sort(), ['demo', 'second']);
  assert.deepStrictEqual(o.workspaces.map((w) => w.name).sort(), ['alpha', 'beta', 'gamma']);
  const gamma = o.workspaces.find((w) => w.id === far.id);
  assert.strictEqual(gamma.project, 'second');
  assert.strictEqual(gamma.sessions[0].name, far.session);
  assert.strictEqual(gamma.sessions[0].agent, 'fake');
  assert.ok(!JSON.stringify(o).includes(g.id), 'its own home is not part of the picture');
  assert.ok(o.agents.some((x) => x.id === 'fake'));
  assert.ok(!JSON.stringify(o).includes(g.token) && !JSON.stringify(o).includes(a.token));

  const seen = await ok(t.agent(g, 'GET', `/agent/assistant/peek?target=${encodeURIComponent('gamma')}&lines=20`));
  assert.strictEqual(seen.session, far.session);
  assert.match(seen.text, /fake agent ready/);
  assert.strictEqual((await t.agent(g, 'GET', `/agent/assistant/peek?target=${g.session}`)).status, 400);
  assert.strictEqual((await t.agent(g, 'GET', '/agent/assistant/peek?target=nobody')).status, 404);

  const out = await cli(g, ['assistant', 'overview']);
  assert.strictEqual(out.code, 0, out.stderr);
  assert.match(out.stdout, /2 project\(s\), 3 workspace\(s\)/);
  assert.match(out.stdout, new RegExp(`${far.id}  gamma`));
});

test('Ghost writes to a workspace of any project, and reads what agents wrote to the user', async () => {
  const g = await ghost();
  const sent = await ok(t.agent(g, 'POST', '/agent/msg/send', { to: 'gamma', body: 'the user asks for a status' }));
  assert.strictEqual(sent.to, far.id);
  assert.strictEqual(sent.project, other.id);
  assert.deepStrictEqual((await ok(t.agent(far, 'GET', '/agent/inbox?peek=1'))).map((m) => [m.from, m.fromName, m.body]), [[g.id, 'Ghost', 'the user asks for a status']]);
  assert.strictEqual((await t.agent(g, 'POST', '/agent/msg/send', { to: 'all', body: 'everybody' })).status, 400);
  assert.strictEqual((await t.agent(g, 'POST', '/agent/msg/send', { to: 'nobody', body: 'x' })).status, 404);

  await ok(t.agent(a, 'POST', '/agent/msg/send', { to: 'human', body: 'alpha is done' }));
  const inbox = await ok(t.agent(g, 'GET', '/agent/assistant/messages?unread=1'));
  assert.deepStrictEqual(inbox.map((m) => [m.fromWorkspace, m.body]), [['alpha', 'alpha is done']]);
  assert.strictEqual((await ok(t.agent(g, 'GET', '/agent/assistant/messages?unread=1'))).length, 1, 'reading them for a summary does not mark them read');
  const out = await cli(g, ['assistant', 'inbox', '--unread']);
  assert.match(out.stdout, /alpha is done/);
});

test('the line typed into an agent says the message comes from the user\'s assistant', () => {
  const { compose } = require('../modules/orchestration/delivery');
  const m = [{ id: 'm1', from: 'abcd1234', kind: 'text', body: 'status please' }];
  assert.match(compose(m, () => 'Ghost', () => '"Ghost", the assistant your user talks to in ghostdev, on the user\'s behalf').text, /Message from "Ghost", the assistant your user talks to in ghostdev, on the user’s behalf \(workspace abcd1234\): status please/);
  assert.match(compose(m, () => 'peer', () => null).text, /agent "peer" \(workspace abcd1234\), not from your user/);
});

test('Ghost opens a workspace on a project and starts a session in one that exists', async () => {
  const g = await ghost();
  const made = await ok(t.agent(g, 'POST', '/agent/assistant/open', { project: 'second', prompt: 'busy:1 tidy the readme', agent: 'fake', name: 'Tidy readme' }));
  assert.strictEqual(made.project, 'second');
  const ws = await app().status(made.id, 'ready');
  assert.strictEqual(ws.projectId, other.id);
  assert.strictEqual(ws.name, 'Tidy readme');
  assert.strictEqual((await t.box.fakeReport(ws.sessions[0])).prompt, 'busy:1 tidy the readme');
  assert.strictEqual((await t.agent(g, 'POST', '/agent/assistant/open', { project: 'nope', prompt: 'x' })).status, 404);

  const started = await ok(t.agent(g, 'POST', '/agent/assistant/start', { workspace: ws.id, agent: 'fake' }));
  assert.notStrictEqual(started.session, ws.sessions[0]);
  await waitFor(async () => (await app().workspace(ws.id)).sessions.length === 2);
  assert.strictEqual((await t.agent(g, 'POST', '/agent/assistant/start', { workspace: g.id })).status, 404, 'its own home is not a workspace to start agents in');
  await ok(app().post('/workspaces/delete', { id: ws.id, force: true, deleteBranch: true }));
});

test('ending a session or archiving a workspace waits for the user, who may say no', async () => {
  const g = await ghost();
  const alive = async (name) => (await app().get('/sessions')).some((x) => x.name === name);
  const stream = app().subscribe();

  const asked = await ok(t.agent(g, 'POST', '/agent/assistant/kill', { session: b.session, reason: 'it is stuck' }));
  assert.strictEqual(asked.state, 'pending');
  assert.deepStrictEqual([asked.action, asked.target.session, asked.target.name, asked.reason], ['kill', b.session, 'beta', 'it is stuck']);
  assert.ok(await alive(b.session), 'asking ends nothing');
  await stream.wait('assistant', (s) => s.confirmations.some((c) => c.id === asked.id));
  await stream.wait('notice', (n) => n.code === 'assistant.confirm' && n.params.id === asked.id);
  assert.strictEqual((await ok(t.agent(g, 'POST', '/agent/assistant/kill', { session: b.session }))).id, asked.id, 'asking twice is one request');
  assert.strictEqual((await ok(t.agent(g, 'GET', `/agent/assistant/confirm?id=${asked.id}`))).state, 'pending');

  // The answer is the user's: no agent token can give it, Ghost's included.
  for (const who of [g, a]) {
    const res = await t.agent(who, 'POST', '/assistant/confirm', { id: asked.id, approve: true });
    assert.strictEqual(res.status, 403, res.text);
    assert.strictEqual(res.json.code, 'request.header');
  }
  assert.ok(await alive(b.session));

  // The CLI waits, and says that nothing happened.
  const waited = await cli(g, ['assistant', 'kill', b.session, '--timeout', '0']);
  assert.strictEqual(waited.code, 5, waited.stderr);
  assert.match(waited.stdout, /still waiting for the user: nothing was done yet/);

  const denied = await ok(app().post('/assistant/confirm', { id: asked.id, approve: false }));
  assert.strictEqual(denied.state, 'denied');
  assert.ok(await alive(b.session));
  assert.strictEqual((await app().post('/assistant/confirm', { id: asked.id, approve: true })).status, 409, 'an answer is final');
  assert.deepStrictEqual((await status()).confirmations, []);

  const again = await ok(t.agent(g, 'POST', '/agent/assistant/kill', { session: 'beta' }));
  assert.notStrictEqual(again.id, asked.id);
  const approved = await ok(app().post('/assistant/confirm', { id: again.id, approve: true }));
  assert.strictEqual(approved.state, 'approved');
  await waitFor(async () => !await alive(b.session), { what: 'the session to end' });
  assert.strictEqual((await ok(t.agent(g, 'GET', `/agent/assistant/confirm?id=${again.id}`))).state, 'approved');

  const arch = await ok(t.agent(g, 'POST', '/agent/assistant/archive', { workspace: 'beta' }));
  assert.strictEqual((await app().workspace(b.id)).status, 'ready');
  await ok(app().post('/assistant/confirm', { id: arch.id, approve: true }));
  assert.strictEqual((await app().workspace(b.id)).status, 'archived');

  // Never itself.
  assert.strictEqual((await t.agent(g, 'POST', '/agent/assistant/kill', { session: g.session })).status, 400);
  assert.strictEqual((await t.agent(g, 'POST', '/agent/assistant/archive', { workspace: g.id })).status, 404);
  stream.close();
});

test('a request the user does not answer expires, and then nothing can approve it', async () => {
  const again = await t.restart({ GHOSTDEV_ASSISTANT_CONFIRM_MS: '300' });
  assert.ok(again);
  const g = await ghost();
  const asked = await ok(t.agent(g, 'POST', '/agent/assistant/kill', { session: a.session }));
  await waitFor(async () => (await ok(t.agent(g, 'GET', `/agent/assistant/confirm?id=${asked.id}`))).state === 'expired', { what: 'the request to expire' });
  assert.strictEqual((await app().post('/assistant/confirm', { id: asked.id, approve: true })).status, 409);
  assert.ok((await app().get('/sessions')).some((x) => x.name === a.session));
  await t.restart();
});

test('a server restart keeps the session and its capability', async () => {
  const before = await ghost();
  await t.restart();
  const s = await running();
  assert.strictEqual(s.session, before.session);
  assert.strictEqual(s.workspaceId, before.id);
  await ok(t.agent(before, 'GET', '/agent/assistant/overview'));
});

test('restart continues the conversation, or starts a new one when asked', async () => {
  const before = await ghost();
  const next = await ok(app().post('/assistant/restart', {}));
  assert.strictEqual(next.state, 'running');
  assert.notStrictEqual(next.session, before.session);
  assert.ok((await t.box.fakeReport(next.session)).argv.includes('--resume'));
  assert.ok(!(await app().get('/sessions')).some((x) => x.name === before.session));
  assert.strictEqual((await t.agent(before, 'GET', '/agent/assistant/overview')).status, 401, 'the old token died with its session');

  const fresh = await ok(app().post('/assistant/restart', { fresh: true }));
  assert.ok(!(await t.box.fakeReport(fresh.session)).argv.includes('--resume'));
});

test('after a reboot it is not started by itself, and opening it resumes', { skip: needsTmux }, async () => {
  const before = await ghost();
  await app().close();
  await t.box.terminal.killAll();
  await t.restart(); // closing the closed server again is harmless
  const s = await status();
  assert.strictEqual(s.state, 'stopped');
  assert.strictEqual(s.session, null);
  // Offered with the other lost sessions, under its name.
  const lost = (await app().get('/sessions/restore')).pending.find((p) => p.workspaceId === before.id);
  assert.ok(lost, 'listed with the lost sessions');
  assert.strictEqual(lost.workspace, 'Ghost');
  const opened = await ok(app().post('/assistant/open', {}));
  assert.strictEqual(opened.state, 'running');
  assert.ok((await t.box.fakeReport(opened.session)).argv.includes('--resume'));
  assert.ok(!(await app().get('/sessions/restore')).pending.some((p) => p.workspaceId === before.id), 'and no longer offered');
});

test('an agent that cannot continue its conversation is started plain', async () => {
  const script = P.join(t.box.tmp, 'forgetful.js');
  fs.writeFileSync(script, `if (process.argv[2] === '--resume') { console.log('No conversation found'); process.exitCode = 1; }
else { console.log('ready'); setTimeout(() => {}, 600000); }\n`);
  await ok(app().post('/agents/save', { id: 'forgetful', name: 'Forgetful', command: process.execPath, args: [script], promptArg: 'none', resumeArgs: ['--resume'] }));
  const set = await ok(app().post('/assistant/settings', { agent: 'forgetful' }));
  assert.strictEqual(set.restartNeeded, true);
  const first = await ok(app().post('/assistant/restart', {}));
  assert.strictEqual(first.agentUsed, 'forgetful');
  // Now with a conversation to continue, which this agent refuses.
  const second = await ok(app().post('/assistant/restart', {}));
  const settled = await waitFor(async () => { const s = await status(); return s.state === 'running' && s.session !== second.session && s; }, { what: 'the plain start', timeout: 20000 });
  assert.ok(!(await app().get('/sessions')).some((x) => x.name === second.session), 'the failed one is gone');
  assert.strictEqual(settled.agentUsed, 'forgetful');
  await ok(app().post('/assistant/settings', { agent: null }));
});

test('a Claude Code session of Ghost may run its own commands without a prompt; other sessions may not', async () => {
  await ok(app().post('/assistant/settings', { agent: 'boxed' }));
  const s = await ok(app().post('/assistant/restart', { fresh: true }));
  const allow = (session) => JSON.parse(fs.readFileSync(P.join(stateDir(), 'hooks', `${session}.json`), 'utf8')).permissions.allow;
  const mine = allow(s.session);
  for (const rule of ['Bash(ghostdev assistant:*)', 'Bash(ghostdev msg send:*)', 'Bash(ghostdev status)']) assert.ok(mine.includes(rule), rule);
  const plain = await t.make('plain hooks', { agent: 'boxed' });
  assert.ok(!allow(plain.session).some((rule) => /assistant|msg send/.test(rule)));
  await ok(app().post('/workspaces/delete', { id: plain.id, force: true, deleteBranch: true }));
  await ok(app().post('/assistant/settings', { agent: null }));
});

test('settings are checked, and turning Ghost off ends its session and refuses to start it', async () => {
  for (const body of [{ agent: 'nope' }, { agent: 'shell' }, { enabled: 'yes' }, { model: 5 }]) {
    const res = await app().post('/assistant/settings', body);
    assert.strictEqual(res.status, 400, JSON.stringify(body));
  }
  const g = await ghost();
  const victim = await t.make('victim');
  const asked = await ok(t.agent(g, 'POST', '/agent/assistant/kill', { session: victim.session }));
  const off = await ok(app().post('/assistant/settings', { enabled: false }));
  assert.strictEqual(off.state, 'disabled');
  assert.strictEqual(off.session, null);
  assert.deepStrictEqual(off.confirmations, []);
  await waitFor(async () => !(await app().get('/sessions')).some((x) => x.workspaceId === g.id), { what: 'Ghost to stop' });
  assert.strictEqual((await t.agent(g, 'GET', '/agent/assistant/overview')).status, 401);
  assert.strictEqual((await app().post('/assistant/confirm', { id: asked.id, approve: true })).status, 409, 'what it asked for is void');
  for (const path of ['/assistant/open', '/assistant/restart']) {
    const res = await app().post(path, {});
    assert.strictEqual(res.status, 409, path);
    assert.strictEqual(res.json.code, 'assistant.disabled');
  }
  // Still off after a restart of the server.
  await t.restart();
  assert.strictEqual((await status()).state, 'disabled');
  assert.ok(!(await app().get('/sessions')).some((x) => x.workspaceId === g.id));

  const on = await ok(app().post('/assistant/settings', { enabled: true }));
  assert.strictEqual(on.state, 'stopped');
  const opened = await ok(app().post('/assistant/open', {}));
  assert.strictEqual(opened.state, 'running');
  assert.strictEqual(opened.workspaceId, g.id, 'the same home');
});

test('with no agent installed it says so instead of starting anything', async () => {
  await app().post('/assistant/stop', {});
  await t.restart({ GHOSTDEV_FAKE_AGENT: '0' });
  for (const id of ['boxed', 'forgetful']) await app().post('/agents/delete', { id });
  const s = await status();
  assert.strictEqual(s.state, 'stopped');
  assert.strictEqual(s.error.code, 'assistant.noAgent');
  const res = await app().post('/assistant/open', {});
  assert.strictEqual(res.status, 409);
  assert.strictEqual(res.json.code, 'assistant.noAgent');
});
