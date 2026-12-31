'use strict';
// The Windows branches of lib/exec.js, with made-up inputs: none of this ran on Windows.
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const { which, whichSync, spawnPlan, contained, hostBin, killTree, windowsPath, pathResolver } = require('../lib/exec');
const { posixOnly } = require('./helpers/platform');

const WIN = { platform: 'win32', pathExt: '.COM;.EXE;.CMD' };
const PATH = 'C:\\Windows\\System32;C:\\Users\\x\\AppData\\Roaming\\npm;relative\\dir;;C:\\Program Files\\Git\\cmd';
const files = (...list) => {
  const set = new Set(list.map((f) => f.toLowerCase()));
  return (file) => set.has(file.toLowerCase());
};

test('which on win32 tries PATHEXT in order, in every absolute PATH directory', async () => {
  const isFile = files('C:\\Users\\x\\AppData\\Roaming\\npm\\claude.cmd', 'C:\\Users\\x\\AppData\\Roaming\\npm\\claude',
    'C:\\Program Files\\Git\\cmd\\git.exe', 'C:\\Program Files\\Git\\cmd\\git.cmd', 'relative\\dir\\tool.exe');
  const find = (command) => which(command, PATH, Object.assign({ isFile }, WIN));
  // The extension-less file npm also writes is a shell script: not something Windows can start.
  assert.strictEqual(await find('claude'), 'C:\\Users\\x\\AppData\\Roaming\\npm\\claude.cmd');
  assert.strictEqual(await find('git'), 'C:\\Program Files\\Git\\cmd\\git.exe');
  assert.strictEqual(await find('GIT.EXE'), 'C:\\Program Files\\Git\\cmd\\GIT.EXE');
  assert.strictEqual(await find('tool'), null, 'a relative PATH entry is never searched');
  assert.strictEqual(await find('missing'), null);
  assert.strictEqual(await find(''), null);
  assert.strictEqual(whichSync('git', PATH, Object.assign({ isFile }, WIN)), 'C:\\Program Files\\Git\\cmd\\git.exe');
});

test('which on win32 takes an absolute path, with or without its extension', async () => {
  const isFile = files('C:\\tools\\gh.exe', 'C:\\tools\\run.ps1');
  const find = (command) => which(command, PATH, Object.assign({ isFile }, WIN));
  assert.strictEqual(await find('C:\\tools\\gh.exe'), 'C:\\tools\\gh.exe');
  assert.strictEqual(await find('C:\\tools\\gh'), 'C:\\tools\\gh.exe');
  assert.strictEqual(await find('tools\\gh.exe'), null, 'a relative path is refused');
  assert.strictEqual(await find('C:\\tools\\run.ps1'), null, 'not in PATHEXT');
});

test('which uses the default PATHEXT when the variable is missing', async () => {
  const isFile = files('C:\\Windows\\System32\\x.bat');
  assert.strictEqual(await which('x', PATH, { platform: 'win32', pathExt: '', isFile }), 'C:\\Windows\\System32\\x.bat');
});

test('which on win32 skips PATHEXT entries that CreateProcessW and spawnPlan cannot run', () => {
  const fullPathExt = '.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC';
  const isFile = files('C:\\first\\tool.js', 'C:\\first\\tool.vbs', 'C:\\first\\tool.msc', 'C:\\second\\tool.exe');
  assert.strictEqual(whichSync('tool', 'C:\\first;C:\\second', { platform: 'win32', pathExt: fullPathExt, isFile }), 'C:\\second\\tool.exe');
  assert.strictEqual(whichSync('C:\\first\\tool.js', 'C:\\first', { platform: 'win32', pathExt: fullPathExt, isFile }), null);
  // Ordering among runnable extensions from PATHEXT is still preserved.
  const both = files('C:\\bin\\app.exe', 'C:\\bin\\app.cmd');
  assert.strictEqual(whichSync('app', 'C:\\bin', { platform: 'win32', pathExt: '.CMD;.EXE', isFile: both }), 'C:\\bin\\app.cmd');
});

