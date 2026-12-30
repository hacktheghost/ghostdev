'use strict';
/*
 * Adding a machine by its SSH address, step by step, for a page that shows how it goes:
 *
 *   POST /machines/ssh/add { address, name? }        -> the job
 *   GET  /machines/ssh/job?id=                       the job: { id, target, state, steps, reason, detail, hostKey, machine }
 *   POST /machines/ssh/accept { id, fingerprint }    the user has compared the key of the machine
 *   POST /machines/ssh/cancel { id }
 *
 * state: running, hostkey (waits for the user), failed, done. An unknown host key ends the
 * attempt before anything of ours is sent; it is written to known_hosts only by "accept", which
 * has to name the fingerprint that was shown, and the next attempt lets ssh check it strictly.
 */
const crypto = require('crypto');
const S = require('./shared');
const { ask, explain } = require('./link');
const { parseTarget, showTarget } = require('./ssh');
const { STEPS } = require('./ssh-tunnel');

const KEEP_MS = 10 * 60 * 1000, MAX_JOBS = 5;

function createSshJobs({ app, ssh, tunnelTo, keep, manage, fail, full, max, known }) {
  const jobs = new Map();
  let closed = false;

  const view = (job) => ({ id: job.id, target: showTarget(job.target), state: job.state, reason: job.reason, detail: job.detail, machine: job.machine,
    hostKey: job.key && { host: job.key.host, type: job.key.type, fingerprint: job.key.fingerprint, file: job.key.file },
    steps: job.tunnel ? job.tunnel.steps() : job.steps });
  const find = (id) => {
    const job = typeof id === 'string' && jobs.get(id);
    if (!job) throw fail(404, 'that attempt is over', 'machine.noJob');
    return job;
  };
  function finish(job, state, more = {}) {
    if (job.tunnel) { job.steps = job.tunnel.steps(); if (state !== 'done') job.tunnel.stop(); job.tunnel = null; }
    Object.assign(job, { state, reason: '', detail: '' }, more);
    if (!closed) app.events.emit('machines', {});
  }
  function drop(job) {
    clearTimeout(job.timer);
    if (job.tunnel) job.tunnel.stop();
    job.tunnel = null;
    job.state = 'cancelled';
    jobs.delete(job.id);
  }

  async function unknownKey(job) {
    finish(job, 'running');
    job.steps = job.steps.map((s) => (s.name === 'hostkey' ? { name: s.name, state: 'running', detail: '' } : s));
    let key;
    try { key = await ssh.hostKey(job.target); } catch (e) {
      if (job.state === 'running') finish(job, 'failed', { reason: e.reason || 'hostkeyManual', detail: e.reason ? '' : String(e.message).slice(0, 300), steps: marked(job, 'failed') });
      return;
    }
    if (job.state !== 'running') return;
    finish(job, 'hostkey', { key, steps: marked(job, 'asking') });
  }
  const marked = (job, state) => job.steps.map((s) => (s.name === 'hostkey' ? { name: s.name, state, detail: '' } : s));

  function start(job) {
    job.state = 'running';
    job.key = null;
    // The key of this machine for that one: new, never shown, and only good through the tunnel.
    const token = crypto.randomBytes(32).toString('base64url');
    const tunnel = job.tunnel = tunnelTo(job.target, token);
    tunnel.listen(() => {
      const { state, reason, detail } = tunnel.status();
      if (job.tunnel !== tunnel || job.state !== 'running') return;
      if (state === 'up') { if (!job.greeting) { job.greeting = true; greet(job, tunnel, token).finally(() => { job.greeting = false; }); } return; }
      if (state !== 'offline' && state !== 'attention') return;
      if (reason === 'hostkey') unknownKey(job); else finish(job, 'failed', { reason, detail });
    });
    tunnel.start();
  }

  async function greet(job, tunnel, token) {
    const place = tunnel.place();
    let answer = null;
    try { answer = await ask(place.address, '/peer/hello', { token, host: place.host }); } catch (e) { /* below */ }
    if (job.tunnel !== tunnel || job.state !== 'running') return;
    const said = answer && answer.json;
    if (!answer || answer.status !== 200 || !answer.marked || !said || !/^[\w-]{16,64}$/.test(said.uid)) { finish(job, 'failed', { reason: 'start', detail: answer ? explain(answer)[1] : '' }); return; }
    if (!(said.protocol >= S.OLDEST) || !(said.oldest <= S.PROTOCOL)) { finish(job, 'failed', { reason: said.protocol >= S.OLDEST ? 'newer' : 'older', detail: String(said.version || '').slice(0, 40) }); return; }
    if (full() && !known(said.uid)) { finish(job, 'failed', { reason: 'tooMany', detail: String(max) }); return; }
    let machine;
    try { machine = keep(said, { name: job.name, address: `ssh://${showTarget(job.target)}`, token, usual: job.target.host, target: job.target, tunnel }); } catch (e) { finish(job, 'failed', { reason: 'start', detail: String(e.message).slice(0, 300) }); return; }
    finish(job, 'done', { machine: { id: machine.id, name: machine.name } });
  }

  app.route('POST', '/machines/ssh/add', async (req) => {
    manage(req);
    const { address, name } = await app.readJson(req);
    const target = parseTarget(address);
    if (!target) throw fail(400, 'that is not an SSH address', 'machine.badTarget');
    // The oldest goes: a page that was closed does not say so.
    while (jobs.size >= MAX_JOBS) drop(jobs.values().next().value);
    const job = { id: crypto.randomBytes(9).toString('base64url'), target, name, state: 'running', reason: '', detail: '', key: null, machine: null, tunnel: null, steps: STEPS.map((s) => ({ name: s, state: 'waiting', detail: '' })) };
    job.timer = setTimeout(() => drop(job), KEEP_MS);
    job.timer.unref();
    jobs.set(job.id, job);
    start(job);
    return view(job);
  });
  app.route('GET', '/machines/ssh/job', (req, res, query) => { manage(req); return view(find(query.get('id'))); });
  app.route('POST', '/machines/ssh/accept', async (req) => {
    manage(req);
    const { id, fingerprint } = await app.readJson(req);
    const job = find(id);
    if (job.state !== 'hostkey' || fingerprint !== job.key.fingerprint) throw fail(409, 'that is not the key that was shown', 'machine.otherKey');
    try { ssh.trust(job.key); } catch (e) { throw fail(500, `cannot write ${job.key.file}`, 'machine.knownHosts', { file: job.key.file }); }
    start(job);
    return view(job);
  });
  app.route('POST', '/machines/ssh/cancel', async (req) => {
    manage(req);
    const { id } = await app.readJson(req);
    if (jobs.has(id)) drop(jobs.get(id));
    return { ok: true };
  });

  return { stop() { closed = true; for (const job of [...jobs.values()]) drop(job); } };
}

module.exports = { createSshJobs };
