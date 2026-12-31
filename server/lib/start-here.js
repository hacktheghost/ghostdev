'use strict';
// `ghostdev agent start` in a terminal that is open already: an agent with the environment, the
// hooks and the key it would have in a session ghostdev opens. The server writes the launch folder
// (launch.js) and the command runs it there, so nothing of it is in an argument or in an answer.
// The command finds the server, and shows that it is of the same user, with <state>/here.json (0600,
// made at every start): the desktop application has another port each time and no session to sign in with.
const crypto = require('crypto');
const fs = require('fs');
const fsp = fs.promises;
const P = require('path');
const { HttpError, readJson } = require('./http');
const { isLocal } = require('./hooks');
const { SESSION_RE } = require('./launches');

const HEADER = 'x-ghostdev-here';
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
    const known = (await agents.list()).filter((a) => a.id !== 'shell');
    const agent = known.find((a) => [a.id, a.name].some((n) => String(n).toLowerCase() === String(body.agent || '').toLowerCase()));
    if (!agent) {
      const ids = known.filter((a) => a.available).map((a) => a.id).join(', ');
      throw fail(404, body.agent ? `there is no agent "${String(body.agent).slice(0, 60)}" here: ${ids}` : `say which agent: ${ids}`, 'agent.unknown');
    }
    const { session, pane } = await terminalOf(pids);
    await launches.refreshExits();
    const before = launches.get(session.name);
    // An agent has a shell of its own to run commands in. It does not get to start others that way.
    if (before && before.argc > 0 && before.exitCode === null && session.panes.some((p) => p.id === before.paneId)) {
      throw fail(409, 'an agent is at work in this terminal; only you start agents, in a terminal without one', 'here.busy', { agent: before.agent });
    }
    const options = { permission: body.permission, model: body.model };
    const prepared = await agents.prepare(agent.id, options); // not installed, no key, its cap
    guard.require({ kind: 'agent', agent: prepared.agent.id });

    // A terminal of a workspace stays there. Any other becomes a session of that agent, under Sessions.
    const m = SESSION_RE.exec(session.name);
    const own = m && workspaces.get(m[1]);
    const ws = own || await workspaces.loose({ path: body.cwd, agent: prepared.agent.id, name: prepared.agent.name });
    const name = own ? session.name : launches.reserve(ws.id, [session.name]);
    // The shell of an ended agent still has that agent's environment, the address and the key of its
    // model provider included, and the next one must not find them. Names only.
    const left = own ? [...new Set([...(before && before.shellEnv) || [], ...await fsp.readdir(P.join(launches.runDir(name), 'env')).catch(() => [])])] : [];
    let written = null;
    try {
      written = await launcher.startIn({
        session: name, paneId: pane.id, workspaceId: ws.id, agent: prepared.agent, cwd: body.cwd, command: prepared.command,
        options: Object.assign(options, own ? { was: before && before.was } : { was: [session.name] })
      });
      if (left.length) launches.patch(name, { shellEnv: left });
      if (name !== session.name) {
        restore.closing(session.name); // it goes on under another name: it was not lost
        await tmux.rename(session.name, name);
        tracker.rename(session.name, name);
      }
    } catch (e) {
      if (!own) { await launches.remove(name); workspaces.changed(ws.id); }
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
  const file = P.join(deps.cfg.stateDir, 'here.json');
  const token = crypto.randomBytes(24).toString('base64url');
  // Under /agent/, which the gateway lets through to a secret of its own.
  route('POST', '/agent/start-here', async (req) => {
    const given = Buffer.from(String(req.headers[HEADER] || ''));
    if (!isLocal(req) || given.length !== token.length || !crypto.timingSafeEqual(given, Buffer.from(token))) throw fail(403, 'only for the ghostdev command of this user, on this machine', 'here.refused');
    return startHere(await readJson(req));
  }, { hook: true });
  return {
    // At once: the server looks at what the run before left right after this, before any request.
    listening(url) {
      const fresh = `${file}.${process.pid}`;
      fs.writeFileSync(fresh, JSON.stringify({ url, token }), { mode: 0o600 });
      fs.renameSync(fresh, file);
    }
  };
}

module.exports = { registerStartHere };