test('which on win32 handles quoted PATH entries, rejects drive-relative paths and empty PATHEXT', () => {
  const isFile = files('C:\\Program Files\\Git\\cmd\\git.exe', 'C:\\Windows\\System32\\C:git.exe', '\\bin\\git.exe', '/usr/bin/git.exe', '\\\\server\\share\\bin\\tool.exe');
  assert.strictEqual(whichSync('git', '"C:\\Program Files\\Git\\cmd"', { platform: 'win32', pathExt: '.EXE', isFile }), 'C:\\Program Files\\Git\\cmd\\git.exe');
  assert.strictEqual(whichSync('C:git', 'C:\\Windows\\System32', { platform: 'win32', pathExt: '.EXE', isFile }), null, 'drive-relative command is refused');
  assert.strictEqual(whichSync('git', '\\bin;/usr/bin', { platform: 'win32', pathExt: '.EXE', isFile }), null, 'drive-relative PATH dirs are ignored');
  assert.strictEqual(whichSync('git', 'C:\\Program Files\\Git\\cmd', { platform: 'win32', pathExt: ';', isFile }), 'C:\\Program Files\\Git\\cmd\\git.exe', 'empty-after-filter PATHEXT falls back');
  assert.strictEqual(whichSync('tool', '\\\\server\\share\\bin', { platform: 'win32', pathExt: '.EXE', isFile }), '\\\\server\\share\\bin\\tool.exe');
});

test('which on posix is unchanged: no extensions, ":" as the delimiter', async () => {
  const isFile = files('/usr/bin/git', '/opt/x/claude');
  const find = (command) => which(command, 'rel:/usr/bin:/opt/x', { platform: 'linux', isFile });
  assert.strictEqual(await find('git'), '/usr/bin/git');
  assert.strictEqual(await find('claude'), '/opt/x/claude');
  assert.strictEqual(await find('/opt/x/claude'), '/opt/x/claude');
  assert.strictEqual(await find('x/claude'), null);
  assert.strictEqual(await find('git.exe'), null);
  assert.strictEqual(await which('sh', process.env.PATH), whichSync('sh', process.env.PATH), 'the real lookups agree');
});

test('spawnPlan leaves programs alone and wraps batch files in cmd.exe', () => {
  const win = { platform: 'win32', comspec: 'C:\\Windows\\System32\\cmd.exe' };
  assert.deepStrictEqual(spawnPlan('C:\\Git\\git.exe', ['status', 'a b'], win), { file: 'C:\\Git\\git.exe', args: ['status', 'a b'], options: {} });
  assert.deepStrictEqual(spawnPlan('C:\\x\\tool.com', [], win), { file: 'C:\\x\\tool.com', args: [], options: {} });
  assert.deepStrictEqual(spawnPlan('/usr/bin/x.cmd', ['%PATH%'], { platform: 'linux' }), { file: '/usr/bin/x.cmd', args: ['%PATH%'], options: {} });

  const plan = spawnPlan('C:\\Users\\x y\\npm\\claude.CMD', ['--model', 'a b', 'x&y|z>out^', '', 'C:\\dir\\'], win);
  assert.strictEqual(plan.file, 'C:\\Windows\\System32\\cmd.exe');
  assert.deepStrictEqual(plan.options, { windowsVerbatimArguments: true });
  assert.deepStrictEqual(plan.args.slice(0, 4), ['/d', '/v:off', '/s', '/c']);
  // One outer pair for "/s" to drop; inside it every word is quoted, so & | > ^ are plain text.
  assert.strictEqual(plan.args[4], '""C:\\Users\\x y\\npm\\claude.CMD" "--model" "a b" "x&y|z>out^" "" "C:\\dir\\\\""');
  assert.strictEqual(spawnPlan('x.bat', [], { platform: 'win32', comspec: '' }).file, 'cmd.exe');
  // Win32 strips trailing dots/spaces, so .cmd. and .bat  are still batch files.
  assert.strictEqual(spawnPlan('C:\\npm\\claude.cmd.', ['ok'], win).file, 'C:\\Windows\\System32\\cmd.exe');
  assert.strictEqual(spawnPlan('C:\\npm\\claude.bat ', ['ok'], win).file, 'C:\\Windows\\System32\\cmd.exe');
});

