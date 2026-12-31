'use strict';
// What lib/stats.js, lib/config.js and lib/worktreeinclude.js do where Linux's files and
// permissions are missing, with made-up inputs: none of this ran on Windows.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const P = require('path');
const { execFileSync } = require('child_process');
const { cpuSampler, localMem, localDisk, loadAndUptime, diskRoot } = require('../lib/stats');
const { loadConfig } = require('../lib/config');
const { copyIncluded } = require('../lib/worktreeinclude');
const { run, whichSync } = require('../lib/exec');
const { WIN, gitPath } = require('./helpers/platform');

const tmp = fs.mkdtempSync(P.join(os.tmpdir(), 'gd-platform-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const noProc = async () => ''; // what readText gives for a file that cannot be read
const cpu = (user, idle) => ({ times: { user, nice: 0, sys: 0, idle, irq: 0 } });

test('cpu falls back to os.cpus() deltas without /proc/stat', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const readings = [[cpu(100, 900), cpu(100, 900)], [cpu(400, 1100), cpu(200, 1300)], [cpu(400, 1100), cpu(200, 1300)]];
  const sample = cpuSampler({ read: noProc, cpus: () => readings.shift() });
  assert.strictEqual(await sample(), 0, 'nothing to compare with yet');
  t.mock.timers.tick(2000);
  assert.strictEqual(await sample(), 40, '400 busy of 1000 across both cores');
  t.mock.timers.tick(2000);
  assert.strictEqual(await sample(), 40, 'no time passed on the counters: the last value stays');
});

test('cpu still reads /proc/stat where it exists', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const lines = ['cpu  100 0 0 900 0 0 0 0 0 0\ncpu0 1 1 1 1\n', 'cpu  350 0 0 1100 50 0 0 0 0 0\n'];
  const sample = cpuSampler({ read: async () => lines.shift(), cpus: () => { throw new Error('not used'); } });
  await sample();
  t.mock.timers.tick(2000);
  assert.strictEqual(await sample(), 50);
});

test('memory, disk and uptime come from Node when /proc and cgroups are missing', async () => {
  const mem = await localMem({ read: noProc });
  assert.strictEqual(mem.total, os.totalmem());
  assert.ok(mem.used > 0 && mem.used < mem.total);

  const asked = [];
  const disk = await localDisk({ platform: 'win32', statfs: async (path) => { asked.push(path); return { blocks: 1000, bfree: 250, bsize: 4096 }; } });
  assert.deepStrictEqual(disk, { used: 750 * 4096, total: 1000 * 4096 });
  assert.strictEqual(asked.length, 1);
  assert.strictEqual(diskRoot('win32', 'D:\\Users\\x'), 'D:\\');
  assert.strictEqual(diskRoot('win32', '\\\\server\\share\\home'), '\\\\server\\share\\');
  assert.strictEqual(diskRoot('linux', '/home/x'), '/');
  assert.deepStrictEqual(await localDisk({ platform: 'win32', statfs: async () => { throw new Error('EINVAL'); } }), { used: 0, total: 0 });

  const win = await loadAndUptime({ platform: 'win32', read: noProc });
  assert.deepStrictEqual(Object.keys(win), ['uptime'], 'no load average on Windows');
  assert.ok(win.uptime > 0);
  const other = await loadAndUptime({ platform: 'darwin', read: noProc });
  assert.strictEqual(other.load.length, 3);
  assert.ok(other.uptime > 0);
  const linux = await loadAndUptime({ platform: 'linux', read: async (f) => (f === '/proc/loadavg' ? '0.50 0.25 0.10 1/100 999\n' : '1234.56 99.0\n') });
  assert.deepStrictEqual(linux, { load: [0.5, 0.25, 0.1], uptime: 1235 });
});

