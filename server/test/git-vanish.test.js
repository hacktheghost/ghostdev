'use strict';
// A file (or the whole work tree) that changes while a request is working on it gets the usual
// "no such file" or "changed" answer, never a server error.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const { createSandbox } = require('./helpers/git-harness');

const box = createSandbox();
const wrappers = box.path('wrappers'), plan = box.path('plan');
const sh = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
let api;

test.before(async () => {
  // A `git` that runs shell commands around the next call whose arguments contain `match`: the
  // way to change files at exactly that moment.
  const git = process.env.PATH.split(P.delimiter).map((d) => P.join(d, 'git')).find((p) => fs.existsSync(p));
  fs.mkdirSync(wrappers);
  fs.writeFileSync(P.join(wrappers, 'git'), `#!/bin/sh
eval "$(cat ${plan} 2>/dev/null)"
case "$*" in *"\${match:-no plan}"*)
  if mv ${plan} ${plan}.used 2>/dev/null; then eval "$before"; ${git} "$@"; code=$?; eval "$after"; exit $code; fi ;;
esac
exec ${git} "$@"
`, { mode: 0o755 });
  api = await box.boot({ PATH: `${wrappers}${P.delimiter}${box.env.PATH}` });
});
test.after(() => box.cleanup());

const onGit = (match, { before = ':', after = ':' }) => fs.writeFileSync(plan, `match=${sh(match)}\nbefore=${sh(before)}\nafter=${sh(after)}\n`);
const triggered = () => !fs.existsSync(plan);

// Runs `change` right after the server's first look at `file`; returns whether that happened.
function afterFirstLook(file, change) {
  const real = fs.promises.lstat;
  let happened = false;
  fs.promises.lstat = async (path, ...rest) => {
    const st = await real(path, ...rest);
    if (path === file) { fs.promises.lstat = real; happened = true; change(); }
    return st;
  };
  return () => { fs.promises.lstat = real; return happened; };
}

const gone = (res) => {
  assert.strictEqual(res.status, 404, JSON.stringify(res.body));
  assert.match(res.body.error, /no such file/);
};

function setup(name, files) {
  const dir = box.repo(name, files);
  return { dir, ws: box.workspace(dir), at: (path) => P.join(dir, path) };
}

test('an untracked file deleted under git diff is "no such file"', async () => {
  const { dir, ws } = setup('untracked');
  box.write(dir, 'new.txt', 'x\n');
  onGit('--no-index', { before: 'rm new.txt' });
  gone(await api.get('diff', { ws, path: 'new.txt' }));
  assert.ok(triggered());
});

test('an untracked file that is only being rewritten is read again', async () => {
  const { dir, ws } = setup('rewritten');
  box.write(dir, 'new.txt', 'x\n');
  onGit('--no-index', { before: 'mv new.txt ../parked', after: 'mv ../parked new.txt' });
  const diff = await api.fetch('diff', { ws, path: 'new.txt' });
  assert.ok(triggered());
  assert.deepStrictEqual(diff.hunks[0].lines.map((l) => l.text), ['x']);
});

test('a large untracked file deleted before it is examined is "no such file"', async () => {
  const { dir, ws, at } = setup('large');
  box.write(dir, 'big.bin', Buffer.alloc(3 << 20));
  const happened = afterFirstLook(at('big.bin'), () => fs.unlinkSync(at('big.bin')));
  gone(await api.get('diff', { ws, path: 'big.bin' }));
  assert.ok(happened());
});

test('GET /git/file of a file that vanishes is "no such file"', async () => {
  const { ws, at } = setup('raw');
  const happened = afterFirstLook(at('a.txt'), () => fs.unlinkSync(at('a.txt')));
  gone(await api.get('file', { ws, path: 'a.txt' }));
  assert.ok(happened());
});

test('a binary file deleted after its diff has no size on that side', async () => {
  const { dir, ws } = setup('binary');
  box.write(dir, 'new.bin', Buffer.from([0, 1, 2, 0]));
  onGit('--no-index', { after: 'rm new.bin' });
  const diff = await api.fetch('diff', { ws, path: 'new.bin' });
  assert.ok(triggered());
  assert.deepStrictEqual([diff.binary, diff.oldSize, diff.newSize], [true, null, null]);
});

const NUMBERS = Array.from({ length: 30 }, (v, i) => `line ${i}\n`).join('');

async function changedHunk(name) {
  const repo = setup(name, { 'a.txt': NUMBERS });
  box.write(repo.dir, 'a.txt', NUMBERS.replace('line 2\n', 'changed\n'));
  const [hunk] = (await api.fetch('diff', { ws: repo.ws, path: 'a.txt' })).hunks;
  return Object.assign(repo, { discard: () => api.post('discard-hunk', { ws: repo.ws, path: 'a.txt', hunk: hunk.header, id: hunk.id }) });
}

test('discard-hunk does not bring back a file deleted meanwhile', async () => {
  const { at, discard } = await changedHunk('discard-gone');
  onGit('hash-object', { before: 'rm a.txt' });
  gone(await discard());
  assert.ok(triggered());
  assert.ok(!fs.existsSync(at('a.txt')));
});

test('discard-hunk does not overwrite a file written meanwhile', async () => {
  const { dir, discard } = await changedHunk('discard-written');
  onGit('hash-object', { before: 'echo appended >> a.txt' });
  const res = await discard();
  assert.ok(triggered());
  assert.strictEqual(res.status, 409, JSON.stringify(res.body));
  assert.strictEqual(res.body.stale, true);
  assert.strictEqual(box.read(dir, 'a.txt'), `${NUMBERS.replace('line 2\n', 'changed\n')}appended\n`);
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['.git', 'a.txt'], 'no temporary file left');
});

test('staging a file that git can no longer open is "no such file"', async () => {
  const { dir, ws } = setup('staging');
  box.write(dir, 'x.txt', 'x\n');
  // What git prints when the file is deleted between its own lstat and open.
  onGit(' add -A ', { before: 'echo \'error: open("x.txt"): No such file or directory\' >&2; exit 128' });
  gone(await api.post('stage', { ws, paths: ['x.txt'] }));
  assert.ok(triggered());
});

test('a work tree removed in the middle of a request says so', async () => {
  const { ws } = setup('removed');
  onGit(' status ', { after: 'rm -rf "$PWD"' });
  const res = await api.get('status', { ws });
  assert.ok(triggered());
  assert.strictEqual(res.status, 409, JSON.stringify(res.body));
  assert.strictEqual(res.body.missing, true);
});
