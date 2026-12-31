'use strict';
// Process execution without a shell, and the environment handed to child processes.
const fs = require('fs');
const os = require('os');
const P = require('path');
const { spawn } = require('child_process');
const { cached, logLimited } = require('./util');
const { ownPath } = require('./agent-setup/own-tools');

const fsp = fs.promises;

// Same list config/ghostdev-ttyd strips: service secrets must not reach terminals or tools.
const SECRET_ENV = ['GHOSTDEV_BASIC_AUTH', 'GHOSTDEV_TELEGRAM_TOKEN', 'TELEGRAM_BOT_TOKEN', 'GHOSTDEV_PROXMOX_TOKEN_SECRET', 'GHOSTDEV_HOST_TOKEN', 'GHOSTDEV_RELAY_TOKEN', 'GHOSTDEV_AUTH_PROXY_SECRET'];
// The agent token of a surrounding ghostdev session (a server run from inside a workspace).
const PARENT_TOKEN = 'GHOSTDEV_TOKEN';
// Markers of a surrounding tmux, systemd unit or Claude Code session: children are not nested.
const PARENT_ENV = [
  'TMUX', 'TMUX_PANE', 'NOTIFY_SOCKET', 'INVOCATION_ID', 'JOURNAL_STREAM', 'CLAUDECODE', 'CLAUDE_PID', 'CLAUDE_EFFORT', 'AI_AGENT',
  'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SSE_PORT',
  'CLAUDE_CODE_EXECPATH', 'CLAUDE_CODE_CHILD_NOTES_DIR', 'CLAUDE_CODE_SESSION_ATTENDED', 'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_CODE_STARTER_READS_FOLDER_SETTINGS', 'CLAUDE_CODE_PERSONS_COREDUMP_FILTER', PARENT_TOKEN
];

// Windows treats variable names without case, so `Ghostdev_Basic_Auth` is the same secret there.
function cleanEnv(env, { platform = process.platform } = {}) {
  const out = Object.assign({}, env);
  const drop = SECRET_ENV.concat(PARENT_ENV);
  if (platform !== 'win32') { for (const name of drop) delete out[name]; return out; }
  const upper = new Set(drop.map((name) => name.toUpperCase()));
  for (const name of Object.keys(out)) if (upper.has(name.toUpperCase())) delete out[name];
  return out;
}

const pathOf = (platform) => (platform === 'win32' ? P.win32 : P.posix);

