'use strict';
// Creating workspaces end to end: throwaway repositories, a private tmux server, the fake agent.
const test = require('node:test');
const assert = require('node:assert');
const { WIN, exe, gitPath, canSymlink } = require('./helpers/platform');
const fs = require('fs');
const P = require('path');
const { createHarness, waitFor } = require('./helpers/server-harness');

const box = createHarness('gdws-');
let app, repo, project;

test.before(async () => {
  app = await box.boot();
  repo = box.repo('demo', { 'README.md': '# demo\n', '.gitignore': '.env\nconfig/local/\n*.log\n', '.worktreeinclude': '.env\nconfig/local/\n' });
  project = (await app.post('/projects/add', { path: 'demo' })).json;
});
test.after(box.cleanup);

const create = async (fields) => {
  const r = await app.post('/workspaces/create', Object.assign({ projectId: project.id }, fields));
  assert.strictEqual(r.status, 200, r.text);
  return r.json;
};
const sessionOf = async (id) => (await app.workspace(id)).sessions.at(-1);

test('a worktree is created in the background with a branch, included files and the agent', async () => {
  fs.writeFileSync(P.join(repo, '.env'), 'TOKEN=abc\n');
  fs.mkdirSync(P.join(repo, 'config/local'), { recursive: true });
  fs.writeFileSync(P.join(repo, 'config/local/db.yml'), 'db: dev\n');
  fs.writeFileSync(P.join(repo, 'debug.log'), 'ignored but not listed\n');
  const stream = app.subscribe();
  await stream.wait('sessions');

  const ws = await create({ name: 'Fix the login bug', agent: 'fake', prompt: 'say hi', permission: 'manual', model: 'small-1' });
  assert.strictEqual(ws.status, 'creating');
  assert.strictEqual(ws.kind, 'worktree');
  assert.strictEqual(ws.branch, 'fix-the-login-bug');
  assert.strictEqual(ws.base, 'main');
  assert.strictEqual(ws.path, P.join(box.root, '.ghostdev-worktrees', 'demo', 'fix-the-login-bug'));
  assert.ok(!('launch' in ws), 'the pending prompt is not exposed');

  await stream.wait('workspace', (w) => w.id === ws.id && w.status === 'ready');
  assert.strictEqual(fs.readFileSync(P.join(ws.path, '.env'), 'utf8'), 'TOKEN=abc\n');
  assert.strictEqual(fs.readFileSync(P.join(ws.path, 'config/local/db.yml'), 'utf8'), 'db: dev\n');
  assert.ok(!fs.existsSync(P.join(ws.path, 'debug.log')));
  assert.strictEqual(box.git(ws.path, 'symbolic-ref', '--short', 'HEAD').trim(), 'fix-the-login-bug');

  const session = await sessionOf(ws.id);
  assert.match(session, new RegExp(`^gw-${ws.id}-1$`));
  const report = await box.fakeReport(session);
  assert.strictEqual(report.cwd, ws.path);
  assert.strictEqual(report.prompt, 'say hi');
  assert.strictEqual(report.mode, 'manual');
  assert.strictEqual(report.model, 'small-1');
  assert.strictEqual(report.env.GHOSTDEV_SESSION, session);
  assert.strictEqual(report.env.GHOSTDEV_WORKSPACE, ws.id);
  assert.strictEqual(report.env.GHOSTDEV_API, `http://127.0.0.1:${app.port}`);
  assert.strictEqual(report.env.GHOSTDEV_BASIC_AUTH, null);
  assert.strictEqual(report.env.TELEGRAM_BOT_TOKEN, null);

  const listed = await app.session(session, (s) => s.workspaceId === ws.id);
  assert.strictEqual(listed.agent, 'fake');
  assert.strictEqual(listed.source, 'activity');
  assert.strictEqual(listed.cmd, exe('node'));
  stream.close();
});

