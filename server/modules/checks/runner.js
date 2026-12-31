'use strict';
// Runs check commands like setup commands run (a login shell, then bash -c; on Windows the
// default shell), in the workspace folder, each in a process group of its own (on Windows in a
// Job Object, see contained()): one at a time per workspace, a few in all.
const { spawn } = require('child_process');
const crypto = require('crypto');
const { cleanEnv, killTree, contained } = require('../../lib/exec');
const { createShellRegistry, commandSpawn } = require('../../lib/shells');

const KILL_GRACE_MS = 3000;
const PIPE_GRACE_MS = 1000;
const LIVE_BYTES = 64 << 10; // kept while running; less is stored
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|[\x00-\x08\x0b\x0c\x0e-\x1a]/g;

// The last `max` bytes of output, without colour codes, starting at a line.
function tailOf(chunks, total, max) {
  let text = Buffer.concat(chunks).toString('utf8').replace(ANSI, '').replace(/[^\n]*\r(?!\n)/g, '');
  const cut = total > max || Buffer.byteLength(text) > max;
  if (cut) {
    text = Buffer.from(text).subarray(-max).toString('utf8');
    text = text.slice(text.indexOf('\n') + 1);
  }
  return { outputTail: text, truncated: cut };
}

// How to start `command` with the session's PATH: { file, args, options } for spawn.
async function checkSpawn(command, env, { platform = process.platform, shells = null, host, isFile } = {}) {
  if (platform !== 'win32') {
    return {
      file: 'bash', args: ['-l', '-c', 'export PATH="$1"; exec bash -c "$2"', 'ghostdev-check', env.PATH, command],
      options: { detached: true } // a process group, for killTree
    };
  }
  const found = await (shells || createShellRegistry({ env: Object.assign({}, process.env, env), platform }))();
  const plan = contained(commandSpawn(found.default, command), { env, platform, host, isFile });
  return Object.assign(plan, { options: Object.assign({ windowsHide: true }, plan.options) });
}

const lastLineOf = (text) => text.trimEnd().split('\n').pop().slice(0, 200);

// ctx: { save(run), prepare(run) -> { cwd, env }, seal(run) (after the command, before its result
//        is published), done(run) (after it), outputBytes, parallel }
function createRunner({ save, prepare, seal, done, outputBytes, parallel }) {
  const queue = [];         // runs waiting, oldest first
  const active = new Map(); // workspace -> { run, stop(reason), output() }
  let stopped = false;

  const pendingOf = (ws, check) => {
    const current = active.get(ws);
    if (current && current.run.check === check && current.run.endedAt === null) return current.run;
    return queue.find((r) => r.ws === ws && r.check === check) || null;
  };

  function pump() {
    for (let i = 0; i < queue.length && active.size < parallel && !stopped; i++) {
      const run = queue[i];
      if (active.has(run.ws)) continue;
      queue.splice(i--, 1);
      execute(run);
    }
  }

  function finish(run, fields) {
    Object.assign(run, fields, { endedAt: Date.now() });
    run.durationMs = run.endedAt - (run.startedAt || run.at);
    run.lastLine = lastLineOf(run.outputTail);
    if (!stopped) save(run); // what a stopping server cuts short is settled at the next start
  }

  async function execute(run) {
    const chunks = [];
    let size = 0, total = 0, reason = null, child = null;
    const job = {
      run,
      output: () => tailOf(chunks, total, outputBytes),
      stop(why) {
        if (reason) return;
        reason = why;
        if (!child) return;
        if (why === 'shutdown') return void killTree(child); // there is no time to be polite
        killTree(child, { grace: KILL_GRACE_MS });
      }
    };
    active.set(run.ws, job);
    const collect = (chunk) => {
      chunks.push(chunk);
      size += chunk.length;
      total += chunk.length;
      while (size > LIVE_BYTES && chunks.length > 1) size -= chunks.shift().length;
    };
    let timer = null;
    try {
      const { cwd, env } = await prepare(run);
      const plan = await checkSpawn(run.command, env);
      if (!reason) {
        run.status = 'running';
        run.startedAt = Date.now();
        save(run);
        const code = await new Promise((resolve, reject) => {
          child = spawn(plan.file, plan.args, Object.assign({ cwd, env: cleanEnv(env), stdio: ['ignore', 'pipe', 'pipe'] }, plan.options));
          child.stdout.on('data', collect);
          child.stderr.on('data', collect);
          timer = setTimeout(() => job.stop('timeout'), run.timeoutSec * 1000).unref();
          child.on('error', reject);
          // Background processes holding the pipes must not keep the run going.
          child.on('exit', () => setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); }, PIPE_GRACE_MS).unref());
          child.on('close', (exit, signal) => resolve(exit !== null ? exit : signal));
        });
        killTree(child); // nothing is left behind; on Windows contained() has seen to it
        run.exitCode = typeof code === 'number' ? code : null;
        run.signal = typeof code === 'number' ? null : code;
        if (!stopped) await seal(run);
      }
      const status = reason === 'timeout' ? 'timeout' : reason ? 'error' : run.exitCode === 0 ? 'passed' : 'failed';
      finish(run, Object.assign(job.output(), { status }, reason === 'cancel' && { canceled: true }));
    } catch (e) {
      finish(run, Object.assign(job.output(), { status: 'error', error: e.message }));
    } finally {
      clearTimeout(timer);
      // A server that is stopping does not report on what it cut short.
      if (!stopped) await done(run).catch((e) => console.error(`[checks] ${e.message}`));
      active.delete(run.ws);
      pump();
    }
  }

  return {
    pendingOf,
    working: (ws) => active.has(ws) || queue.some((r) => r.ws === ws),
    // The run of `check` waiting or running in workspace `ws`, or a new one.
    start({ ws, check, trigger, session = null }) {
      const pending = pendingOf(ws, check.id);
      if (pending) return pending;
      const run = {
        id: crypto.randomBytes(8).toString('hex'), ws, check: check.id, name: check.name, command: check.command,
        timeoutSec: check.timeoutSec, trigger, session, status: 'queued', at: Date.now(), startedAt: null, endedAt: null,
        durationMs: null, exitCode: null, signal: null, outputTail: '', truncated: false, lastLine: ''
      };
      queue.push(run);
      save(run);
      pump();
      return run;
    },
    // Output so far of a run that has not finished.
    live(run) {
      const job = active.get(run.ws);
      return job && job.run.id === run.id ? Object.assign({}, run, job.output()) : run;
    },
    cancel(ws, id) {
      const at = queue.findIndex((r) => r.ws === ws && r.id === id);
      if (at >= 0) {
        const [run] = queue.splice(at, 1);
        finish(run, { status: 'error', canceled: true });
        return run;
      }
      const job = active.get(ws);
      if (!job || job.run.id !== id) return null;
      job.stop('cancel');
      return job.run;
    },
    cancelWorkspace(ws) {
      for (let i = queue.length - 1; i >= 0; i--) if (queue[i].ws === ws) queue.splice(i, 1);
      const job = active.get(ws);
      if (job) job.stop('cancel');
    },
    stop() {
      stopped = true;
      queue.length = 0;
      for (const job of active.values()) job.stop('shutdown');
    }
  };
}

module.exports = { createRunner, checkSpawn };