// Characters no quoting protects on a cmd.exe command line: "%" (and "!" under delayed expansion)
// expand inside quotes, a quote ends them, and a line break ends the command.
const CMD_UNSAFE = /[%!"\x00-\x1f\x7f]/;
// What the batch file's own program reads back: a backslash before the closing quote would escape it.
const cmdQuote = (s) => `"${String(s).replace(/\\+$/, '$&$&')}"`;

// How to spawn `file` with `args`: { file, args, options }. Only a batch file on Windows needs
// more than the two as given: it runs through cmd.exe, which takes one command line.
// Throws an Error with code 'EARGUNSAFE' when an argument cannot be passed to it safely.
function spawnPlan(file, args = [], { platform = process.platform, comspec = process.env.ComSpec } = {}) {
  // Win32 strips trailing dots and spaces from filenames before resolving the target.
  if (platform !== 'win32' || !/\.(cmd|bat)[. ]*$/i.test(file)) return { file, args, options: {} };
  for (const value of [file, ...args]) {
    if (CMD_UNSAFE.test(String(value))) {
      throw Object.assign(new Error(`${P.win32.basename(file)}: an argument has a character that cmd.exe cannot take (%, !, ", a line break or a control character)`), { code: 'EARGUNSAFE' });
    }
  }
  // "/s" drops the outer pair of quotes; "/d" skips AutoRun; "/v:off" disables delayed expansion.
  const line = `"${[file, ...args].map(cmdQuote).join(' ')}"`;
  return { file: comspec || 'cmd.exe', args: ['/d', '/v:off', '/s', '/c', line], options: { windowsVerbatimArguments: true } };
}

// End a child and everything it started. posix: the child must have been spawned `detached`
// (its own process group); SIGKILL at once, or SIGTERM first when `grace` (ms) is given.
// win32: taskkill /T /F, which has no polite form. Returns the timer of the pending SIGKILL, if any.
function killTree(child, { grace = 0, platform = process.platform, spawn: start = spawn, env = process.env } = {}) {
  if (!child || !child.pid) return null;
  if (platform === 'win32') {
    // Full path avoids searching cwd or a stripped PATH; child.kill() still stops the direct child on failure.
    const root = envGet(env, 'SystemRoot') || envGet(env, 'windir') || 'C:\\Windows';
    const taskkill = P.win32.join(root, 'System32', 'taskkill.exe');
    const fallback = () => { try { child.kill(); } catch (e) { /* already gone */ } };
    try {
      start(taskkill, ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', fallback);
    } catch (e) { fallback(); }
    return null;
  }
  const signal = (name) => {
    try { process.kill(-child.pid, name); }
    catch (e) { try { child.kill(name); } catch (e2) { /* already gone */ } }
  };
  if (!(grace > 0)) { signal('SIGKILL'); return null; }
  signal('SIGTERM');
  const timer = setTimeout(() => signal('SIGKILL'), grace);
  timer.unref();
  return timer;
}

// Run `cmd args` and resolve { stdout, stderr, code }. Rejects only when the process cannot be
// started, times out or prints more than maxBuffer; a non-zero exit resolves normally.
// `env` is merged over the server environment. encoding 'buffer' returns Buffers.
function run(cmd, args = [], options = {}) {
  const { cwd, timeout = 60000, maxBuffer = 8 << 20, input, env, baseEnv = process.env, encoding = 'utf8', platform = process.platform } = options;
  return new Promise((resolve, reject) => {
    let child;
    try {
      const plan = spawnPlan(cmd, args, { platform });
      // Own process group, so a timeout also stops helpers such as ssh or git hooks. On Windows
      // `detached` would open a console window, and killTree() needs no group there.
      child = spawn(plan.file, plan.args, Object.assign({ cwd, env: cleanEnv(Object.assign({}, baseEnv, env)), stdio: ['pipe', 'pipe', 'pipe'] },
        platform === 'win32' ? { windowsHide: true } : { detached: true }, plan.options));
    } catch (e) { return reject(e); }
    const out = [], err = [];
    let size = 0, failure = null;
    const stop = (error) => {
      // Once: output keeps arriving in chunks after the limit, and on Windows each call starts taskkill.
      if (failure) return;
      failure = error;
      killTree(child, { platform });
    };
    const timer = timeout > 0 ? setTimeout(() => stop(Object.assign(new Error(`${cmd} timed out`), { code: 'ETIMEDOUT' })), timeout) : null;
    const collect = (list) => (chunk) => {
      size += chunk.length;
      if (size > maxBuffer) stop(Object.assign(new Error(`${cmd} output too large`), { code: 'ERR_OUTPUT_TOO_LARGE' }));
      else list.push(chunk);
    };
    const text = (list) => (encoding === 'buffer' ? Buffer.concat(list) : Buffer.concat(list).toString(encoding));
    child.stdout.on('data', collect(out));
    child.stderr.on('data', collect(err));
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (failure) return reject(failure);
      resolve({ stdout: text(out), stderr: text(err), code: code !== null ? code : 128 + (os.constants.signals[signal] || 0) });
    });
    child.stdin.on('error', () => {}); // the child may exit without reading
    child.stdin.end(input);
  });
}

