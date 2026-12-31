'use strict';
// Installing agent CLIs, the parts that decide: Node ranges, the plan per agent and platform, the
// reading of failures, launchers. The machine is written down here; nothing is asked or run.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const P = require('path');
const { satisfies } = require('../lib/agent-setup/engines');
const { planSetup } = require('../lib/agent-setup/plan');
const { classify, startProblem, redact } = require('../lib/agent-setup/classify');
const { ownDirs, launcherText } = require('../lib/agent-setup/own-tools');
const { buildName, pickLine, distBase } = require('../lib/agent-setup/runtime');
const { originOf } = require('../lib/agent-setup/facts');
const { typedLine } = require('../lib/agent-setup');
const { CATALOG } = require('../lib/agent-setup/catalog');
const { pathResolver } = require('../lib/exec');
const { BUILTINS } = require('../lib/agents');

const def = (id) => BUILTINS.find((d) => d.id === id);
const AGENTS = BUILTINS.filter((d) => d.setup).map((d) => d.id);

// Machines. `more` is laid over the facts.
const tools = (...names) => Object.fromEntries(names.map((n) => [n, '/usr/bin/' + n]));
function debian(more = {}) {
  const dirs = ownDirs('/home/ada/.ghostdev', 'linux');
  return Object.assign({
    platform: 'linux', arch: 'x64', musl: false, home: '/home/ada', env: {}, dirs, tools: tools('npm', 'node', 'curl', 'wget', 'bash', 'tar', 'unzip'),
    node: { version: '20.19.2' }, npm: { version: '9.2.0', prefix: '/usr/local', writable: false }, engines: null, runtime: null, privateNode: { major: 24, mb: 60 },
    net: { registry: true, vendor: true }, proxy: null, freeMb: 50000, policy: null, path: ['/home/ada/.local/bin', '/usr/local/bin', '/usr/bin'], copies: [], problem: null, sessions: []
  }, more);
}
const mac = (more = {}) => debian(Object.assign({
  platform: 'darwin', arch: 'arm64', home: '/Users/ada', dirs: ownDirs('/Users/ada/.ghostdev', 'darwin'), tools: tools('npm', 'node', 'curl', 'bash', 'tar', 'unzip', 'brew'),
  node: { version: '26.1.0' }, npm: { version: '11.4.0', prefix: '/opt/homebrew', writable: true }, path: ['/opt/homebrew/bin', '/usr/bin']
}, more));
const windows = (more = {}) => debian(Object.assign({
  platform: 'win32', home: 'C:\\Users\\Ada', dirs: ownDirs('C:\\Users\\Ada\\.ghostdev', 'win32'), tools: { npm: 'C:\\n\\npm.cmd', node: 'C:\\n\\node.exe', powershell: 'C:\\ps.exe', winget: 'C:\\w.exe' },
  env: { LOCALAPPDATA: 'C:\\Users\\Ada\\AppData\\Local', ProgramFiles: 'C:\\Program Files' }, node: { version: '22.24.0' },
  npm: { version: '10.9.0', prefix: 'C:\\Users\\Ada\\AppData\\Roaming\\npm', writable: true }, path: ['C:\\Users\\Ada\\AppData\\Roaming\\npm'], policy: 'RemoteSigned'
}, more));
const codes = (plan, level) => plan.findings.filter((f) => !level || f.level === level).map((f) => f.code);

test('Node ranges as packages write them', () => {
  for (const [version, range, want] of [
    ['20.19.2', '>=22.0.0', false], ['v22.0.0', '>=22.0.0', true], ['22.18.9', '>=22.19.0', false], ['22.19.0', '>=22.19.0', true], ['20.1.0', '>=20', true],
    ['20.19.0', '^20.19.0 || >=22.12.0', true], ['21.0.0', '^20.19.0 || >=22.12.0', false], ['22.12.1', '^20.19.0 || >=22.12.0', true],
    ['18.0.0', '>= 18 < 23', true], ['23.0.0', '>=18 <23', false], ['22.5.0', '22.x', true], ['22.5.0', '*', true], ['22.5.0', '', true], ['20.3.1', '~20.3', true],
    ['20.4.0', '~20.3', false], ['19.0.0', '18 - 20', true], ['21.0.0', '18 - 20', false], ['20.9.9', '<=20', true], ['21.0.0', '>20', true], ['20.9.0', '>20', false],
    ['20.0.0', 'lts/iron', null], ['unknown', '>=20', null]
  ]) assert.strictEqual(satisfies(version, range), want, `${version} in ${range}`);
});

