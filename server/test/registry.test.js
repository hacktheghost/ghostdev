'use strict';
// The project and agent registries.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const { WIN } = require('./helpers/platform');
const { createHarness } = require('./helpers/server-harness');
const { buildCommand, checkOptions } = require('../lib/agents');
const { loadConfig } = require('../lib/config');
const { createLauncher } = require('../lib/launch');
const { createWorkspaces } = require('../lib/workspaces');

const box = createHarness('gdreg-');
let app;
test.before(async () => { app = await box.boot(); });
test.after(box.cleanup);

const add = (path, name) => app.post('/projects/add', { path, name });

test('projects must be repository roots inside the files root', async () => {
  box.repo('one', { 'src/a.js': '1\n' });
  box.repo('nested/two');
  fs.mkdirSync(P.join(box.root, 'plain'));
  fs.mkdirSync(P.join(box.outside, 'repo'));
  box.git(P.join(box.outside, 'repo'), 'init', '-q');
  fs.symlinkSync(P.join(box.outside, 'repo'), P.join(box.root, 'link-out'));

  const one = await add('one');
  assert.strictEqual(one.status, 200, one.text);
  assert.strictEqual(one.json.path, P.join(box.root, 'one'));
  assert.strictEqual(one.json.name, 'one');
  assert.strictEqual(one.json.defaultBase, 'main');
  assert.strictEqual((await add('one')).status, 409);
  assert.strictEqual((await add('one/src')).status, 400);
  assert.match((await add('one/src')).json.error, /repository root/);
  assert.strictEqual((await add('plain')).status, 400);
  assert.strictEqual((await add('missing')).status, 404);
  for (const path of ['link-out', '..', box.outside]) assert.strictEqual((await add(path)).status, 403, path);

  const worktree = P.join(box.root, '.ghostdev-worktrees', 'one', 'w');
  box.git(P.join(box.root, 'one'), 'worktree', 'add', '-q', '-b', 'w', worktree);
  assert.strictEqual((await add(worktree)).status, 400);
});

test('discovery finds repositories and marks the ones already added', async () => {
  box.repo('node_modules/dep');
  box.repo('.hidden/repo');
  box.repo('a/b/c/too-deep');
  const found = await app.get('/projects/discover');
  assert.deepStrictEqual(found.map((r) => [r.name, r.added]), [['two', false], ['one', true]]);
});

test('refs, default base and settings', async () => {
  const origin = P.join(box.tmp, 'origin.git');
  box.git(box.tmp, 'init', '-q', '--bare', origin);
  const dir = box.repo('remote');
  box.git(dir, 'remote', 'add', 'origin', origin);
  box.git(dir, 'push', '-q', 'origin', 'main', 'main:release');
  box.git(dir, 'fetch', '-q');
  box.git(dir, 'branch', 'side');
  const project = (await add('remote', 'With remote')).json;
  assert.strictEqual(project.defaultBase, 'origin/main');
  const refs = await app.get(`/projects/refs?id=${project.id}`);
  assert.deepStrictEqual(refs.branches.sort(), ['main', 'side']);
  assert.deepStrictEqual(refs.remotes.sort(), ['origin/main', 'origin/release']);
  assert.deepStrictEqual([refs.current, refs.defaultBase], ['main', 'origin/main']);

  const update = (fields) => app.post('/projects/update', Object.assign({ id: project.id }, fields));
  assert.strictEqual((await update({ defaultBase: 'nope' })).status, 400);
  assert.strictEqual((await update({ setup: 'x'.repeat(5000) })).status, 400);
  assert.strictEqual((await update({ name: '' })).json.name, 'With remote');
  const updated = (await update({ name: 'Renamed', defaultBase: 'origin/release', setup: 'npm ci' })).json;
  assert.deepStrictEqual([updated.name, updated.defaultBase, updated.setup], ['Renamed', 'origin/release', 'npm ci']);
  assert.strictEqual((await app.get('/projects/refs?id=nope')).error, 'no such project');
  assert.strictEqual((await app.post('/projects/remove', { id: 'constructor' })).status, 404);
});

const byIdOf = (agents) => Object.fromEntries(agents.map((a) => [a.id, a]));

test('built-in agents are listed with whether they are installed', async () => {
  const agents = await app.get('/agents');
  assert.deepStrictEqual(agents.map((a) => a.id).slice(0, 11),
    ['claude', 'codex', 'gemini', 'opencode', 'copilot', 'qwen', 'kiro', 'pi', 'antigravity', 'shell', 'fake']);
  // kiro-cli chat --resume: the resume arguments come after the fixed ones.
  assert.deepStrictEqual(byIdOf(agents).kiro.args, ['chat']);
  assert.strictEqual(byIdOf(agents).pi.permissionModes, null);
  const byId = Object.fromEntries(agents.map((a) => [a.id, a]));
  assert.ok(byId.shell.available && byId.fake.available && byId.claude.builtin);
  assert.deepStrictEqual(Object.keys(byId.claude.permissionModes), ['manual', 'auto', 'yolo']);
});

