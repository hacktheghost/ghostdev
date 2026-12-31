'use strict';
// lib/shells.js with made-up lookups for each platform: nothing here ran on Windows.
const test = require('node:test');
const assert = require('node:assert');
const { WIN } = require('./helpers/platform');
const P = require('path');
const { execFileSync } = require('child_process');
const {
  detectShells, defaultShell, interactiveArgv, shellEnv, commandShell, commandSpawn, createShellRegistry,
  initEnabled, base64utf16le, PS_INIT, CMD_INIT, pwshPlaces, pwshInRegistry, channelOf
} = require('../lib/shells');
const { checkSpawn } = require('../modules/checks/runner');
const { which, isWinProgram } = require('../lib/exec');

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
  assert.match(env.PROMPT_COMMAND, /\]9;9;/);
  assert.deepStrictEqual(shellEnv({ id: 'gitbash', file: GITBASH }, { init: false }), { CHERE_INVOKING: '1' });
  const before = process.env.GHOSTDEV_SHELL_INIT;
  process.env.GHOSTDEV_SHELL_INIT = 'off';
  try { assert.deepStrictEqual(shellEnv({ id: 'gitbash', file: GITBASH }), { CHERE_INVOKING: '1' }); }
  finally { if (before === undefined) delete process.env.GHOSTDEV_SHELL_INIT; else process.env.GHOSTDEV_SHELL_INIT = before; }
  for (const id of ['bash', 'zsh', 'pwsh', 'powershell', 'cmd']) assert.deepStrictEqual(shellEnv({ id, file: id }), {});

  // PROMPT_COMMAND in a real bash. `pwd -W` is Git Bash's own: a function stands in for it.
  const reports = (script) => execFileSync('bash', ['-c', script], {
    env: { PATH: process.env.PATH, PROMPT_COMMAND: env.PROMPT_COMMAND }, encoding: 'utf8'
  });
  const osc = (dir) => `\x1b]9;9;"${dir}"\x1b\\`;
  const pwdW = (dir) => `pwd() { [ "$1" = -W ] && printf '%s\\n' '${dir}'; }; `;
  const prompt = 'eval "$PROMPT_COMMAND"; ';
  assert.strictEqual(reports(pwdW('C:/Users/John Doe/my#repo%1;q=2/ñ') + prompt), osc('C:\\Users\\John Doe\\my#repo%1;q=2\\ñ'));
  assert.strictEqual(reports(pwdW('//nas/share/x') + prompt), osc('\\\\nas\\share\\x'));
  // Asked again only when the folder changed.
  assert.strictEqual(reports(`PWD=/c/a; ${pwdW('C:/a')}${prompt}${pwdW('C:/b')}${prompt}PWD=/c/b; ${prompt}`), osc('C:\\a') + osc('C:\\a') + osc('C:\\b'));
  assert.strictEqual(reports(`pwd() { return 2; }; PWD=/home/u; ${prompt}`), osc('/home/u'), 'a bash without it');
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

test('the registry lists this machine\'s shells and its default', async () => {
  // Windows: its own shells (a PowerShell is always there), found from the variables it sets.
  const found = await createShellRegistry({ env: WIN ? process.env : { PATH: process.env.PATH, SHELL: '/bin/bash' } })();
  const ids = WIN ? ['pwsh', 'powershell'] : ['bash'];
  assert.ok(found.shells.some((s) => ids.includes(s.id) && P.isAbsolute(s.file)));
  assert.ok(ids.includes(found.default.id));
  const other = WIN ? process.execPath : '/bin/sh'; // any program, given by its path
  const custom = await createShellRegistry({ env: Object.assign({}, WIN ? process.env : { PATH: process.env.PATH }, { GHOSTDEV_DEFAULT_SHELL: other }) })();
  assert.strictEqual(custom.default.id, 'custom');
  assert.ok(custom.shells.includes(custom.default), 'a shell given by path is listed too');
});

test('a check runs through bash on posix and through the default shell on win32', async () => {
  const env = { PATH: '/x/bin:/usr/bin' };
  assert.deepStrictEqual(await checkSpawn('npm test', env, { platform: 'linux' }), {
    file: 'bash', args: ['-l', '-c', 'export PATH="$1"; exec bash -c "$2"', 'ghostdev-check', '/x/bin:/usr/bin', 'npm test'], options: { detached: true }
  });
  const shells = (def) => async () => ({ shells: [def], default: def });
  const ps = await checkSpawn('npm test', env, { platform: 'win32', host: null, shells: shells({ id: 'pwsh', file: PWSH }) });
  assert.strictEqual(ps.file, PWSH);
  const psScript = decode(ps.args[ps.args.length - 1]);
  assert.ok(psScript.includes('& {\nnpm test\n\n}'));
  assert.match(psScript, /if \(-not \$\?\)/);
  assert.deepStrictEqual(ps.options, { windowsHide: true });
  const cmd = await checkSpawn('npm test', env, { platform: 'win32', host: null, shells: shells({ id: 'cmd', file: CMD }) });
  assert.deepStrictEqual(cmd, { file: CMD, args: ['/d', '/s', '/c', '"npm test"'], options: { windowsHide: true, windowsVerbatimArguments: true } });

  // With the session host's program, in a job of its own: what the check leaves running ends with it.
  const host = 'C:\\Apps\\ghostdev\\ghostdev-host.exe';
  const inJob = await checkSpawn('npm test', env, { platform: 'win32', host, isFile: () => true, shells: shells({ id: 'cmd', file: CMD }) });
  assert.deepStrictEqual(inJob, {
    file: host, args: ['exec', '--', `"${CMD}"`, '/d', '/s', '/c', '"npm test"'], options: { windowsHide: true, windowsVerbatimArguments: true, argv0: `"${host}"` }
  });
});