test('canLaunch: only root watching another user\'s tmux cannot; no getuid (Windows) can', (t) => {
  const env = (extra) => Object.assign({ GHOSTDEV_FILES_ROOT: tmp, GHOSTDEV_STATE_DIR: P.join(tmp, 'state') }, extra);
  const original = process.getuid;
  t.after(() => { process.getuid = original; });

  process.getuid = undefined; // as on win32
  assert.strictEqual(loadConfig(env({})).canLaunch, true);
  assert.strictEqual(loadConfig(env({ GHOSTDEV_TMUX_USER: 'ghost' })).canLaunch, true);

  process.getuid = () => 0;
  assert.strictEqual(loadConfig(env({ GHOSTDEV_TMUX_USER: 'ghost' })).canLaunch, false);
  assert.strictEqual(loadConfig(env({ GHOSTDEV_TMUX_USER: 'root' })).canLaunch, true);
  assert.strictEqual(loadConfig(env({})).canLaunch, true);

  process.getuid = () => 1000;
  assert.strictEqual(loadConfig(env({ GHOSTDEV_TMUX_USER: 'ghost' })).canLaunch, true);
  // The default state directory is the same on every platform.
  assert.strictEqual(loadConfig({ GHOSTDEV_FILES_ROOT: tmp }).stateDir, P.join(os.homedir(), '.ghostdev'));
});

function includeFixture(name) {
  const source = P.join(tmp, name, 'source'), target = P.join(tmp, name, 'target');
  fs.mkdirSync(P.join(source, 'local', 'cache'), { recursive: true });
  fs.mkdirSync(target, { recursive: true });
  execFileSync('git', ['init', '-q', source]);
  fs.writeFileSync(P.join(source, '.gitignore'), '.env*\nlocal/\n');
  fs.writeFileSync(P.join(source, '.worktreeinclude'), '.env*\nlocal/\n');
  fs.writeFileSync(P.join(source, '.env'), 'A=1\n');
  fs.writeFileSync(P.join(source, 'local', 'real.txt'), 'the real file\n');
  fs.symlinkSync('real.txt', P.join(source, 'local', 'to-file'));
  fs.symlinkSync('cache', P.join(source, 'local', 'to-dir'));
  fs.symlinkSync('nowhere', P.join(source, 'local', 'to-nothing'));
  const git = {
    text: async (cwd, args, options) => (await run('git', args, Object.assign({ cwd }, options))).stdout,
    raw: (cwd, args, options) => run('git', args, Object.assign({ cwd }, options))
  };
  return { source, target, git };
}

test('.worktreeinclude keeps symlinks as links where they can be made', async () => {
  const { source, target, git } = includeFixture('links');
  const totals = await copyIncluded(git, source, target);
  assert.deepStrictEqual(totals, { copied: 5, skipped: 0, unlinked: [] });
  assert.strictEqual(fs.readlinkSync(P.join(target, 'local', 'to-file')), 'real.txt');
  assert.strictEqual(fs.readlinkSync(P.join(target, 'local', 'to-dir')), 'cache');
});

test('.worktreeinclude copies a link\'s file when links are refused (EPERM), and names it', async () => {
  const { source, target, git } = includeFixture('eperm');
  const symlink = async () => { throw Object.assign(new Error('EPERM: operation not permitted, symlink'), { code: 'EPERM' }); };
  const totals = await copyIncluded(git, source, target, { symlink });
  assert.strictEqual(totals.copied, 3, '.env, real.txt and the copy that stands in for the link');
  assert.strictEqual(totals.skipped, 2);
  assert.deepStrictEqual(totals.unlinked.sort((a, b) => a.path.localeCompare(b.path)), [
    { path: 'local/to-dir', action: 'skipped' },
    { path: 'local/to-file', action: 'copied' },
    { path: 'local/to-nothing', action: 'skipped' }
  ]);
  assert.strictEqual(fs.lstatSync(P.join(target, 'local', 'to-file')).isFile(), true);
  assert.strictEqual(fs.readFileSync(P.join(target, 'local', 'to-file'), 'utf8'), 'the real file\n');
  assert.strictEqual(fs.existsSync(P.join(target, 'local', 'to-dir')), false);
  assert.strictEqual(fs.readFileSync(P.join(target, '.env'), 'utf8'), 'A=1\n');
});

test('.worktreeinclude: another symlink error is a skip, not a copy', async () => {
  const { source, target, git } = includeFixture('eio');
  const symlink = async () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); };
  const totals = await copyIncluded(git, source, target, { symlink });
  assert.deepStrictEqual([totals.copied, totals.skipped, totals.unlinked], [2, 3, []]);
  assert.strictEqual(fs.existsSync(P.join(target, 'local', 'to-file')), false);
});