test('spawnPlan refuses what cmd.exe cannot be made to take literally', () => {
  const win = { platform: 'win32', comspec: 'cmd.exe' };
  for (const bad of ['100%', '%PATH%', '!PATH!', 'a!b', 'say "hi"', 'a\rb', 'a\nb', 'a\0b', 'tab\there', 'esc\x1b[0m', 'del\x7f']) {
    assert.throws(() => spawnPlan('C:\\npm\\claude.cmd', ['ok', bad], win), (e) => e.code === 'EARGUNSAFE', JSON.stringify(bad));
  }
  assert.throws(() => spawnPlan('C:\\100%\\claude.cmd', [], win), { code: 'EARGUNSAFE' });
  assert.throws(() => spawnPlan('C:\\npm\\claude.cmd.', ['%PATH%'], win), { code: 'EARGUNSAFE' });
  assert.throws(() => spawnPlan('C:\\npm\\claude.bat .', ['!PATH!'], win), { code: 'EARGUNSAFE' });
  // The same arguments are fine for a real program: no shell reads them.
  assert.deepStrictEqual(spawnPlan('C:\\x\\claude.exe', ['100%', '!PATH!', 'say "hi"'], win).args, ['100%', '!PATH!', 'say "hi"']);
});

const HOST = 'C:\\Program Files\\ghostdev\\ghostdev-host.exe';

test('contained runs a program of win32 through the session host, its command line unchanged', () => {
  const isFile = files('C:\\Git\\cmd\\git.exe', 'C:\\Git\\bin\\bash.exe', 'C:\\Windows\\System32\\cmd.exe', 'C:\\npm\\npx.cmd', 'C:\\a b\\cmd.exe');
  const env = { Path: 'C:\\Windows\\System32;C:\\Git\\cmd;C:\\npm' };
  const wrap = (plan, options) => contained(plan, Object.assign({ platform: 'win32', host: HOST, env, isFile }, options));

  const bash = { file: 'C:\\Git\\bin\\bash.exe', args: ['-c', 'sleep 37 & echo "a b"'], options: {} };
  assert.deepStrictEqual(wrap(bash), { file: HOST, args: ['exec', '--', bash.file, ...bash.args], options: {} });
  // A bare name is looked up in the PATH of the child, never in the current folder.
  assert.deepStrictEqual(wrap({ file: 'git', args: ['commit'], options: {} }, { keep: true }),
    { file: HOST, args: ['exec', '--keep', '--', 'C:\\Git\\cmd\\git.exe', 'commit'], options: {} });

  // A line Node must not quote: both names carry their own quotes, the rest is as it was.
  const batch = spawnPlan('C:\\npm\\npx.cmd', ['a b'], { platform: 'win32', comspec: 'C:\\Windows\\System32\\cmd.exe' });
  assert.deepStrictEqual(wrap(batch), {
    file: HOST, args: ['exec', '--', '"C:\\Windows\\System32\\cmd.exe"', ...batch.args], options: { windowsVerbatimArguments: true, argv0: `"${HOST}"` }
  });
  const named = { file: 'C:\\a b\\cmd.exe', args: ['/c', '"dir"'], options: { windowsVerbatimArguments: true, argv0: '"C:\\a b\\cmd.exe"' } };
  assert.deepStrictEqual(wrap(named), {
    file: HOST, args: ['exec', '--', '"C:\\a b\\cmd.exe"', '/c', '"dir"'], options: { windowsVerbatimArguments: true, argv0: `"${HOST}"` }
  });

  // Left as they were: no host, another system, a missing program (Node says ENOENT), a batch file.
  for (const [plan, options] of [[bash, { host: null }], [bash, { platform: 'linux' }], [{ file: 'missing', args: [], options: {} }], [{ file: 'npx', args: [], options: {} }]]) {
    assert.strictEqual(wrap(plan, options), plan);
  }
});

test('the session host is the one the application names, when it is there', () => {
  assert.strictEqual(hostBin({ GHOSTDEV_HOST_BIN: HOST }, () => true), HOST);
  assert.strictEqual(hostBin({ GHOSTDEV_HOST_BIN: HOST }, () => false), null);
  assert.strictEqual(hostBin({ GHOSTDEV_HOST_BIN: 'ghostdev-host.exe' }, () => true), null, 'never from the current folder');
  assert.strictEqual(hostBin({}, () => true), null);
});

