'use strict';
// A file (or the whole work tree) that changes while a request is working on it gets the usual
// "no such file" or "changed" answer, never a server error.
const test = require('node:test');
const assert = require('node:assert');
const { posixOnly } = require('./helpers/platform');
const fs = require('fs');
const P = require('path');
const { createSandbox } = require('./helpers/git-harness');
const { nodeProgram, onPath } = require('./helpers/programs');

const box = createSandbox();
const wrappers = box.path('wrappers'), plan = box.path('plan');
let api;

test.before(async () => {
  // A `git` that runs some JavaScript, in the folder git was started in, around the next call
  // whose arguments contain `match`: the way to change files at exactly that moment.
  nodeProgram(wrappers, 'git', `
const fs = require('fs');
const args = process.argv.slice(2);
const git = () => { const code = require('child_process').spawnSync(${JSON.stringify(onPath('git'))}, args, { stdio: 'inherit' }).status; return code === null ? 1 : code; };
let plan = null;
try { plan = JSON.parse(fs.readFileSync(${JSON.stringify(plan)}, 'utf8')); } catch (e) { /* no plan */ }
if (plan && args.join(' ').includes(plan.match)) {
  let mine = true;
  try { fs.renameSync(${JSON.stringify(plan)}, ${JSON.stringify(plan + '.used')}); } catch (e) { mine = false; }
  if (mine) {
    const step = (source) => new Function('fs', 'os', source)(fs, require('os'));
    step(plan.before);
    const code = git();
    step(plan.after);
    process.exit(code);
  }
}
process.exit(git());
`);
  api = await box.boot({ PATH: `${wrappers}${P.delimiter}${box.env.PATH}` });
});
test.after(() => box.cleanup());

const onGit = (match, { before = '', after = '' }) => fs.writeFileSync(plan, JSON.stringify({ match, before, after }));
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
  onGit('--no-index', { before: "fs.rmSync('new.txt')" });
  gone(await api.get('diff', { ws, path: 'new.txt' }));
  assert.ok(triggered());
});

test('an untracked file that is only being rewritten is read again', async () => {
  const { dir, ws } = setup('rewritten');
  box.write(dir, 'new.txt', 'x\n');
  onGit('--no-index', { before: "fs.renameSync('new.txt', '../parked')", after: "fs.renameSync('../parked', 'new.txt')" });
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
  onGit('--no-index', { after: "fs.rmSync('new.bin')" });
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
  onGit('hash-object', { before: "fs.rmSync('a.txt')" });
  gone(await discard());
  assert.ok(triggered());
  assert.ok(!fs.existsSync(at('a.txt')));
});

test('discard-hunk does not overwrite a file written meanwhile', async () => {
  const { dir, discard } = await changedHunk('discard-written');
  onGit('hash-object', { before: "fs.appendFileSync('a.txt', 'appended\\n')" });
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
  onGit(' add -A ', { before: `process.stderr.write('error: open("x.txt"): No such file or directory\\n'); process.exit(128)` });
  gone(await api.post('stage', { ws, paths: ['x.txt'] }));
  assert.ok(triggered());
});

test('a work tree removed in the middle of a request says so', { skip: posixOnly('removing the folder a running program was started in; Windows refuses that while the program, here the stand-in git, is still there') }, async () => {
  const { ws } = setup('removed');
  onGit(' status ', { after: "const dir = process.cwd(); process.chdir(os.tmpdir()); fs.rmSync(dir, { recursive: true, force: true })" });
  const res = await api.get('status', { ws });
  assert.ok(triggered());
  assert.strictEqual(res.status, 409, JSON.stringify(res.body));
  assert.strictEqual(res.body.missing, true);
});
