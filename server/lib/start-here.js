'use strict';
// `ghostdev agent start` in a terminal that is open already: an agent with the environment, the
// hooks and the key it would have in a session ghostdev opens. The server writes the launch folder
// (launch.js) and the command runs it there, so nothing of it is in an argument or in an answer.
const fsp = require('fs').promises;
const P = require('path');
const { HttpError, readJson } = require('./http');
const { isLocal } = require('./hooks');
const { SESSION_RE } = require('./launches');

const WRAPPER = P.join(__dirname, 'run-agent.sh');

const fail = (status, message, code, params = {}) => new HttpError(status, message, { code, params });

function createStartHere({ cfg, tmux, launches, launcher, agents, workspaces, guard, hooks, tracker, restore, changed }) {
  // The terminal one of these processes runs in: { session, pane }.
  async function terminalOf(pids) {
    const wanted = new Set(pids);
    for (const [name, own] of await tmux.panePids()) {
      if (!own.some((pid) => wanted.has(Number(pid)))) continue;
      tmux.list.invalidate();
      const session = (await tmux.list()).find((s) => s.name === name);
      if (session) return { session, pane: session.panes.find((p) => wanted.has(Number(p.pid))) || session.panes[0] };
    }
    throw fail(409, 'this terminal is not one of ghostdev\'s: open one there (Sessions, +) and run it in it', 'here.noTerminal');
  }

  // body: { agent, permission?, model?, cwd, pids: the asking process and those above it }
  return async function startHere(body) {
    const pids = Array.isArray(body.pids) ? body.pids.filter((n) => Number.isInteger(n) && n > 1).slice(0, 64) : [];
    if (typeof body.cwd !== 'string' || !pids.length) throw fail(400, 'cwd and pids are needed', 'here.bad');
    if (!body.agent || body.agent === 'shell') throw fail(400, 'unknown agent', 'agent.unknown');
    const { session, pane } = await terminalOf(pids);
    await launches.refreshExits();
    const before = launches.get(session.name);
    // An agent has a shell of its own to run commands in. It does not get to start others that way.
    if (before && before.argc > 0 && before.exitCode === null && session.panes.some((p) => p.id === before.paneId)) {
      throw fail(409, 'an agent is at work in this terminal; only you start agents, in a terminal without one', 'here.busy', { agent: before.agent });
    }
    const options = { permission: body.permission, model: body.model };
    const prepared = await agents.prepare(body.agent, options); // not installed, no key, its cap
    guard.require({ kind: 'agent', agent: prepared.agent.id });

    // A terminal of a workspace stays there. Any other becomes a session of that agent, under Sessions.
    const m = SESSION_RE.exec(session.name);
    const known = m && workspaces.get(m[1]);
    const ws = known || await workspaces.loose({ path: body.cwd, agent: prepared.agent.id, name: prepared.agent.name });
    const name = known ? session.name : launches.reserve(ws.id, [session.name]);
    // The shell of an ended agent still has that agent's environment, the address and the key of its
    // model provider included, and the next one must not find them. Names only.
    const left = known ? [...new Set([...(before && before.shellEnv) || [], ...await fsp.readdir(P.join(launches.runDir(name), 'env')).catch(() => [])])] : [];
    let written = null;
    try {
      written = await launcher.startIn({
        session: name, paneId: pane.id, workspaceId: ws.id, agent: prepared.agent, cwd: body.cwd, command: prepared.command,
        options: Object.assign(options, known ? { was: before && before.was } : { was: [session.name] })
      });
      if (left.length) launches.patch(name, { shellEnv: left });
      if (name !== session.name) {
        restore.closing(session.name); // it goes on under another name: it was not lost
        await tmux.rename(session.name, name);
        tracker.rename(session.name, name);
      }
    } catch (e) {
      if (!known) { await launches.remove(name); workspaces.changed(ws.id); }
      throw e;
    }
    hooks.drop(name);
    workspaces.changed(ws.id);
    changed();
    return { dir: written.dir, wrapper: WRAPPER, unset: left.filter((key) => key !== 'PATH'), session: name, workspace: ws.id, agent: { id: prepared.agent.id, name: prepared.agent.name } };
  };
}

function registerStartHere(route, deps) {
  const startHere = createStartHere(deps);
  route('POST', '/agents/start-here', async (req) => {
    if (!isLocal(req)) throw fail(403, 'only from a terminal of this machine', 'here.notLocal');
    return startHere(await readJson(req));
  });
}

module.exports = { registerStartHere };
