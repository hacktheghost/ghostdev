'use strict';
// The background job that turns a "creating" workspace into a ready one. Each step is saved
// before it runs, so after a restart or a failure it is clear where it stopped.
const { HttpError } = require('./http');
const { sleep, logLimited } = require('./util');
const { copyIncluded } = require('./worktreeinclude');

const FETCH_REUSE_MS = 10000;
const POLL_MS = 500;

class Cancelled extends Error {}

function createProvisioner({ git, worktrees, projects, agents, launcher, launches, tmux, lock, patch }) {
  const fetches = new Map(); // "project remote" -> { at, done }

  const check = (job) => { if (job.cancelled) throw new Cancelled(); };

  // Refresh the base when it is a remote branch. Working offline is fine.
  async function fetchBase(project, base) {
    const remote = base.split('/')[0];
    if (!base.includes('/') || !await git.hasRef(project.path, `refs/remotes/${base}`)) return;
    const key = `${project.id} ${remote}`;
    let entry = fetches.get(key);
    if (!entry || Date.now() - entry.at > FETCH_REUSE_MS) {
      const done = lock(project.id, () => git.raw(project.path, ['fetch', '--quiet', '--no-tags', remote], { timeout: 30000 }))
        .catch((e) => logLimited('fetch', e));
      fetches.set(key, entry = { at: Date.now(), done });
    }
    await entry.done;
  }

  // Wait until run-agent.sh reports the setup command's exit status.
  async function waitForSetup(session, job) {
    for (let i = 1; ; i++) {
      check(job);
      const code = await launches.setupStatus(session);
      if (code !== null) {
        if (code !== 0) throw new HttpError(500, `the setup command failed (exit status ${code})`, { code: 'workspace.setupFailed', params: { status: code } });
        return;
      }
      if (i % 4 === 0 && !await tmux.has(session)) throw new HttpError(500, 'the setup session was closed', { code: 'workspace.setupClosed', params: {} });
      await sleep(POLL_MS);
    }
  }

  async function startSession(ws, job, setup) {
    const { agent, command, prompted } = await agents.prepare(ws.agent || 'shell', ws.launch || {});
    check(job);
    const record = await launcher.start({ workspaceId: ws.id, agent, cwd: ws.path, command, setup, prompted, options: ws.launch || {} });
    if (setup) {
      patch(ws.id, { step: 'setup', setupSession: record.session });
      await waitForSetup(record.session, job);
    }
  }

  // job: { cancelled }. Throws Cancelled, or an HttpError describing what went wrong.
  async function provision(ws, job) {
    const project = ws.projectId ? projects.require(ws.projectId) : null;
    if (ws.kind === 'worktree') {
      patch(ws.id, { step: 'fetch' });
      await fetchBase(project, ws.base);
      check(job);
      patch(ws.id, { step: 'worktree' });
      await worktrees.add(project, ws);
      check(job);
      patch(ws.id, { step: 'include' });
      await copyIncluded(git, project.path, ws.path);
      check(job);
    }
    patch(ws.id, { step: 'agent' });
    await startSession(ws, job, ws.kind === 'worktree' ? project.setup : null);
  }

  return { provision, waitForSetup };
}

module.exports = { createProvisioner, Cancelled };
