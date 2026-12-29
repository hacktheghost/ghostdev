'use strict';
// The shells of this machine: which exist, which one is the default, and the command line that
// starts each as a terminal, as a runner of user-written text, or as the launcher of an agent.
// Everything takes the platform and its lookups as arguments; nothing here starts a process.
const P = require('path');
const { cached, exists: pathExists } = require('./util');
const { which: whichCommand } = require('./exec');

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

// Git Bash: report the folder with OSC 7 before each prompt, percent-encoding $PWD in pure bash
// (no subprocess per prompt; LC_ALL=C iterates bytes so spaces, #, %, ? and UTF-8 encode cleanly).
const BASH_PROMPT_COMMAND =
  '__gd_osc7() { local LC_ALL=C p=$PWD o="" i c; for ((i=0;i<${#p};i++)); do c=${p:i:1}; ' +
  'case $c in [A-Za-z0-9._~/-]) o+=$c;; *) printf -v c "%%%02X" "\'$c"; o+=$c;; esac; done; ' +
  'printf \'\\033]7;file://%s%s\\033\\\\\' "$HOSTNAME" "$o"; }; __gd_osc7';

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

// Which shells exist. which(command) -> Promise<absolute path|null>; exists(path) -> Promise<boolean>.
async function detectShells({ platform = process.platform, env = process.env, which, exists }) {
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

  add('pwsh', await which('pwsh') || await firstExisting([under(env.ProgramFiles, 'PowerShell', '7', 'pwsh.exe')]));
  add('powershell', await which('powershell') || await firstExisting([under(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')]));
  add('cmd', await firstExisting([env.ComSpec, under(system, 'System32', 'cmd.exe')]));
  // Not `which('bash')`: on Windows that is usually the WSL launcher in System32.
  const git = await which('git');
  add('gitbash', await firstExisting([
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

const RUN_AGENT_SH = P.join(__dirname, 'run-agent.sh');
const RUN_AGENT_JS = P.join(__dirname, 'run-agent.js'); // the Node launcher: same launch directory

// The command of a new agent session; `dir` is its launch directory.
// posix: a login bash running run-agent.sh. win32, or GHOSTDEV_LAUNCHER=node: the Node launcher.
function launcherArgv(dir, { platform = process.platform, node = process.execPath, env = process.env } = {}) {
  if (platform !== 'win32' && env.GHOSTDEV_LAUNCHER !== 'node') return ['bash', '-l', RUN_AGENT_SH, dir];
  return [node, RUN_AGENT_JS, dir];
}

// The shells of this machine, looked up at most once a minute: { shells, default } (Shell objects).
function createShellRegistry({ env = process.env, platform = process.platform, resolvePath = null } = {}) {
  return cached(60 * 1000, async () => {
    const path = resolvePath ? await resolvePath() : env.PATH || env.Path || '';
    const shells = await detectShells({ platform, env, which: (command) => whichCommand(command, path, { platform, pathExt: env.PATHEXT }), exists: pathExists });
    const chosen = defaultShell(shells, env.GHOSTDEV_DEFAULT_SHELL, { platform, env });
    return { shells: shells.includes(chosen) ? shells : shells.concat(chosen), default: chosen };
  });
}

module.exports = {
  detectShells, defaultShell, interactiveArgv, shellEnv, commandShell, commandSpawn, launcherArgv, createShellRegistry,
  initEnabled, base64utf16le, PS_INIT, CMD_INIT
};