// ---- PowerShell 7, wherever it was installed --------------------------------------------------

const HOME = { ...WIN_ENV, USERPROFILE: 'C:\\Users\\x', PATH: 'C:\\Windows\\System32' };
const ALIAS = 'C:\\Users\\x\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe';
const only = (file, text = '') => detectShells({ platform: 'win32', env: HOME, which: async () => null, exists: async (f) => f === file, registry: async () => text })
  .then((all) => (all.find((s) => s.id === 'pwsh') || {}).file);

test('PowerShell 7 is found where each installer puts it, though PATH does not have it', async () => {
  assert.strictEqual(await only(PWSH), PWSH, 'the MSI');
  assert.strictEqual(await only(ALIAS), ALIAS, 'the Store, and winget since 7.6');
  assert.strictEqual(await only('C:\\Users\\x\\.dotnet\\tools\\pwsh.exe'), 'C:\\Users\\x\\.dotnet\\tools\\pwsh.exe');
  const preview = 'C:\\Program Files\\PowerShell\\7-preview\\pwsh.exe';
  assert.strictEqual(await only(preview), preview);
  assert.ok(pwshPlaces(HOME).indexOf(PWSH) < pwshPlaces(HOME).indexOf(preview), 'a preview only when there is nothing else');
  assert.strictEqual(await only('nowhere'), undefined);
  assert.deepStrictEqual(pwshPlaces({}), []);
  // A 32-bit parent sees "Program Files (x86)" as ProgramFiles.
  assert.ok(pwshPlaces({ ProgramFiles: 'C:\\Program Files (x86)', ProgramW6432: 'C:\\Program Files' }).includes(PWSH));
});

test('PowerShell 7 in a folder of its own is found through the registry, which is asked only then', async () => {
  const text = '\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\PowerShellCore\\InstalledVersions\\31ab5147-9a97-4452-8443-d9709f0516e1\r\n'
    + '    SemanticVersion    REG_SZ    7.6.6\r\n    InstallLocation    REG_SZ    D:\\Tools\\Power Shell\\\r\n\r\n';
  assert.deepStrictEqual(pwshInRegistry(text), ['D:\\Tools\\Power Shell\\pwsh.exe']);
  assert.deepStrictEqual(pwshInRegistry('ERROR: The system was unable to find the specified registry key'), []);
  assert.strictEqual(await only('D:\\Tools\\Power Shell\\pwsh.exe', text), 'D:\\Tools\\Power Shell\\pwsh.exe');
  let asked = 0;
  await detectShells({ platform: 'win32', env: HOME, which: async () => PWSH, exists: async () => false, registry: async () => { asked++; return ''; } });
  assert.strictEqual(asked, 0);
});

test('an app execution alias counts as a program: stat() fails on it, lstat() does not', async () => {
  const refuse = async () => { throw Object.assign(new Error('x'), { code: 'EACCES' }); };
  const fs_ = { stat: refuse, lstat: async () => ({ isDirectory: () => false }) };
  assert.strictEqual(await isWinProgram(ALIAS, fs_), true);
  assert.strictEqual(await isWinProgram('C:\\bin\\pwsh.exe', fs_), false, 'a dangling link elsewhere is not one');
  assert.strictEqual(await isWinProgram(ALIAS, { stat: refuse, lstat: refuse }), false);
  assert.strictEqual(await which('pwsh', P.win32.dirname(ALIAS), { platform: 'win32', pathExt: '.EXE', isFile: (f) => isWinProgram(f, fs_) }), ALIAS);
});

test('the registry of shells finds an alias, says its version and prefers it to Windows PowerShell', async () => {
  const asked = [];
  const registry = createShellRegistry({
    env: { ...HOME }, platform: 'win32', isFile: async (f) => [ALIAS, POWERSHELL, CMD].includes(f),
    runCmd: async (file, args) => { asked.push([file, ...args]); return { code: 0, stdout: 'PowerShell 7.7.1\n', stderr: '' }; }
  });
  const found = await registry();
  assert.deepStrictEqual(found.shells.map((s) => s.id), ['pwsh', 'powershell', 'cmd']);
  assert.deepStrictEqual([found.default.id, found.default.file], ['pwsh', ALIAS]);
  assert.strictEqual(await registry.versionOf(ALIAS), '7.7.1');
  assert.strictEqual(await registry.versionOf(ALIAS), '7.7.1');
  assert.deepStrictEqual(asked, [[ALIAS, '--version']], 'asked once, and the registry not at all');
});

test('how a shell got there is how it is updated', () => {
  const of = (id, file, own) => channelOf(id, file, HOME, own);
  assert.deepStrictEqual([of('pwsh', PWSH), of('pwsh', ALIAS), of('pwsh', 'C:\\Users\\x\\.dotnet\\tools\\pwsh.exe'), of('pwsh', 'D:\\p\\pwsh.exe'), of('pwsh', 'D:\\p\\pwsh.exe', 'd:\\P\\pwsh.exe')],
    ['msi', 'store', 'dotnet', 'other', 'ghostdev']);
  assert.deepStrictEqual([of('gitbash', GITBASH), of('gitbash', 'C:\\Users\\x\\AppData\\Local\\Programs\\Git\\bin\\bash.exe'), of('gitbash', 'D:\\git\\bin\\bash.exe')], ['installer', 'installer', 'other']);
});