test('custom agents are validated, listed, updated and removed', async () => {
  const save = (def) => app.post('/agents/save', def);
  for (const bad of [
    { command: 'sh' }, { name: 'x' }, { name: 'x', command: 'sh -c ls' }, { name: 'x', command: './rel' },
    { name: 'x', command: 'sh', promptArg: 'flag:' }, { name: 'x', command: 'sh', detect: 'magic' },
    { name: 'x', command: 'sh', args: 'nope' }, { name: 'x', command: 'sh', id: 'claude' }, { name: 'x', command: 'sh', id: 'Bad Id' }
  ]) {
    assert.strictEqual((await save(bad)).status, 400, JSON.stringify(bad));
  }
  const saved = (await save({ agentDef: { name: 'Shell script', command: 'sh', extra: 'dropped' } })).json;
  assert.ok(saved.id && saved.available && !saved.builtin && !('extra' in saved));
  await save({ id: saved.id, name: 'Missing', command: 'definitely-not-installed' });
  const listed = (await app.get('/agents')).find((a) => a.id === saved.id);
  assert.deepStrictEqual([listed.name, listed.available], ['Missing', false]);
  const launch = await app.post('/workspaces/create', { path: '.', agent: saved.id });
  assert.strictEqual(launch.status, 400);
  assert.match(launch.json.error, /not installed/);
  assert.strictEqual((await app.post('/agents/delete', { id: 'shell' })).status, 400);
  assert.strictEqual((await app.post('/agents/delete', { id: saved.id })).status, 200);
  assert.strictEqual((await app.post('/agents/delete', { id: saved.id })).status, 404);
});

test('prompts can be given on stdin or behind a flag', async () => {
  const run = async (def, prompt) => {
    await app.post('/agents/save', def);
    const dir = P.join(box.root, def.id);
    fs.mkdirSync(dir);
    const ws = (await app.post('/workspaces/create', { path: def.id, agent: def.id, prompt })).json;
    await app.status(ws.id, 'ready');
    const got = P.join(dir, 'got');
    await require('./helpers/server-harness').waitFor(() => fs.existsSync(`${got}.done`), { what: 'agent output' });
    return fs.readFileSync(got, 'utf8');
  };
  const script = P.join(box.tmp, 'prompted.js');
  fs.writeFileSync(script, `
    const fs = require('fs');
    const [, , how, ...rest] = process.argv;
    fs.writeFileSync('got', how === 'stdin' ? fs.readFileSync(0) : rest.map((a) => a + '|').join(''));
    fs.writeFileSync('got.done', '');
  `);
  const stdin = { id: 'on-stdin', name: 'S', command: process.execPath, args: [script, 'stdin'], promptArg: 'stdin' };
  if (WIN) { // the session host cannot do that there yet: refused with a reason
    await assert.rejects(run(stdin, 'line one\n-line two'), /standard input, which does not work on Windows yet/);
  } else assert.strictEqual(await run(stdin, 'line one\n-line two'), 'line one\n-line two');
  const flag = { id: 'on-flag', name: 'F', command: process.execPath, args: [script, 'argv'], promptArg: 'flag:--say' };
  assert.strictEqual(await run(flag, 'hello'), '--say|hello|');
});

test('command lines keep prompts and models out of option parsing', () => {
  const def = (id) => ({
    id, name: id, path: `/bin/${id}`, args: ['--x'], promptArg: 'positional', resumeArgs: ['resume'],
    permissionModes: { auto: ['--auto'] }, modelArg: 'flag:--model'
  });
  const options = { prompt: '-p', permission: 'auto', model: 'm', resume: true };
  assert.deepStrictEqual(buildCommand(def('claude'), checkOptions(def('claude'), options), '/s.json').argv,
    ['/bin/claude', '--x', 'resume', '--auto', '--model', 'm', '--settings', '/s.json', '--', '-p']);
  assert.deepStrictEqual(buildCommand(def('other'), checkOptions(def('other'), { prompt: 'hi' }), null).argv, ['/bin/other', '--x', 'hi']);
  const gemini = Object.assign(def('g'), { promptArg: 'flag:--prompt' });
  assert.deepStrictEqual(buildCommand(gemini, checkOptions(gemini, { prompt: '-rf' }), null).argv.slice(2), ['--prompt=-rf']);
  assert.throws(() => checkOptions(def('claude'), { model: '--dangerous' }), /invalid model/);
  assert.throws(() => checkOptions(def('claude'), { permission: 'yolo' }), /no yolo permission mode/);
  assert.strictEqual(checkOptions(def('claude'), { prompt: '  \n' }).prompt, null);
});

test('when tmux belongs to another user, starting anything is refused as unsupported', async () => {
  const getuid = process.getuid;
  process.getuid = () => 0;
  let other, own;
  try {
    other = loadConfig({ GHOSTDEV_TMUX_USER: 'someone' });
    own = loadConfig({ GHOSTDEV_TMUX_USER: 'root' });
  } finally { process.getuid = getuid; }
  assert.deepStrictEqual([other.canLaunch, own.canLaunch, loadConfig({}).canLaunch], [false, true, true]);

  const refused = (error) => error.status === 501 && /server and tmux to run as the same user/.test(error.message);
  const workspaces = createWorkspaces({ cfg: other, store: { get: () => undefined, set() {} } });
  await assert.rejects(workspaces.create({ name: 'x' }), refused);
  await assert.rejects(createLauncher({ cfg: other }).start({}), refused);
});
