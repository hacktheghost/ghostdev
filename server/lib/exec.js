'use strict';
// Process execution without a shell, and the environment handed to child processes.
const fs = require('fs');
const os = require('os');
const P = require('path');
const { spawn } = require('child_process');
const { cached, logLimited } = require('./util');

const fsp = fs.promises;

// Same list config/ghostdev-ttyd strips: service secrets must not reach terminals or tools.
const SECRET_ENV = ['GHOSTDEV_BASIC_AUTH', 'GHOSTDEV_TELEGRAM_TOKEN', 'TELEGRAM_BOT_TOKEN', 'GHOSTDEV_PROXMOX_TOKEN_SECRET'];
// The agent token of a surrounding ghostdev session (a server run from inside a workspace).
const PARENT_TOKEN = 'GHOSTDEV_TOKEN';
// Markers of a surrounding tmux, systemd unit or Claude Code session: children are not nested.
const PARENT_ENV = [
  'TMUX', 'TMUX_PANE', 'NOTIFY_SOCKET', 'INVOCATION_ID', 'JOURNAL_STREAM', 'CLAUDECODE', 'CLAUDE_PID', 'CLAUDE_EFFORT', 'AI_AGENT',
  'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SSE_PORT',
  'CLAUDE_CODE_EXECPATH', 'CLAUDE_CODE_CHILD_NOTES_DIR', 'CLAUDE_CODE_SESSION_ATTENDED', 'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_CODE_STARTER_READS_FOLDER_SETTINGS', 'CLAUDE_CODE_PERSONS_COREDUMP_FILTER', PARENT_TOKEN
];

function cleanEnv(env) {
  const out = Object.assign({}, env);
  for (const name of SECRET_ENV.concat(PARENT_ENV)) delete out[name];
  return out;
}

// Run `cmd args` and resolve { stdout, stderr, code }. Rejects only when the process cannot be
// started, times out or prints more than maxBuffer; a non-zero exit resolves normally.
// `env` is merged over the server environment. encoding 'buffer' returns Buffers.
function run(cmd, args = [], options = {}) {
  const { cwd, timeout = 60000, maxBuffer = 8 << 20, input, env, baseEnv = process.env, encoding = 'utf8' } = options;
  return new Promise((resolve, reject) => {
    let child;
    try {
      // Own process group, so a timeout also stops helpers such as ssh or git hooks.
      child = spawn(cmd, args, { cwd, env: cleanEnv(Object.assign({}, baseEnv, env)), detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) { return reject(e); }
    const out = [], err = [];
    let size = 0, failure = null;
    const stop = (error) => {
      failure = failure || error;
      try { process.kill(-child.pid, 'SIGKILL'); } catch (e) { child.kill('SIGKILL'); }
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

// Absolute path of a command: a bare name looked up in `pathVar`, or an absolute path.
async function which(command, pathVar) {
  if (!command) return null;
  if (command.includes('/')) return P.isAbsolute(command) && await isExecutable(command) ? command : null;
  for (const dir of String(pathVar || '').split(':')) {
    if (P.isAbsolute(dir) && await isExecutable(P.join(dir, command))) return P.join(dir, command);
  }
  return null;
}

// The PATH of the user's login shell: services start with a minimal one, so tools installed
// under the home directory (nvm, bun, ~/.local/bin ...) would be missed.
function pathResolver(cfg) {
  return cached(10 * 60 * 1000, async () => {
    let login = [];
    if (cfg.loginPath) {
      const shell = /(^|\/)(bash|zsh)$/.test(cfg.env.SHELL || '') ? cfg.env.SHELL : 'bash';
      try {
        const env = { GHOSTDEV_ENV_PROBE: '1', HISTFILE: '/dev/null' };
        const r = await run(shell, ['-lic', 'printf "\\n__gd__%s\\n" "$PATH"'], { baseEnv: cfg.env, env, cwd: os.homedir(), timeout: 8000 });
        const found = r.stdout.match(/\n__gd__(.*)\n/);
        if (found) login = found[1].split(':');
      } catch (e) { logLimited('login-path', e); }
    }
    const home = cfg.env.HOME || os.homedir();
    const defaults = [P.join(home, '.local/bin'), P.join(home, '.claude/local'), '/usr/local/bin', '/usr/bin', '/bin'];
    const dirs = login.concat(String(cfg.env.PATH || '').split(':'), defaults);
    return [...new Set(dirs.filter((d) => P.isAbsolute(d)))].join(':'); // never "." or relative entries
  });
}

module.exports = { run, which, pathResolver, cleanEnv, SECRET_ENV };
