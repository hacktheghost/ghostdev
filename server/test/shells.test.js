'use strict';
// lib/shells.js with made-up lookups for each platform: nothing here ran on Windows.
const test = require('node:test');
const assert = require('node:assert');
const P = require('path');
const { execFileSync } = require('child_process');
const {
  detectShells, defaultShell, interactiveArgv, shellEnv, commandShell, commandSpawn, launcherArgv, createShellRegistry,
  initEnabled, base64utf16le, PS_INIT, CMD_INIT
} = require('../lib/shells');
const { checkSpawn } = require('../modules/checks/runner');

const decode = (b64) => Buffer.from(b64, 'base64').toString('utf16le');
const lookups = (commands, files = []) => ({
  which: async (command) => commands[command] || null,
  exists: async (file) => files.includes(file)
});

const WIN_ENV = {
  SystemRoot: 'C:\\Windows', ComSpec: 'C:\\Windows\\System32\\cmd.exe', ProgramFiles: 'C:\\Program Files',
  'ProgramFiles(x86)': 'C:\\Program Files (x86)', LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local'
};
const PWSH = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
const POWERSHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const CMD = 'C:\\Windows\\System32\\cmd.exe';
const GITBASH = 'C:\\Program Files\\Git\\bin\\bash.exe';

test('detectShells on posix finds bash and zsh on PATH', async () => {
  const both = await detectShells(Object.assign({ platform: 'linux', env: {} }, lookups({ bash: '/usr/bin/bash', zsh: '/usr/bin/zsh', pwsh: '/usr/bin/pwsh' })));
  assert.deepStrictEqual(both, [{ id: 'bash', name: 'Bash', file: '/usr/bin/bash' }, { id: 'zsh', name: 'Zsh', file: '/usr/bin/zsh' }]);
  assert.deepStrictEqual(await detectShells(Object.assign({ platform: 'darwin', env: {} }, lookups({ zsh: '/bin/zsh' }))), [{ id: 'zsh', name: 'Zsh', file: '/bin/zsh' }]);
  assert.deepStrictEqual(await detectShells(Object.assign({ platform: 'linux', env: {} }, lookups({}))), []);
});

test('detectShells on win32 finds each shell on PATH or in its usual place', async () => {
  const onPath = { pwsh: PWSH, powershell: POWERSHELL, git: 'C:\\Program Files\\Git\\cmd\\git.exe', bash: 'C:\\Windows\\System32\\bash.exe' };
  const all = await detectShells(Object.assign({ platform: 'win32', env: WIN_ENV }, lookups(onPath, [CMD, GITBASH])));
  assert.deepStrictEqual(all, [
    { id: 'pwsh', name: 'PowerShell 7', file: PWSH },
    { id: 'powershell', name: 'Windows PowerShell', file: POWERSHELL },
    { id: 'cmd', name: 'Command Prompt', file: CMD },
    { id: 'gitbash', name: 'Git Bash', file: GITBASH } // next to git, never the WSL launcher that `bash` finds
  ]);

  // Nothing on PATH (a service's PATH is short): the well-known folders.
  const bare = await detectShells(Object.assign({ platform: 'win32', env: WIN_ENV },
    lookups({}, [PWSH, POWERSHELL, CMD, 'C:\\Users\\x\\AppData\\Local\\Programs\\Git\\bin\\bash.exe'])));
  assert.deepStrictEqual(bare.map((s) => s.id), ['pwsh', 'powershell', 'cmd', 'gitbash']);
  assert.strictEqual(bare[3].file, 'C:\\Users\\x\\AppData\\Local\\Programs\\Git\\bin\\bash.exe');

  // A stock Windows: no PowerShell 7, no git.
  const stock = await detectShells(Object.assign({ platform: 'win32', env: WIN_ENV }, lookups({ powershell: POWERSHELL }, [CMD])));
  assert.deepStrictEqual(stock.map((s) => s.id), ['powershell', 'cmd']);
  assert.deepStrictEqual(await detectShells(Object.assign({ platform: 'win32', env: {} }, lookups({}))), []);
});

