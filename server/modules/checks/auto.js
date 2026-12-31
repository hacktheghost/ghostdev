'use strict';
// The loop without anybody watching: checks after an agent's turn (and telling the agent about
// failures), and the gate on marking a task done.

const DEBOUNCE_MS = 2000;
const MAX_FEEDBACK = 5;    // failures in a row an agent is told about
const RETRY_MS = 5000;
const RETRIES = 24;
// Reasons not to type now that may pass; anything else means the agent is gone or at work.
const WAIT = new Set(['busy', 'active', 'draft', 'scrolling', 'dialog', 'approval', 'perms', 'bash-mode']);

const arg = (name) => (/^[\w.-]+$/.test(name) ? name : `"${name}"`);

const REASONS = {
  failing: (p) => `"${p.name}" failed${p.exitCode === null ? '' : ` (exit ${p.exitCode})`}: read the output with ` +
    `\`ghostdev checks ${arg(p.name)}\`, fix it, then run \`ghostdev check ${arg(p.name)}\``,
  notRun: (p) => `"${p.name}" has not run since the last change: run \`ghostdev check ${arg(p.name)}\``,
  started: (p) => `"${p.name}" had not run since the last change and has been started: wait for it with \`ghostdev check ${arg(p.name)}\``,
  running: (p) => `"${p.name}" is still running: wait for it with \`ghostdev check ${arg(p.name)}\``
};

// What an agent reads about a failed check: one single-quoted word, so that should it ever reach
// a shell instead of the agent, it runs nothing.
function feedbackText(run) {
  const why = run.status === 'timeout' ? `timed out after ${run.timeoutSec} s` : run.exitCode === null ? 'did not run' : `exit ${run.exitCode}`;
  const tail = run.outputTail.split('\n').slice(-30).join('\n').slice(-2000);
  const text = `[ghostdev] The check "${run.name}" failed after your turn (${why}). Fix it, then run: ghostdev check ${arg(run.name)}\n` +
    `Last output:\n${tail}`;
  return `'${text.replace(/'/g, '’').replace(/\\+$/, '')}'`;
}

