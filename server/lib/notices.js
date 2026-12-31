'use strict';
// Notices (what the user should hear about) and the session state tracker that produces them.
//
// `level` says how urgent a notice is: `attention` means somebody cannot go on without the
// user, `error` that something failed, `info` is news that can wait in the inbox.
const { HttpError } = require('./http');
const { newId } = require('./util');

const DEDUPE_MS = 5000;
const ACTIVITY_QUIET_MS = 6000;  // on top of the detector's own window
const ACTIVITY_REPEAT_MS = 30000; // a chatty agent must not ping twice within this
const WATCH_MS = 45000;           // a page that stops saying what it shows is gone
const WATCH_CLIENTS = 100;

// Which sessions are on somebody's screen, as the pages report it: a turn that ends there is
// not news. report({ client, sessions }) replaces what that page said before.
function createWatching({ now = Date.now } = {}) {
  const clients = new Map(); // page id -> { sessions, until }
  return {
    report({ client, sessions } = {}) {
      if (typeof client !== 'string' || !/^[\w.-]{1,64}$/.test(client) ||
          !Array.isArray(sessions) || sessions.length > 50 || !sessions.every((s) => typeof s === 'string' && s.length <= 128)) {
        throw new HttpError(400, 'client (an id) and sessions (a list of names) are required', { code: 'session.badWatch', params: {} });
      }
      clients.delete(client); // the newest last
      if (sessions.length) clients.set(client, { sessions: new Set(sessions), until: now() + WATCH_MS });
      for (const [id, seen] of clients) if (seen.until <= now() || clients.size > WATCH_CLIENTS) clients.delete(id);
      return { ok: true, ttlMs: WATCH_MS };
    },
    has(name) {
      const at = now();
      for (const seen of clients.values()) if (seen.until > at && seen.sessions.has(name)) return true;
      return false;
    }
  };
}

function createNotices({ log, events }) {
  // `code` + `params` let the UI translate a server-written notice; title and body stay the
  // English fallback.
  function add({ level, workspaceId = null, session = null, title, body = '', state = null, code, params }) {
    const notice = { id: newId(), ts: Date.now(), level, workspaceId, session, title, body, state };
    if (typeof code === 'string') Object.assign(notice, { code, params: params || {} });
    log.append(notice);
    events.emit('notice', notice);
    return notice;
  }
  return {
    add,
    since: (ts, limit) => log.since(Number(ts) || 0, Math.max(1, Math.min(1000, Number(limit) || 100)))
  };
}

// What, if anything, a change from `from` to `to` is worth telling.
function describe(from, to, asked, notice) {
  if (to === 'perms' && from !== 'perms') {
    if (notice) return { level: 'attention', phrase: 'Shows a notice and waits for you', code: 'session.notice' };
    return asked ? { level: 'attention', phrase: 'Has a question', code: 'session.question' }
      : { level: 'attention', phrase: 'Needs your approval', code: 'session.approval' };
  }
  if (to === 'error' && from !== 'error') return { level: 'error', phrase: 'Stopped with an error', code: 'session.error' };
  if ((to === 'input' && from === 'busy') || (to === 'done' && from !== 'done')) {
    return { level: 'info', phrase: 'Finished', code: 'session.finished' };
  }
  return null;
}

// Single source of truth for "since when is this session in this state". Both the hook
// receiver and the periodic monitor report here, so each change is announced once.
// `announce({ name, workspaceId, level, phrase, code, state, detail })`
function createTracker({ announce, onChange = () => {} }) {
  const sessions = new Map();

  // `quietFirst`: the agent was started without a prompt, so its first wait is no news.
  function observe(name, seen, now = Date.now()) {
    const { state, source = 'screen', detail = '', asked = false, quiet = false, quietFirst = false, created, workspaceId = null } = seen;
    let entry = sessions.get(name);
    if (entry && created && entry.created && entry.created !== created) entry = null; // a new session, same name
    if (!entry) {
      // A notice on the very first look at a new session is news; one found after a restart is not.
      const base = seen.notice && created && now - created * 1000 < 60000 ? 'busy' : state;
      entry = { state, base, since: now, ticks: 1, created: created || 0, waited: state === 'input', lastInput: 0, said: null, finished: false };
      sessions.set(name, entry);
      return entry.since;
    }
    if (created) entry.created = created;
    if (state !== entry.state) {
      entry.state = state;
      entry.since = now;
      entry.ticks = 0;
      onChange(name, workspaceId);
    }
    entry.ticks++;
    if (state === entry.base) return entry.since;
    // Screen reading can flicker and agents pause: wait before believing them.
    if (source === 'screen' && entry.ticks < 2) return entry.since;
    if (source === 'activity' && state === 'input' && now - entry.since < ACTIVITY_QUIET_MS) return entry.since;

    const from = entry.base;
    entry.base = state;
    const first = state === 'input' && !entry.waited;
    if (state === 'input') entry.waited = true;
    const what = !quiet && !(first && quietFirst) && describe(from, state, asked, seen.notice);
    // Waiting at the prompt after work, as opposed to never started or interrupted. (A turn can
    // also end right after an answered dialog, which is no news to whoever answered it.)
    entry.finished = state === 'input' && ((!!what && what.code === 'session.finished') || (from === 'perms' && (source === 'hooks' || source === 'log') && !quiet));
    if (!what) return entry.since;
    if (source === 'activity' && state === 'input') {
      if (now - entry.lastInput < ACTIVITY_REPEAT_MS) return entry.since;
      entry.lastInput = now;
    }
    const key = `${what.level}:${what.phrase}`;
    if (entry.said && entry.said.key === key && now - entry.said.at < DEDUPE_MS) return entry.since;
    entry.said = { key, at: now };
    announce({ name, workspaceId, level: what.level, phrase: what.phrase, code: what.code, state, detail });
    return entry.since;
  }

  return {
    observe,
    // Whether the session is at its prompt because a turn ended there.
    finished(name) {
      const entry = sessions.get(name);
      return !!entry && entry.state === 'input' && entry.base === 'input' && entry.finished;
    },
    rename(from, to) {
      const entry = sessions.get(from);
      if (entry) { sessions.delete(from); sessions.set(to, entry); }
    },
    prune(names) {
      for (const name of sessions.keys()) if (!names.has(name)) sessions.delete(name);
    }
  };
}

module.exports = { createNotices, createTracker, createWatching };
