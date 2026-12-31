'use strict';
// Checkpoints over real repositories: what they hold, what restoring does and does not touch.
const test = require('node:test');
const assert = require('node:assert');
const { WIN } = require('./helpers/platform');
const fs = require('fs');
const http = require('http');
const P = require('path');
const { execFileSync } = require('child_process');
const { createProjectBox, waitFor, FAKE_AGENT } = require('./helpers/orch-harness');

let ctx, app;
test.before(async () => {
  ctx = await createProjectBox('gdcp-', { GHOSTDEV_CHECKPOINTS_KEEP: '8' });
  app = ctx.app();
  await ctx.ok(app.post('/agents/save', { id: 'claudish', name: 'Claudish', command: process.execPath, args: [FAKE_AGENT, '--agent'], detect: 'claude-hooks' }));
});
test.after(() => ctx.cleanup());

const ok = (p) => ctx.ok(p);
const git = (dir, ...args) => ctx.box.git(dir, ...args);
const list = (ws) => app.get(`/checkpoints?ws=${ws}`);
const create = (ws, label) => ok(app.post('/checkpoints/create', { ws, label }));
const restore = (ws, id, extra = {}) => ok(app.post('/checkpoints/restore', Object.assign({ ws, id }, extra)));
const refs = (dir, ws) => git(dir, 'for-each-ref', '--format=%(refname)', `refs/ghostdev/checkpoints/${ws}/`).split('\n').filter(Boolean);
const write = (dir, path, content) => {
  fs.mkdirSync(P.dirname(P.join(dir, path)), { recursive: true });
  fs.writeFileSync(P.join(dir, path), content);
};
const read = (dir, path) => { try { return fs.readFileSync(P.join(dir, path), 'utf8'); } catch (e) { return null; } };
// The fake agent reads a line only once its prompt is up.
const prompted = (session) => waitFor(async () => String((await app.get(`/sessions/peek?s=${session}&lines=50`)).text).includes('fake>'),
  { what: 'fake prompt', timeout: 30000 });
// Everything of the repository a checkpoint must leave alone.
const untouched = (dir) => ({
  head: git(dir, 'rev-parse', 'HEAD'), branch: git(dir, 'symbolic-ref', 'HEAD'), index: git(dir, 'ls-files', '-s'),
  staged: git(dir, 'diff', '--cached'), stash: git(dir, 'stash', 'list')
});

// A workspace on a repository with a few kinds of files.
async function make(name, agent = 'claudish') {
  const ws = await ctx.make(name, { agent });
  if (agent === 'claudish') await app.session(ws.session, (s) => s.state === 'input' && s.source === 'hooks', { timeout: 30000 });
  await prompted(ws.session);
  ws.dir = (await app.workspace(ws.id)).path;
  write(ws.dir, '.gitignore', 'ignored.log\nbuild/\n');
  write(ws.dir, 'src/a.js', 'const a = 1;\nconst b = 2;\n');
  write(ws.dir, 'src/old.js', 'old\n');
  git(ws.dir, 'add', '-A');
  git(ws.dir, 'commit', '-q', '-m', 'files');
  return ws;
}

