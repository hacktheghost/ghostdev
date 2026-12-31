'use strict';
// Installing and updating agent CLIs: what would be done here and why (preflight), the terminal
// that holds the command, how it ended, and ghostdev's private Node.
//
// The terminal is the user's: the command is typed and Enter is theirs. It is followed by one
// more, which prints how it ended; that line on the screen is how the server knows. A user who
// removes it, or closes the terminal, loses nothing: what is installed is looked at again.
const os = require('os');
const { HttpError } = require('../http');
const { sleep, logLimited } = require('../util');
const { interactiveArgv, shellEnv } = require('../shells');
const { CATALOG } = require('./catalog');
const { planSetup } = require('./plan');
const { classify, tail } = require('./classify');
const { ownDirs, syncLaunchers } = require('./own-tools');
const { createRuntime } = require('./runtime');
const { createFacts, machineOf } = require('./facts');

const ACTIONS = ['install', 'update'];
const METHODS = ['vendor', 'winget', 'npm', 'npm-user', 'npm-private', 'brew', 'manager', 'self'];
const DONE_RE = /^\[ghostdev\] exit (\d+)\s*$/m;
const POLL_MS = 1000;
const WATCH_MS = 3 * 3600 * 1000;
const KEEP = 12; // finished runs

// The command as it is typed, with the report of its status behind it.
function typedLine(shell, command) {
  const name = String(shell.file).replace(/^.*[\\/]/, '').toLowerCase().replace(/\.exe$/, '');
  if (['pwsh', 'powershell'].includes(name)) return `$global:LASTEXITCODE = 0; ${command}; "\`n[ghostdev] exit $(if ($?) { [int]$LASTEXITCODE } else { 1 })"`;
  if (['bash', 'zsh', 'sh', 'dash', 'ksh'].includes(name)) return `${command}; printf '\\n[ghostdev] exit %s\\n' $?`;
  return command;
}

