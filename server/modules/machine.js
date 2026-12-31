'use strict';
// The machine and its guard (lib/guard, docs/machine-guard.md) for the interface and the CLI:
// what it has left, who uses it, what was done about it; and builds, test suites and browsers
// of agents one at a time (`ghostdev run-heavy`).
const { createTelegramReport } = require('./machine/telegram');

const WAIT_MS = 25000; // one request of a job that waits; the CLI asks again

exports.register = (app) => {
  const { machine, HttpError } = app;
  if (!machine.view) return; // no guard in this server
  const refuse = (status, code, message, params = {}) => new HttpError(status, message, { code, params });
  const text = (value, field, max) => {
    if (typeof value !== 'string' || !value.trim() || value.length > max) throw refuse(400, 'machine.badField', `${field} is missing or too long`, { field });
    return value;
  };
  const session = (body) => text(body.session, 'session', 128);
  const post = (path, handler) => app.route('POST', path, async (req) => handler(await app.readJson(req)));

  // ---- the interface, and `ghostdev machine` outside a workspace ----------------------

  app.route('GET', '/machine', async () => { await machine.refresh(); return machine.view(); });
  app.route('GET', '/machine/summary', () => machine.summary());
  app.route('GET', '/machine/incidents', () => ({ incidents: machine.incidents() }));
  post('/machine/freeze', (body) => machine.freeze(session(body)));
  post('/machine/thaw', (body) => machine.thaw(session(body)));
  post('/machine/close', (body) => machine.close(session(body)));
  post('/machine/settings', ({ mode, heavySlots, limits, session: name, expendable }) => machine.configure({ mode, heavySlots, limits, session: name, expendable }));

  // ---- heavy jobs ------------------------------------------------------------------------

  const { heavy } = machine;
  function ask(body, who) {
    if (!Number.isInteger(body.pid) || body.pid <= 1) throw refuse(400, 'machine.badField', 'pid is the process that waits', { field: 'pid' });
    return heavy.ask({ command: text(body.command, 'command', 4000), cwd: typeof body.cwd === 'string' ? body.cwd : '', pid: body.pid, ...who });
  }
  async function wait(id, who) {
    const job = heavy.find(id);
    // Unknown after a restart of the server too: the CLI then asks for a place again.
    if (!job || job.workspaceId !== who.workspaceId) throw refuse(404, 'machine.noJob', 'no such job');
    const seen = await heavy.wait(id, WAIT_MS);
    if (!seen) throw refuse(404, 'machine.noJob', 'no such job');
    return seen;
  }
  const done = (body, who) => ({ ok: heavy.done(body.id, Number.isInteger(body.code) ? body.code : null, who.workspaceId) });

  const user = { workspaceId: null, session: null };
  post('/machine/heavy', (body) => ask(body, user));
  app.route('GET', '/machine/heavy', (req, res, query) => wait(query.get('id'), user));
  post('/machine/heavy/done', (body) => done(body, user));
  app.agentRoute('POST', '/agent/heavy', async (req, res, query, agent) => ask(await app.readJson(req), { workspaceId: agent.workspaceId, session: agent.session }));
  app.agentRoute('GET', '/agent/heavy', (req, res, query, agent) => wait(query.get('id'), agent));
  app.agentRoute('POST', '/agent/heavy/done', async (req, res, query, agent) => done(await app.readJson(req), agent));

  // An agent sees how the machine is and where its own jobs are, not who else is there.
  app.agentRoute('GET', '/agent/machine', (req, res, query, agent) => {
    const { mode, level, reasons, says, since, reading, frozen, jobs, limits } = machine.view();
    const mine = (list) => list.filter((j) => j.workspaceId === agent.workspaceId);
    return {
      mode, level, reasons, says, since, limits, frozen,
      reading: reading && { cores: reading.cores, cpu: reading.cpu, load1: reading.load1, memTotal: reading.memTotal, memAvailable: reading.memAvailable, swapTotal: reading.swapTotal, swapUsed: reading.swapUsed },
      jobs: { slots: jobs.slots, running: jobs.running.length, waiting: jobs.waiting.length, mine: mine(jobs.running.concat(jobs.waiting)) },
      admission: (({ ok, code, message }) => (ok ? { ok } : { ok, code, message }))(machine.admit({ kind: 'delegation' }))
    };
  });

  const report = createTelegramReport({ stateDir: app.cfg.stateDir, env: app.cfg.env });
  machine.onIncident((event) => report.tell(event));
  machine.onChange((summary) => report.changed(summary));
};