test('a checkpoint holds tracked and untracked files and leaves branch, index and stash alone', async () => {
  const { id: ws, dir } = await make('hold');
  write(dir, 'src/a.js', 'const a = 10;\nconst b = 2;\n');
  git(dir, 'add', 'src/a.js');
  write(dir, 'src/a.js', 'const a = 100;\nconst b = 2;\n');
  fs.rmSync(P.join(dir, 'README.md'));
  write(dir, 'new.txt', 'brand new\n');
  write(dir, 'image.bin', Buffer.from([0, 1, 2, 255, 0]));
  write(dir, 'ignored.log', 'secret log\n');
  write(dir, 'build/out.js', 'built\n');
  const before = untouched(dir);
  const stream = app.subscribe();
  await stream.wait('sessions');

  const first = await create(ws, 'before the refactor');
  assert.strictEqual(first.created, true);
  const cp = first.checkpoint;
  assert.deepStrictEqual([cp.id, cp.trigger, cp.label, cp.prompt, cp.session], [1, 'manual', 'before the refactor', '', null]);
  assert.deepStrictEqual(cp.stat, { files: 4, insertions: 2, deletions: 2 });
  assert.strictEqual(cp.tree, undefined);
  await stream.wait('checkpoint', (e) => e.ws === ws && e.checkpoint.id === 1);
  stream.close();

  assert.deepStrictEqual(untouched(dir), before);
  assert.deepStrictEqual(refs(dir, ws), [`refs/ghostdev/checkpoints/${ws}/1`]);
  const files = git(dir, 'ls-tree', '-r', '--name-only', cp.commit).split('\n').filter(Boolean);
  assert.deepStrictEqual(files, ['.gitignore', 'image.bin', 'new.txt', 'src/a.js', 'src/old.js']);
  assert.strictEqual(git(dir, 'show', `${cp.commit}:src/a.js`), 'const a = 100;\nconst b = 2;\n', 'the file as on disk');
  assert.strictEqual(git(dir, 'rev-parse', `${cp.commit}^`), before.head);

  const again = await create(ws);
  assert.deepStrictEqual([again.created, again.checkpoint.id], [false, 1], 'nothing changed');
  // Checkpoints stay out of the history, even with every branch shown.
  const log = await app.get(`/git/log?ws=${ws}&all=1`);
  assert.ok(!log.some((c) => c.sha === cp.commit), 'the snapshot commit is not listed');
});

// SEC-23: the diff against the present state is a GET, and a GET writes nothing to the repository.
// A name git has to quote. Windows allows no colon in one.
const ODD = WIN ? 'notes/new file.txt' : 'notes/new: file.txt';
test('a diff against the work tree leaves no object in the repository', async () => {
  const { id: ws, dir } = await make('readonly');
  await create(ws);
  const common = P.resolve(dir, git(dir, 'rev-parse', '--git-common-dir').trim());
  const objects = () => fs.readdirSync(P.join(common, 'objects'), { recursive: true }).map(String).sort();
  const everything = () => ({ objects: objects(), refs: git(dir, 'for-each-ref'), status: git(dir, 'status', '--porcelain=v2') });
  write(dir, 'src/a.js', 'const a = 1;\nconst b = "never stored";\n');
  write(dir, ODD, 'only in the work tree\n');
  const blob = execFileSync('git', ['hash-object', P.join(dir, 'src/a.js')], { encoding: 'utf8' }).trim();
  const before = everything();

  const files = await app.get(`/checkpoints/diff?ws=${ws}&id=1`);
  assert.deepStrictEqual(files.files.map((f) => [f.path, f.status]), [[ODD, 'A'], ['src/a.js', 'M']]);
  const one = await app.get(`/checkpoints/diff?ws=${ws}&id=1&path=src%2Fa.js`);
  assert.deepStrictEqual(one.hunks[0].lines.filter((l) => l.t === 'add').map((l) => l.text), ['const b = "never stored";']);
  const added = await app.get(`/checkpoints/diff?ws=${ws}&id=1&path=${encodeURIComponent(ODD)}`);
  assert.deepStrictEqual([added.status, added.hunks[0].lines.map((l) => l.text)], ['added', ['only in the work tree']]);

  assert.deepStrictEqual(everything(), before, 'no object, ref or index change');
  assert.throws(() => execFileSync('git', ['-C', dir, 'cat-file', '-e', blob], { stdio: 'pipe' }), 'the changed file was not stored');
  const tmp = P.join(app.server.config.stateDir, 'tmp');
  assert.deepStrictEqual(fs.readdirSync(tmp).filter((name) => /^(objects|index)-/.test(name)), [], 'nothing is left in the state directory');

  // A checkpoint is asked for with POST, and does store it.
  await create(ws);
  execFileSync('git', ['-C', dir, 'cat-file', '-e', blob]);
});