function fakeChild(pid) {
  const child = { pid, signals: [], kill(name) { child.signals.push(name); return true; } };
  return child;
}

test('killTree on win32 runs taskkill on the whole tree, with no grace period', () => {
  const calls = [];
  const spawn = (file, args, options) => { calls.push({ file, args, options }); return new EventEmitter(); };
  const child = fakeChild(4321);
  assert.strictEqual(killTree(child, { platform: 'win32', spawn, grace: 3000, env: {} }), null);
  assert.deepStrictEqual(calls, [{ file: 'C:\\Windows\\System32\\taskkill.exe', args: ['/pid', '4321', '/T', '/F'], options: { stdio: 'ignore', windowsHide: true } }]);
  assert.deepStrictEqual(child.signals, [], 'no signal is sent as well');

  // Honors SystemRoot / windir (case-insensitively) instead of bare taskkill.
  killTree(child, { platform: 'win32', spawn, env: { systemroot: 'D:\\Windows' } });
  killTree(child, { platform: 'win32', spawn, env: { windir: 'E:\\WINNT' } });
  assert.strictEqual(calls[1].file, 'D:\\Windows\\System32\\taskkill.exe');
  assert.strictEqual(calls[2].file, 'E:\\WINNT\\System32\\taskkill.exe');

  killTree(fakeChild(undefined), { platform: 'win32', spawn, env: {} }); // a child that never started
  killTree(null, { platform: 'win32', spawn, env: {} });
  assert.strictEqual(calls.length, 3);

  // One that has ended: its number may be another program's.
  killTree(Object.assign(fakeChild(5), { exitCode: 0 }), { platform: 'win32', spawn, env: {} });
  killTree(Object.assign(fakeChild(6), { exitCode: null, signalCode: 'SIGTERM' }), { platform: 'win32', spawn, env: {} });
  assert.strictEqual(calls.length, 3);

  // One in the session host's job: ending the host's process ends the job, without taskkill.
  const inJob = Object.assign(fakeChild(7), { exitCode: null, signalCode: null, spawnfile: HOST, spawnargs: [HOST, 'exec', '--', 'C:\\Git\\bin\\bash.exe'] });
  killTree(inJob, { platform: 'win32', spawn, env: {} });
  assert.deepStrictEqual([calls.length, inJob.signals.length], [3, 1]);

  // When taskkill cannot be started (sync throw or async error), fall back to child.kill().
  const syncChild = fakeChild(100);
  killTree(syncChild, { platform: 'win32', env: {}, spawn: () => { throw new Error('ENOENT'); } });
  assert.strictEqual(syncChild.signals.length, 1);

  const asyncChild = fakeChild(101);
  const proc = new EventEmitter();
  killTree(asyncChild, { platform: 'win32', env: {}, spawn: () => proc });
  assert.strictEqual(asyncChild.signals.length, 0);
  proc.emit('error', new Error('ENOENT'));
  assert.strictEqual(asyncChild.signals.length, 1);
});

test('killTree on posix signals the group, politely first when asked', { skip: posixOnly('process groups and signals; Windows ends a tree with taskkill, tested above with the platform given') }, async () => {
  const { spawn } = require('child_process');
  const start = () => spawn('sh', ['-c', 'trap "" TERM; sleep 30 & wait'], { detached: true, stdio: 'ignore' });
  const closed = (child) => new Promise((resolve) => child.on('close', (code, signal) => resolve(signal)));

  const a = start();
  await new Promise((r) => setTimeout(r, 100));
  assert.strictEqual(killTree(a), null);
  assert.strictEqual(await closed(a), 'SIGKILL');
  let gone = false; // the grandchild is reaped by init a moment later
  for (let i = 0; i < 100 && !gone; i++) {
    try { process.kill(-a.pid, 0); await new Promise((r) => setTimeout(r, 20)); } catch (e) { gone = true; }
  }
  assert.ok(gone, 'the group is gone, grandchild included');

  const b = start(); // ignores SIGTERM, so only the fallback ends it
  await new Promise((r) => setTimeout(r, 100));
  const began = Date.now();
  assert.ok(killTree(b, { grace: 300 }), 'returns the timer, for callers that clear it');
  assert.strictEqual(await closed(b), 'SIGKILL');
  assert.ok(Date.now() - began >= 250);
});