test('defaultShell: pwsh before powershell on win32, $SHELL or bash on posix', () => {
  const win = [{ id: 'pwsh', name: 'PowerShell 7', file: PWSH }, { id: 'powershell', name: 'Windows PowerShell', file: POWERSHELL }, { id: 'cmd', name: 'Command Prompt', file: CMD }];
  const on = { platform: 'win32', env: WIN_ENV };
  assert.strictEqual(defaultShell(win, 'auto', on).id, 'pwsh');
  assert.strictEqual(defaultShell(win, undefined, on).id, 'pwsh');
  assert.strictEqual(defaultShell(win.slice(1), 'auto', on).id, 'powershell');
  assert.strictEqual(defaultShell(win, 'cmd', on).id, 'cmd');
  assert.strictEqual(defaultShell(win, 'gitbash', on).id, 'pwsh', 'a shell that is not installed falls back to auto');
  assert.strictEqual(defaultShell(win, 'nonsense', on).id, 'pwsh');
  assert.deepStrictEqual(defaultShell(win, 'D:\\tools\\nu.exe', on), { id: 'custom', name: 'nu.exe', file: 'D:\\tools\\nu.exe' });
  assert.strictEqual(defaultShell(win, POWERSHELL, on), win[1], 'the path of a known shell is that shell');
  assert.strictEqual(defaultShell(win, POWERSHELL.toLowerCase(), on), win[1], 'case-insensitive path matches existing shell');
  assert.strictEqual(defaultShell(win, POWERSHELL.replace(/\\/g, '/'), on), win[1], 'forward-slash path matches existing shell');
  assert.strictEqual(defaultShell(win, '\\Windows\\System32\\cmd.exe', on).id, 'pwsh', 'drive-relative path is not accepted');
  assert.deepStrictEqual(defaultShell([], 'auto', on), { id: 'powershell', name: 'Windows PowerShell', file: 'powershell.exe' });

  const posix = [{ id: 'bash', name: 'Bash', file: '/usr/bin/bash' }, { id: 'zsh', name: 'Zsh', file: '/usr/bin/zsh' }];
  const at = (SHELL) => ({ platform: 'linux', env: { SHELL } });
  assert.strictEqual(defaultShell(posix, 'auto', at('/usr/bin/zsh')).id, 'zsh');
  assert.strictEqual(defaultShell(posix, 'auto', at('/bin/bash')).id, 'bash');
  assert.strictEqual(defaultShell(posix, 'auto', at('/usr/bin/fish')).id, 'bash');
  assert.strictEqual(defaultShell(posix, 'auto', at(undefined)).id, 'bash');
  assert.strictEqual(defaultShell(posix.slice(0, 1), 'auto', at('/usr/bin/zsh')).id, 'bash', '$SHELL names a shell that was not found');
  assert.strictEqual(defaultShell(posix, 'zsh', at('/bin/bash')).id, 'zsh');
  assert.deepStrictEqual(defaultShell(posix, '/usr/bin/fish', at('/bin/bash')), { id: 'custom', name: 'fish', file: '/usr/bin/fish' });
  assert.strictEqual(defaultShell(posix, 'bin/fish', at('/bin/bash')).id, 'bash', 'a relative path is not a setting');
  assert.deepStrictEqual(defaultShell([], 'auto', at('')), { id: 'bash', name: 'Bash', file: 'bash' });
});