test('diffs against the work tree and between checkpoints', async () => {
  const { id: ws, dir } = await make('diffs');
  write(dir, 'src/a.js', 'const a = 1;\nconst b = 3;\n');
  await create(ws);
  write(dir, 'src/a.js', 'const a = 1;\nconst b = 4;\n');
  write(dir, 'extra.txt', 'x\n');
  fs.rmSync(P.join(dir, 'src/old.js'));

  const files = await app.get(`/checkpoints/diff?ws=${ws}&id=1`);
  assert.deepStrictEqual([files.from, files.to], [1, 'current']);
  assert.deepStrictEqual(files.files.map((f) => [f.path, f.status, f.insertions, f.deletions]),
    [['extra.txt', 'A', 1, 0], ['src/a.js', 'M', 1, 1], ['src/old.js', 'D', 0, 1]]);
  assert.deepStrictEqual(files.totals, { insertions: 2, deletions: 2, files: 3 });

  const one = await app.get(`/checkpoints/diff?ws=${ws}&id=1&path=src%2Fa.js`);
  assert.deepStrictEqual([one.status, one.binary, one.tooLarge, one.oldPath], ['modified', false, false, null]);
  assert.deepStrictEqual(one.hunks[0].lines.filter((l) => l.t !== 'ctx').map((l) => [l.t, l.text]), [['del', 'const b = 3;'], ['add', 'const b = 4;']]);
  assert.match(one.hunks[0].id, /^[0-9a-f]{12}$/);

  await create(ws);
  const between = await app.get(`/checkpoints/diff?ws=${ws}&id=1&to=2`);
  assert.deepStrictEqual(between.files.map((f) => f.path), ['extra.txt', 'src/a.js', 'src/old.js']);
  const unknown = await app.api('GET', `/checkpoints/diff?ws=${ws}&id=99`);
  assert.deepStrictEqual([unknown.status, unknown.json.code], [404, 'checkpoint.notFound']);
  const outside = await app.api('GET', `/checkpoints/diff?ws=${ws}&id=1&path=..%2F..%2Fetc%2Fpasswd`);
  assert.deepStrictEqual([outside.status, outside.json.code], [400, 'checkpoint.paths']);
});

test('restoring puts files back, can be undone, and never touches what was not saved', async () => {
  const { id: ws, dir } = await make('restore');
  write(dir, 'new.txt', 'from the checkpoint\n');
  write(dir, 'bin.dat', Buffer.from([0, 9, 9, 0]));
  write(dir, 'maybe.txt', 'kept version\n');
  write(dir, 'ignored.log', 'ignored 1\n');
  fs.rmSync(P.join(dir, 'README.md'));
  await create(ws);

  write(dir, 'src/a.js', 'broken\n');
  write(dir, 'bin.dat', Buffer.from([0, 1]));
  fs.rmSync(P.join(dir, 'new.txt'));
  write(dir, 'deep/er/added.js', 'added later\n');
  write(dir, 'README.md', 'back again\n');
  write(dir, 'ignored.log', 'ignored 2\n');
  write(dir, 'build/out.js', 'built\n');
  // Ignored since: the version on disk is not in any checkpoint from now on.
  write(dir, '.gitignore', 'ignored.log\nbuild/\nmaybe.txt\n');
  write(dir, 'maybe.txt', 'only on disk\n');
  git(dir, 'add', 'src/a.js');
  const before = untouched(dir);
  const stream = app.subscribe();
  await stream.wait('sessions');

  const result = await restore(ws, 1);
  assert.deepStrictEqual(result.restored.sort(), ['.gitignore', 'bin.dat', 'new.txt', 'src/a.js']);
  assert.deepStrictEqual(result.deleted.sort(), ['README.md', 'deep/er/added.js']);
  assert.deepStrictEqual(result.skipped, [{ path: 'maybe.txt', reason: 'notSaved' }]);
  assert.strictEqual(result.undo, 2);
  await stream.wait('git', (e) => e.ws === ws);
  stream.close();
  assert.strictEqual(read(dir, 'src/a.js'), 'const a = 1;\nconst b = 2;\n');
  assert.strictEqual(read(dir, 'new.txt'), 'from the checkpoint\n');
  assert.deepStrictEqual([...fs.readFileSync(P.join(dir, 'bin.dat'))], [0, 9, 9, 0]);
  assert.strictEqual(read(dir, 'README.md'), null);
  assert.ok(!fs.existsSync(P.join(dir, 'deep')), 'emptied folders go too');
  assert.strictEqual(read(dir, 'ignored.log'), 'ignored 2\n');
  assert.strictEqual(read(dir, 'build/out.js'), 'built\n');
  assert.strictEqual(read(dir, 'maybe.txt'), 'only on disk\n');
  assert.deepStrictEqual(untouched(dir), before, 'HEAD, index and stash as they were');

  const list1 = await list(ws);
  assert.deepStrictEqual(list1.map((c) => [c.id, c.trigger, c.target]), [[2, 'restore', 1], [1, 'manual', undefined]]);
  const undone = await restore(ws, 2);
  assert.strictEqual(read(dir, 'src/a.js'), 'broken\n');
  assert.strictEqual(read(dir, 'new.txt'), null);
  assert.strictEqual(read(dir, 'deep/er/added.js'), 'added later\n');
  assert.strictEqual(read(dir, 'README.md'), 'back again\n');
  assert.strictEqual(undone.undo, 3);
});

