'use strict';
// Runs git, gh and the AI command: argv only (never a shell), raw bytes out, bounded memory, and
// timeouts that also reach grandchildren (ssh, hooks).
const { spawn } = require('child_process');
const P = require('path');
const { killTree, whichSync, spawnPlan, contained } = require('../../lib/exec');

const KILL_GRACE_MS = 3000; // SIGTERM lets git remove its lock files; SIGKILL is the fallback
const PIPE_GRACE_MS = 1000;

// Secrets of the server process must not reach hooks, ssh wrappers or AI tools, and children
// are not part of whatever tmux, systemd or Claude Code session the server was started from.
const SECRET_ENV = ['GHOSTDEV_TELEGRAM_TOKEN', 'TELEGRAM_BOT_TOKEN', 'GHOSTDEV_BASIC_AUTH', 'GHOSTDEV_PROXMOX_TOKEN_SECRET', 'GHOSTDEV_RELAY_TOKEN', 'GHOSTDEV_AUTH_PROXY_SECRET'];
const PARENT_ENV = ['TMUX', 'TMUX_PANE', 'NOTIFY_SOCKET', 'INVOCATION_ID', 'JOURNAL_STREAM', 'CLAUDECODE', 'CLAUDE_PID',
  'CLAUDE_EFFORT', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SSE_PORT',
  'CLAUDE_CODE_EXECPATH', 'CLAUDE_CODE_CHILD_NOTES_DIR', 'CLAUDE_CODE_SESSION_ATTENDED', 'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_CODE_STARTER_READS_FOLDER_SETTINGS', 'CLAUDE_CODE_PERSONS_COREDUMP_FILTER'];
// Inherited repository pointers and diff tweaks would silently change what every command does.
const GIT_ENV = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR', 'GIT_NAMESPACE', 'GIT_PREFIX', 'GIT_EXTERNAL_DIFF', 'GIT_DIFF_OPTS', 'GIT_LITERAL_PATHSPECS',
  'GIT_GLOB_PATHSPECS', 'GIT_NOGLOB_PATHSPECS', 'GIT_ICASE_PATHSPECS'];

function childEnv(base) {
  const env = Object.assign({}, base);
  for (const name of [...SECRET_ENV, ...PARENT_ENV, ...GIT_ENV]) delete env[name];
  return Object.assign(env, {
    LC_ALL: 'C.UTF-8', LANGUAGE: 'C', NO_COLOR: '1', PAGER: 'cat', GIT_PAGER: 'cat',
    // Nothing may stop to ask a question: no terminal prompt, no askpass, no editor.
    GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '', SSH_ASKPASS_REQUIRE: 'never',
    GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true', GIT_MERGE_AUTOEDIT: 'no',
    GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_PAGER: 'cat'
  });
}

// Resolves with { code, stdout, stderr, output, truncated, timedOut } (Buffers; `output` is both
// streams in arrival order). Rejects only when the program cannot be started.
// `hooks`: it may run programs of the user's, which a timeout has to reach on Windows too, where
// that takes one more process: not for the reads, which are many and run none.
function run(cmd, args, { cwd, env, input, hooks = false, timeout = 30000, maxBytes = 16 << 20 } = {}) {
  return new Promise((resolve, reject) => {
    // `detached` gives the child its own session: without a controlling terminal nothing can
    // block on a password prompt, and the whole process group can be signalled.
    // Windows: `detached` would open a console window, killTree() needs no group there, and a
    // batch file (gh.cmd, claude.cmd) only starts through cmd.exe, which spawnPlan() arranges.
    let child;
    try {
      let plan = spawnPlan(cmd, args);
      if (hooks) plan = contained(plan, { keep: true, env });
      child = spawn(plan.file, plan.args, Object.assign({ cwd, env }, process.platform === 'win32' ? { windowsHide: true } : { detached: true }, plan.options));
    } catch (e) { return reject(e); }
    const stdout = [], stderr = [], output = [];
    let size = 0, truncated = false, timedOut = false, settled = false;
    let killTimer = null, pipeTimer = null;

    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      killTimer = killTree(child, { grace: KILL_GRACE_MS });
    };
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeout);
    const clearTimers = () => { clearTimeout(timer); clearTimeout(killTimer); clearTimeout(pipeTimer); };

    const collect = (list) => (chunk) => {
      if (truncated) return;
      if (size + chunk.length > maxBytes) {
        truncated = true;
        chunk = chunk.subarray(0, maxBytes - size);
        stop();
      }
      size += chunk.length;
      list.push(chunk);
      output.push(chunk);
    };
    child.stdout.on('data', collect(stdout));
    child.stderr.on('data', collect(stderr));

    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearTimers();
      if (timedOut || truncated) killTree(child);
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ code: code === null ? -1 : code, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr), output: Buffer.concat(output), truncated, timedOut });
    };
    child.on('error', (e) => { settled = true; clearTimers(); reject(e); });
    child.on('close', finish);
    // A hook that leaves a background process holding the pipes must not hang the request.
    child.on('exit', (code) => { pipeTimer = setTimeout(() => finish(code), PIPE_GRACE_MS); });

    child.stdin.on('error', () => {}); // the child may exit without reading
    child.stdin.end(input);
  });
}

// The shared lookup of lib/exec.js, for callers here that cannot wait.
const which = (name, env, extraDirs = []) => whichSync(name, [env.PATH || ''].concat(extraDirs).join(P.delimiter));

module.exports = { run, which, childEnv };