test('every built-in agent has a catalogue entry, and a plan on every platform or a reason', () => {
  assert.deepStrictEqual(Object.keys(CATALOG).sort(), AGENTS.slice().sort());
  for (const id of AGENTS) {
    if (def(id).setup.latest) assert.strictEqual(CATALOG[id].npm, def(id).setup.latest.npm, id);
    assert.match(CATALOG[id].docs, /^https:\/\//);
    for (const facts of [debian(), mac(), windows()]) {
      const plan = planSetup(def(id), 'install', facts);
      if (id === 'opencode' && facts.platform === 'win32') { assert.strictEqual(plan, null, 'opencode documents no Windows command'); continue; }
      assert.ok(plan && !plan.blocked, `${id} ${facts.platform}: ${JSON.stringify(plan && plan.findings)}`);
      assert.match(plan.command, /^[\x20-\x7e]+$/);
      assert.doesNotMatch(plan.command, /\b(sudo|doas|runas)\b|http:\/\//);
    }
  }
});

test('the reported machine: Debian, Node 20.19.2, npm 9.2.0, /usr/local not writable', () => {
  const at = (id, more) => planSetup(def(id), 'install', debian(more));
  // Its network does not reach the host of Qwen's own installer.
  const qwen = at('qwen', { engines: '>=22.0.0', net: { registry: true, vendor: false } });
  assert.strictEqual(qwen.method, 'npm-private');
  assert.strictEqual(qwen.command, 'PATH=/home/ada/.ghostdev/tools/node/bin:"$PATH" npm install -g --prefix /home/ada/.ghostdev/tools/node-cli @qwen-code/qwen-code@latest');
  assert.deepStrictEqual(qwen.needsRuntime, { major: 24, mb: 60 });
  assert.strictEqual(qwen.blocked, false);
  assert.deepStrictEqual(qwen.findings.filter((f) => f.solved).map((f) => [f.code, f.params]), [
    ['hostUnreachable', { host: 'qwen-code-assets.oss-cn-hangzhou.aliyuncs.com' }],
    ['nodeTooOld', { have: '20.19.2', need: '>=22.0.0' }], ['prefixNotWritable', { dir: '/usr/local' }]
  ]);
  // Where it is reached, the vendor's installer brings its own Node.
  assert.strictEqual(at('qwen').method, 'vendor');
  // Node 20 is enough for Gemini CLI: only the folder is in the way.
  const gemini = at('gemini', { engines: '>=20' });
  assert.deepStrictEqual([gemini.method, gemini.command], ['npm-user', 'npm install -g --prefix /home/ada/.ghostdev/tools/npm @google/gemini-cli@latest']);
  // Pi's installer needs Node 22.19 itself.
  const pi = at('pi', { engines: '>=22.19.0' });
  assert.strictEqual(pi.method, 'npm-private');
  assert.match(pi.command, /--ignore-scripts @earendil-works\/pi-coding-agent@latest$/);
  for (const id of ['claude', 'codex', 'opencode', 'copilot', 'kiro', 'antigravity']) assert.deepStrictEqual([at(id).method, at(id).blocked], ['vendor', false], id);
});

test('the runtime already there is used, unless it is too old as well', () => {
  const facts = (version) => debian({ engines: '>=22.0.0', net: { registry: true, vendor: false }, runtime: { version } });
  assert.strictEqual(planSetup(def('qwen'), 'install', facts('24.24.0')).needsRuntime, null);
  assert.deepStrictEqual(planSetup(def('qwen'), 'install', facts('20.0.0')).needsRuntime, { major: 24, mb: 60 });
});

test('no Node at all, no build for this machine, no registry', () => {
  const bare = debian({ node: null, npm: null, tools: tools('curl', 'bash', 'tar') });
  const gemini = planSetup(def('gemini'), 'install', bare);
  assert.deepStrictEqual([gemini.method, codes(gemini)[0]], ['npm-private', 'nodeMissing']);
  const stuck = planSetup(def('gemini'), 'install', Object.assign(bare, { arch: 'riscv64', privateNode: null }));
  assert.strictEqual(stuck.blocked, true);
  assert.ok(codes(stuck, 'block').includes('nodeMissing'));
  const offline = planSetup(def('gemini'), 'install', mac({ net: { registry: false, vendor: null } }));
  assert.deepStrictEqual([offline.blocked, codes(offline, 'block')], [true, ['registryUnreachable']]);
});

test('missing tools: wget stands in for curl, npm for an installer that cannot run', () => {
  assert.strictEqual(planSetup(def('claude'), 'install', debian({ tools: tools('wget', 'bash') })).command, 'wget -qO- https://claude.ai/install.sh | bash');
  const noCurl = planSetup(def('claude'), 'install', debian({ tools: tools('npm', 'node', 'bash') }));
  assert.strictEqual(noCurl.method, 'npm-user');
  const kiro = planSetup(def('kiro'), 'install', debian({ tools: tools('curl', 'bash') }));
  assert.deepStrictEqual([kiro.blocked, kiro.findings[0]], [true, { code: 'toolMissing', level: 'block', params: { tool: 'unzip' }, solved: false }]);
  assert.deepStrictEqual(codes(planSetup(def('antigravity'), 'install', debian({ musl: true })), 'block'), ['muslUnsupported']);
});

test('Windows: PowerShell lines, npm.cmd, winget, the policy and the shims', () => {
  const qwen = planSetup(def('qwen'), 'install', windows({ net: { registry: true, vendor: false }, policy: 'Restricted' }));
  assert.strictEqual(qwen.command, "npm.cmd install -g '@qwen-code/qwen-code@latest'");
  assert.ok(['execPolicy', 'cmdShim'].every((c) => codes(qwen).includes(c)));
  const own = planSetup(def('qwen'), 'install', windows({ net: { registry: true, vendor: false }, engines: '>=22.0.0', node: { version: '20.0.0' }, dirs: ownDirs('C:\\Users\\Ada B\\.ghostdev', 'win32') }));
  assert.strictEqual(own.command, "$env:PATH = 'C:\\Users\\Ada B\\.ghostdev\\tools\\node;' + $env:PATH; npm.cmd install -g --prefix 'C:\\Users\\Ada B\\.ghostdev\\tools\\node-cli' '@qwen-code/qwen-code@latest'");
  assert.strictEqual(planSetup(def('copilot'), 'install', windows()).method, 'winget');
  assert.strictEqual(planSetup(def('copilot'), 'install', windows({ tools: { npm: 'x', node: 'x', powershell: 'x' } })).method, 'npm');
  assert.ok(codes(planSetup(def('kiro'), 'install', windows())).includes('needsAdmin'));
});

test('npm 12 is told to run the step it would skip', () => {
  const facts = mac({ npm: { version: '12.1.0', prefix: '/opt/homebrew', writable: true } });
  assert.match(planSetup(def('claude'), 'install', facts, { method: 'npm' }).command, / --allow-scripts=@anthropic-ai\/claude-code @anthropic/);
  assert.doesNotMatch(planSetup(def('gemini'), 'install', facts).command, /allow-scripts/);
});

test('an update goes the way the copy came', () => {
  const update = (id, copy, more = {}) => planSetup(def(id), 'update', debian(Object.assign({ copies: [Object.assign({ path: '/x/' + id, prefix: null, manager: null, writable: null }, copy)] }, more)));
  assert.strictEqual(update('claude', { kind: 'unknown' }).command, 'claude update');
  assert.strictEqual(update('claude', { kind: 'brew' }, { tools: tools('brew') }).command, 'brew upgrade --cask claude-code');
  assert.strictEqual(update('gemini', { kind: 'manager', manager: 'volta' }).command, 'volta install @google/gemini-cli@latest');
  assert.match(update('gemini', { kind: 'npm', prefix: '/home/ada/.nvm/versions/node/v22.1.0', writable: true }).command, /--prefix \/home\/ada\/\.nvm\/versions\/node\/v22\.1\.0 /);
  assert.strictEqual(update('gemini', { kind: 'prefix' }).method, 'npm-user');
  assert.strictEqual(update('qwen', { kind: 'private' }, { runtime: { version: '24.24.0' } }).method, 'npm-private');
  // A root-owned copy stays where it is; the new one is run instead of it, and that is said.
  const hidden = update('gemini', { kind: 'npm', prefix: '/usr/local', writable: false, path: '/usr/local/bin/gemini' });
  assert.deepStrictEqual([hidden.method, codes(hidden).includes('replacesCopy')], ['npm-user', true]);
  assert.strictEqual(update('opencode', { kind: 'unknown' }), null);
  // One that cannot start cannot update itself.
  assert.strictEqual(update('pi', { kind: 'unknown' }, { problem: { code: 'engine' }, engines: '>=22.19.0' }).method, 'npm-private');
  const busy = update('claude', { kind: 'unknown' }, { sessions: ['gw-a-1', 'gw-b-1'] });
  assert.deepStrictEqual(busy.findings.find((f) => f.code === 'inUse').params, { sessions: 'gw-a-1, gw-b-1', count: 2 });
});

test('disk, proxy, PATH and a second copy are pointed out', () => {
  const plan = planSetup(def('claude'), 'install', debian({
    freeMb: 100, proxy: 'http://proxy:3128', path: ['/usr/local/bin'], copies: [{ path: '/usr/local/bin/claude', kind: 'unknown' }]
  }));
  assert.deepStrictEqual(codes(plan).sort(), ['diskLow', 'notOnPath', 'proxy', 'shadowedBy']);
  assert.strictEqual(plan.blocked, false);
});

const REPORTED = `npm WARN EBADENGINE Unsupported engine {
npm WARN EBADENGINE   package: '@qwen-code/qwen-code@0.34.0',
npm WARN EBADENGINE   required: { node: '>=22.0.0' },
npm WARN EBADENGINE   current: { node: 'v20.19.2', npm: '9.2.0' }
npm WARN EBADENGINE }
npm ERR! code EACCES
npm ERR! syscall mkdir
npm ERR! path /usr/local/lib/node_modules/@qwen-code
npm ERR! errno -13
npm ERR! Error: EACCES: permission denied, mkdir '/usr/local/lib/node_modules/@qwen-code'
npm ERR!     at async mkdir (node:internal/fs/promises:856:10)
npm ERR! The operation was rejected by your operating system.`;

test('the reported failure is read as both of its causes', () => {
  assert.deepStrictEqual(classify(REPORTED), {
    cause: 'permission', params: { path: '/usr/local/lib/node_modules/@qwen-code' }, also: [{ cause: 'engine', params: { need: '>=22.0.0', have: '20.19.2' } }]
  });
});

test('failures as npm, curl, the installers and Windows print them', () => {
  for (const [cause, text, params] of [
    ['noSpace', 'npm ERR! code ENOSPC\nnpm ERR! nospc There appears to be insufficient space on your system to finish.'],
    ['noSpace', 'tar: codex: Cannot write: No space left on device'],
    ['network', 'npm error code ENOTFOUND\nnpm error network request to https://registry.npmjs.org/x failed, reason: getaddrinfo ENOTFOUND registry.npmjs.org'],
    ['network', 'curl: (6) Could not resolve host: claude.ai'],
    ['network', 'curl: (7) Failed to connect to qwen-code-assets.oss-cn-hangzhou.aliyuncs.com port 443 after 2 ms: Could not connect to server'],
    ['network', "irm : The remote name could not be resolved: 'claude.ai'"],
    ['proxy', 'npm ERR! code E407\nnpm ERR! 407 Proxy Authentication Required - GET https://registry.npmjs.org/x'],
    ['certificate', 'npm ERR! code UNABLE_TO_GET_ISSUER_CERT_LOCALLY'], ['certificate', 'curl: (60) SSL certificate problem: unable to get local issuer certificate'],
    ['forbidden', 'npm ERR! code E403\nnpm ERR! 403 403 Forbidden - GET https://registry.npmjs.org/x'], ['forbidden', 'curl: (22) The requested URL returned error: 403'],
    ['forbidden', "bash: line 1: syntax error near unexpected token `<'"], ['notFound', "npm ERR! code E404\nnpm ERR! 404 '@x/y@latest' is not in this registry."],
    ['checksum', 'Checksum verification failed'], ['checksum', 'Security Halt: The downloaded payload checksum does not match the manifest.'], ['checksum', 'npm ERR! code EINTEGRITY'],
    ['policy', 'npm : File C:\\Program Files\\nodejs\\npm.ps1 cannot be loaded because running scripts is disabled on this system.'],
    ['missingTool', 'bash: line 1: npm: command not found', { tool: 'npm' }], ['missingTool', 'zsh: command not found: curl', { tool: 'curl' }],
    ['missingTool', "'winget' is not recognized as an internal or external command", { tool: 'winget' }], ['missingTool', "The term 'npm.cmd' is not recognized as the name of a cmdlet", { tool: 'npm.cmd' }],
    ['missingTool', 'Missing required dependencies: unzip', { tool: 'unzip' }], ['missingTool', "/usr/bin/env: 'node': No such file or directory", { tool: 'node' }],
    ['busy', 'The process cannot access the file because it is being used by another process.'], ['permission', 'New-Item : Access to the path \'C:\\Program Files\\x\' is denied.'],
    ['libc', "claude: /lib/x86_64-linux-gnu/libc.so.6: version `GLIBC_2.38' not found (required by claude)"], ['wrongBinary', 'bash: ./codex: cannot execute binary file: Exec format error'],
    ['scriptsSkipped', 'Error: claude native binary not installed.'], ['killed', 'bash: line 142: 34803 Killed    "$binary_path" install'],
    ['engine', 'error: Pi requires Node.js 22.19.0 or newer. Found v20.19.2.', { need: '22.19.0', have: '20.19.2' }], ['exists', 'npm ERR! code EEXIST\nnpm ERR! path /home/ada/.local/bin/qwen'],
    ['unknown', 'something nobody has seen'], ['unknown', '']
  ]) {
    const got = classify(text);
    assert.strictEqual(got.cause, cause, text);
    if (params) assert.deepStrictEqual(got.params, params, text);
  }
});

test('a line the terminal broke in two is still read', () => {
  const long = "npm ERR! Error: EACCES: permission denied, mkdir '/usr/local/lib/node_modules/@qwen-code'";
  assert.deepStrictEqual(classify(long.replace(/(.{80})/, '$1\n')).params, { path: '/usr/local/lib/node_modules/@qwen-code' });
  // A long line that was not broken, and the next one of npm.
  const own = '/home/someone/.nvm/versions/node/v20.19.2/lib/node_modules/@qwen-code';
  for (const said of ['npm ERR!', 'npm error']) assert.deepStrictEqual(classify(`${said} code EACCES\n${said} path ${own}\n${said} errno -13`).params, { path: own });
});

test('a command that is there and cannot start says why', () => {
  assert.strictEqual(startProblem({ code: 0, stdout: '1.2.3' }), null);
  assert.strictEqual(startProblem({ error: { code: 'ETIMEDOUT' } }), null, 'slow is not broken');
  const syntax = startProblem({ code: 1, stderr: 'file:///x/cli.js:3\nSyntaxError: Invalid regular expression flags\n\nNode.js v18.19.0' });
  assert.deepStrictEqual([syntax.code, syntax.params], ['engine', { have: '18.19.0' }]);
  assert.strictEqual(startProblem({ code: 127, stderr: '/usr/bin/env: ‘node’: No such file or directory' }).params.tool, 'node');
  assert.deepStrictEqual(startProblem({ code: 3 }), { code: 'exits', params: { status: 3 }, detail: '' });
  assert.strictEqual(startProblem({ error: Object.assign(new Error('spawn ENOEXEC'), { code: 'ENOEXEC' }) }).code, 'wrongBinary');
  assert.strictEqual(redact('see http://ada:s3cret@proxy:3128/ now'), 'see http://***@proxy:3128/ now');
});

test('where a copy came from', async () => {
  const dirs = ownDirs('/home/ada/.ghostdev', 'linux');
  const ask = (file, real, platform = 'linux', isDir = async () => false) => originOf(file, {
    entry: CATALOG.gemini, dirs: platform === 'win32' ? ownDirs('C:\\Users\\Ada\\.ghostdev', 'win32') : dirs, platform, realpath: async () => real || file, isDir, canWrite: async () => false
  });
  const kind = async (...args) => { const o = await ask(...args); return [o.kind, o.prefix || o.manager]; };
  assert.deepStrictEqual(await kind('/usr/local/bin/gemini', '/usr/local/lib/node_modules/@google/gemini-cli/bundle/gemini.js'), ['npm', '/usr/local']);
  assert.deepStrictEqual(await kind('/home/ada/.nvm/versions/node/v22.1.0/bin/gemini', '/home/ada/.nvm/versions/node/v22.1.0/lib/node_modules/@google/gemini-cli/bundle/gemini.js'), ['npm', '/home/ada/.nvm/versions/node/v22.1.0']);
  assert.deepStrictEqual(await kind('/opt/homebrew/bin/gemini', '/opt/homebrew/Cellar/gemini-cli/1/libexec/lib/node_modules/@google/gemini-cli/x.js'), ['brew', null]);
  assert.deepStrictEqual(await kind('/home/ada/.volta/bin/gemini', '/home/ada/.volta/bin/volta-shim'), ['manager', 'volta']);
  assert.deepStrictEqual(await kind('/home/ada/.local/bin/gemini'), ['unknown', null], 'a wrapper script');
  assert.deepStrictEqual(await kind(dirs.bins[0] + '/gemini'), ['private', null]);
  assert.deepStrictEqual(await kind(dirs.bins[1] + '/gemini'), ['prefix', dirs.npm]);
  assert.deepStrictEqual(await kind('C:\\Users\\Ada\\AppData\\Roaming\\npm\\gemini.cmd', null, 'win32', async (d) => d.endsWith('npm\\node_modules\\@google/gemini-cli') || d.endsWith('npm\\node_modules\\@google\\gemini-cli')),
    ['npm', 'C:\\Users\\Ada\\AppData\\Roaming\\npm']);
});

test('launchers name both files in full and leave PATH alone', () => {
  const sh = launcherText({ node: "/home/a'b/node", target: '/x/cli.js', script: true, platform: 'linux' });
  assert.ok(sh.endsWith(`exec '/home/a'\\''b/node' '/x/cli.js' "$@"\n`));
  assert.doesNotMatch(sh, /PATH/);
  assert.ok(launcherText({ node: 'n', target: '/x/native', script: false, platform: 'linux' }).endsWith(`exec '/x/native' "$@"\n`));
  assert.ok(launcherText({ node: 'C:\\50%\\node.exe', target: 'C:\\c.js', script: true, platform: 'win32' }).endsWith('"C:\\50%%\\node.exe" "C:\\c.js" %*\r\n'));
});

test('the Node build for a machine', () => {
  assert.strictEqual(buildName({ platform: 'linux', arch: 'x64', musl: false }), 'linux-x64.tar.gz');
  assert.strictEqual(buildName({ platform: 'linux', arch: 'arm64', musl: true }), null);
  assert.strictEqual(buildName({ platform: 'darwin', arch: 'arm64' }), 'darwin-arm64.tar.gz');
  assert.strictEqual(buildName({ platform: 'win32', arch: 'x64' }), 'win-x64.zip');
  assert.deepStrictEqual(pickLine({ platform: 'linux', arch: 'x64' }, '^22.1.0'), { major: 22, mb: 60 });
  assert.strictEqual(distBase({ GHOSTDEV_NODE_DIST: 'https://example.com' }), 'https://nodejs.org/dist');
});

test('the status of the command is printed by the shell that ran it', () => {
  assert.strictEqual(typedLine({ file: '/bin/bash' }, 'claude update'), "claude update; printf '\\n[ghostdev] exit %s\\n' $?");
  assert.match(typedLine({ file: 'C:\\x\\pwsh.exe' }, 'claude update'), /^\$global:LASTEXITCODE = 0; claude update; "`n\[ghostdev\] exit \$\(/);
  assert.strictEqual(typedLine({ file: '/usr/bin/fish' }, 'claude update'), 'claude update');
});

test('PATH: ghostdev\'s own tools first, installers\' and version managers\' folders last', { skip: process.platform === 'win32' }, async () => {
  const home = fs.mkdtempSync(P.join(os.tmpdir(), 'gdpath-'));
  try {
    for (const d of ['.ghostdev/tools/npm/bin', '.opencode/bin', '.volta/bin', '.nvm/alias', '.nvm/versions/node/v20.1.0/bin', '.nvm/versions/node/v22.3.0/bin']) fs.mkdirSync(P.join(home, d), { recursive: true });
    const path = async () => (await pathResolver({ env: { HOME: home, PATH: '/usr/bin' }, loginPath: false, stateDir: P.join(home, '.ghostdev') })()).split(':').map((d) => d.replace(home, '~'));
    const first = await path();
    assert.strictEqual(first[0], '~/.ghostdev/tools/npm/bin');
    assert.deepStrictEqual(first.slice(-3), ['~/.opencode/bin', '~/.volta/bin', '~/.nvm/versions/node/v22.3.0/bin']);
    fs.writeFileSync(P.join(home, '.nvm/alias/default'), '20\n');
    assert.strictEqual((await path()).pop(), '~/.nvm/versions/node/v20.1.0/bin');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
