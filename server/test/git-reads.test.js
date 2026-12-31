'use strict';
// Bursts of identical reads run git once, and a change made through the module is seen at once.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const { createSandbox } = require('./helpers/git-harness');
const { nodeProgram, onPath } = require('./helpers/programs');

const box = createSandbox();
const wrappers = box.path('wrappers'), log = box.path('git.log');
const linger = box.path('linger'), lingering = box.path('lingering');
let api;

test.before(async () => {
  // A `git` that records each call. While `linger` exists, the next `status` reads the
  // repository and then takes a second to exit.
  nodeProgram(wrappers, 'git', `
const fs = require('fs');
const args = process.argv.slice(2);
const git = () => require('child_process').spawnSync(${JSON.stringify(onPath('git'))}, args, { stdio: 'inherit' }).status;
fs.appendFileSync(${JSON.stringify(log)}, args.join(' ') + '\\n');
let held = false;
if (args.join(' ').includes(' status ')) {
  try { fs.rmSync(${JSON.stringify(linger)}); held = true; } catch (e) { /* nobody asked for this one to be held */ }
}
const code = git();
if (!held) process.exit(code === null ? 1 : code);
fs.writeFileSync(${JSON.stringify(lingering)}, '');
setTimeout(() => process.exit(code === null ? 1 : code), 1000);
`);
  api = await box.boot({ PATH: `${wrappers}${P.delimiter}${box.env.PATH}` });
});
test.after(() => box.cleanup());

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const calls = (needle) => fs.readFileSync(log, 'utf8').split('\n').filter((line) => line.includes(needle)).length;
const forgetCalls = () => fs.writeFileSync(log, '');
const holdNextStatus = () => { fs.rmSync(lingering, { force: true }); fs.writeFileSync(linger, ''); };
async function held() {
  const deadline = Date.now() + 30000;
  while (!fs.existsSync(lingering)) {
    if (Date.now() > deadline) throw new Error('the held git status never ran');
    await sleep(10);
  }
}
const burst = (route, query) => Promise.all(Array.from({ length: 40 }, () => api.fetch(route, query)));
const stagedPaths = (status) => status.files.filter((f) => f.staged).map((f) => f.path);

// A repository on a feature branch with one uncommitted change.
function project(name) {
  const dir = box.repo(name);
  box.git(dir, 'checkout', '-q', '-b', 'feature');
  box.write(dir, 'a.txt', 'changed\n');
  return { dir, ws: box.workspace(dir, { base: 'main' }) };
}

test('a burst of status requests computes it once', async () => {
  const { ws } = project('burst');
  forgetCalls();
  holdNextStatus();
  const replies = await burst('status', { ws });
  assert.strictEqual(calls(' status '), 1);
  assert.ok(calls('--show-toplevel') <= 3, 'opening the repository is shared too');
  assert.ok(replies.every((r) => r.files.length === 1 && r.head === replies[0].head));
});

// The module runs in this process: its moment passes when the test says so, however long the
// requests take on a busy machine.
test('a result is reused only for a moment', async (t) => {
  const { dir, ws } = project('moment');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await api.fetch('status', { ws });
  forgetCalls();
  await api.fetch('status', { ws });
  assert.strictEqual(calls(' status '), 0);
  box.write(dir, 'b.txt', 'written by an agent\n');
  t.mock.timers.tick(249);
  assert.strictEqual((await api.fetch('status', { ws })).files.length, 1);
  assert.strictEqual(calls(' status '), 0);
  t.mock.timers.tick(1);
  assert.strictEqual((await api.fetch('status', { ws })).files.length, 2);
  assert.strictEqual(calls(' status '), 1);
});

test('what the module changes is visible in the very next read', async () => {
  const { dir, ws } = project('fresh');
  box.remote(dir);
  const status = () => api.fetch('status', { ws });
  assert.deepStrictEqual(stagedPaths(await status()), []);
  await api.send('stage', { ws, paths: ['a.txt'] });
  assert.deepStrictEqual(stagedPaths(await status()), ['a.txt']);
  await api.send('commit', { ws, message: 'work' });
  assert.deepStrictEqual([(await status()).files.length, (await status()).ahead], [0, 1]);
  await api.send('push', { ws });
  assert.strictEqual((await status()).ahead, 0, 'network operations count too');
  await api.send('checkout', { ws, branch: 'other', create: true });
  assert.strictEqual((await status()).branch, 'other');
});

