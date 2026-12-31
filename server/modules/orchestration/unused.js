'use strict';
// Every agent session that nobody uses any more, for the user to close: members, helpers and
// leads whose part is over (release.js closes most of them by itself), and any other agent that
// has sat at its prompt for long. Nothing is closed here without the user asking for it.
const { isAgentSession } = require('./release');

const LONG_MINUTES = 60;
const MIN_MINUTES = 5;
const MAX_MINUTES = 7 * 1440;
const MAX_CLOSE = 200;

// ctx: { app, messages, missions, release }
function createUnused({ app, messages, missions, release }) {
  // Since when it is at its prompt. A server that has just started knows only that it is; what
  // the terminal printed last is older then.
  const idleFrom = (s) => Math.min(s.since || Date.now(), s.activity ? s.activity * 1000 : Infinity);

  // Session `s` -> what the list shows of it, or null while it is in use.
  function look(s, longMs, now) {
    if (!s.agent || s.agent === 'shell' || !['input', 'done', 'error', 'shell'].includes(s.state)) return null;
    if (release.sessionHold([s]) || app.sessions.onScreen(s.name)) return null;
    const ws = s.workspaceId ? app.workspaces.get(s.workspaceId) : null;
    if (s.workspaceId && (!ws || ws.role || ws.status !== 'ready')) return null;
    const row = {
      session: s.name, workspaceId: s.workspaceId, workspace: ws ? ws.name : null, project: ws ? ws.projectId : null, agent: s.agent, state: s.state,
      idleSince: idleFrom(s), why: 'idle', mission: null, missionTitle: null, member: null, closesAt: null
    };
    if (ws && (messages.counts(ws.id).queued > 0 || app.inUse.of(ws.id) || release.releasing(ws.id))) return null;
    const crew = ws ? release.entries(ws.id).sort((a, b) => b.m.createdAt - a.m.createdAt)[0] : null;
    if (crew && !release.reopened(ws.id)) {
      const { m, entry } = crew;
      const use = release.of(m, entry);
      // Its mission needs it, or it waits for somebody: not for this list.
      const holds = ['mission', 'work', 'waiting', 'question', 'message', 'check', 'busy'];
      if (missions.isOpen(m) && (holds.includes(use.releaseHold) || (m.lead === ws.id))) return null;
      return Object.assign(row, { why: missions.isOpen(m) ? 'finished' : 'mission-over', mission: m.id, missionTitle: m.title, member: entry.name, closesAt: use.releaseAt });
    }
    return now - row.idleSince >= longMs ? row : null;
  }

  const minutesOf = (value) => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.max(MIN_MINUTES, Math.min(MAX_MINUTES, n)) : LONG_MINUTES;
  };
  async function read(minutes) {
    const now = Date.now();
    return (await app.sessions.list()).map((s) => look(s, minutes * 60000, now)).filter(Boolean).sort((a, b) => a.idleSince - b.idleSince);
  }

  return {
    async list(query) {
      const minutes = minutesOf(query.get('minutes'));
      return { minutes, sessions: await read(minutes), at: Date.now() };
    },

    // { sessions: [names], minutes }: each is looked at again, and one that is in use by now, or
    // has something typed and not sent, is left alone.
    async close(body) {
      const names = body.sessions;
      if (!Array.isArray(names) || !names.length || names.length > MAX_CLOSE || !names.every((s) => typeof s === 'string' && s.length <= 128)) {
        throw new app.HttpError(400, 'sessions must be a list of names', { code: 'session.badList', params: { max: MAX_CLOSE } });
      }
      const rows = new Map((await read(minutesOf(body.minutes))).map((r) => [r.session, r]));
      const closed = [], skipped = [];
      // The agents of a mission are released, so that they can be woken.
      const members = new Map();
      await Promise.all([...new Set(names)].map(async (name) => {
        const row = rows.get(name);
        if (!row) return void skipped.push({ session: name, reason: 'inUse' });
        try {
          const hold = await app.sessions.draft(name);
          if (hold) return void skipped.push({ session: name, reason: hold });
          if (row.mission) {
            if (!members.has(row.workspaceId)) {
              const m = missions.peek(row.mission);
              members.set(row.workspaceId, release.many(m, [missions.entryOf(m, row.workspaceId)], { by: 'human' }));
            }
            const done = await members.get(row.workspaceId);
            if (done.released.length) closed.push(name); else skipped.push({ session: name, reason: 'inUse' });
          } else if ((await app.sessions.end(name, { onlyIdle: true })).closed) closed.push(name);
          else skipped.push({ session: name, reason: 'inUse' });
        } catch (e) { skipped.push({ session: name, reason: 'failed', message: e.message }); }
      }));
      return { closed, skipped };
    }
  };
}

module.exports = { createUnused, LONG_MINUTES };