test('interactiveArgv per shell, with and without the prompt hook', () => {
  for (const id of ['pwsh', 'powershell']) {
    const file = id === 'pwsh' ? PWSH : POWERSHELL;
    const argv = interactiveArgv({ id, file }, { init: true });
    assert.deepStrictEqual(argv.slice(0, 4), [file, '-NoLogo', '-NoExit', '-EncodedCommand']);
    assert.strictEqual(decode(argv[4]), PS_INIT, 'the encoded command decodes back to PS_INIT');
    assert.deepStrictEqual(interactiveArgv({ id, file }, { init: false }), [file, '-NoLogo']);
  }
  assert.deepStrictEqual(interactiveArgv({ id: 'cmd', file: CMD }, { init: true }), [CMD, '/d', '/k', CMD_INIT]);
  assert.deepStrictEqual(interactiveArgv({ id: 'cmd', file: CMD }, { init: false }), [CMD, '/d']);
  assert.deepStrictEqual(interactiveArgv({ id: 'gitbash', file: GITBASH }, { init: true }), [GITBASH, '--login', '-i']);
  assert.deepStrictEqual(interactiveArgv({ id: 'bash', file: '/bin/bash' }), ['/bin/bash', '-l']);
  assert.deepStrictEqual(interactiveArgv({ id: 'zsh', file: '/bin/zsh' }), ['/bin/zsh', '-l']);
  // A shell given by path is started like the one its file name says, or bare.
  assert.deepStrictEqual(interactiveArgv({ id: 'custom', file: 'D:\\ps\\pwsh.exe' }, { init: false }), ['D:\\ps\\pwsh.exe', '-NoLogo']);
  assert.deepStrictEqual(interactiveArgv({ id: 'custom', file: 'D:\\Git\\bin\\bash.exe' }), ['D:\\Git\\bin\\bash.exe', '--login', '-i']);
  assert.deepStrictEqual(interactiveArgv({ id: 'custom', file: '/opt/bash' }), ['/opt/bash', '-l']);
  assert.deepStrictEqual(interactiveArgv({ id: 'custom', file: '/usr/bin/fish' }), ['/usr/bin/fish']);
});

test('GHOSTDEV_SHELL_INIT=off turns the prompt hook off', () => {
  assert.strictEqual(initEnabled({}), true);
  assert.strictEqual(initEnabled({ GHOSTDEV_SHELL_INIT: 'on' }), true);
  assert.strictEqual(initEnabled({ GHOSTDEV_SHELL_INIT: 'off' }), false);
  const before = process.env.GHOSTDEV_SHELL_INIT;
  process.env.GHOSTDEV_SHELL_INIT = 'off';
  try { assert.deepStrictEqual(interactiveArgv({ id: 'pwsh', file: PWSH }), [PWSH, '-NoLogo']); }
  finally { if (before === undefined) delete process.env.GHOSTDEV_SHELL_INIT; else process.env.GHOSTDEV_SHELL_INIT = before; }
});

test('the init texts report the folder as OSC 9;9', () => {
  assert.strictEqual(PS_INIT.split('\n').length, 3);
  const promptLine = PS_INIT.split('\n')[2];
  assert.match(promptLine, /\]9;9;`"\$\(\$PWD\.ProviderPath\)`"\$\(\[char\]27\)\\"/);
  assert.match(promptLine, /\$PWD\.Provider\.Name -eq 'FileSystem'/);
  assert.ok(promptLine.indexOf('& $__gd') < promptLine.indexOf('$PWD'), 'original prompt runs before touching $?');
  assert.strictEqual(CMD_INIT, 'chcp 65001>nul & prompt $E]9;9;"$P"$E\\$P$G');
  assert.strictEqual(decode(base64utf16le('ñ → 💡 "x"')), 'ñ → 💡 "x"');
});

test('shellEnv: only Git Bash needs variables, and respects init=false', () => {
  const env = shellEnv({ id: 'gitbash', file: GITBASH }, { init: true });
  assert.strictEqual(env.CHERE_INVOKING, '1');
  assert.match(env.PROMPT_COMMAND, /\]7;file:\/\//);
  assert.deepStrictEqual(shellEnv({ id: 'gitbash', file: GITBASH }, { init: false }), { CHERE_INVOKING: '1' });
  const before = process.env.GHOSTDEV_SHELL_INIT;
  process.env.GHOSTDEV_SHELL_INIT = 'off';
  try { assert.deepStrictEqual(shellEnv({ id: 'gitbash', file: GITBASH }), { CHERE_INVOKING: '1' }); }
  finally { if (before === undefined) delete process.env.GHOSTDEV_SHELL_INIT; else process.env.GHOSTDEV_SHELL_INIT = before; }
  for (const id of ['bash', 'zsh', 'pwsh', 'powershell', 'cmd']) assert.deepStrictEqual(shellEnv({ id, file: id }), {});

  // Executing PROMPT_COMMAND in real bash percent-encodes spaces, #, %, ? and UTF-8 into a valid file:// URL.
  const pwd = '/c/Users/John Doe/my#repo%1?q=2/ñ';
  const out = execFileSync('bash', ['-c', 'PWD=$1; eval "$PROMPT_COMMAND"', 'test', pwd], {
    env: { PATH: process.env.PATH, HOSTNAME: 'myhost', PROMPT_COMMAND: env.PROMPT_COMMAND }, encoding: 'utf8'
  });
  const m = out.match(/^\x1b\]7;(file:\/\/[^\x1b]+)\x1b\\$/);
  assert.ok(m, `unexpected OSC 7: ${JSON.stringify(out)}`);
  const u = new URL(m[1]);
  assert.strictEqual(u.hostname, 'myhost');
  assert.strictEqual(u.hash, '');
  assert.strictEqual(u.search, '');
  assert.strictEqual(decodeURIComponent(u.pathname), pwd);
});

