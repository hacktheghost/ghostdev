'use strict';
// What changed in a repository between two moments, whatever was already changed in it.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const P = require('path');
const { run } = require('../lib/exec');
const { snapshot, compare } = require('../modules/handoff/watch');
const { WIN, canSymlink, rmTree } = require('./helpers/platform');

async function repository(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(P.join(os.tmpdir(), 'gdwatch-')));
  t.after(() => rmTree(dir));
  const env = { GIT_CONFIG_GLOBAL: P.join(dir, 'none'), GIT_CONFIG_NOSYSTEM: '1' };
  const git = async (args, { cwd = dir, input } = {}) => { const r = await run('git', args, { cwd, input, env }); return r.code === 0 ? r.stdout : null; };
  const must = async (...args) => assert.notStrictEqual(await git(['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args]), null, args.join(' '));
  await must('init', '-q', '-b', 'main');
  const write = (name, text) => { fs.mkdirSync(P.dirname(P.join(dir, name)), { recursive: true }); fs.writeFileSync(P.join(dir, name), text); };
  const during = async (work) => { const before = await snapshot(git); await work(); return compare(git, before, await snapshot(git)); };
  const names = (r) => r.files.map((f) => `${f.kind} ${f.path}`);
  return { dir, git, must, write, during, names };
}

test('uncommitted work that changes again is told from work that was there', async (t) => {
  const { dir, must, write, during, names } = await repository(t);
  for (const name of ['clean.js', 'dirty.js', 'gone.js', 'sub/ñ x.js']) write(name, 'one\n');
  await must('add', '-A');
  await must('commit', '-qm', 'first');
  write('dirty.js', 'two\n');
  write('new.js', 'new\n');

  const nothing = await during(async () => { const now = new Date(); fs.utimesSync(P.join(dir, 'dirty.js'), now, now); write('clean.js', 'one\n'); });
  assert.deepStrictEqual(nothing, { files: [], head: false, staged: false }, 'written again with the same content');

  const changed = await during(async () => {
    write('dirty.js', 'three\n'); // " M" before and after
    write('new.js', 'newer\n'); // "??" before and after
    write('sub/ñ x.js', 'two\n');
    write('sub/more.js', 'x\n');
    fs.rmSync(P.join(dir, 'gone.js'));
  });
  assert.deepStrictEqual(names(changed), ['modified dirty.js', 'deleted gone.js', 'modified new.js', 'added sub/more.js', 'modified sub/ñ x.js']);
  assert.deepStrictEqual(names(await during(() => must('checkout', '--', 'dirty.js'))), ['modified dirty.js'], 'work thrown away');
  assert.deepStrictEqual(names(await during(() => fs.rmSync(P.join(dir, 'new.js')))), ['deleted new.js']);
});

test('commits, branches and the index', async (t) => {
  const { git, must, write, during } = await repository(t);
  write('a.js', 'one\n');
  // Nothing committed yet.
  assert.deepStrictEqual(await during(() => write('b.js', 'x\n')), { files: [{ path: 'b.js', kind: 'added' }], head: false, staged: false });
  assert.deepStrictEqual(await during(() => must('add', '-A')), { files: [], head: false, staged: true });
  assert.deepStrictEqual(await during(() => must('commit', '-qm', 'first')), { files: [], head: true, staged: false }, 'the same files, committed');
  assert.deepStrictEqual(await during(async () => { write('a.js', 'two\n'); await must('commit', '-qam', 'second'); }), { files: [{ path: 'a.js', kind: 'modified' }], head: true, staged: false });
  assert.deepStrictEqual(await during(() => must('switch', '-qc', 'other')), { files: [], head: true, staged: false });
  assert.strictEqual(await snapshot(async (args) => (args[0] === 'status' ? null : git(args))), null);
  assert.strictEqual(await snapshot(async () => null), null, 'not a repository');
});

test('links and the executable bit', { skip: (WIN || !canSymlink()) && 'POSIX only: symbolic links and mode bits' }, async (t) => {
  const { dir, must, write, during, names } = await repository(t);
  write('run.sh', 'x\n');
  fs.symlinkSync('run.sh', P.join(dir, 'link'));
  await must('add', '-A');
  await must('commit', '-qm', 'first');
  assert.deepStrictEqual(names(await during(() => fs.chmodSync(P.join(dir, 'run.sh'), 0o755))), ['modified run.sh']);
  assert.deepStrictEqual(names(await during(() => { fs.rmSync(P.join(dir, 'link')); fs.symlinkSync('nowhere', P.join(dir, 'link')); })), ['modified link']);
  assert.deepStrictEqual(names(await during(() => { fs.rmSync(P.join(dir, 'link')); fs.symlinkSync('run.sh', P.join(dir, 'link')); })), ['modified link'], 'back as it was committed');
});
