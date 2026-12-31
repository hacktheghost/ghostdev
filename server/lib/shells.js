'use strict';
// The shells of this machine: which exist, which one is the default, and the command line that
// starts each as a terminal or as a runner of user-written text.
// Everything takes the platform and its lookups as arguments. Only createShellRegistry() starts a
// process: `reg query` when PowerShell 7 is nowhere else, and `pwsh --version` for its version.
const P = require('path');
const { cached, exists: pathExists } = require('./util');
const { which: whichCommand, isWinProgram, run } = require('./exec');
const { ownTool } = require('./agent-setup/own-tools');

// Shell = { id: 'bash'|'zsh'|'pwsh'|'powershell'|'cmd'|'gitbash'|'custom', name, file }
const NAMES = {
  bash: 'Bash', zsh: 'Zsh', pwsh: 'PowerShell 7', powershell: 'Windows PowerShell', cmd: 'Command Prompt', gitbash: 'Git Bash'
};
const shell = (id, file) => ({ id, name: NAMES[id], file });

// Run once when an interactive PowerShell starts. It makes the prompt tell the terminal the
// current folder (OSC 9;9;"<path>"), which is how the pty backend learns `cwd`.
const PS_INIT = [
  // Output as UTF-8, whatever the console's code page is.
  '[Console]::OutputEncoding = [Text.UTF8Encoding]::new()',
  // The prompt the user's profile defined (or the built-in one) keeps drawing itself.
  '$__gd = $function:prompt',
  // Call $__gd first so $? is intact for prompts like Starship/posh-git; emit OSC 9;9 only for FileSystem.
  'function prompt { $out = & $__gd; $osc = if ($PWD.Provider.Name -eq \'FileSystem\') { "$([char]27)]9;9;`"$($PWD.ProviderPath)`"$([char]27)\\" } else { \'\' }; "$osc$out" }'
].join('\n');

// The same for cmd.exe: UTF-8 code page, and a prompt that starts with the OSC sequence
// ($E is ESC, $P the current folder, $G is ">").
const CMD_INIT = 'chcp 65001>nul & prompt $E]9;9;"$P"$E\\$P$G';

// Git Bash: the same sequence before each prompt. $PWD is a path of its own (/c/Users/me, or
// /tmp/x for a folder below %TEMP%) that means nothing outside it: `pwd -W`, which only this bash
// has, tells the Windows one, with "/". It takes a subprocess, so only when the folder changed.
const BASH_PROMPT_COMMAND =
  '__gd_cwd() { if [ "$PWD" != "${__gd_pwd-}" ]; then __gd_pwd=$PWD; __gd_dir=$(pwd -W 2>/dev/null) || __gd_dir=$PWD; ' +
  'case $__gd_dir in [A-Za-z]:*|//*) __gd_dir=${__gd_dir//\\//\\\\};; esac; fi; ' +
  'printf \'\\033]9;9;"%s"\\033\\\\\' "$__gd_dir"; }; __gd_cwd';

// PowerShell takes a script as base64 of its UTF-16LE text: no quoting rule of any caller applies.
const base64utf16le = (text) => Buffer.from(String(text), 'utf16le').toString('base64');

const basename = (file) => String(file).replace(/^.*[\\/]/, '').toLowerCase().replace(/\.exe$/, '');

// What a shell is started like. A custom one is recognised by its file name, else 'other'.
function family(sh) {
  if (sh.id !== 'custom') return sh.id;
  const name = basename(sh.file);
  if (name === 'bash' || name === 'sh') return /\.exe$/i.test(sh.file) ? 'gitbash' : 'bash';
  return ['zsh', 'pwsh', 'powershell', 'cmd'].includes(name) ? name : 'other';
}

