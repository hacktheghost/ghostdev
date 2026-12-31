'use strict';
// The `ghostdev` command, how sessions get it, and what its token may and may not do.
const test = require('node:test');
const assert = require('node:assert');
const { hookShell } = require('./helpers/programs');
const fs = require('fs');
const P = require('path');
const http = require('http');
const os = require('os');
const { spawn, execFileSync } = require('child_process');
const { createProjectBox, waitFor, FAKE_AGENT } = require('./helpers/orch-harness');
const { WIN, HOST_BACKEND } = require('./helpers/platform');

const REPO = P.join(__dirname, '..', '..');
const CLI = P.join(REPO, 'bin', 'ghostdev');
const SKILL = P.join(REPO, 'agent-skill', 'ghostdev');
let t, a, b, pid;
const ok = (promise) => t.ok(promise);

// The test server gets a new port on every restart (a real one keeps its port).
const envOf = (who) => ({
  PATH: process.env.PATH, GHOSTDEV_URL: `http://127.0.0.1:${t.app().port}`,
  GHOSTDEV_WS: t.envFile(who.session, 'GHOSTDEV_WS'), GHOSTDEV_TOKEN: t.envFile(who.session, 'GHOSTDEV_TOKEN')
});

// Run the CLI as `who` (or with `env`): -> { code, stdout, stderr, json }.
function cli(who, args, { env = envOf(who), input } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('close', (code) => {
      let json = null;
      try { json = JSON.parse(stdout || stderr); } catch (e) { /* text */ }
      resolve({ code, stdout, stderr, json });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

test.before(async () => {
  t = await createProjectBox('gdorc-', { GHOSTDEV_DELIVERY: 'off' });
  pid = t.project.id;
  [a, b] = [await t.make('alpha'), await t.make('beta')];
});
test.after(() => t.cleanup());

test('sessions get the command on PATH and their own secret, outside the tmux command line', async () => {
  const report = await t.box.fakeReport(a.session);
  // Windows: the launchers of bin/win, which cmd.exe, PowerShell and Git Bash can all start.
  assert.strictEqual(report.env.PATH.split(P.delimiter)[0], WIN ? P.join(REPO, 'bin', 'win') : P.join(REPO, 'bin'));
  const env = envOf(a);
  assert.strictEqual(env.GHOSTDEV_WS, a.id);
  assert.strictEqual(t.envFile(a.session, 'GHOSTDEV_URL'), `http://127.0.0.1:${t.app().port}`);
  assert.match(env.GHOSTDEV_TOKEN, /^[A-Za-z0-9_-]{32}$/);
  assert.notStrictEqual(env.GHOSTDEV_TOKEN, b.token);
  assert.strictEqual(t.envFile(a.session, 'GHOSTDEV_CLI'), WIN ? P.join(REPO, 'bin', 'win', 'ghostdev.cmd') : CLI);
  assert.strictEqual(t.envFile(a.session, 'GHOSTDEV_SKILL'), P.join(SKILL, 'SKILL.md'));
  assert.ok(t.envFile(a.session, 'GHOSTDEV_AGENT_HINT').includes('ghostdev --help'));
  // Windows has no file modes (the state directory's access list is the user's) and no ps(1).
  if (!WIN) assert.strictEqual(fs.statSync(P.join(t.app().server.config.stateDir, 'run', a.session, 'env', 'GHOSTDEV_TOKEN')).mode & 0o777, 0o600);
  if (!HOST_BACKEND) assert.ok(!t.box.tmux('show-environment', '-t', `=${a.session}:`).includes('GHOSTDEV_TOKEN'));
  if (!WIN) assert.ok(!execFileSync('ps', ['-eo', 'args'], { encoding: 'utf8' }).includes(env.GHOSTDEV_TOKEN));
  // Nothing in any API answer carries it either.
  for (const path of ['/workspaces', '/sessions', '/messages', '/tasks', '/fanout']) {
    assert.ok(!(await t.app().api('GET', path)).text.includes(env.GHOSTDEV_TOKEN), path);
  }
});

test('a directory already on PATH is not moved to the front, and the token is not inherited further', () => {
  const { agentEnv } = require('../lib/agent-access');
  // Folders and a PATH the way this system writes them: "/usr/local/bin" and ":" on POSIX.
  const [bin, mine, system] = ['/usr/local/bin', '/home/x/.local/bin', '/usr/bin'].map((dir) => P.resolve(dir));
  const files = { cli: P.join(bin, 'ghostdev'), skillDir: null };
  const fields = { url: 'u', workspaceId: 'w', token: 'k', files };
  assert.strictEqual(agentEnv(Object.assign({ path: [mine, bin].join(P.delimiter) }, fields)).PATH, [mine, bin].join(P.delimiter));
  assert.strictEqual(agentEnv(Object.assign({ path: system }, fields)).PATH, [bin, system].join(P.delimiter));
  assert.deepStrictEqual(require('../lib/exec').cleanEnv({ GHOSTDEV_TOKEN: 'k', KEEP: '1' }), { KEEP: '1' });
});

test('from inside a session the bare command works', async () => {
  const script = P.join(t.box.tmp, 'inside.sh');
  const out = P.join(t.box.tmp, 'inside.json');
  const sh = (path) => `'${path.replace(/\\/g, '/')}'`; // "D:/a/x" is a path to Git Bash too
  fs.writeFileSync(script, `command -v ghostdev > ${sh(`${out}.where`)}\nghostdev status --json > ${sh(out)}\nsleep 60\n`);
  await t.app().post('/agents/save', { id: 'inside', name: 'Inside', command: hookShell(), args: [script], promptArg: 'none' });
  const who = await t.make('from inside', { agent: 'inside' });
  const status = await waitFor(() => { try { return JSON.parse(fs.readFileSync(out, 'utf8')); } catch (e) { return null; } });
  // Git Bash finds the launcher of bin/win, and names it its own way ("/d/a/...").
  if (WIN) assert.match(fs.readFileSync(`${out}.where`, 'utf8').trim(), /\/bin\/win\/ghostdev$/);
  else assert.strictEqual(fs.readFileSync(`${out}.where`, 'utf8').trim(), CLI);
  assert.strictEqual(status.workspace.id, who.id);
  await ok(t.app().post('/workspaces/delete', { id: who.id, force: true, deleteBranch: true }));
});

test('Claude Code sessions load the skill for that session and may only read without asking', async () => {
  await t.app().post('/agents/save', { id: 'claudish', name: 'Claudish', command: process.execPath, args: [FAKE_AGENT, '--agent'], detect: 'claude-hooks' });
  const who = await t.make('claude like', { agent: 'claudish' });
  const report = await t.box.fakeReport(who.session);
  assert.strictEqual(report.argv[report.argv.indexOf('--plugin-dir') + 1], SKILL);
  // ghostdev's own tools come with every session, whether or not the user has MCP servers.
  assert.deepStrictEqual([report.pluginDir, report.prompt], [SKILL, null], 'the flags are not taken for a prompt');
  assert.match(report.mcp, /mcp\.json$/);
  assert.ok(!(await t.box.fakeReport(a.session)).argv.includes('--plugin-dir'), 'other agents get no such flag');
  const settings = JSON.parse(fs.readFileSync(report.settings, 'utf8'));
  assert.ok(settings.permissions.allow.includes('Bash(ghostdev status)'));
  assert.ok(!settings.permissions.allow.some((rule) => /msg|claim|done|add|block|release|Bash\(ghostdev:/.test(rule)));
  assert.ok(!fs.existsSync(P.join(t.box.home, '.claude', 'skills')), 'nothing written to the user\'s ~/.claude');
  assert.strictEqual(t.box.git(t.box.root + '/demo', 'status', '--porcelain'), '');
  const head = fs.readFileSync(P.join(SKILL, 'SKILL.md'), 'utf8').split('\n');
  assert.deepStrictEqual([head[0], head[1], head[2].startsWith('description: '), head[3]], ['---', 'name: ghostdev', true, '---']);
  await ok(t.app().post('/workspaces/delete', { id: who.id, force: true, deleteBranch: true }));

  await t.restart({ GHOSTDEV_DELIVERY: 'off', GHOSTDEV_SKILL_DIR: 'off' });
  const bare = await t.make('no skill', { agent: 'claudish' });
  assert.ok(!(await t.box.fakeReport(bare.session)).argv.includes('--plugin-dir'));
  assert.strictEqual(t.envFile(bare.session, 'GHOSTDEV_SKILL'), null);
  await ok(t.app().post('/workspaces/delete', { id: bare.id, force: true, deleteBranch: true }));
});

test('the token is good for /agent/* only, from this machine, while the workspace lives', async () => {
  const api = (method, path, headers, body) => t.app().api(method, path, { body, headers });
  const mine = { 'X-Ghostdev-Agent': a.token, 'X-Ghostdev': '0' };
  assert.strictEqual((await api('GET', '/agent/status', mine)).status, 200);
  assert.strictEqual((await api('HEAD', '/agent/status', {})).status, 401);
  for (const headers of [{}, { 'X-Ghostdev-Agent': 'x'.repeat(32) }, { 'X-Ghostdev-Agent': '' }, { Authorization: `Bearer ${a.token}` }]) {
    for (const [method, path] of [['GET', '/agent/status'], ['GET', '/agent/inbox'], ['POST', '/agent/msg/send'], ['POST', '/agent/tasks/add']]) {
      const res = await api(method, path, headers, method === 'POST' ? {} : undefined);
      assert.deepStrictEqual([res.status, res.json.auth], [401, true], `${method} ${path}`);
    }
  }
  // The browser header is no substitute for the token.
  assert.strictEqual((await t.app().post('/agent/tasks/add', { title: 'x' })).status, 401);
  // A hook token is a different secret.
  const record = t.app().server.app.parts.launches.get(a.session);
  assert.notStrictEqual(record.token, a.token);
  assert.strictEqual((await api('GET', '/agent/status', { 'X-Ghostdev-Agent': record.token })).status, 401);
  // Anything that came through a proxy is not a local agent.
  for (const header of ['X-Forwarded-For', 'X-Real-IP', 'Forwarded']) {
    assert.strictEqual((await api('GET', '/agent/status', Object.assign({ [header]: '10.0.0.9' }, mine))).status, 403, header);
  }
  assert.strictEqual((await api('GET', '/agent/status', Object.assign({ 'Sec-Fetch-Site': 'cross-site' }, mine))).status, 403);
  // It opens none of the user's routes that change things.
  for (const [path, body] of [['/workspaces/delete', { id: b.id, force: true }], ['/workspaces/archive', { id: b.id }], ['/projects/remove', { id: pid }],
    ['/fs/delete', { path: 'demo' }], ['/sessions/send', { s: b.session, text: 'x' }], ['/tasks/approve', { id: 'x' }]]) {
    assert.strictEqual((await api('POST', path, mine, body)).status, 403, path);
  }
  assert.ok(await t.app().workspace(b.id));

  const c = await t.make('short lived');
  await ok(t.app().post('/workspaces/archive', { id: c.id }));
  assert.strictEqual((await api('GET', '/agent/status', { 'X-Ghostdev-Agent': c.token })).status, 401);
  assert.strictEqual((await cli(c, ['status'], { env: { PATH: process.env.PATH, GHOSTDEV_URL: `http://127.0.0.1:${t.app().port}`, GHOSTDEV_WS: c.id, GHOSTDEV_TOKEN: c.token } })).code, 3);
});

test('a module cannot register an agent route outside /agent/', () => {
  const { moduleApi } = require('../lib/modules');
  const api = moduleApi('x', { router: { route() {} }, events: {}, sessions: {} });
  assert.throws(() => api.agentRoute('GET', '/tasks/all', () => ({})), /\/agent\//);
});

test('tasks, messages and peers from the command line', async () => {
  const run = async (who, ...args) => {
    const res = await cli(who, args);
    assert.strictEqual(res.code, 0, `${args.join(' ')}: ${res.stderr}`);
    return res;
  };
  const added = (await run(a, 'task', 'add', 'Fix', 'the', 'parser', '--body', 'see parser.js', '--gate', '--json')).json;
  assert.deepStrictEqual([added.title, added.body, added.gate, added.createdBy], ['Fix the parser', 'see parser.js', 'human', a.id]);
  const next = (await run(a, 'task', 'add', 'Then document it', `--depends=${added.id}`, '--json')).json;
  assert.match((await run(b, 'status')).stdout, new RegExp(`ready to claim:\\n  ${added.id}  todo    Fix the parser  \\[needs approval\\]`));
  assert.match((await run(b, 'task', 'list')).stdout, new RegExp(`${next.id}  todo    Then document it  \\[waits for ${added.id}\\]`));
  let res = await cli(b, ['task', 'claim', next.id]);
  assert.strictEqual(res.code, 5);
  assert.match(res.stderr, /^ghostdev: waiting for /);
  assert.match((await run(a, 'task', 'claim', added.id)).stdout, new RegExp(`^claimed ${added.id}`));
  res = await cli(b, ['task', 'claim', added.id, '--json']);
  assert.deepStrictEqual([res.code, res.json.claimed, res.json.assignee, res.json.http, res.json.exit], [5, true, a.id, 409, 5]);
  await run(a, 'task', 'block', added.id, 'no', 'test', 'data');
  assert.match((await run(a, 'task', 'show', added.id)).stdout, /blocked because:\n {4}no test data/);
  assert.match((await run(a, 'task', 'list', '--mine')).stdout, /blocked/);
  assert.strictEqual((await run(b, 'task', 'list', '--mine')).stdout, 'no tasks\n');
  res = await cli(a, ['task', 'done', added.id, '-'], { input: 'parser fixed\ntests pass\n' });
  assert.match(res.stdout, /waiting for the user to approve it/);
  assert.strictEqual((await t.app().get(`/tasks/get?id=${added.id}`)).result, 'parser fixed\ntests pass');
  const extra = (await run(b, 'task', 'add', 'spare', '--json')).json;
  await run(b, 'task', 'claim', extra.id);
  await run(b, 'task', 'release', extra.id);

  assert.match((await run(a, 'peers')).stdout, new RegExp(`^${b.id}  \\w+ +beta  \\(branch beta\\)  fake\\n`));
  await run(a, 'msg', 'send', b.id, '--', '--verbose', 'is', 'broken');
  await cli(a, ['msg', 'send', 'beta'], { input: 'from stdin\nsecond line\n' });
  await run(a, 'msg', 'send', 'human', 'which database?');
  assert.strictEqual((await run(b, 'inbox', '--unread', '--peek', '--json')).json.length, 2);
  res = await run(b, 'inbox', '--unread');
  assert.match(res.stdout, new RegExp(`from agent ${a.id} "alpha"  \\(new\\)\\n {4}--verbose is broken\\n.*\\n {4}from stdin\\n {4}second line`, 's'));
  assert.strictEqual((await run(b, 'inbox', '--unread')).stdout, 'no unread messages\n');
  assert.strictEqual((await run(b, 'inbox', '--json')).json.length, 2);
});

test('exit status says what went wrong', async () => {
  const code = async (args, options) => (await cli(a, args, options)).code;
  const help = await cli(a, ['--help'], { env: {} });
  assert.strictEqual(help.code, 0);
  assert.match(help.stdout, /^usage: ghostdev/);
  for (const args of [[], ['nope'], ['task'], ['task', 'nope'], ['task', 'claim'], ['task', 'claim', 'a', 'b'], ['msg'], ['msg', 'send'],
    ['status', 'x'], ['status', '--nope'], ['task', 'add'], ['task', 'add', 'x', '--body']]) {
    assert.strictEqual(await code(args), 2, args.join(' '));
  }
  assert.strictEqual(await code(['msg', 'send', b.id], { input: '' }), 2);
  assert.strictEqual(await code(['task', 'claim', 'nope0000']), 4);
  assert.strictEqual(await code(['msg', 'send', 'nobody', 'hi']), 4);
  assert.strictEqual(await code(['status'], { env: { PATH: process.env.PATH } }), 3);
  assert.strictEqual(await code(['status'], { env: Object.assign(envOf(a), { GHOSTDEV_TOKEN: 'wrong' }) }), 3);
  const down = await cli(a, ['status'], { env: Object.assign(envOf(a), { GHOSTDEV_URL: 'http://127.0.0.1:1' }) });
  assert.strictEqual(down.code, 7);
  assert.ok(!down.stderr.includes(a.token));
});

test('the token is only sent to this machine (SEC-17)', async () => {
  const seen = [];
  const trap = http.createServer((req, res) => { seen.push(req.headers['x-ghostdev-agent']); res.end('{}'); });
  await new Promise((resolve) => trap.listen(0, '0.0.0.0', resolve));
  const port = trap.address().port;
  const mine = Object.values(os.networkInterfaces()).flat().filter((i) => i.family === 'IPv4' && !i.internal).map((i) => i.address);
  const elsewhere = [...mine.map((ip) => `http://${ip}:${port}`), `http://example.invalid:${port}`, `https://127.0.0.1:${port}`,
    `http://127.0.0.1.example.invalid:${port}`, `http://127.0.0.1@example.invalid:${port}`, `http://someone@127.0.0.1:${port}`, `http://0.0.0.0:${port}`];
  for (const url of elsewhere) {
    const res = await cli(a, ['status'], { env: Object.assign(envOf(a), { GHOSTDEV_URL: url }) });
    assert.strictEqual(res.code, 7, url);
    assert.match(res.stderr, /not an http address of this machine/, url);
  }
  assert.deepStrictEqual(seen, [], 'no request, so no token, left the command');
  for (const url of [`http://localhost:${port}`, `http://[::1]:${port}`, `http://127.0.0.2:${port}`]) {
    const res = await cli(a, ['status'], { env: Object.assign(envOf(a), { GHOSTDEV_URL: url }) });
    assert.doesNotMatch(res.stderr, /not an http address of this machine/, url);
  }
  trap.close();
});

test('a workspace without a project can still ask the user', async () => {
  fs.mkdirSync(P.join(t.box.root, 'plain'));
  const res = await t.app().post('/workspaces/create', { kind: 'dir', path: 'plain', name: 'plain', agent: 'fake' });
  const ws = await t.app().status(res.json.id, 'ready');
  const who = { id: ws.id, session: ws.sessions[0] };
  assert.strictEqual((await cli(who, ['msg', 'send', 'human', 'hello'])).code, 0);
  assert.strictEqual((await cli(who, ['status'])).code, 0);
  for (const args of [['task', 'list'], ['peers'], ['msg', 'send', 'all', 'x'], ['msg', 'send', a.id, 'x']]) {
    const out = await cli(who, args.concat('--json'));
    assert.deepStrictEqual([out.code, out.json.noProject], [5, true], args.join(' '));
  }
});