test('commandShell runs user text and keeps its exit status', () => {
  const text = 'npm test -- --grep "a b" && echo 100%';
  assert.deepStrictEqual(commandShell({ id: 'bash', file: '/bin/bash' }, text), ['/bin/bash', '-c', text]);
  assert.deepStrictEqual(commandShell({ id: 'zsh', file: '/bin/zsh' }, text), ['/bin/zsh', '-c', text]);
  assert.deepStrictEqual(commandShell({ id: 'gitbash', file: GITBASH }, text), [GITBASH, '-c', text]);
  assert.deepStrictEqual(commandShell({ id: 'cmd', file: CMD }, text), [CMD, '/d', '/s', '/c', text]);
  for (const id of ['pwsh', 'powershell']) {
    const argv = commandShell({ id, file: PWSH }, text);
    assert.deepStrictEqual(argv.slice(0, 5), [PWSH, '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand']);
    const script = decode(argv[5]);
    assert.match(script, /\[Console\]::OutputEncoding = \[Text\.UTF8Encoding\]::new\(\)/);
    assert.match(script, /\$global:LASTEXITCODE = 0/);
    assert.ok(script.includes(`& {\n${text}\n\n}`), 'user text runs in a scriptblock isolated from a trailing backtick');
    assert.match(script, /if \(-not \$\?\) \{ exit \$\(if \(\$LASTEXITCODE\) \{ \$LASTEXITCODE \} else \{ 1 \}\) \}/);
    assert.match(script, /exit \$\(if \(\$LASTEXITCODE\) \{ \$LASTEXITCODE \} else \{ 0 \}\)$/);
  }
  // A trailing backtick cannot swallow the closing brace or exit statements.
  const tickScript = decode(commandShell({ id: 'pwsh', file: PWSH }, 'Write-Output hi `')[5]);
  assert.ok(tickScript.includes('Write-Output hi `\n\n}\n'));
});

test('commandSpawn gives cmd.exe its command line verbatim', () => {
  const text = '"C:\\Program Files\\nodejs\\npm.cmd" test "a b"';
  assert.deepStrictEqual(commandSpawn({ id: 'cmd', file: CMD }, text),
    { file: CMD, args: ['/d', '/s', '/c', `"${text}"`], options: { windowsVerbatimArguments: true } });
  // Trailing newline is stripped; genuine multiline commands are refused instead of silently truncated.
  assert.deepStrictEqual(commandSpawn({ id: 'cmd', file: CMD }, 'npm test\r\n').args, ['/d', '/s', '/c', '"npm test"']);
  assert.throws(() => commandSpawn({ id: 'cmd', file: CMD }, 'npm run lint\nnpm test'), { code: 'EARGUNSAFE' });
  assert.throws(() => commandSpawn({ id: 'cmd', file: CMD }, 'npm run lint\r\nnpm test'), { code: 'EARGUNSAFE' });
  assert.throws(() => commandSpawn({ id: 'cmd', file: CMD }, '\nnpm test'), { code: 'EARGUNSAFE' });
  // Custom cmd.exe path with spaces quotes argv0 while keeping file unquoted for CreateProcessW.
  assert.deepStrictEqual(commandSpawn({ id: 'custom', file: 'C:\\My Tools\\cmd.exe' }, 'npm test'), {
    file: 'C:\\My Tools\\cmd.exe', args: ['/d', '/s', '/c', '"npm test"'],
    options: { windowsVerbatimArguments: true, argv0: '"C:\\My Tools\\cmd.exe"' }
  });
  assert.deepStrictEqual(commandSpawn({ id: 'bash', file: '/bin/bash' }, text), { file: '/bin/bash', args: ['-c', text], options: {} });
  assert.deepStrictEqual(commandSpawn({ id: 'pwsh', file: PWSH }, 'npm run lint\nnpm test').options, {});
});