async function isExecutable(file) {
  try {
    if (!(await fsp.stat(file)).isFile()) return false;
    await fsp.access(file, fs.constants.X_OK);
    return true;
  } catch (e) { return false; }
}
function isExecutableSync(file) {
  try {
    if (!fs.statSync(file).isFile()) return false;
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch (e) { return false; }
}

const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD';
// Only extensions CreateProcessW or spawnPlan() can execute; Windows' default PATHEXT also lists
// script/MMC extensions (.js, .vbs, .wsf, .msc) that fail spawn().
const WIN_RUNNABLE = new Set(['.com', '.exe', '.bat', '.cmd']);
// Drive-qualified or UNC paths: path.win32.isAbsolute() also accepts drive-relative "\bin" and "/bin".
const isWinAbsolute = (p) => /^([A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/.test(p);
const unquoteWin = (d) => String(d).trim().replace(/^"(.*)"$/, '$1');

function envGet(env, name) {
  if (!env) return undefined;
  if (env[name]) return env[name];
  const want = name.toLowerCase();
  for (const key of Object.keys(env)) if (key.toLowerCase() === want && env[key]) return env[key];
  return undefined;
}

// Every file that could be `command`, best first. posix: one per PATH directory. win32: a name
// is tried as written when it already ends in a runnable PATHEXT entry, then with each of them
// added; the comparison ignores case, as the file system does.
function whichCandidates(command, pathVar, { platform = process.platform, pathExt = process.env.PATHEXT } = {}) {
  if (!command) return [];
  const path = pathOf(platform);
  const win = platform === 'win32';
  let names = [command];
  if (win) {
    const parsed = [...new Set(String(pathExt || DEFAULT_PATHEXT).split(';').map((e) => e.trim().toLowerCase()).filter((e) => WIN_RUNNABLE.has(e)))];
    const exts = parsed.length ? parsed : DEFAULT_PATHEXT.toLowerCase().split(';');
    const has = exts.includes(path.extname(command).toLowerCase());
    names = (has ? [command] : []).concat(exts.map((ext) => command + ext));
  }
  if (command.includes('/') || (win && /[\\:]/.test(command))) return (win ? isWinAbsolute(command) : path.isAbsolute(command)) ? names : [];
  const out = [];
  for (const rawDir of String(pathVar || '').split(path.delimiter)) {
    const dir = win ? unquoteWin(rawDir) : rawDir;
    if (win ? isWinAbsolute(dir) : path.isAbsolute(dir)) for (const name of names) out.push(path.join(dir, name)); // never "." or relative entries
  }
  return out;
}

// Absolute path of a command or null: a bare name looked up in `pathVar`, or an absolute path.
async function which(command, pathVar, { platform = process.platform, pathExt = process.env.PATHEXT, isFile = isExecutable } = {}) {
  for (const file of whichCandidates(command, pathVar, { platform, pathExt })) if (await isFile(file)) return file;
  return null;
}
// The same for callers that cannot wait.
function whichSync(command, pathVar, { platform = process.platform, pathExt = process.env.PATHEXT, isFile = isExecutableSync } = {}) {
  for (const file of whichCandidates(command, pathVar, { platform, pathExt })) if (isFile(file)) return file;
  return null;
}

// Every copy of a bare command on `pathVar`, the one that runs first in front.
async function whichAll(command, pathVar, { platform = process.platform, pathExt = process.env.PATHEXT, isFile = isExecutable } = {}) {
  const out = [];
  const dirs = new Set();
  for (const file of whichCandidates(command, pathVar, { platform, pathExt })) {
    const dir = pathOf(platform).dirname(file);
    if (!dirs.has(dir) && await isFile(file)) { dirs.add(dir); out.push(file); }
  }
  return out;
}

// Where installers and version managers put commands, for a login shell that does not say so
// (docs/research/agent-install.md). Used only when they exist, after everything else.
const POSIX_FALLBACKS = ['.opencode/bin', '.pi/agent/bin', '.npm-global/bin', '.volta/bin', '.bun/bin', '.asdf/shims', '.local/share/mise/shims',
  '.local/share/fnm/aliases/default/bin', 'Library/Application Support/fnm/aliases/default/bin'];

// The Node that nvm uses by default: its bin folder, or null.
async function nvmBin(home) {
  const root = P.join(home, '.nvm');
  const want = (await fsp.readFile(P.join(root, 'alias', 'default'), 'utf8').catch(() => '')).trim().replace(/^v/, '');
  const all = (await fsp.readdir(P.join(root, 'versions', 'node')).catch(() => [])).filter((v) => /^v\d+\.\d+\.\d+$/.test(v))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  const chosen = (/^\d/.test(want) && all.filter((v) => v === 'v' + want || v.startsWith(`v${want}.`)).pop()) || all.pop();
  return chosen ? P.join(root, 'versions', 'node', chosen, 'bin') : null;
}

// Windows has no login shell to ask: PATH as the server got it, then the folders where the
// agents' installers put their commands, when they exist.
async function windowsPath(env, isDir) {
  const W = P.win32;
  const home = envGet(env, 'USERPROFILE') || os.homedir();
  const appdata = envGet(env, 'APPDATA');
  const localappdata = envGet(env, 'LOCALAPPDATA');
  const extra = [
    W.join(home, '.local', 'bin'),
    appdata && W.join(appdata, 'npm'),
    localappdata && W.join(localappdata, 'Programs', 'claude'),
    // A running server does not see the PATH an installer just wrote to the registry.
    localappdata && W.join(localappdata, 'Programs', 'OpenAI', 'Codex', 'bin'),
    localappdata && W.join(localappdata, 'agy', 'bin'),
    localappdata && W.join(localappdata, 'qwen-code', 'bin'),
    localappdata && W.join(localappdata, 'Microsoft', 'WinGet', 'Links'),
    localappdata && W.join(localappdata, 'Volta', 'bin'),
    W.join(home, '.pi', 'agent', 'bin'),
    envGet(env, 'ProgramFiles') && W.join(envGet(env, 'ProgramFiles'), 'Kiro-Cli'),
    envGet(env, 'ProgramFiles') && W.join(envGet(env, 'ProgramFiles'), 'Git', 'cmd'),
    localappdata && W.join(localappdata, 'Programs', 'Git', 'cmd')
  ];
  const dirs = String(envGet(env, 'PATH') || '').split(W.delimiter).map(unquoteWin).filter(isWinAbsolute);
  for (const dir of extra) if (dir && isWinAbsolute(dir) && await isDir(dir)) dirs.push(dir);
  const seen = new Set();
  return dirs.filter((d) => { // the same folder is often listed twice, in another case, slash style or trailing "\"
    const key = d.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
    return !seen.has(key) && !!seen.add(key);
  }).join(W.delimiter);
}

const isDirectory = (dir) => fsp.stat(dir).then((s) => s.isDirectory(), () => false);

// The PATH of the user's login shell: services start with a minimal one, so tools installed
// under the home directory (nvm, bun, ~/.local/bin ...) would be missed.
function pathResolver(cfg, { platform = process.platform, isDir = isDirectory } = {}) {
  return cached(10 * 60 * 1000, async () => {
    // What the user installed through ghostdev comes first (agent-setup/own-tools.js).
    const own = [];
    for (const dir of ownPath(cfg, platform)) if (await isDir(dir)) own.push(dir);
    if (platform === 'win32') return own.concat(await windowsPath(cfg.env, isDir)).join(';');
    let login = [];
    if (cfg.loginPath) {
      const shell = /(^|\/)(bash|zsh)$/.test(cfg.env.SHELL || '') ? cfg.env.SHELL : 'bash';
      try {
        const env = { GHOSTDEV_ENV_PROBE: '1', HISTFILE: '/dev/null' };
        const r = await run(shell, ['-lic', 'printf "\\n__gd__%s\\n" "$PATH"'], { baseEnv: cfg.env, env, cwd: os.homedir(), timeout: 8000 });
        const found = r.stdout.match(/\n__gd__(.*)\n/);
        if (found) login = found[1].split(P.delimiter);
      } catch (e) { logLimited('login-path', e); }
    }
    const home = cfg.env.HOME || os.homedir();
    const defaults = [P.join(home, '.local/bin'), P.join(home, '.claude/local'), '/usr/local/bin', '/usr/bin', '/bin'];
    const fallbacks = [];
    for (const dir of [...POSIX_FALLBACKS.map((d) => P.join(home, d)), await nvmBin(home)]) if (dir && await isDir(dir)) fallbacks.push(dir);
    const dirs = own.concat(login, String(cfg.env.PATH || '').split(P.delimiter), defaults, fallbacks);
    return [...new Set(dirs.filter((d) => P.isAbsolute(d)))].join(P.delimiter); // never "." or relative entries
  });
}

module.exports = { run, which, whichSync, whichAll, killTree, spawnPlan, pathResolver, windowsPath, cleanEnv, envGet, SECRET_ENV };
