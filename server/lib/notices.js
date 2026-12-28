'use strict';
// Notices (what the user should hear about) and the session state tracker that produces them.
const { newId } = require('./util');

const DEDUPE_MS = 5000;
const ACTIVITY_QUIET_MS = 6000;  // on top of the detector's own window
const ACTIVITY_REPEAT_MS = 30000; // a chatty agent must not ping twice within this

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
function describe(from, to, asked) {
  if (to === 'perms' && from !== 'perms') {
    return asked ? { level: 'attention', phrase: 'Has a question', code: 'session.question' }
      : { level: 'attention', phrase: 'Needs your approval', code: 'session.approval' };
  }
  if (to === 'input' && from === 'busy') return { level: 'attention', phrase: 'Waiting for you', code: 'session.waiting' };
  if (to === 'error' && from !== 'error') return { level: 'error', phrase: 'Stopped with an error', code: 'session.error' };
  if (to === 'done' && from !== 'done') return { level: 'info', phrase: 'Finished', code: 'session.finished' };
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
      entry = { state, base: state, since: now, ticks: 1, created: created || 0, waited: state === 'input', lastInput: 0, said: null };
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
    const what = !quiet && !(first && quietFirst) && describe(from, state, asked);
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
    rename(from, to) {
      const entry = sessions.get(from);
      if (entry) { sessions.delete(from); sessions.set(to, entry); }
    },
    prune(names) {
      for (const name of sessions.keys()) if (!names.has(name)) sessions.delete(name);
    }
  };
}

module.exports = { createNotices, createTracker };