test('a read already running when something changes is not handed to later requests', async () => {
  const { ws } = project('overtaken');
  holdNextStatus();
  const before = api.fetch('status', { ws });
  await held();
  await api.send('stage', { ws, paths: ['a.txt'] });
  const after = await api.fetch('status', { ws });
  assert.deepStrictEqual(stagedPaths(after), ['a.txt']);
  assert.deepStrictEqual(stagedPaths(await before), [], 'the earlier request still gets what it asked for');
  assert.deepStrictEqual(stagedPaths(await api.fetch('status', { ws })), ['a.txt'], 'and leaves nothing stale behind');
});

test('worktrees of one repository drop each other\'s results', async () => {
  const { dir, ws } = project('shared');
  const second = box.path('shared-worktree');
  box.git(dir, 'worktree', 'add', '-q', '-b', 'second', second, 'main');
  const other = box.workspace(second, { base: 'feature' });
  assert.strictEqual((await api.fetch('status', { ws: other })).baseBehind, 0);
  await api.send('stage', { ws, paths: ['a.txt'] });
  await api.send('commit', { ws, message: 'moves feature' });
  assert.strictEqual((await api.fetch('status', { ws: other })).baseBehind, 1);
});

test('only identical requests share, and failures are not remembered', async () => {
  const { dir, ws } = project('distinct');
  const plain = box.workspace(dir);
  const [withBase, without] = await Promise.all([api.fetch('status', { ws }), api.fetch('status', { ws: plain })]);
  assert.deepStrictEqual([withBase.base, without.base], ['main', null]);
  assert.strictEqual((await api.get('diff', { ws, base: 'later' })).status, 404);
  box.git(dir, 'branch', 'later', 'main');
  assert.strictEqual((await api.get('diff', { ws, base: 'later' })).status, 200);
});

test('git and workspace events from outside drop what was read', async () => {
  const { dir, ws } = project('announced');
  const files = async () => (await api.fetch('status', { ws })).files.length;
  holdNextStatus();
  const before = api.fetch('status', { ws });
  await held();
  box.write(dir, 'b.txt', 'written by an agent\n');
  api.app.events.emit('git', { ws });
  assert.strictEqual(await files(), 2, 'the read still running is not joined');
  assert.strictEqual((await before).files.length, 1);
  box.write(dir, 'c.txt', 'written in a terminal\n');
  api.app.events.emit('workspace', { id: ws });
  assert.strictEqual(await files(), 3, 'nor the finished one reused');
  box.write(dir, 'd.txt', 'from a worktree nothing has looked at yet\n');
  api.app.events.emit('git', { ws: 'not-opened' });
  assert.strictEqual(await files(), 4);
});

test('fresh=1 is only answered by a computation started after the request', async () => {
  const { dir, ws } = project('asked');
  const files = async () => (await api.fetch('status', { ws, fresh: 1 })).files.length;
  holdNextStatus();
  const before = api.fetch('status', { ws });
  await held();
  box.write(dir, 'b.txt', 'written by an agent\n');
  assert.strictEqual(await files(), 2, 'the read still running is not joined');
  assert.strictEqual((await before).files.length, 1);
  box.write(dir, 'c.txt', 'more\n');
  assert.strictEqual(await files(), 3, 'nor the finished one reused');
  forgetCalls();
  const replies = await burst('status', { ws, fresh: 1 });
  assert.ok(calls(' status ') < 30, 'requests arriving together still share');
  assert.ok(replies.every((r) => r.files.length === 3));

  const ahead = async (query) => (await api.fetch('diff', { ws, ...query })).ahead;
  assert.strictEqual(await ahead(), 0);
  box.commitAll(dir, 'committed in a terminal');
  assert.strictEqual(await ahead({ fresh: 1 }), 1, 'the branch summary too');
  assert.strictEqual(await ahead(), 1, 'and its result serves the requests after it');
});

test('the branch summary is shared and refreshed the same way', async () => {
  const { ws } = project('summary');
  forgetCalls();
  holdNextStatus();
  const replies = await burst('diff', { ws });
  assert.strictEqual(calls('--name-status'), 1);
  assert.ok(replies.every((r) => r.ahead === 0 && r.files.length === 1));
  await api.send('stage', { ws, paths: ['a.txt'] });
  await api.send('commit', { ws, message: 'work' });
  assert.strictEqual((await api.fetch('diff', { ws })).ahead, 1);
});