test('launcherArgv on Linux is exactly the command of today', () => {
  const sh = P.join(__dirname, '..', 'lib', 'run-agent.sh');
  assert.deepStrictEqual(launcherArgv('/state/run/gw-1', { platform: 'linux', env: {} }), ['bash', '-l', sh, '/state/run/gw-1']);
  assert.deepStrictEqual(launcherArgv('/state/run/gw-1', { platform: 'darwin', env: { GHOSTDEV_LAUNCHER: 'sh' } }), ['bash', '-l', sh, '/state/run/gw-1']);
  if (process.platform !== 'win32') {
    const before = process.env.GHOSTDEV_LAUNCHER;
    delete process.env.GHOSTDEV_LAUNCHER;
    try { assert.deepStrictEqual(launcherArgv('/d'), ['bash', '-l', sh, '/d']); }
    finally { if (before !== undefined) process.env.GHOSTDEV_LAUNCHER = before; }
  }
});

test('launcherArgv on win32, or when forced, is the Node launcher', () => {
  const js = P.join(__dirname, '..', 'lib', 'run-agent.js');
  assert.deepStrictEqual(launcherArgv('C:\\state\\run\\gw-1', { platform: 'win32', node: 'C:\\node\\node.exe', env: {} }), ['C:\\node\\node.exe', js, 'C:\\state\\run\\gw-1']);
  assert.deepStrictEqual(launcherArgv('/d', { platform: 'linux', node: '/usr/bin/node', env: { GHOSTDEV_LAUNCHER: 'node' } }), ['/usr/bin/node', js, '/d']);
});

test('the registry lists this machine\'s shells and its default', async () => {
  const found = await createShellRegistry({ env: { PATH: process.env.PATH, SHELL: '/bin/bash' } })();
  assert.ok(found.shells.some((s) => s.id === 'bash' && P.isAbsolute(s.file)));
  assert.strictEqual(found.default.id, 'bash');
  const custom = await createShellRegistry({ env: { PATH: process.env.PATH, GHOSTDEV_DEFAULT_SHELL: '/bin/sh' } })();
  assert.strictEqual(custom.default.id, 'custom');
  assert.ok(custom.shells.includes(custom.default), 'a shell given by path is listed too');
});

test('a check runs through bash on posix and through the default shell on win32', async () => {
  const env = { PATH: '/x/bin:/usr/bin' };
  assert.deepStrictEqual(await checkSpawn('npm test', env, { platform: 'linux' }), {
    file: 'bash', args: ['-l', '-c', 'export PATH="$1"; exec bash -c "$2"', 'ghostdev-check', '/x/bin:/usr/bin', 'npm test'], options: { detached: true }
  });
  const shells = (def) => async () => ({ shells: [def], default: def });
  const ps = await checkSpawn('npm test', env, { platform: 'win32', shells: shells({ id: 'pwsh', file: PWSH }) });
  assert.strictEqual(ps.file, PWSH);
  const psScript = decode(ps.args[ps.args.length - 1]);
  assert.ok(psScript.includes('& {\nnpm test\n\n}'));
  assert.match(psScript, /if \(-not \$\?\)/);
  assert.deepStrictEqual(ps.options, { windowsHide: true });
  const cmd = await checkSpawn('npm test', env, { platform: 'win32', shells: shells({ id: 'cmd', file: CMD }) });
  assert.deepStrictEqual(cmd, { file: CMD, args: ['/d', '/s', '/c', '"npm test"'], options: { windowsHide: true, windowsVerbatimArguments: true } });
});