test('.gitattributes pins the line endings of scripts', (t) => {
  const root = P.join(__dirname, '..', '..');
  if (!fs.existsSync(P.join(root, '.git'))) return t.skip('not a git checkout');
  const attr = (file) => execFileSync('git', ['check-attr', 'eol', '--', file], { cwd: root, encoding: 'utf8' }).trim().split(': ').pop();
  assert.strictEqual(attr('bin/ghostdev'), 'lf');
  assert.strictEqual(attr('bin/ghostdev-hook'), 'lf');
  assert.strictEqual(attr('server/lib/run-agent.sh'), 'lf');
  assert.strictEqual(attr('install/install.sh'), 'lf');
  assert.strictEqual(attr('bin/win/ghostdev'), 'lf');
  assert.strictEqual(attr('bin/win/ghostdev-hook'), 'lf');
  assert.strictEqual(attr('bin/win/ghostdev.cmd'), 'crlf');
  assert.strictEqual(attr('server/index.js'), 'unspecified');
});

// Found by an independent review (docs/review/phase1-windows-review.md, F1, F4, F5).
test('.worktreeinclude never copies the file of a link that points outside the checkout', async () => {
  const { source, target, git } = includeFixture('eperm-outside');
  const secret = P.join(tmp, 'eperm-outside', 'secret.txt');
  fs.writeFileSync(secret, 'not yours\n');
  fs.symlinkSync(secret, P.join(source, 'local', 'to-outside'));
  const symlink = async () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); };
  const totals = await copyIncluded(git, source, target, { symlink });
  assert.strictEqual(fs.existsSync(P.join(target, 'local', 'to-outside')), false);
  assert.deepStrictEqual(totals.unlinked.find((u) => u.path === 'local/to-outside'), { path: 'local/to-outside', action: 'skipped' });
  assert.strictEqual(fs.readFileSync(P.join(target, 'local', 'to-file'), 'utf8'), 'the real file\n');
});

test('cleanEnv drops secrets whatever their case on Windows, and only the exact names elsewhere', () => {
  const { cleanEnv, SECRET_ENV } = require('../lib/exec');
  const name = SECRET_ENV[0], mixed = name.charAt(0) + name.slice(1).toLowerCase();
  const env = { [mixed]: 'secret', KEEP: '1' };
  assert.deepStrictEqual(cleanEnv(env, { platform: 'win32' }), { KEEP: '1' });
  assert.deepStrictEqual(cleanEnv(env, { platform: 'linux' }), env);
  assert.deepStrictEqual(cleanEnv({ [name]: 'secret', KEEP: '1' }, { platform: 'linux' }), { KEEP: '1' });
});

test('output over the limit ends the command once', async () => {
  await assert.rejects(run('sh', ['-c', 'yes 0123456789 | head -c 4000000'], { maxBuffer: 1000 }), { code: 'ERR_OUTPUT_TOO_LARGE' });
});

test('.worktreeinclude omits existing target files from unlinked and records fallback copy errors', async () => {
  const eperm = async () => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); };

  // Target already has a tracked file at the symlink path: skipped, not reported as unlinked.
  const ex = includeFixture('eperm-exists');
  fs.mkdirSync(P.join(ex.target, 'local'), { recursive: true });
  fs.writeFileSync(P.join(ex.target, 'local', 'to-file'), 'tracked\n');
  const t1 = await copyIncluded(ex.git, ex.source, ex.target, { symlink: eperm });
  assert.strictEqual(fs.readFileSync(P.join(ex.target, 'local', 'to-file'), 'utf8'), 'tracked\n');
  assert.strictEqual(t1.unlinked.some((u) => u.path === 'local/to-file'), false);

  // Fallback copyFile fails with another error (e.g. ENOSPC): recorded as unlinked/skipped.
  const err = includeFixture('eperm-copyerr');
  const copyFile = async (from, to, flags) => {
    if (from.endsWith('to-file')) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
    return fs.promises.copyFile(from, to, flags);
  };
  const t2 = await copyIncluded(err.git, err.source, err.target, { symlink: eperm, copyFile });
  assert.deepStrictEqual(t2.unlinked.find((u) => u.path === 'local/to-file'), { path: 'local/to-file', action: 'skipped' });
});