function createAgentSetup({ cfg, agents, resolvePath, terminal, shells, events = null, sessionsOf = () => [], engines, describe, forget, registry = null, ask = true,
  platform = process.platform, machine = machineOf(platform), pollMs = POLL_MS }) {
  const dirs = ownDirs(cfg.stateDir, platform);
  const runs = new Map(); // session -> run
  let stopped = false;
  let runtimeGone = null;

  const emit = () => { if (events && !stopped) state().then((s) => events.emit('agent-setup', s)).catch((e) => logLimited('agent-setup', e)); };
  const runtime = createRuntime({ dirs, env: cfg.env, machine, resolvePath, changed: emit });
  const facts = createFacts({ cfg, dirs, runtime, machine, resolvePath, searchPath: agents.searchPath, engines, sessionsOf, registry, ask });

  const known = () => agents.builtins().filter((d) => d.setup && CATALOG[d.id]);
  const require_ = (id) => {
    const def = typeof id === 'string' ? known().find((d) => d.id === id) : null;
    if (!def) throw new HttpError(400, 'unknown agent', { code: 'agent.unknown', params: {} });
    return def;
  };
  const checkAction = (action) => {
    if (!ACTIONS.includes(action)) throw new HttpError(400, 'action must be install or update', { code: 'agentSetup.action', params: {} });
  };
  const checkMethod = (method) => {
    if (method != null && !METHODS.includes(method)) throw new HttpError(400, 'unknown method', { code: 'agentSetup.method', params: {} });
  };
  const wanted = () => known().map((d) => ({ id: d.id, command: d.command, npm: CATALOG[d.id].npm }));

  // Look again at what is on disk: the launchers, the PATH, what was cached about either.
  async function refresh() {
    await syncLaunchers(dirs, wanted(), platform).catch((e) => logLimited('agent-launchers', e));
    resolvePath.invalidate?.();
    facts.forget();
    forget();
  }

  async function plan(def, action, method) {
    const now = await describe(def, false);
    const result = planSetup(def, action, await facts.of(def, { problem: now.problem }), { method });
    if (!result) throw new HttpError(400, `${def.name} has no ${action} command on this system`, { code: 'agentSetup.noCommand', params: { agent: def.name, action } });
    return result;
  }

  async function preflight({ id, action = 'install', method = null, refresh: again = false } = {}) {
    const def = require_(id);
    checkAction(action);
    checkMethod(method);
    if (again) await refresh();
    return plan(def, action, method);
  }

  async function freeName(id) {
    const taken = new Set((await terminal.list()).map((s) => s.name));
    for (let n = 1; n <= 20; n++) {
      const name = `g-setup-${id}${n > 1 ? '-' + n : ''}`;
      if (!taken.has(name)) return name;
    }
    throw new HttpError(409, 'too many setup terminals are open', { code: 'agentSetup.tooMany', params: {} });
  }

  // The commands are written for a POSIX shell or for PowerShell, whatever the default shell is.
  async function shellFor() {
    const all = await shells();
    if (platform !== 'win32') return all.default;
    return all.shells.find((s) => s.id === 'pwsh') || all.shells.find((s) => s.id === 'powershell') || all.default;
  }

  async function prepare({ id, action, method = null } = {}) {
    const def = require_(id);
    checkAction(action);
    checkMethod(method);
    const chosen = await plan(def, action, method);
    if (chosen.needsRuntime || (chosen.method === 'npm-private' && !await runtime.installed())) {
      throw new HttpError(409, `${def.name} needs ghostdev's own Node first`, { code: 'agentSetup.needsRuntime', params: { agent: def.name } });
    }
    const before = await describe(def, false);
    const shell = await shellFor();
    const session = await freeName(def.id);
    const path = await resolvePath();
    const cwd = cfg.env.HOME || os.homedir();
    if (platform === 'win32') {
      const argv = interactiveArgv(shell);
      await terminal.newSession(session, argv.length > 1 ? argv : [argv[0], '-i'], { cwd, env: Object.assign(shellEnv(shell), { PATH: path }) });
    } else {
      // Not a login shell: /etc/profile would rebuild PATH, and the command would run with
      // another npm or Node than the ones that were looked at.
      await terminal.newSession(session, ['/usr/bin/env', `PATH=${path}`, shell.file, '-i'], { cwd, env: shellEnv(shell) });
    }
    try {
      await sleep(250); // let the shell draw its prompt, so the line is not echoed twice
      await terminal.send({ s: session, text: typedLine(shell, chosen.command) }); // no `enter`: the user runs it
    } catch (e) {
      await terminal.kill(session).catch(() => {});
      throw e;
    }
    const entry = {
      session, agent: def.id, name: def.name, action, method: chosen.method, command: chosen.command, docs: chosen.docs, state: 'open',
      startedAt: Date.now(), endedAt: null, exit: null, version: null, cause: null, params: {}, also: [], detail: '', others: [], had: before.available && !before.problem
    };
    runs.set(session, entry);
    for (const old of [...runs.values()].filter((r) => r.state !== 'open').slice(0, -KEEP)) runs.delete(old.session);
    watch(entry).catch((e) => logLimited('agent-setup-watch', e));
    emit();
    return { session, command: chosen.command, action, agent: def.id };
  }

  async function watch(entry) {
    let last = '';
    while (!stopped && runs.get(entry.session) === entry && Date.now() - entry.startedAt < WATCH_MS) {
      await new Promise((resolve) => { setTimeout(resolve, pollMs).unref(); });
      let text;
      try { text = (await terminal.peek(entry.session, 200)).text; } catch (e) {
        if (e.status !== 404 && !(e.extra && e.extra.code === 'session.notFound')) continue;
        return finish(entry, null, last);
      }
      last = text;
      const done = DONE_RE.exec(text);
      if (done) return finish(entry, Number(done[1]), text.slice(0, done.index));
    }
  }

  async function finish(entry, exit, output) {
    const def = require_(entry.agent);
    entry.state = 'checking';
    emit();
    await refresh();
    const now = await describe(def, true);
    const works = now.available && !now.problem;
    Object.assign(entry, { exit, version: now.installed, endedAt: Date.now() });
    // The state is set last: whoever sees it finds the rest in place.
    let ending = 'failed';
    if (exit === null) ending = works && !entry.had ? 'ok' : 'closed'; // the terminal was closed: nothing is claimed
    else if (works && (exit === 0 || !entry.had)) ending = 'ok';
    else {
      const seen = classify(output);
      // It ended well and still does not start: what it says then is the reason.
      const why = exit === 0 && now.problem ? { cause: now.problem.code, params: now.problem.params, also: [] }
        : exit === 130 ? { cause: 'cancelled', params: {}, also: [] }
          : exit === 0 && seen.cause === 'unknown' ? { cause: 'notOnPath', params: { command: def.command }, also: [] } : seen;
      Object.assign(entry, why, { detail: [tail(output, 40), exit === 0 && now.problem ? now.problem.detail : ''].filter(Boolean).join('\n') });
      try {
        const next = await plan(def, entry.action, null);
        // The best way for the machine as it is now goes first, then the others that can work.
        entry.others = [...(next.blocked ? [] : [next.method]), ...next.others].filter((m) => m !== entry.method);
      } catch (e) { /* no other way */ }
    }
    entry.state = ending;
    emit();
  }

  const publicRun = ({ had, ...run }) => run;
  async function state() {
    return { runs: [...runs.values()].map(publicRun), runtime: Object.assign(await runtime.view(), { agents: await onRuntime() }) };
  }

  // The agents installed on the private Node.
  async function onRuntime() {
    const present = await syncLaunchers(dirs, wanted(), platform).catch(() => []);
    return known().filter((d) => present.includes(d.command)).map((d) => ({ id: d.id, name: d.name, sessions: sessionsOf(d.id) }));
  }

  async function runtimeAction({ action, id = null } = {}) {
    if (action === 'install') {
      const def = require_(id);
      const range = (CATALOG[def.id].npm && (await engines(def)).engines) || CATALOG[def.id].engines;
      if (!runtime.pick(range)) throw new HttpError(400, 'there is no official Node build for this machine', { code: 'agentRuntime.noBuild', params: { arch: machine.arch } });
      runtime.start(range).then(async () => { await refresh(); emit(); }).catch((e) => logLimited('agent-runtime', e));
    } else if (action === 'cancel') await runtime.cancel();
    else if (action === 'remove') {
      const used = (await onRuntime()).filter((a) => a.sessions.length);
      if (used.length) {
        throw new HttpError(409, 'sessions are running on it', { code: 'agentRuntime.inUse', params: { agents: used.map((a) => a.name).join(', ') } });
      }
      await runtime.remove();
      if (runtimeGone) await runtimeGone(); // the versions ghostdev keeps that ran on it
      await refresh();
      emit();
    } else throw new HttpError(400, 'action must be install, cancel or remove', { code: 'agentRuntime.action', params: {} });
    return state();
  }

  return {
    preflight, prepare, state, refresh, runtime: runtimeAction,
    // For lib/software, which installs without a terminal.
    parts: { dirs, runtime, facts, machine, plan, engines },
    dismiss({ session } = {}) {
      if (runs.has(session)) { runs.delete(session); emit(); }
      return { ok: true };
    },
    onRuntimeGone(fn) { runtimeGone = fn; },
    stop() { stopped = true; return runtime.cancel(); }
  };
}

module.exports = { createAgentSetup, typedLine };
