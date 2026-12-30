'use strict';
// Files agents ask the user for, and files they offer. A request is asked by one session, lives
// in the store (a restart does not lose it) and ends once: given, declined, withdrawn or expired.
const crypto = require('crypto');
const { createValidators, clip, oneLine } = require('../orchestration/common');
const { redact } = require('../shared/redact');
const { parseAccept } = require('./accept');

const MAX_WHAT = 1000, MAX_NOTE = 2000, MAX_COUNT = 100;
const KEEP_DONE_MS = 7 * 24 * 60 * 60 * 1000;
const WAITING_MS = 5000;      // a command that asked this recently is still waiting
const TELL_FOR_MS = 60 * 60 * 1000;

function createRequests({ app, refuse, settings, changed, now = Date.now }) {
  const check = createValidators(app.HttpError);
  const all = () => app.store.get('requests') || [];
  const save = (list) => app.store.set('requests', list);
  const patch = (id, fields) => { save(all().map((r) => (r.id === id ? Object.assign({}, r, fields) : r))); };
  const waiting = new Map(); // request id -> { open: commands waiting now, last }
  const waiters = new Set(); // functions to call when anything is decided

  const isWaiting = (id) => { const w = waiting.get(id); return !!w && (w.open > 0 || now() - w.last < WAITING_MS); };

  function decide(id, fields) {
    patch(id, Object.assign({ decidedAt: now(), told: false }, fields));
    for (const wake of [...waiters]) wake();
    changed(all().find((r) => r.id === id).ws);
    tell();
  }

  function expire() {
    const at = now();
    for (const r of all()) if (r.state === 'pending' && r.expires <= at) decide(r.id, { state: 'expired' });
    const kept = all().filter((r) => r.state === 'pending' || at - r.decidedAt < KEEP_DONE_MS);
    if (kept.length !== all().length) save(kept);
  }

  const agentView = (r) => ({
    id: r.id, state: r.state, what: r.what, accept: r.accept, max: r.max, optional: r.optional, askedAt: r.at, expires: r.expires,
    note: r.note || '', reason: r.reason || '', other: !!r.other, files: r.files || []
  });
  const userView = (r) => ({ id: r.id, session: r.session, workspaceId: r.ws, what: r.what, accept: r.accept, max: r.max, optional: r.optional, askedAt: r.at, expires: r.expires, waiting: isWaiting(r.id) });

  function ask({ workspaceId, session }, body) {
    expire();
    const what = clip(redact(check.text(body.what, 'what', { max: MAX_WHAT, required: true })), MAX_WHAT);
    const accept = parseAccept(body.accept);
    if (!accept) throw refuse(400, 'drops.badAccept', 'accept takes extensions and types: .csv,image/*,application/pdf');
    let max = null;
    if (body.max !== undefined && body.max !== null) {
      max = Number(body.max);
      if (!Number.isInteger(max) || max < 1 || max > MAX_COUNT) throw refuse(400, 'drops.badMax', `max is a number from 1 to ${MAX_COUNT}`, { max: MAX_COUNT });
    }
    const pending = all().filter((r) => r.state === 'pending' && r.ws === workspaceId);
    // Asked again after a wait that ran out: still the same request, not a second card.
    const same = pending.find((r) => r.session === session && r.what === what);
    if (same) return agentView(same);
    if (pending.length >= settings.pending) throw refuse(429, 'drops.tooManyRequests', `${settings.pending} requests of this workspace are waiting for the user already`, { max: settings.pending });
    const r = { id: crypto.randomBytes(5).toString('hex'), ws: workspaceId, session, what, accept, max, optional: body.optional === true, at: now(), expires: now() + settings.expireMs, state: 'pending' };
    save([...all(), r]);
    const ws = app.workspaces.get(workspaceId);
    app.notify({ level: 'attention', workspaceId, session, title: ws ? ws.name : session, body: `Asks you for files: ${clip(oneLine(what), 300)}`,
      code: 'files.request', params: { id: r.id, session, workspace: ws ? ws.name : null, what: clip(oneLine(what), 300) } });
    changed(workspaceId);
    return agentView(r);
  }

  // One of this workspace; another one's does not exist for whoever asks.
  function own({ workspaceId }, id) {
    expire();
    const r = all().find((x) => x.id === id && x.ws === workspaceId);
    if (!r) throw refuse(404, 'drops.noRequest', 'no such request');
    return r;
  }

  // Answers when the request is decided or after `ms`, whichever is first.
  async function wait(agent, id, ms, res) {
    let r = own(agent, id);
    const entry = waiting.get(id) || { open: 0, last: 0 };
    waiting.set(id, entry);
    entry.open += 1;
    try {
      const until = now() + ms;
      while (r.state === 'pending' && now() < until && !res.destroyed) {
        await new Promise((resolve) => {
          const done = () => { clearTimeout(timer); waiters.delete(done); res.off('close', done); resolve(); };
          const timer = setTimeout(done, Math.min(1000, Math.max(1, until - now())));
          waiters.add(done);
          res.on('close', done);
        });
        r = own(agent, id);
      }
    } finally { entry.open -= 1; entry.last = now(); }
    if (r.state !== 'pending') {
      if (!res.destroyed && !r.told) patch(id, { told: true });
      waiting.delete(id);
    }
    return agentView(r);
  }

  // The command that asked has given up waiting: the answer is typed into the agent instead,
  // once it is at its prompt. The line is ours: nothing the user or a file said is in it.
  let telling = false;
  async function tell() {
    if (telling) return;
    telling = true;
    try {
      for (const r of all().filter((x) => x.state !== 'pending' && x.state !== 'withdrawn' && !x.told)) {
        if (isWaiting(r.id)) continue;
        if (now() - r.decidedAt > TELL_FOR_MS) { patch(r.id, { told: true }); continue; }
        const said = { given: `the user gave ${(r.files || []).length} file(s) for your request ${r.id}`, declined: `the user declined your file request ${r.id}`, expired: `your file request ${r.id} expired without an answer` }[r.state];
        const answer = await app.sessions.deliver({ s: r.session, text: `[ghostdev] ${said}. Read it with: ghostdev files wait ${r.id}` }).catch(() => ({ delivered: false, reason: 'gone' }));
        if (answer.delivered || answer.reason === 'gone' || answer.reason === 'exited' || answer.reason === 'no-agent') patch(r.id, { told: true });
      }
    } finally { telling = false; }
  }

  function pendingOf(id) {
    expire();
    const r = all().find((x) => x.id === id);
    if (!r) throw refuse(404, 'drops.noRequest', 'no such request');
    if (r.state !== 'pending') throw refuse(409, 'drops.decided', `this request is already ${r.state}`, { state: r.state });
    return r;
  }

  return {
    all, ask, wait, tell, expire, pendingOf,
    list: (agent) => { expire(); return all().filter((r) => r.ws === agent.workspaceId).map(agentView); },
    withdraw(agent, id) {
      const r = own(agent, id);
      if (r.state === 'pending') decide(id, { state: 'withdrawn', told: true });
      return agentView(own(agent, id));
    },
    pending: () => { expire(); return all().filter((r) => r.state === 'pending').map(userView); },
    give(id, { files, note, other }) { decide(id, { state: 'given', files, note: check.text(note, 'note', { max: MAX_NOTE }), other: !!other }); },
    checkNote: (note) => check.text(note, 'note', { max: MAX_NOTE }),
    decline(id, reason) {
      pendingOf(id);
      decide(id, { state: 'declined', reason: check.text(reason, 'reason', { max: MAX_NOTE }) });
      return { ok: true };
    },
    // What a session owes the user's attention for (app.needsUser). An optional request only
    // while its command waits: after that the agent went on without it.
    needs(session) {
      const at = now();
      const r = all().find((x) => x.state === 'pending' && x.session === session && x.expires > at && (!x.optional || isWaiting(x.id)));
      return r ? { kind: 'files', detail: clip(oneLine(r.what), 200) } : null;
    },
    // Sessions that ended take their requests along.
    ended(gone) { for (const r of all()) if (r.state === 'pending' && gone(r)) decide(r.id, { state: 'withdrawn', told: true }); },
    forget(ws) { const kept = all().filter((r) => r.ws !== ws); if (kept.length !== all().length) save(kept); for (const wake of [...waiters]) wake(); },
    stop() { for (const wake of [...waiters]) wake(); }
  };
}

module.exports = { createRequests };