test('selected paths only; links are never written through', async () => {
  const { id: ws, dir } = await make('paths');
  await create(ws);
  write(dir, 'src/a.js', 'changed\n');
  write(dir, 'README.md', 'changed\n');
  const some = await restore(ws, 1, { paths: ['src/'] });
  assert.deepStrictEqual([some.restored, some.deleted], [['src/a.js'], []]);
  assert.strictEqual(read(dir, 'README.md'), 'changed\n');
  const bad = await app.post('/checkpoints/restore', { ws, id: 1, paths: ['../x'] });
  assert.deepStrictEqual([bad.status, bad.json.code], [400, 'checkpoint.paths']);

  // src/ replaced by a link to somewhere else: the link goes, the other folder is left alone.
  const outside = P.join(ctx.box.tmp, 'elsewhere');
  write(outside, 'a.js', 'not yours\n');
  fs.rmSync(P.join(dir, 'src'), { recursive: true });
  fs.symlinkSync(outside, P.join(dir, 'src'));
  const result = await restore(ws, 1);
  assert.ok(result.deleted.includes('src'), 'the link itself');
  assert.strictEqual(read(outside, 'a.js'), 'not yours\n');
  assert.ok(fs.lstatSync(P.join(dir, 'src')).isDirectory());
  assert.strictEqual(read(dir, 'src/a.js'), 'const a = 1;\nconst b = 2;\n');

  // An ignored link in the way is left as it is.
  fs.rmSync(P.join(dir, 'src'), { recursive: true });
  fs.symlinkSync(outside, P.join(dir, 'src'));
  write(dir, '.gitignore', 'ignored.log\nbuild/\nsrc\n');
  const blocked = await restore(ws, 1);
  assert.deepStrictEqual(blocked.skipped.map((s) => [s.path, s.reason]), [['src/a.js', 'blocked'], ['src/old.js', 'blocked']]);
  assert.strictEqual(read(outside, 'a.js'), 'not yours\n');
  assert.ok(fs.lstatSync(P.join(dir, 'src')).isSymbolicLink());
});