test('.worktreeinclude passes dir/file symlink type based on the source target', async () => {
  const { source, target, git } = includeFixture('link-types');
  const calls = [];
  const symlink = async (linkTarget, dest, type) => {
    calls.push({ linkTarget, dest: gitPath(P.relative(target, dest)), type });
    return fs.promises.symlink(linkTarget, dest, type);
  };
  await copyIncluded(git, source, target, { symlink });
  calls.sort((a, b) => a.dest.localeCompare(b.dest));
  assert.deepStrictEqual(calls, [
    { linkTarget: 'cache', dest: 'local/to-dir', type: 'dir' },
    { linkTarget: 'real.txt', dest: 'local/to-file', type: 'file' },
    { linkTarget: 'nowhere', dest: 'local/to-nothing', type: 'file' }
  ]);
});

// The Windows side of starting an agent, with the platform given: none of this ran on Windows.
test('Windows sessions get the launchers of bin/win and the runtime to start them with', async () => {
  const { findAgentFiles, agentEnv } = require('../lib/agent-access');
  const repo = P.join(__dirname, '..', '..');
  const files = await findAgentFiles({}, { platform: 'win32' });
  assert.strictEqual(files.cli, P.join(repo, 'bin', 'win', 'ghostdev.cmd'));
  for (const name of ['ghostdev', 'ghostdev-hook', 'ghostdev-statusline']) {
    // A batch file for cmd.exe and PowerShell, a shell script for Git Bash, both for bin/<name>.
    assert.match(fs.readFileSync(P.join(repo, 'bin', 'win', `${name}.cmd`), 'utf8'), new RegExp(`"%GD_NODE%" "%~dp0\\.\\.\\\\${name}" %\\*`));
    assert.match(fs.readFileSync(P.join(repo, 'bin', 'win', name), 'utf8'), new RegExp(`^#!/bin/sh\\n[^]*exec "\\$\\{GHOSTDEV_NODE:-node\\}" "\\$\\(dirname "\\$0"\\)/\\.\\./${name}" "\\$@"\\n$`));
    assert.ok(fs.existsSync(P.join(repo, 'bin', name)));
  }
  assert.strictEqual((await findAgentFiles({}, { platform: 'linux' })).cli, P.join(repo, 'bin', 'ghostdev'));

  const base = { url: 'u', workspaceId: 'w', token: 'k', files: { cli: 'C:\\app\\bin\\win\\ghostdev.cmd', skillDir: null } };
  const env = agentEnv(Object.assign({ path: 'C:\\Windows', platform: 'win32', node: 'C:\\app\\node.exe' }, base));
  assert.strictEqual(env.GHOSTDEV_NODE, 'C:\\app\\node.exe');
  assert.ok(!('GHOSTDEV_NODE' in agentEnv(Object.assign({ path: '/usr/bin', platform: 'linux' }, base))));
});

test('the desktop application on Linux gives sessions its own Node to run the ghostdev command with', { skip: WIN && 'a POSIX launcher' }, async () => {
  const { findAgentFiles, agentEnv } = require('../lib/agent-access');
  const files = await findAgentFiles({ GHOSTDEV_DESKTOP_VERSION: '0.1.0' }, { platform: 'linux' });
  assert.strictEqual(files.cli, P.join(__dirname, '..', '..', 'bin', 'win', 'ghostdev'));
  const env = agentEnv({ url: 'u', workspaceId: 'w', token: 'k', path: '/usr/bin', platform: 'linux', files, node: process.execPath });
  assert.strictEqual(env.PATH, `${P.dirname(files.cli)}:/usr/bin`);
  // No node on this PATH: the launcher finds the one it was given.
  const empty = fs.mkdtempSync(P.join(os.tmpdir(), 'gd-nonode-'));
  try {
    for (const tool of ['sh', 'dirname']) fs.symlinkSync(whichSync(tool, process.env.PATH), P.join(empty, tool));
    const out = execFileSync('ghostdev', ['--help'], { encoding: 'utf8', env: { PATH: `${P.dirname(files.cli)}:${empty}`, GHOSTDEV_NODE: env.GHOSTDEV_NODE } });
    assert.match(out, /ghostdev/);
  } finally { fs.rmSync(empty, { recursive: true, force: true }); }
});