// Where PowerShell 7 can be when `pwsh` is not on PATH, in the order they are tried. A server that
// was already running when it was installed does not see the new PATH, and the desktop application
// may have been started by something with a short one.
//   MSI, winget before 7.6:   %ProgramFiles%\PowerShell\7
//   Store, winget since 7.6:  an app execution alias in %LOCALAPPDATA%\Microsoft\WindowsApps
//   .NET tool:                ~\.dotnet\tools
// A preview is last: it is used when there is nothing else.
function pwshPlaces(env) {
  const W = P.win32;
  const under = (root, ...rest) => root && W.join(root, ...rest);
  const programs = [env.ProgramW6432, env.ProgramFiles, env['ProgramFiles(x86)']];
  const alias = (...rest) => under(env.LOCALAPPDATA, 'Microsoft', 'WindowsApps', ...rest);
  return [
    ...programs.map((dir) => under(dir, 'PowerShell', '7', 'pwsh.exe')),
    alias('pwsh.exe'), alias('Microsoft.PowerShell_8wekyb3d8bbwe', 'pwsh.exe'),
    under(env.USERPROFILE, '.dotnet', 'tools', 'pwsh.exe'),
    ...programs.map((dir) => under(dir, 'PowerShell', '7-preview', 'pwsh.exe')),
    alias('pwsh-preview.exe'), alias('Microsoft.PowerShellPreview_8wekyb3d8bbwe', 'pwsh.exe')
  ].filter((file, i, all) => file && all.indexOf(file) === i);
}

// The folders in the answer of `reg query HKLM\SOFTWARE\Microsoft\PowerShellCore\InstalledVersions /s`,
// for an MSI that was given another folder.
const PWSH_KEY = 'HKLM\\SOFTWARE\\Microsoft\\PowerShellCore\\InstalledVersions';
const pwshInRegistry = (text) => [...String(text || '').matchAll(/^\s*InstallLocation\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/gim)]
  .map((m) => P.win32.join(m[1], 'pwsh.exe')).filter((file) => isWinAbsolute(file));

// How a copy of PowerShell 7 or Git got there, which is also how it is updated:
// 'ghostdev', 'store' (an alias: the Store or winget), 'msi', 'dotnet', 'installer' (Git's own) or 'other'.
function channelOf(id, file, env = process.env, own = null) {
  const at = P.win32.normalize(String(file)).toLowerCase();
  const below = (dir, ...rest) => !!dir && at.startsWith(P.win32.join(dir, ...rest).toLowerCase() + '\\');
  if (own && P.win32.normalize(own).toLowerCase() === at) return 'ghostdev';
  if (/\\windowsapps\\/.test(at)) return 'store';
  const programs = [env.ProgramW6432, env.ProgramFiles, env['ProgramFiles(x86)']];
  if (id === 'pwsh') return programs.some((dir) => below(dir, 'PowerShell')) ? 'msi' : below(env.USERPROFILE, '.dotnet', 'tools') ? 'dotnet' : 'other';
  return [...programs, env.LOCALAPPDATA && P.win32.join(env.LOCALAPPDATA, 'Programs')].some((dir) => below(dir, 'Git')) ? 'installer' : 'other';
}