test('the Windows PATH is the server\'s, plus the installers\' folders that exist', async () => {
  const env = {
    Path: 'C:\\Windows;c:\\windows\\;C:\\Users\\x\\.local\\bin;bin;C:\\Git\\cmd',
    USERPROFILE: 'C:\\Users\\x', APPDATA: 'C:\\Users\\x\\AppData\\Roaming', LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local'
  };
  const there = new Set(['C:\\Users\\x\\.local\\bin', 'C:\\Users\\x\\AppData\\Roaming\\npm']);
  assert.strictEqual(await windowsPath(env, async (d) => there.has(d)),
    'C:\\Windows;C:\\Users\\x\\.local\\bin;C:\\Git\\cmd;C:\\Users\\x\\AppData\\Roaming\\npm');
  // pathResolver on win32 never starts a login shell (SHELL names nothing that exists).
  const resolve = pathResolver({ env: Object.assign({ SHELL: '/nonexistent' }, env), loginPath: true }, { platform: 'win32', isDir: async () => false });
  assert.strictEqual(await resolve(), 'C:\\Windows;C:\\Users\\x\\.local\\bin;C:\\Git\\cmd');
  // Quoted PATH entries, lowercase env keys, drive-relative dirs, and mixed slashes in deduplication.
  const mixed = {
    path: '"C:\\Program Files\\Git\\cmd";C:/Program Files/Git/cmd/;\\bin;/usr/bin;C:\\Windows',
    userprofile: 'C:\\Users\\x', appdata: 'C:\\Users\\x\\AppData\\Roaming', localappdata: 'C:\\Users\\x\\AppData\\Local'
  };
  assert.strictEqual(await windowsPath(mixed, async (d) => d === 'C:\\Users\\x\\AppData\\Roaming\\npm'),
    'C:\\Program Files\\Git\\cmd;C:\\Windows;C:\\Users\\x\\AppData\\Roaming\\npm');
});

test('the MCP hub starts a batch file through cmd.exe on win32, and a program as it is', () => {
  const { startPlan } = require('../modules/mcp-hub/client');
  const env = { PATH: 'C:\\node', PATHEXT: '.COM;.EXE;.BAT;.CMD', ComSpec: 'C:\\Windows\\System32\\cmd.exe' };
  const there = new Set(['c:\\node\\npx.cmd', 'c:\\node\\node.exe']);
  const isFile = (file) => there.has(String(file).toLowerCase());
  const npx = startPlan({ command: 'npx', args: ['-y', 'some-server'], env }, { platform: 'win32', isFile, host: null });
  assert.strictEqual(npx.file, 'C:\\Windows\\System32\\cmd.exe');
  assert.deepStrictEqual(npx.args.slice(0, 4), ['/d', '/v:off', '/s', '/c']);
  assert.match(npx.args[4], /npx\.cmd/i);
  assert.match(npx.args[4], /some-server/);
  assert.strictEqual(npx.options.windowsVerbatimArguments, true);
  const node = startPlan({ command: 'node', args: ['server.js'], env }, { platform: 'win32', isFile, host: null });
  assert.match(node.file, /node\.exe$/i);
  assert.deepStrictEqual(node.args, ['server.js']);
  // A name that is nowhere is left for the system to refuse, with its own words.
  assert.strictEqual(startPlan({ command: 'nothere', args: [], env }, { platform: 'win32', isFile, host: null }).file, 'nothere');
  assert.throws(() => startPlan({ command: 'npx', args: ['100%'], env }, { platform: 'win32', isFile, host: null }), { code: 'EARGUNSAFE' });
  assert.deepStrictEqual(startPlan({ command: 'npx', args: ['x'], env }, { platform: 'linux' }), { file: 'npx', args: ['x'], options: {} });
});