test('the prompt reaches the agent byte for byte', async () => {
  const prompts = [
    '-n "double" \'single\' $HOME `id` $(touch owned) ; rm -rf x ;',
    '--help\n\nsecond paragraph with trailing newlines\n\n',
    'unicode: ñandú 漢字 🚀 and a backslash \\ plus \\; and #{pane_id} #(touch owned2)',
    // A command line on Windows holds 32,767 characters, everything included; more is refused, below.
    'x'.repeat(WIN ? 30000 : 60 * 1024)
  ];
  for (const [i, prompt] of prompts.entries()) {
    const ws = await create({ name: `nasty ${i}`, agent: 'fake', prompt });
    await app.status(ws.id, 'ready');
    const report = await box.fakeReport(await sessionOf(ws.id));
    assert.strictEqual(report.prompt, prompt, `prompt ${i}`);
  }
  assert.ok(!fs.existsSync(P.join(repo, 'owned')) && !fs.existsSync(P.join(box.root, 'owned2')));
  if (WIN) {
    const ws = await create({ name: 'nasty long', agent: 'fake', prompt: 'x'.repeat(60 * 1024) });
    assert.match((await app.status(ws.id, 'error')).error, /prompt this long on Windows/);
  }
  const tooLong = await app.post('/workspaces/create', { projectId: project.id, name: 'big', agent: 'fake', prompt: 'x'.repeat(70 * 1024) });
  assert.strictEqual(tooLong.status, 400);
});

test('five parallel creations in one repository all succeed, with distinct branches', async () => {
  const made = await Promise.all(Array.from({ length: 5 }, () => create({ name: 'Fan out', agent: 'fake', prompt: 'go' })));
  assert.deepStrictEqual(made.map((w) => w.branch).sort(), ['fan-out', 'fan-out-2', 'fan-out-3', 'fan-out-4', 'fan-out-5']);
  assert.strictEqual(new Set(made.map((w) => w.path)).size, 5);
  for (const ws of made) await app.status(ws.id, 'ready', { timeout: 30000 });
  const worktrees = box.git(repo, 'worktree', 'list');
  for (const ws of made) assert.ok(worktrees.includes(gitPath(ws.path)));
});

test('names become safe branches; explicit branches that exist are refused', async () => {
  box.git(repo, 'branch', 'taken');
  box.git(repo, 'branch', 'feature/a');
  const clash = await app.post('/workspaces/create', { projectId: project.id, name: 'x', branch: 'taken' });
  assert.strictEqual(clash.status, 409);
  assert.strictEqual(clash.json.branch, true);
  assert.strictEqual((await app.post('/workspaces/create', { projectId: project.id, name: 'x', branch: 'feature' })).status, 409);
  for (const branch of ['-x', 'a..b', 'a b', 'HEAD', 'a.lock', 'a@{1}']) {
    assert.strictEqual((await app.post('/workspaces/create', { projectId: project.id, name: 'x', branch })).status, 400, branch);
  }
  assert.strictEqual((await app.post('/workspaces/create', { projectId: project.id, name: 'x', base: '--upload-pack=x' })).status, 400);

  const cases = [['Ünïcode NAME: ¿qué?', 'unicode-name-que'], ['taken', 'taken-2'], ['...', null], ['a'.repeat(120), 'a'.repeat(48)]];
  for (const [name, branch] of cases) {
    const ws = await create({ name });
    if (branch) assert.strictEqual(ws.branch, branch, name);
    else assert.strictEqual(ws.branch, `task-${ws.id}`);
    await app.status(ws.id, 'ready');
  }
  assert.strictEqual((await app.post('/workspaces/create', { projectId: project.id, name: 'a'.repeat(121) })).status, 400);
  assert.strictEqual((await app.post('/workspaces/create', { projectId: project.id, name: 'bad\u0007name' })).status, 400);
  assert.strictEqual((await app.post('/workspaces/create', { projectId: project.id, name: 'x', agent: 'nope' })).status, 400);
});