// Which shells exist. which(command) -> Promise<absolute path|null>; exists(path) -> Promise<boolean>;
// registry() -> Promise<text of `reg query`>, asked only when PowerShell 7 is nowhere else;
// own: { pwsh, gitbash }, the copies ghostdev installed: the user asked for them, so they come first.
async function detectShells({ platform = process.platform, env = process.env, which, exists, registry = async () => '', own = {} }) {
  const found = [];
  const add = (id, file) => { if (file && !found.some((s) => s.id === id)) found.push(shell(id, file)); };
  if (platform !== 'win32') {
    add('bash', await which('bash'));
    add('zsh', await which('zsh'));
    return found;
  }
  const W = P.win32;
  const firstExisting = async (candidates) => {
    for (const file of candidates) if (file && await exists(file)) return file;
    return null;
  };
  const under = (root, ...rest) => root && W.join(root, ...rest);
  const system = env.SystemRoot || env.windir || 'C:\\Windows';
  const programs = [env.ProgramFiles, env['ProgramFiles(x86)'], under(env.LOCALAPPDATA, 'Programs')];

  add('pwsh', await firstExisting([own.pwsh]) || await which('pwsh') || await firstExisting(pwshPlaces(env)) || await firstExisting(pwshInRegistry(await registry())));
  add('powershell', await which('powershell') || await firstExisting([under(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')]));
  add('cmd', await firstExisting([env.ComSpec, under(system, 'System32', 'cmd.exe')]));
  // Not `which('bash')`: on Windows that is usually the WSL launcher in System32.
  const git = await which('git');
  add('gitbash', await firstExisting([
    own.gitbash,
    git && W.join(W.dirname(git), '..', 'bin', 'bash.exe'),
    ...programs.map((dir) => under(dir, 'Git', 'bin', 'bash.exe'))
  ]));
  return found;
}

const isWinAbsolute = (p) => /^([A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/.test(p);

// The shell new terminals get. `setting` is GHOSTDEV_DEFAULT_SHELL: 'auto', an id, or the
// absolute path of any shell. Something that is not installed falls back to 'auto':
// win32 pwsh, else powershell; posix $SHELL when it is bash or zsh, else bash.
function defaultShell(shells, setting, { platform = process.platform, env = process.env } = {}) {
  const win = platform === 'win32';
  const byId = (id) => shells.find((s) => s.id === id);
  const want = String(setting || 'auto').trim();
  if (want && want !== 'auto') {
    if (byId(want)) return byId(want);
    if (win ? isWinAbsolute(want) : P.posix.isAbsolute(want)) {
      const key = (p) => (win ? P.win32.normalize(p).toLowerCase() : P.posix.normalize(p));
      return shells.find((s) => key(s.file) === key(want)) || { id: 'custom', name: want.replace(/^.*[\\/]/, ''), file: want };
    }
  }
  if (win) return byId('pwsh') || byId('powershell') || shell('powershell', 'powershell.exe');
  const login = /(^|\/)(bash|zsh)$/.exec(env.SHELL || '');
  return (login && byId(login[2])) || byId('bash') || shell('bash', 'bash');
}

// GHOSTDEV_SHELL_INIT=off: start shells without PS_INIT or CMD_INIT (no folder tracking).
const initEnabled = (env = process.env) => env.GHOSTDEV_SHELL_INIT !== 'off';

// What a loose terminal session runs.
function interactiveArgv(sh, { init = initEnabled() } = {}) {
  switch (family(sh)) {
    case 'pwsh':
    case 'powershell':
      return init ? [sh.file, '-NoLogo', '-NoExit', '-EncodedCommand', base64utf16le(PS_INIT)] : [sh.file, '-NoLogo'];
    case 'cmd': return init ? [sh.file, '/d', '/k', CMD_INIT] : [sh.file, '/d'];
    case 'gitbash': return [sh.file, '--login', '-i'];
    case 'bash':
    case 'zsh': return [sh.file, '-l'];
    default: return [sh.file];
  }
}

// Extra environment variables of an interactive session.
function shellEnv(sh, { init = initEnabled() } = {}) {
  // CHERE_INVOKING keeps the login shell in the folder it was started in.
  if (family(sh) === 'gitbash') return init ? { CHERE_INVOKING: '1', PROMPT_COMMAND: BASH_PROMPT_COMMAND } : { CHERE_INVOKING: '1' };
  return {};
}

// Runs user text in PowerShell with UTF-8 pipe output and non-zero exit on both cmdlet/missing-
// command errors ($?) and native tool failures ($LASTEXITCODE). The blank line isolates a trailing `.
const psCommand = (text) => [
  'try { [Console]::OutputEncoding = [Text.UTF8Encoding]::new() } catch {}',
  '$global:LASTEXITCODE = 0',
  '& {',
  String(text),
  '',
  '}',
  'if (-not $?) { exit $(if ($LASTEXITCODE) { $LASTEXITCODE } else { 1 }) }',
  'exit $(if ($LASTEXITCODE) { $LASTEXITCODE } else { 0 })'
].join('\n');

// Runs text the user wrote (a check, a setup command) and exits with its status.
// For cmd the last element is a whole command line: start it through commandSpawn().
function commandShell(sh, text) {
  switch (family(sh)) {
    case 'pwsh':
    case 'powershell':
      return [sh.file, '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', base64utf16le(psCommand(text))];
    case 'cmd': {
      // cmd.exe stops parsing /c at the first line break, silently dropping subsequent lines.
      const single = String(text).replace(/(?:\r?\n)+$/, '');
      if (/[\r\n]/.test(single)) {
        throw Object.assign(new Error('cmd.exe cannot run multiline commands; join lines with && or use PowerShell'), { code: 'EARGUNSAFE' });
      }
      return [sh.file, '/d', '/s', '/c', single];
    }
    default: return [sh.file, '-c', text];
  }
}

// commandShell() as child_process.spawn takes it: { file, args, options }. Node would quote the
// text for cmd.exe by rules cmd does not follow, so it goes verbatim, in the one pair of quotes
// that "/s" removes.
function commandSpawn(sh, text) {
  const [file, ...args] = commandShell(sh, text);
  if (family(sh) !== 'cmd') return { file, args, options: {} };
  args[args.length - 1] = `"${args[args.length - 1]}"`;
  const options = { windowsVerbatimArguments: true };
  // With windowsVerbatimArguments, libuv leaves argv[0] unquoted in GetCommandLineW().
  if (/\s/.test(file)) options.argv0 = `"${file}"`;
  return { file, args, options };
}

// The shells of this machine, looked up at most once a minute: { shells, default } (Shell objects).
// stateDir: where ghostdev's own copies are (agent-setup/own-tools.js).
function createShellRegistry({ env = process.env, platform = process.platform, resolvePath = null, stateDir = null, isFile = platform === 'win32' ? isWinProgram : null, runCmd = run } = {}) {
  const win = platform === 'win32';
  const owned = () => (win && stateDir ? { pwsh: ownTool({ stateDir }, 'pwsh', platform), gitbash: ownTool({ stateDir }, 'git', platform, 'bash') } : {});
  const registryText = async () => {
    const reg = P.win32.join(env.SystemRoot || env.windir || 'C:\\Windows', 'System32', 'reg.exe');
    try { return (await runCmd(reg, ['query', PWSH_KEY, '/s', '/reg:64'], { timeout: 5000, baseEnv: env })).stdout; } catch (e) { return ''; }
  };
  const detected = cached(60 * 1000, async () => {
    const path = resolvePath ? await resolvePath() : env.PATH || env.Path || '';
    return detectShells({ platform, env, which: (command) => whichCommand(command, path, Object.assign({ platform, pathExt: env.PATHEXT }, isFile ? { isFile } : {})),
      exists: isFile || pathExists, registry: registryText, own: owned() });
  });
  const versions = new Map(); // file -> cached version
  // The setting is read each time: it can change while the server runs (modules/setup.js).
  const registry = async () => {
    const shells = await detected();
    const chosen = defaultShell(shells, env.GHOSTDEV_DEFAULT_SHELL, { platform, env });
    return { shells: shells.includes(chosen) ? shells : shells.concat(chosen), default: chosen };
  };
  registry.invalidate = () => { detected.invalidate(); versions.clear(); };
  // The version a PowerShell says it is ("7.6.6"), or null.
  registry.versionOf = (file) => {
    if (!versions.has(file)) {
      versions.set(file, cached(10 * 60 * 1000, async () => {
        try { return (/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)/.exec((await runCmd(file, ['--version'], { timeout: 15000, baseEnv: env })).stdout) || [])[1] || null; } catch (e) { return null; }
      }));
    }
    return versions.get(file)();
  };
  registry.owned = owned;
  return registry;
}

module.exports = {
  detectShells, pwshPlaces, pwshInRegistry, channelOf, defaultShell, interactiveArgv, shellEnv, commandShell, commandSpawn, createShellRegistry,
  initEnabled, base64utf16le, PS_INIT, CMD_INIT
};