test('Windows: an agent the session host cannot start is refused with a reason', () => {
  const { assertWindowsLaunch } = require('../lib/launch');
  const agent = { name: 'Codex' };
  const refused = (argv, stdin, status, code) => assert.throws(() => assertWindowsLaunch(agent, argv, stdin), (e) => {
    assert.deepStrictEqual([e.status, e.extra.code, e.extra.params.agent], [status, code, 'Codex'], e.message);
    return true;
  });
  const cmd = 'C:\\Users\\x\\AppData\\Roaming\\npm\\codex.cmd';
  // An executable takes any argument: the host quotes it for the C runtime and nothing reads it again.
  assertWindowsLaunch(agent, ['C:\\bin\\claude.exe', '--', 'say "hi" & 100% | <now>!\nplease'], null);
  assertWindowsLaunch(agent, [], null); // a plain shell
  // A batch file: plain options and a prompt of plain words.
  assertWindowsLaunch(agent, [cmd, '--model', 'gpt-5', '--settings', 'C:\\Users\\x\\.ghostdev\\hooks\\gw-1.json', 'fix the tests & run them'], null);
  for (const prompt of ['say "hi"', '100% sure', 'now!', 'two\nlines', 'a&b', 'a|b', 'a>b', 'a<b', 'a^b', 'tab\there']) {
    refused([cmd, prompt], null, 400, 'agent.batchArgument');
  }
  refused(['C:\\tools\\agent.BAT ', 'a&b'], null, 400, 'agent.batchArgument');
  // The prompt on standard input: not on Windows yet, whatever the program is.
  refused(['C:\\bin\\agent.exe'], 'the prompt', 501, 'agent.stdinUnsupported');
  // A command line has room for 32,767 characters, quoting included.
  assertWindowsLaunch(agent, ['C:\\bin\\claude.exe', '--', 'x'.repeat(30000)], null);
  refused(['C:\\bin\\claude.exe', '--', 'x'.repeat(33000)], null, 400, 'agent.commandTooLong');
  refused(['C:\\bin\\claude.exe', '--', '"'.repeat(17000)], null, 400, 'agent.commandTooLong');
});

test('git worktree paths are compared in the form path.join gives on Windows', () => {
  const { nativePath } = require('../lib/git');
  assert.strictEqual(nativePath('C:/Users/x/.ghostdev/worktrees/demo/task', 'win32'), 'C:\\Users\\x\\.ghostdev\\worktrees\\demo\\task');
  assert.strictEqual(nativePath('/home/x/demo', 'linux'), '/home/x/demo');
});

test('a path relative to the files root has the form the path checks take, on Windows too', () => {
  const P = require('path');
  const { relIn, cleanRel } = require('../lib/paths');
  const rel = relIn('D:\\a\\home', 'D:\\a\\home\\.ghostdev\\worktrees\\demo', P.win32);
  assert.strictEqual(rel, '.ghostdev/worktrees/demo');
  assert.strictEqual(cleanRel(rel, { platform: 'win32' }), rel);
  assert.strictEqual(relIn('/home/u', '/home/u/a/b', P.posix), 'a/b');
});

test('a file a tool names is shown relative to its folder with "/", on Windows too', () => {
  const { relBelow } = require('../lib/paths');
  assert.strictEqual(relBelow('D:\\work\\demo', 'D:\\work\\demo\\src\\ok.js', P.win32), 'src/ok.js');
  for (const other of ['D:\\work\\demo', 'D:\\work\\other\\x', 'C:\\work\\demo\\x', 'src\\ok.js', '']) {
    assert.strictEqual(relBelow('D:\\work\\demo', other, P.win32), null, other);
  }
  assert.strictEqual(relBelow('/work/demo', '/work/demo/src/ok.js', P.posix), 'src/ok.js');
  assert.strictEqual(relBelow('/work/demo', '/work/demo/odd\\name', P.posix), 'odd\\name', 'a backslash is part of a name there');
});

test('repository paths: what only Windows reads as a way out is refused there', () => {
  const { cleanPath, linkText } = require('../modules/git/paths');
  const fail = (status) => Object.assign(new Error('refused'), { status });
  const win = (path) => cleanPath(fail, path, { platform: 'win32' });
  for (const path of ['\\etc', '..\\outside\\secret', 'sub\\..\\..\\x', 'C:\\Windows\\win.ini', 'C:a.txt', 'a.txt::$DATA', '.git\\config']) {
    assert.throws(() => win(path), { status: 403 }, path);
    if (path !== '.git\\config') assert.strictEqual(cleanPath(fail, path, { platform: 'linux' }), path, 'an ordinary name elsewhere');
  }
  assert.strictEqual(win('src/a b.txt'), 'src/a b.txt');
  // The target of a symbolic link as git stores it.
  assert.strictEqual(linkText('..\\lib\\x', 'win32'), '../lib/x');
  assert.strictEqual(linkText('odd\\name', 'linux'), 'odd\\name');
});