test('the setup command runs first; its failure is reported and retried', async () => {
  const flag = P.join(box.tmp, 'setup-may-pass');
  await app.post('/projects/update', { id: project.id, setup: `echo setting up; test -f '${flag}' && echo ok > setup.done` });
  try {
    const ws = await create({ name: 'with setup', agent: 'fake', prompt: 'after setup' });
    const failed = await app.status(ws.id, 'error');
    assert.match(failed.error, /setup command failed \(exit status 1\)/);
    assert.strictEqual(failed.unread, true);
    const notices = await app.get('/notices');
    assert.ok(notices.some((n) => n.workspaceId === ws.id && n.level === 'error'));
    assert.strictEqual((await app.post('/workspaces/retry', { id: 'nope' })).status, 404);

    fs.writeFileSync(flag, '');
    assert.strictEqual((await app.post('/workspaces/retry', { id: ws.id })).status, 200);
    await app.status(ws.id, 'ready');
    // The setup command runs in the default shell: whatever `echo` of that shell ends a line with.
    assert.strictEqual(fs.readFileSync(P.join(ws.path, 'setup.done'), 'utf8').replace(/\r\n/g, '\n'), 'ok\n');
    const report = await box.fakeReport(await sessionOf(ws.id));
    assert.strictEqual(report.prompt, 'after setup');
  } finally {
    await app.post('/projects/update', { id: project.id, setup: '' });
  }
});

test('the project checkout and plain folders get workspaces that reuse them', async () => {
  const main = await create({ kind: 'main', agent: 'shell' });
  assert.strictEqual(main.path, repo);
  assert.strictEqual(main.name, 'demo');
  assert.strictEqual(main.branch, 'main');
  await app.status(main.id, 'ready');
  const again = await app.post('/workspaces/create', { projectId: project.id, kind: 'main' });
  assert.strictEqual(again.status, 409);
  assert.strictEqual(again.json.id, main.id);

  fs.mkdirSync(P.join(box.root, 'notes'));
  const dir = (await app.post('/workspaces/create', { path: 'notes' })).json;
  assert.strictEqual(dir.kind, 'dir');
  assert.strictEqual(dir.projectId, null);
  assert.strictEqual(dir.branch, null);
  await app.status(dir.id, 'ready');
  const sub = (await app.post('/workspaces/create', { path: 'demo/config' })).json;
  assert.strictEqual(sub.branch, null, 'a folder inside a repository has no branch of its own');
});

test('folders must stay inside the files root', async () => {
  if (canSymlink()) fs.symlinkSync(box.outside, P.join(box.root, 'escape'));
  // A folder of the system, outside the files root.
  const system = WIN ? P.join(process.env.SystemRoot || 'C:\\Windows', 'System32') : '/etc';
  for (const path of [...(canSymlink() ? ['escape'] : []), '..', system, box.outside]) {
    const r = await app.post('/workspaces/create', { path });
    assert.strictEqual(r.status, 403, `${path}: ${r.text}`);
  }
  assert.strictEqual((await app.post('/workspaces/create', { path: 'missing' })).status, 404);
  assert.strictEqual((await app.post('/workspaces/create', {})).status, 400);
});

test('a terminal opens more sessions in a workspace; numbers are not reused', async () => {
  const ws = await create({ name: 'terminals' });
  await app.status(ws.id, 'ready');
  const first = await sessionOf(ws.id);
  const second = (await app.post('/workspaces/terminal', { id: ws.id })).json.session;
  assert.strictEqual(second, `gw-${ws.id}-2`);
  const stream = app.subscribe();
  await stream.wait('sessions');
  await app.post('/sessions/kill', { s: second });
  assert.deepStrictEqual((await app.workspace(ws.id)).sessions, [first]);
  await stream.wait('workspace', (w) => w.id === ws.id && !w.sessions.includes(second));
  const third = (await app.post('/workspaces/terminal', { id: ws.id, agent: 'fake', resume: true })).json.session;
  assert.strictEqual(third, `gw-${ws.id}-3`);
  assert.strictEqual((await box.fakeReport(third)).resume, true);
  assert.strictEqual((await app.post('/sessions/rename', { s: first, to: 'mine' })).status, 409);
  assert.strictEqual((await app.post('/workspaces/terminal', { id: ws.id, agent: 'shell', prompt: 'x' })).status, 400);
  // A session that ends on its own disappears from the workspace too.
  await box.terminal.kill(third);
  await stream.wait('workspace', (w) => w.id === ws.id && w.sessions.length === 1, { timeout: 5000 });
  stream.close();
});
