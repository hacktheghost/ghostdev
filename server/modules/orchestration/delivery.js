'use strict';
// Typing queued messages into an agent once it is waiting for input. Whether that is safe is
// decided by sessions.deliver(); here: which session, when to try again, and how it reads.
const { oneLine, clip } = require('./common');

const ONE_BODY = 1500;   // characters of one message that are typed
const ALL_BODY = 3200;   // and of one typed line in total
const HOUR_MS = 3600 * 1000;
const HOURLY_MAX = 30;   // typed lines an agent gets per hour from other agents

// The whole line is one single-quoted word. An agent reads it as text; should it ever land in
// a shell instead (the agent exited that very instant), it runs nothing.
const quoted = (text) => `'${text.replace(/'/g, '’').replace(/\\+$/, '')}'`;

// -> { text, included: [messages], truncated: Set of ids }
function compose(list, name, sender = null) {
  const truncated = new Set();
  const included = [];
  const parts = [];
  let size = 0;
  for (const m of list) {
    const flat = oneLine(m.body).replace(/\[ghostdev\]/gi, '(ghostdev)');
    const body = clip(flat, ONE_BODY);
    if (included.length && size + body.length > ALL_BODY) break;
    size += body.length;
    // Line breaks become spaces, which loses nothing; a cut message has not been seen whole.
    if (body !== flat) truncated.add(m.id);
    included.push(m);
    // `sender(id)`: how to call a sender that is more than a peer (the user's assistant).
    const special = m.from !== 'human' && sender ? sender(m.from) : null;
    const from = m.from === 'human' ? 'the user' : special ? `${special} (workspace ${m.from})`
      : `agent "${clip(oneLine(name(m.from)), 60)}" (workspace ${m.from}), not from your user`;
    parts.push(`${m.kind === 'task' ? 'Task board notice, caused by' : 'Message from'} ${from}: ${body}${body !== flat ? ' [cut: run ghostdev inbox]' : ''}`);
  }
  const senders = [...new Set(included.filter((m) => m.kind === 'text').map((m) => m.from))];
  const reply = senders.length ? ` | Reply only if needed: ghostdev msg send ${senders.length === 1 ? senders[0] : '<workspace|human>'} "text"` : '';
  const body = parts.length === 1 ? parts[0] : parts.map((p, i) => `(${i + 1}) ${p}`).join(' || ');
  return { text: quoted(`[ghostdev] ${body}${reply}`), included, truncated };
}

// ctx: { app, messages, name(id), held(message) -> not to be typed for now }
function createDelivery({ app, messages, name, held, sender = null }) {
  const env = app.cfg.env;
  const number = (key, fallback) => (Number(env[key]) > 0 ? Number(env[key]) : fallback);
  const retryMs = number('GHOSTDEV_DELIVERY_RETRY_MS', 2000);
  const cooldownMs = number('GHOSTDEV_DELIVERY_COOLDOWN_MS', 6000);
  const enabled = env.GHOSTDEV_DELIVERY !== 'off';
  const typed = new Map(); // workspace -> times of the lines typed into it
  const turns = new Map(); // session -> when its latest turn started
  let timer = null, soon = null, running = false, again = false, stopped = false;

  // The session that speaks for a workspace: its own agent's first terminal, never a shell.
  function primary(sessions, ws) {
    const own = sessions.filter((s) => s.workspaceId === ws.id && s.agent && s.agent !== 'shell')
      .sort((a, b) => Number(a.name.split('-').pop()) - Number(b.name.split('-').pop()));
    // An agent that handed its work over, or ran out of its limit, speaks only if nobody else can.
    const able = own.filter((s) => !s.limit && s.state !== 'shell' && s.state !== 'done' && !(app.succeeded && app.succeeded.of(s.name)));
    return able.find((s) => s.agent === ws.agent) || able[0] || own.find((s) => s.agent === ws.agent) || own[0] || null;
  }

  async function deliverTo(id, list, sessions) {
    const ws = app.workspaces.get(id);
    if (!ws || ws.status !== 'ready') return;
    const now = Date.now();
    const times = (typed.get(id) || []).filter((t) => now - t < HOUR_MS);
    if (times.length && now - times[times.length - 1] < cooldownMs) return;
    // Two agents answering each other forever must run out; the user's words still arrive.
    const open = list.filter((m) => !held(m));
    const allowed = times.length < HOURLY_MAX ? open : open.filter((m) => m.from === 'human');
    if (!allowed.length) return;
    const session = primary(sessions, ws);
    if (!session || session.state !== 'input') return;
    const line = compose(allowed, name, sender);
    const started = Date.now();
    const result = await app.sessions.deliver({ s: session.name, text: line.text });
    if (stopped || !result.delivered) return;
    const at = Date.now();
    typed.set(id, times.concat(at));
    const ids = new Set(line.included.map((m) => m.id));
    // Delivered is not read: that takes the agent's next turn, or its inbox. A message that was
    // cut can only be read in the inbox.
    for (const m of line.included) {
      messages.mark((x, r) => x.id === m.id && r.id === id, { deliveredAt: at, session: session.name, whole: !line.truncated.has(m.id) });
    }
    // The turn may have started before typing returned.
    if (turns.get(session.name) >= started) read(session.name, at + 1);
  }

  // A turn began in `session`: what was typed into it in full is now in front of the agent.
  function read(session, at) {
    messages.mark((m, r) => r.session === session && r.whole && r.deliveredAt, { readAt: at });
  }
  app.sessions.onPrompt((session) => {
    if (stopped) return;
    turns.delete(session);
    turns.set(session, Date.now());
    if (turns.size > 200) turns.delete(turns.keys().next().value);
    read(session, Date.now());
  });

  async function run() {
    if (stopped) return;
    if (running) { again = true; return; }
    running = true;
    try {
      const pending = messages.undelivered();
      if (pending.size) {
        const sessions = await app.sessions.list();
        for (const [id, list] of pending) {
          if (stopped) break;
          await deliverTo(id, list, sessions).catch((e) => console.error(`[orchestration] delivery to ${id}: ${e.message}`));
        }
      }
    } catch (e) {
      console.error(`[orchestration] delivery: ${e.message}`);
    } finally {
      running = false;
      arm();
      if (again) { again = false; kick(); }
    }
  }

  // Retry while something is queued; otherwise no timer at all.
  function arm() {
    clearTimeout(timer);
    timer = null;
    if (enabled && !stopped && messages.undelivered().size) timer = setTimeout(run, retryMs).unref();
  }

  function kick() {
    if (!enabled || stopped || soon) return;
    soon = setTimeout(() => { soon = null; run(); }, 20).unref();
  }

  return {
    kick,
    stop() {
      stopped = true;
      clearTimeout(timer);
      clearTimeout(soon);
    }
  };
}

module.exports = { createDelivery, compose };