test('harness paths with a backslash or a drive name nothing on Windows', () => {
  const { classify } = require('../modules/harness/files');
  assert.ok(classify('.claude/settings.json', { platform: 'win32' }));
  assert.ok(classify('.claude/skills/a/x.md', { platform: 'win32' }));
  for (const path of ['.claude/skills/..\\..\\..\\x/SKILL.md', '.claude/agents/C:x.md', '.claude\\settings.json']) {
    assert.strictEqual(classify(path, { platform: 'win32' }), null, path);
  }
});

test('a new file is never created through a symbolic link that leads nowhere (Windows follows one)', async () => {
  const { createNew } = require('../lib/fsapi');
  const opened = [];
  const open = async (path, flags) => { opened.push([path, flags]); return { close: async () => {} }; };
  await assert.rejects(createNew('C:\\x\\link', { lstat: async () => ({ isSymbolicLink: () => true }), open }), { code: 'EEXIST' });
  assert.deepStrictEqual(opened, []);
  await createNew('C:\\x\\new', { lstat: async () => null, open });
  assert.deepStrictEqual(opened, [['C:\\x\\new', 'wx']]);
});

test('without O_NOFOLLOW (Windows) a symbolic link is still not opened', async () => {
  const { openNoFollow } = require('../lib/util');
  const opened = [];
  const io = (link) => ({ constants: { O_RDONLY: 0 }, lstat: async () => ({ isSymbolicLink: () => link }), open: async (file, flags) => { opened.push(flags); return file; } });
  await assert.rejects(openNoFollow('C:\\t\\link.jsonl', io(true)), { code: 'ELOOP' });
  assert.deepStrictEqual(opened, []);
  assert.strictEqual(await openNoFollow('C:\\t\\log.jsonl', io(false)), 'C:\\t\\log.jsonl');
  // With the flag, the system refuses in one step and nothing is looked at first.
  await openNoFollow('/t/log', { constants: { O_RDONLY: 0, O_NOFOLLOW: 0x20000 }, lstat: async () => { throw new Error('not needed'); }, open: async (file, flags) => { opened.push(flags); } });
  assert.deepStrictEqual(opened, [0, 0x20000]);
});

test('Windows: the status line of the user runs in Git Bash, as Claude Code runs it', () => {
  const { userSpawn, gitBash } = require('../../bin/ghostdev-statusline');
  const at = (...files) => (file) => files.includes(file);
  const git = 'C:\\Program Files\\Git';
  const bash = `${git}\\bin\\bash.exe`;
  // Next to the git on PATH, whichever of its folders is there.
  for (const dir of ['cmd', 'bin', 'mingw64\\bin']) {
    assert.strictEqual(gitBash({ Path: `C:\\Windows;${git}\\${dir}` }, at(`${git}\\${dir}\\git.exe`, bash)), bash, dir);
  }
  assert.strictEqual(gitBash({ PATH: '', ProgramFiles: 'C:\\Program Files' }, at(bash)), bash, 'where Git for Windows installs');
  const own = 'D:\\tools\\bash.exe';
  assert.strictEqual(gitBash({ CLAUDE_CODE_GIT_BASH_PATH: own, ProgramFiles: 'C:\\Program Files' }, at(own, bash)), own, 'the one Claude Code is told to use');
  // Never the bash of WSL, which is another system.
  assert.strictEqual(gitBash({ PATH: 'C:\\Windows\\System32' }, at('C:\\Windows\\System32\\bash.exe')), null);

  const command = 'read -r line; echo "$line"';
  const win = (exists) => userSpawn(command, { platform: 'win32', env: { ProgramFiles: 'C:\\Program Files', ComSpec: 'C:\\cmd.exe' }, exists });
  assert.deepStrictEqual(win(at(bash)), { file: bash, args: ['-c', command], options: { windowsHide: true } });
  assert.deepStrictEqual([win(at()).file, win(at()).args.slice(0, 3)], ['C:\\cmd.exe', ['/d', '/s', '/c']], 'cmd.exe when there is no Git Bash');
  assert.strictEqual(userSpawn(command, { platform: 'linux' }).file, '/bin/sh');
});