// The hooks of a session, called the way Claude Code calls them.
async function hooksOf(session) {
  const report = await ctx.box.fakeReport(session);
  const settings = JSON.parse(fs.readFileSync(report.argv[report.argv.indexOf('--settings') + 1], 'utf8'));
  return (event, fields) => new Promise((resolve, reject) => {
    const hook = settings.hooks[event][0].hooks[0];
    const req = http.request(hook.url, { method: 'POST', headers: hook.headers }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
    req.end(JSON.stringify(Object.assign({ hook_event_name: event, session_id: 'x' }, fields)));
  });
}

test('a turn starts with a checkpoint holding its prompt; a busy agent blocks restoring', async () => {
  const { id: ws, dir, session } = await make('turns');
  await ok(app.post('/sessions/send', { s: session, text: 'add the parser', enter: true }));
  const first = await waitFor(async () => (await list(ws))[0], { what: 'turn checkpoint' });
  assert.deepStrictEqual([first.trigger, first.prompt, first.session], ['turn', 'add the parser', session]);
  await app.session(session, (s) => s.state === 'input');

  const hook = await hooksOf(session);
  write(dir, 'src/a.js', 'turn two\n');
  await Promise.all([1, 2, 3, 4, 5].map((i) => hook('UserPromptSubmit', { prompt: `again ${i} --password=hunter2` })));
  const after = await list(ws);
  assert.strictEqual(after.length, 2, 'simultaneous turn starts make one checkpoint');
  assert.ok(!after[0].prompt.includes('hunter2'), 'secrets are left out of the prompt');
  await hook('Stop', {});
  // A subagent's prompt is not a turn.
  write(dir, 'src/a.js', 'by a subagent\n');
  await hook('UserPromptSubmit', { prompt: 'sub', agent_id: 'abc' });
  assert.strictEqual((await list(ws)).length, 2);
  await hook('Stop', {});

  await app.session(session, (s) => s.state === 'input');
  await ok(app.post('/sessions/send', { s: session, text: 'busy:4', enter: true }));
  await app.session(session, (s) => s.state === 'busy');
  const refused = await app.post('/checkpoints/restore', { ws, id: first.id });
  assert.deepStrictEqual([refused.status, refused.json.busy, refused.json.code], [409, true, 'checkpoint.busy']);
  await restore(ws, first.id, { force: true });
  assert.strictEqual(read(dir, 'src/a.js'), 'const a = 1;\nconst b = 2;\n');
});

test('a merge in progress blocks restoring unless forced', async () => {
  const { id: ws, dir } = await make('merging');
  await create(ws);
  write(dir, 'src/a.js', 'changed\n');
  const gitDir = git(dir, 'rev-parse', '--absolute-git-dir').trim();
  fs.writeFileSync(P.join(gitDir, 'MERGE_HEAD'), git(dir, 'rev-parse', 'HEAD'));
  const refused = await app.post('/checkpoints/restore', { ws, id: 1 });
  assert.deepStrictEqual([refused.status, refused.json.inProgress, refused.json.code, refused.json.params],
    [409, 'merge', 'checkpoint.inProgress', { operation: 'merge' }]);
  assert.strictEqual(read(dir, 'src/a.js'), 'changed\n');
  await restore(ws, 1, { force: true });
  assert.strictEqual(read(dir, 'src/a.js'), 'const a = 1;\nconst b = 2;\n');
});

test('only the newest are kept, and deleting the workspace removes them all', async () => {
  const { id: ws, dir } = await make('keep');
  const repo = ctx.project.path;
  for (let i = 1; i <= 11; i++) {
    write(dir, 'n.txt', `${i}\n`);
    await create(ws);
  }
  const kept = await list(ws);
  assert.deepStrictEqual(kept.map((c) => c.id), [11, 10, 9, 8, 7, 6, 5, 4]);
  assert.strictEqual(refs(repo, ws).length, 8);
  const state = P.join(app.server.config.stateDir, 'checkpoints', `${ws}.json`);
  assert.ok(fs.existsSync(state));
  await ok(app.post('/workspaces/delete', { id: ws, force: true, deleteBranch: true, forceUnmerged: true }));
  await waitFor(() => !fs.existsSync(state) && !refs(repo, ws).length, { what: 'checkpoints removed' });
});

test('plain folders have none; agents without hooks get one when they go quiet', async () => {
  fs.mkdirSync(P.join(ctx.box.root, 'plain'));
  const res = await ok(app.post('/workspaces/create', { kind: 'dir', path: 'plain', agent: 'fake' }));
  await app.status(res.id, 'ready');
  const refused = await app.post('/checkpoints/create', { ws: res.id });
  assert.deepStrictEqual([refused.status, refused.json.code], [409, 'checkpoint.noGit']);

  const { id: ws, dir, session } = await make('quiet', 'fake');
  await app.session(session, (s) => s.state === 'input', { timeout: 30000 });
  write(dir, 'src/a.js', 'by an agent\n');
  await ok(app.post('/sessions/send', { s: session, text: 'busy:3', enter: true }));
  await app.session(session, (s) => s.state === 'busy');
  const cp = await waitFor(async () => (await list(ws)).find((c) => c.trigger === 'quiet'), { what: 'quiet checkpoint', timeout: 30000 });
  assert.strictEqual(cp.session, session);
});

test('old checkpoints go, the newest stays; an archived workspace still lists them', async () => {
  app = await ctx.restart({ GHOSTDEV_CHECKPOINTS_DAYS: '0.00002' }); // under two seconds
  const { id: ws, dir } = await make('age', 'fake');
  await create(ws);
  write(dir, 'n.txt', '1\n');
  await new Promise((r) => setTimeout(r, 2500));
  await create(ws);
  assert.deepStrictEqual((await list(ws)).map((c) => c.id), [2]);
  assert.deepStrictEqual(refs(ctx.project.path, ws), [`refs/ghostdev/checkpoints/${ws}/2`]);
  await ok(app.post('/workspaces/archive', { id: ws }));
  assert.deepStrictEqual((await list(ws)).map((c) => c.id), [2]);
  const refused = await app.post('/checkpoints/create', { ws });
  assert.deepStrictEqual([refused.status, refused.json.code, refused.json.params], [409, 'checkpoint.notReady', { status: 'archived' }]);
});

test('untracked files that look like secrets are left out unless the project says otherwise', async () => {
  app = await ctx.restart({});
  const { id: ws, dir } = await make('secrets');
  fs.writeFileSync(P.join(ctx.project.path, '.worktreeinclude'), 'config/*\n');
  const files = ['.env', '.env.local', '.env.example', 'tls/server.pem', 'tls/server.key', 'id_ed25519', 'credentials.json',
    'config/prod.tfvars', 'config/app.json', 'notes.md'];
  for (const file of files) write(dir, file, `${file}\n`);
  const saved = (commit) => git(dir, 'ls-tree', '-r', '--name-only', commit).split('\n');
  const first = (await create(ws)).checkpoint;
  const names = saved(first.commit);
  assert.deepStrictEqual(files.filter((f) => names.includes(f)), ['.env.example', 'config/app.json', 'notes.md']);
  assert.strictEqual(first.skipped, 7);
  assert.deepStrictEqual(first.skippedPaths.map((s) => s.reason), Array(7).fill('secret'));
  // Restoring never writes over or removes what was not saved.
  write(dir, '.env', 'changed\n');
  write(dir, 'notes.md', 'changed\n');
  const back = await ok(app.post('/checkpoints/restore', { ws, id: first.id }));
  assert.deepStrictEqual([back.restored, back.deleted], [['notes.md'], []]);
  assert.strictEqual(fs.readFileSync(P.join(dir, '.env'), 'utf8'), 'changed\n');

  const settings = () => ok(app.api('GET', `/checkpoints/settings?project=${ctx.project.id}`));
  assert.deepStrictEqual(await settings(), { project: ctx.project.id, includeSecrets: false });
  const bad = await app.post('/checkpoints/settings', { project: ctx.project.id, includeSecrets: 'yes' });
  assert.deepStrictEqual([bad.status, bad.json.code], [400, 'checkpoint.settings']);
  await ok(app.post('/checkpoints/settings', { project: ctx.project.id, includeSecrets: true }));
  assert.strictEqual((await settings()).includeSecrets, true);
  write(dir, 'notes.md', 'again\n');
  const all = (await create(ws)).checkpoint;
  assert.deepStrictEqual(files.filter((f) => !saved(all.commit).includes(f)), []);
  assert.strictEqual(all.skipped, undefined);

  // SEC-09: going back to the checkpoint that left the secrets out does not delete them.
  const secret = files.filter((f) => !names.includes(f));
  const older = await ok(app.post('/checkpoints/restore', { ws, id: first.id }));
  assert.deepStrictEqual(older.deleted, []);
  assert.deepStrictEqual(older.skipped.map((s) => [s.path, s.reason]).sort(), secret.map((f) => [f, 'notSaved']).sort());
  for (const file of secret) assert.ok(fs.existsSync(P.join(dir, file)), file);
  assert.strictEqual(fs.readFileSync(P.join(dir, 'notes.md'), 'utf8'), 'notes.md\n');
  // A file that only looks like nothing special is still removed when the checkpoint did not have it.
  write(dir, 'later.txt', 'x\n');
  await create(ws);
  assert.deepStrictEqual((await ok(app.post('/checkpoints/restore', { ws, id: first.id }))).deleted, ['later.txt']);
});

test('a change that keeps the size, in the second of the last commit, is captured', async () => {
  const { id: ws, dir } = await make('racy');
  const nextSecond = () => new Promise((r) => setTimeout(r, 1030 - (Date.now() % 1000))); // just into it
  await nextSecond(); // the commit and the change that follows share a second
  write(dir, 'src/a.js', 'const a = 1;\nconst b = 7;\n');
  git(dir, 'commit', '-qam', 'b is 7');
  write(dir, 'src/a.js', 'const a = 1;\nconst b = 8;\n');
  await nextSecond(); // and the snapshot is taken in a later one
  const { checkpoint } = await create(ws);
  assert.strictEqual(git(dir, 'show', `${checkpoint.commit}:src/a.js`).trim(), 'const a = 1;\nconst b = 8;');
});
