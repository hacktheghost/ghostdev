'use strict';
// lib/software from Linux, for Windows too: what is asked for, where it comes from and the exact
// command lines. No program is started and nothing is downloaded: the runner and the network are
// made up. What Windows does with these lines is looked at in CI (desktop/shell/smoke).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const P = require('path');
const crypto = require('crypto');
const { createWays } = require('../lib/software/ways');
const { createSources, gitVersion } = require('../lib/software/sources');
const { createVersions } = require('../lib/software/versions');
const { createUpdates } = require('../lib/software/updates');
const { scriptOf } = require('../lib/software');
const { loopback } = require('../lib/software/download');
const { ownDirs, ownTool, toolDirs, launcherText, managedOf } = require('../lib/agent-setup/own-tools');
const { CATALOG } = require('../lib/agent-setup/catalog');
const { BUILTINS } = require('../lib/agents');

const tmp = (t) => { const dir = fs.mkdtempSync(P.join(os.tmpdir(), 'gdsw-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
const put = (file, text) => { fs.mkdirSync(P.dirname(file), { recursive: true }); fs.writeFileSync(file, text, { mode: 0o755 }); };

// Ways on a made-up Windows: `ran` has every command line, `probed` what was started to see if it works.
function windows(t, { node = '24.1.0', installed = () => {}, body = '' } = {}) {
  const state = tmp(t), ran = [], probed = [];
  const dirs = ownDirs(state);
  const env = { SystemRoot: 'C:\\Windows', USERPROFILE: 'C:\\Users\\x', PATH: 'C:\\bin' };
  const job = { signal: new AbortController().signal, steps: [], facts: [], step: (s) => job.steps.push(s), progress() {}, fact: (f) => job.facts.push(f), out() {} };
  const ways = createWays({
    cfg: { env, stateDir: state }, dirs, versions: createVersions({ dirs }), platform: 'win32', npmBase: 'https://registry.npmjs.org', resolvePath: async () => env.PATH,
    facts: { system: async () => ({ node: { version: node }, npm: { version: '12.1.0' }, tools: { node: 'C:\\node\\node.exe', npm: 'C:\\node\\npm.cmd' } }) },
    runtime: { installed: async () => ({ version: '24.24.0' }) },
    downloads: { file: async (url, part) => { fs.mkdirSync(P.dirname(part), { recursive: true }); fs.writeFileSync(part, body); return { url }; }, digest: async (file, a = 'sha256') => crypto.createHash(a).update(fs.readFileSync(file)).digest('hex'),
      unpack: async (file, into) => { put(P.join(into, 'pwsh.exe'), 'MZ'); } },
    runCmd: async (file, args) => { probed.push([file, ...args]); return { code: 0, stdout: /git/.test(file) ? 'git version 2.56.1.windows.2\n' : 'PowerShell 7.7.1\n', stderr: '' }; },
    runner: async (_, file, args, options) => { ran.push({ file, args, show: options.show, cwd: options.cwd, script: file.endsWith('powershell.exe') && args.includes('-File') ? fs.readFileSync(args[args.indexOf('-File') + 1]) : null }); installed(args); }
  });
  return { ways, job, ran, probed, dirs, state, into: (id) => { const dir = P.join(dirs.managed, id, 'v1'); fs.mkdirSync(dir, { recursive: true }); return dir; } };
}

test('Windows: an npm package goes to a prefix of its own, through npm.cmd or the npm of the private Node', async (t) => {
  const def = BUILTINS.find((d) => d.id === 'claude'), entry = CATALOG.claude;
  for (const [node, first] of [['24.1.0', 'C:\\node\\npm.cmd'], ['16.0.0', null]]) {
    const w = windows(t, { node, installed: (args) => { const pkg = P.join(args[args.indexOf('--prefix') + 1], 'node_modules', '@anthropic-ai', 'claude-code'); put(P.join(pkg, 'package.json'), '{"bin":{"claude":"bin/claude.exe"}}'); put(P.join(pkg, 'bin', 'claude.exe'), 'MZ'); } });
    const into = w.into('claude');
    const made = await w.ways.npm(w.job, { id: 'claude', def, entry, release: { version: '2.1.358', engines: '>=18' }, into });
    const [{ file, args }] = w.ran;
    assert.strictEqual(file, first || w.dirs.nodeExe);
    if (!first) assert.match(args.shift(), /node_modules.npm.bin.npm-cli\.js$/);
    assert.deepStrictEqual(args.slice(0, 4), ['install', '-g', '--prefix', into]);
    assert.strictEqual(args.at(-1), '@anthropic-ai/claude-code@2.1.358');
    assert.strictEqual(args.includes('--allow-scripts=@anthropic-ai/claude-code'), !!first, 'npm 12 has to be told');
    assert.deepStrictEqual([made.script, made.node, made.env.DISABLE_AUTOUPDATER], [false, null, '1']);
    assert.match(made.target, /claude\.exe$/);
    assert.match(w.probed[0][0], /claude\.exe$/, 'the program itself, not a .cmd');
    assert.deepStrictEqual(w.job.steps, ['download', 'check']);
  }
});

test("Windows: a vendor's installer is a file, run by Windows PowerShell without a profile", async (t) => {
  const w = windows(t, { body: 'Write-Host "Añadido"' });
  const sum = await w.ways.script(w.job, { id: 'kiro', entry: CATALOG.kiro, script: { url: 'https://cli.kiro.dev/install.ps1' } });
  assert.strictEqual(sum, sha('Write-Host "Añadido"'), 'the checksum of what was downloaded, not of what a mark was added to');
  const [{ file, args, script }] = w.ran;
  assert.strictEqual(file, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.deepStrictEqual(args.slice(0, 6), ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File']);
  assert.deepStrictEqual([...script.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  assert.ok(!fs.existsSync(args[6]), 'taken away afterwards');
  assert.deepStrictEqual(w.job.facts.map((f) => [f.kind, f.url, f.sha256]), [['script', 'https://cli.kiro.dev/install.ps1', sum]]);
  await assert.rejects(windowsScript(t, '<!DOCTYPE html><html>not here</html>'), (e) => e.setup.code === 'forbidden');
});
const windowsScript = (t, body) => { const w = windows(t, { body }); return w.ways.script(w.job, { id: 'kiro', entry: CATALOG.kiro, script: { url: 'https://cli.kiro.dev/install.ps1' } }); };

test("Windows: a copy of the user's is updated by one line, whose status counts", async (t) => {
  const w = windows(t);
  await w.ways.own(w.job, { command: 'winget upgrade --id Microsoft.PowerShell --exact' });
  const [{ args, show }] = w.ran;
  assert.strictEqual(show, 'winget upgrade --id Microsoft.PowerShell --exact', 'the line is shown as it is, not encoded');
  const line = Buffer.from(args.at(-1), 'base64').toString('utf16le');
  assert.match(line, /; winget upgrade --id Microsoft\.PowerShell --exact; if \(-not \$\?\) \{ exit .* exit \$LASTEXITCODE$/);
});

test('Windows: PowerShell 7 is unpacked and Git unpacks itself, both only when the checksum is right', async (t) => {
  const body = 'archive';
  const pwsh = windows(t, { body });
  const release = { version: '7.7.1', url: 'https://github.com/PowerShell/PowerShell/releases/download/v7.7.1/PowerShell-7.7.1-win-x64.zip', file: 'PowerShell-7.7.1-win-x64.zip', sum: sha(body), algorithm: 'sha256' };
  const made = await pwsh.ways.archive(pwsh.job, { id: 'pwsh', release, into: pwsh.into('pwsh'), main: ['pwsh.exe'] });
  assert.deepStrictEqual([made.version, made.target, made.script, pwsh.ran.length], ['7.7.1', 'pwsh.exe', false, 0]);
  await assert.rejects(pwsh.ways.archive(pwsh.job, { id: 'pwsh', release: { ...release, sum: sha('other') }, into: pwsh.into('pwsh'), main: ['pwsh.exe'] }), (e) => e.setup.code === 'checksum');
  assert.deepStrictEqual(fs.readdirSync(pwsh.dirs.work), [], 'a wrong download is not kept');

  const git = windows(t, { body, installed: (args) => { const o = args.find((a) => a.startsWith('-o')); if (!o) return; put(P.join(o.slice(2), 'cmd', 'git.exe'), 'MZ'); put(P.join(o.slice(2), 'bin', 'bash.exe'), 'MZ'); put(P.join(o.slice(2), 'post-install.bat'), ''); } });
  const into = git.into('git');
  const g = await git.ways.archive(git.job, { id: 'git', into, main: ['git.exe'], versionOf: gitVersion,
    release: { version: '2.56.1.2', url: 'https://github.com/x/PortableGit-2.56.1.2-64-bit.7z.exe', file: 'PortableGit-2.56.1.2-64-bit.7z.exe', sum: sha(body), algorithm: 'sha256' } });
  assert.deepStrictEqual([g.version, g.target], ['2.56.1.2', P.join('cmd', 'git.exe')]);
  assert.deepStrictEqual(git.ran.map((r) => r.args), [['-y', `-o${into}`], ['/d', '/c', 'post-install.bat']]);
  assert.strictEqual(git.ran[1].cwd, into);
});

test('the newest version comes from the vendor, and a build without a checksum is no build', async () => {
  const digest = 'sha256:' + 'a'.repeat(64);
  const assets = (names) => names.map((name) => ({ name, digest, size: 5, browser_download_url: `https://github.com/dl/${name}` }));
  const answers = {
    'https://api.github.com/repos/PowerShell/PowerShell/releases/latest': { tag_name: 'v7.7.1', html_url: 'https://github.com/notes', assets: assets(['PowerShell-7.7.1-win-x86.zip', 'PowerShell-7.7.1-win-x64.zip', 'PowerShell-7.7.1-win-arm64.zip', 'PowerShell-7.7.1-win-x64.msixbundle']) },
    'https://api.github.com/repos/git-for-windows/git/releases/latest': { tag_name: 'v2.56.1.windows.2', html_url: 'https://github.com/gn', assets: assets(['Git-2.56.1.2-64-bit.exe', 'PortableGit-2.56.1.2-64-bit.7z.exe', 'PortableGit-2.56.1.2-arm64.7z.exe']) }
  };
  const of = (arch, json = async (url) => answers[url]) => createSources({ downloads: { json }, npmLatest: async () => ({}), runtime: null, machine: { platform: 'win32', arch, musl: false } });
  assert.strictEqual((await of('x64').latest('pwsh')).url, 'https://github.com/dl/PowerShell-7.7.1-win-x64.zip');
  assert.strictEqual((await of('arm64').latest('pwsh')).file, 'PowerShell-7.7.1-win-arm64.zip');
  const git = await of('x64').latest('git');
  assert.deepStrictEqual([git.version, git.file, git.sum, git.notes], ['2.56.1.2', 'PortableGit-2.56.1.2-64-bit.7z.exe', 'a'.repeat(64), 'https://github.com/gn']);
  const bare = structuredClone(answers);
  for (const r of Object.values(bare)) for (const a of r.assets) delete a.digest;
  const none = of('x64', async (url) => bare[url]);
  assert.strictEqual(await none.latest('pwsh'), null);
  assert.strictEqual(none.error('pwsh').setup.code, 'noBuild');
  let clock = 1e6, times = 0;
  const twice = createSources({ downloads: { json: async (url) => { times++; return answers[url]; } }, npmLatest: async () => ({}), runtime: null, now: () => clock, machine: { platform: 'win32', arch: 'x64', musl: false } });
  await twice.latest('pwsh'); clock += 10000;
  await twice.latest('pwsh', { fresh: true });
  assert.strictEqual(times, 1, 'opening a dialog soon after does not ask again');
  await twice.latest('pwsh', { fresh: true, asked: true });
  assert.strictEqual(times, 2, '"Check now" does');
  const asked = [];
  const agy = of('x64', async (url) => { asked.push(url); return { version: '1.6.7', url: 'http://plain.example/x.exe', sha512: 'b'.repeat(128) }; });
  assert.strictEqual(await agy.latest('antigravity'), null, 'never over plain http');
  assert.match(asked[0], /\/windows_amd64\.json$/);
  assert.deepStrictEqual(['git version 2.56.1.windows.2', 'git version 2.47.1.windows.1', 'git version 2.39.5', 'x'].map(gitVersion), ['2.56.1.2', '2.47.1', '2.39.5', null]);
});

test('every agent has a way on both systems, and an address for its installer', () => {
  for (const def of BUILTINS.filter((d) => d.setup)) {
    const entry = CATALOG[def.id];
    assert.ok(entry.managed || entry.vendor, def.id);
    assert.match(entry.notes, /^https:\/\//, def.id);
    for (const system of ['posix', 'win32']) {
      const line = (entry.vendor && entry.vendor.command && entry.vendor.command[system]) || (typeof def.setup.install === 'string' ? def.setup.install : def.setup.install[system]);
      const script = scriptOf(line);
      assert.ok(entry.managed || script, `${def.id} on ${system}`);
      if (script) assert.ok(/^https:\/\/[a-z.0-9-]+\/[\w./-]+$/.test(script.url), script.url);
    }
  }
  assert.deepStrictEqual(scriptOf('powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"').url, 'https://chatgpt.com/codex/install.ps1');
  assert.deepStrictEqual(['npm install -g x', 'winget install GitHub.Copilot', null].map(scriptOf), [null, null, null]);
});

test("versions: the change is one file, and the tools of Windows are found through it", async (t) => {
  const state = tmp(t), dirs = ownDirs(state), versions = createVersions({ dirs });
  assert.strictEqual(managedOf(state, 'pwsh'), null);
  const made = [];
  for (const version of ['7.6.0', '7.7.0', '7.7.1']) {
    const { dir, path } = await versions.fresh('pwsh');
    put(P.join(path, 'pwsh.exe'), version);
    await versions.use('pwsh', { dir, version, target: 'pwsh.exe', script: false });
    made.push(dir);
  }
  const cfg = { stateDir: state };
  assert.strictEqual(ownTool(cfg, 'pwsh', 'win32'), P.join(dirs.managed, 'pwsh', made[2], 'pwsh.exe'));
  assert.deepStrictEqual(toolDirs(cfg, 'win32'), [P.join(dirs.managed, 'pwsh', made[2])]);
  assert.deepStrictEqual(toolDirs(cfg, 'linux'), []);
  fs.mkdirSync(P.join(dirs.managed, 'pwsh', 'half-done'));
  await versions.clean('pwsh', { busy: true });
  assert.deepStrictEqual(fs.readdirSync(P.join(dirs.managed, 'pwsh')).filter((n) => n !== 'versions.json').sort(), [...made].sort(), 'an older one somebody may still run stays');
  await versions.clean('pwsh');
  assert.deepStrictEqual(fs.readdirSync(P.join(dirs.managed, 'pwsh')).filter((n) => n !== 'versions.json').sort(), made.slice(1).sort());
  assert.strictEqual((await versions.swap('pwsh')).version, '7.7.0');
  assert.strictEqual((await versions.previous('pwsh')).version, '7.7.1');
  await versions.remove('pwsh');
  assert.ok(!fs.existsSync(P.join(dirs.managed, 'pwsh')));
});

test('launchers set what stops a CLI from updating itself, unless the user has set it', () => {
  const sh = launcherText({ target: '/x/claude', script: false, env: { DISABLE_UPDATES: '1' }, platform: 'linux' });
  assert.match(sh, /^: "\$\{DISABLE_UPDATES=1\}"; export DISABLE_UPDATES$/m);
  assert.match(launcherText({ target: 'C:\\x\\claude.exe', script: false, env: { DISABLE_UPDATES: '1' }, platform: 'win32' }), /if not defined DISABLE_UPDATES set "DISABLE_UPDATES=1"\r\n"C:\\x\\claude\.exe" %\*/);
});

test('updates: never under pressure, on a metered line, paused or turned off; offline comes back later', async () => {
  const HOUR = 3600 * 1000;
  const make = ({ level = 'normal', metered = '', release = { version: '2.0.0' }, state = {}, enabled = true, platform = 'linux', installed = '1.0.0', self = false } = {}) => {
    const all = Object.assign({ paused: false, items: {}, seen: {}, failed: {}, nextAt: 0, lastAt: 0 }, state), done = [];
    const u = createUpdates({ enabled, env: { PATH: '/bin:/usr/bin', SystemRoot: 'C:\\W' }, platform, resolvePath: async () => '/bin:/usr/bin', runCmd: async () => ({ stdout: metered }), guard: { level: () => level },
      saved: () => all, save: (p) => Object.assign(all, p), remember: (e) => done.push(['history', e.by, e.to]), sources: { latest: async () => release }, itemIds: async () => ['x'], itemOf: (id) => ({ id, name: id, kind: 'agent', entry: {} }),
      lookAt: async () => ({ available: true, version: installed }), keeps: (item) => (all.items[item.id] || {}).keep !== false, updatesItself: () => self, enqueue: async (item, action, method, how) => { done.push([item.id, action, how.by]); }, compare: (a, b) => (a > b ? 1 : a < b ? -1 : 0), changed() {}, options: { now: () => 1e12, random: () => 0.5 } });
    return { all, done, async check(how) { await u.check(how); u.stop(); return done; } };
  };
  const put_ = ['x', 'update', 'schedule'];
  const plain = make();
  assert.deepStrictEqual(await plain.check(), [put_]);
  assert.strictEqual(plain.all.nextAt, 1e12 + 24 * HOUR);
  for (const held of [{ level: 'warning' }, { platform: 'win32', metered: 'Variable\r\n' }, { state: { paused: true } }, { enabled: false }]) assert.deepStrictEqual(await make(held).check(), [], JSON.stringify(held));
  assert.deepStrictEqual(await make({ level: 'warning' }).check({ asked: true }), [put_], 'the user asked: the job itself waits for room');
  for (const left of [{ state: { items: { x: { skip: '2.0.0' } } } }, { state: { items: { x: { keep: false } } } }, { state: { failed: { x: { version: '2.0.0', count: 3 } } } }, { self: true }, { installed: '2.0.0' }]) assert.deepStrictEqual(await make(left).check(), [], JSON.stringify(left));
  assert.deepStrictEqual(await make({ state: { items: { x: { skip: '1.9.0' } }, failed: { x: { version: '1.9.0', count: 3 } } } }).check(), [put_], 'only that version');
  const offline = make({ release: null });
  assert.deepStrictEqual(await offline.check(), []);
  assert.strictEqual(offline.all.nextAt, 1e12 + HOUR);
  assert.deepStrictEqual(await make({ installed: '2.0.0', state: { seen: { x: '1.5.0' } } }).check(), [['history', 'outside', '2.0.0']]);
});

test('the stand-in for the sources is an address of this machine or nothing', () => {
  assert.strictEqual(loopback('http://127.0.0.1:99/x'), 'http://127.0.0.1:99');
  for (const bad of ['https://127.0.0.1', 'http://evil.example', 'http://127.0.0.1.evil.example', '', null]) assert.strictEqual(loopback(bad), null);
});
