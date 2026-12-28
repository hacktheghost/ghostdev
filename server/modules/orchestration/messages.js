'use strict';
// Messages between the user and agents, and between agents of one project.
const { newId, clip, refuser } = require('./common');

const MAX_BODY = 4000;
const MAX_KEPT = 500;
const MAX_AGE_MS = 30 * 24 * 3600 * 1000;
const MAX_PENDING = 50;              // queued per recipient
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX = 30;                 // messages one agent may send per window

// ctx: { app, valid, name(id) }
function createMessages(ctx) {
  const { app, valid } = ctx;
  const refuse = refuser(app.HttpError);
  let messages = app.store.get('messages') || [];
  const sent = new Map(); // sender workspace -> times of recent messages
  const listeners = [];

  const persist = () => app.store.set('messages', messages);
  const latest = (list, key) => (list.every((r) => r[key]) ? Math.max(...list.map((r) => r[key])) : null);
  const recipientView = ({ id, deliveredAt, readAt, undeliverableAt, reason }) =>
    ({ id, deliveredAt, readAt, undeliverableAt: undeliverableAt || null, reason: reason || null });
  // `code` and `params` translate what the server wrote itself; they are null for people's words.
  // `mission`: the crew mission the message is part of.
  const view = (m) => {
    const undeliverableAt = latest(m.recipients, 'undeliverableAt');
    return {
      id: m.id, project: m.project, from: m.from, to: m.to, kind: m.kind, body: m.body, createdAt: m.createdAt,
      code: m.code || null, params: m.params ? Object.assign({}, m.params) : null, mission: m.mission || null,
      deliveredAt: latest(m.recipients, 'deliveredAt'), readAt: latest(m.recipients, 'readAt'),
      undeliverableAt, reason: undeliverableAt ? m.recipients.find((r) => r.undeliverableAt).reason : null,
      recipients: m.recipients.map(recipientView)
    };
  };
  const emit = (m) => app.events.emit('message', view(m));

  function prune() {
    const cutoff = Date.now() - MAX_AGE_MS;
    messages = messages.filter((m) => m.createdAt >= cutoff);
    for (let i = 0; messages.length > MAX_KEPT && i < messages.length;) {
      if (messages[i].recipients.every((r) => r.readAt)) messages.splice(i, 1);
      else i++;
    }
    if (messages.length > MAX_KEPT) messages.splice(0, messages.length - MAX_KEPT);
  }

  function rateLimit(from) {
    const now = Date.now();
    const recent = (sent.get(from) || []).filter((t) => now - t < RATE_WINDOW_MS);
    if (recent.length >= RATE_MAX) {
      const retryAfter = Math.ceil((recent[0] + RATE_WINDOW_MS - now) / 1000);
      throw refuse(429, 'message.rate', 'too many messages; wait before sending more', { rate: true, retryAfter }, { retryAfter });
    }
    recent.push(now);
    sent.set(from, recent);
  }

  const unreadCount = (id) => messages.filter((m) => m.recipients.some((r) => r.id === id && !r.readAt)).length;
  // Neither typed into the recipient nor read: what piles up when nobody takes it.
  const waiting = (r) => !r.readAt && !r.deliveredAt && !r.undeliverableAt;
  const queuedCount = (id) => messages.filter((m) => m.recipients.some((r) => r.id === id && waiting(r))).length;

  // Store a message that was already addressed: `to` is what the sender chose, `recipients` ids.
  function add({ project, from, to, recipients, body, kind = 'text', code, params, mission }) {
    const m = {
      id: newId(), project, from, to, kind, body, createdAt: Date.now(), code, params, mission,
      recipients: recipients.map((id) => ({ id, deliveredAt: null, readAt: null }))
    };
    messages.push(m);
    prune();
    persist();
    emit(m);
    for (const fn of listeners) fn(m);
    return view(m);
  }

  // Set times on recipient entries that do not have them yet: -> number of entries changed.
  function mark(wanted, fields) {
    let count = 0;
    for (const m of messages) {
      let changed = false;
      for (const r of m.recipients) {
        if (!wanted(m, r)) continue;
        let own = false;
        for (const [key, value] of Object.entries(fields)) if (!r[key]) { r[key] = value; own = changed = true; }
        if (own) count++;
      }
      if (changed) emit(m);
    }
    if (count) persist();
    return count;
  }

  return {
    view, add, mark, unreadCount,
    counts: (id) => ({ unread: unreadCount(id), queued: queuedCount(id) }),
    onSend: (fn) => listeners.push(fn),

    // An archived workspace takes nothing: what waited for it is set aside, with the reason.
    undeliverable(ws, reason) {
      const at = Date.now();
      let count = 0;
      for (const m of messages) {
        const r = m.recipients.find((x) => x.id === ws);
        if (!r || !waiting(r)) continue;
        Object.assign(r, { undeliverableAt: at, reason });
        count++;
        emit(m);
      }
      if (count) persist();
      return count;
    },
    // It was restored (while the message is still kept): queued again.
    revive(ws) {
      let count = 0;
      for (const m of messages) {
        const r = m.recipients.find((x) => x.id === ws);
        if (!r || !r.undeliverableAt) continue;
        delete r.undeliverableAt;
        delete r.reason;
        count++;
        emit(m);
      }
      if (count) persist();
      return count;
    },

    // from: 'human' or a workspace id. target: { to, project, recipients } already checked.
    send(from, target, body) {
      const text = valid.text(body, 'body', { max: MAX_BODY, required: true });
      const full = target.recipients.filter((id) => id !== 'human' && queuedCount(id) >= MAX_PENDING);
      if (full.length) {
        throw refuse(409, 'message.full', `${ctx.name(full[0])} has too many messages waiting`, { full: true, recipients: full },
          { name: ctx.name(full[0]), max: MAX_PENDING });
      }
      if (from !== 'human') rateLimit(from);
      const out = add({ from, to: target.to, project: target.project, recipients: target.recipients, body: text, mission: target.mission });
      if (target.recipients.includes('human')) {
        app.notify({
          level: 'attention', workspaceId: from, title: `Message from ${ctx.name(from)}`, body: clip(text, 200),
          code: 'message.to_human', params: { from, name: ctx.name(from) }
        });
      }
      return out;
    },

    list({ project, ws, since, limit } = {}) {
      const after = Number(since) || 0;
      const max = Math.max(1, Math.min(MAX_KEPT, Number(limit) || 100));
      return messages.filter((m) => (!project || m.project === project) && m.createdAt > after &&
        (!ws || m.from === ws || m.recipients.some((r) => r.id === ws))).slice(-max).map(view);
    },
    // What `ws` received, each with its own read time.
    inbox(ws, { unread = false, limit = 50 } = {}) {
      return messages.filter((m) => m.recipients.some((r) => r.id === ws && !(unread && r.readAt))).slice(-limit)
        .map((m) => {
          const own = m.recipients.find((r) => r.id === ws);
          return { id: m.id, from: m.from, fromName: ctx.name(m.from), to: m.to, kind: m.kind, body: m.body, createdAt: m.createdAt, readAt: own.readAt };
        });
    },
    // Not yet typed into the recipient and not read: recipient -> messages, oldest first.
    undelivered() {
      const out = new Map();
      for (const m of messages) {
        for (const r of m.recipients) {
          if (r.id === 'human' || !waiting(r)) continue;
          if (!out.has(r.id)) out.set(r.id, []);
          out.get(r.id).push(m);
        }
      }
      return out;
    },

    // A deleted workspace receives nothing any more; what it said stays.
    dropRecipient(ws) {
      sent.delete(ws);
      if (!messages.some((m) => m.recipients.some((r) => r.id === ws))) return;
      for (const m of messages) m.recipients = m.recipients.filter((r) => r.id !== ws);
      messages = messages.filter((m) => m.recipients.length);
      persist();
    },
    recipients: () => new Set(messages.flatMap((m) => m.recipients.map((r) => r.id)).filter((id) => id !== 'human')),
    dropProject(project) {
      const kept = messages.filter((m) => m.project !== project);
      if (kept.length === messages.length) return;
      messages = kept;
      persist();
    }
  };
}

module.exports = { createMessages, MAX_BODY };