// ctx: { app, config, runner, history, prints, lastOf(log, check), matches(run, tree), debounceMs }
function createAuto({ app, config, runner, history, prints, lastOf, matches, debounceMs }) {
  const delay = debounceMs !== undefined ? debounceMs : Number(app.cfg.env.GHOSTDEV_CHECK_DEBOUNCE_MS) || DEBOUNCE_MS;
  const retryMs = Math.min(RETRY_MS, delay * 2 + 100);
  const timers = new Map();  // workspace -> pending run after a turn
  const turns = new Map();   // session -> when its latest turn began
  const busy = new Set();    // sessions without hooks that were seen working
  const streaks = new Map(); // "workspace check" -> failures in a row after turns
  let stopped = false;

  const failed = (e) => console.error(`[checks] ${e.message}`);
  const cancel = (ws) => {
    clearTimeout(timers.get(ws));
    timers.delete(ws);
  };
  function turnEnded(ws, session) {
    cancel(ws);
    if (!stopped) timers.set(ws, setTimeout(() => { timers.delete(ws); afterTurn(ws, session).catch(failed); }, delay).unref());
  }

  const automatic = (ws) => config.of(ws.projectId).checks.filter((c) => c.when === 'onStop');

  async function afterTurn(id, session) {
    const ws = app.workspaces.get(id);
    if (!ws || ws.status !== 'ready' || !ws.projectId) return;
    const checks = automatic(ws);
    if (!checks.length) return;
    const sessions = await app.sessions.list();
    if (sessions.some((s) => s.workspaceId === id && (s.state === 'busy' || s.state === 'perms'))) return; // at work again
    const tree = await prints.of(id, { fresh: true });
    const log = await history.open(id);
    for (const check of checks) {
      const last = lastOf(log, check.id);
      if (!last || !matches(last, tree)) runner.start({ ws: id, check, trigger: 'onStop', session });
    }
  }

  async function tell(run, text, attempt = 0) {
    // Not once the agent has been given something else to do, nor about code changed since.
    if (stopped || !app.workspaces.get(run.ws) || (turns.get(run.session) || 0) > run.startedAt) return;
    if (!matches(run, await prints.of(run.ws, { fresh: true }))) return;
    const result = await app.sessions.deliver({ s: run.session, text });
    if (!result.delivered && WAIT.has(result.reason) && attempt < RETRIES) {
      setTimeout(() => tell(run, text, attempt + 1).catch(failed), retryMs).unref();
    }
  }

  // After every finished run.
  function report(run) {
    const key = `${run.ws} ${run.check}`;
    if (run.status === 'passed') return void streaks.delete(key);
    const ws = app.workspaces.get(run.ws);
    if (run.trigger !== 'onStop' || run.canceled || !ws) return;
    const count = (streaks.get(key) || 0) + 1;
    streaks.set(key, count);
    if (count === 1) {
      app.notify({
        level: 'error', workspaceId: run.ws, title: `Check failed: ${run.name}`, body: run.lastLine || run.status,
        code: 'check.failed', params: { check: run.check, name: run.name, run: run.id, exitCode: run.exitCode }
      });
    }
    if (run.session && count <= MAX_FEEDBACK && config.of(ws.projectId).feedback) tell(run, feedbackText(run)).catch(failed);
  }

  // A task is done only when every required check passed on the code as it is now.
  async function gate({ workspaceId }) {
    const ws = workspaceId ? app.workspaces.get(workspaceId) : null;
    if (!ws || !ws.projectId || (ws.status !== 'ready' && ws.status !== 'error')) return;
    const wanted = config.of(ws.projectId).checks.filter((c) => c.required || c.when === 'beforeDone');
    if (!wanted.length) return;
    const tree = await prints.of(ws.id, { fresh: true });
    const log = await history.open(ws.id);
    const problems = [];
    for (const check of wanted) {
      const last = lastOf(log, check.id);
      let why = null;
      if (runner.pendingOf(ws.id, check.id)) why = 'running';
      else if (!last || !matches(last, tree)) {
        why = check.when === 'manual' ? 'notRun' : 'started';
        if (why === 'started') runner.start({ ws: ws.id, check, trigger: 'beforeDone' });
      } else if (last.status !== 'passed') why = 'failing';
      if (why && check.required) problems.push({ check: check.id, name: check.name, why, exitCode: last ? last.exitCode : null });
    }
    if (!problems.length) return;
    const message = `Not done yet, required check ${problems.map((p) => REASONS[p.why](p)).join('; and ')}. Then mark the task done again.`;
    throw new app.HttpError(409, message, {
      blockedByChecks: true, checks: problems, code: 'check.blocking', params: { checks: problems.map((p) => p.name) }
    });
  }

  app.beforeComplete.add(gate);
  app.hooks.on((session, event) => {
    if (!session.workspaceId || event.agent_id) return;
    if (event.hook_event_name === 'UserPromptSubmit') {
      turns.set(session.session, Date.now());
      cancel(session.workspaceId);
    } else if (event.hook_event_name === 'Stop') {
      // Background agents will wake Claude up: the turn is not over yet.
      const tasks = Array.isArray(event.background_tasks) ? event.background_tasks : [];
      if (tasks.every((t) => t && t.type === 'shell')) turnEnded(session.workspaceId, session.session);
    }
  });
  // Agents without hooks: their own record or the activity detector says when they stop.
  app.events.on('sessions', (list) => {
    for (const s of list) {
      if (!s.workspaceId || (s.source !== 'activity' && s.source !== 'log')) continue;
      if (s.state === 'busy') busy.add(s.name);
      else if (busy.delete(s.name)) turnEnded(s.workspaceId, s.name);
    }
  });

  return {
    report,
    forget: cancel,
    // About to check what a turn left. A project without automatic checks waits for nothing.
    waiting(id) {
      const ws = timers.has(id) ? app.workspaces.get(id) : null;
      return !!ws && !!ws.projectId && automatic(ws).length > 0;
    },
    stop() {
      stopped = true;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    }
  };
}

module.exports = { createAuto, feedbackText };
