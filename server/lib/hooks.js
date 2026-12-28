'use strict';
// Endpoints Claude Code calls (hooks and status line), authenticated with a per-session token.
const crypto = require('crypto');
const { HttpError, readJson } = require('./http');
const { applyEvent } = require('./hook-state');
const { withTimeout } = require('./util');

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const HOOK_BODY = 16 * 1024 * 1024; // PostToolUse carries the tool output
const STATUS_BODY = 1024 * 1024;
const HOLD_MS = 3000; // Claude Code gives up on a hook after 5 s
// After these, files in the workspace may be different (a subagent's tools count too).
const CHANGES_FILES = new Set(['PostToolUse', 'PostToolUseFailure', 'Stop', 'SubagentStop']);

// From this machine, and not forwarded by a reverse proxy on behalf of somebody else.
function isLocal(req) {
  const h = req.headers;
  if (h['x-forwarded-for'] || h['x-forwarded-host'] || h['x-real-ip'] || h.forwarded) return false;
  return LOOPBACK.has(req.socket.remoteAddress) || req.socket.remoteAddress === req.socket.localAddress;
}

const digest = (s) => crypto.createHash('sha256').update(String(s)).digest();

// onState(record, state, quiet) after a hook changed a session's state; onFilesChanged(record)
// after one that may follow a change to files.
function createHooks({ launches, usage, onState, onFilesChanged = () => {} }) {
  const states = new Map(); // session -> state from hook-state.js
  const prompted = new Set(); // listeners for the start of a turn
  const watchers = new Set(); // modules: every hook event of every session
  const meters = new Set();   // modules: every status line input

  // Returns a promise when a listener asks for the answer to wait for it, else null.
  function tell(listeners, record, data) {
    if (!listeners.size) return null;
    const session = { session: record.session, workspaceId: record.workspaceId, agent: record.agent };
    const failed = (e) => console.error(`[hooks] listener: ${(e && e.message) || e}`);
    const waits = [];
    for (const fn of listeners) {
      try {
        const result = fn(session, data);
        if (result && typeof result.then === 'function') waits.push(result.then(null, failed));
      } catch (e) { failed(e); }
    }
    return waits.length ? Promise.all(waits) : null;
  }

  function authorize(req, query) {
    if (!isLocal(req)) throw new HttpError(403, 'hooks are accepted from this machine only');
    const record = launches.get(query.get('s'));
    const token = req.headers['x-ghostdev-hook'];
    if (!record || typeof token !== 'string' || !crypto.timingSafeEqual(digest(token), digest(record.token))) {
      throw new HttpError(403, 'bad hook token');
    }
    return record;
  }

  function apply(record, event) {
    const id = event.session_id;
    if (typeof id === 'string' && !event.agent_id && id !== record.claudeSessionId) {
      launches.patch(record.session, { claudeSessionId: id.slice(0, 100) });
    }
    if (CHANGES_FILES.has(event.hook_event_name)) onFilesChanged(record);
    const held = tell(watchers, record, event);
    if (event.hook_event_name === 'UserPromptSubmit' && !event.agent_id) {
      for (const fn of prompted) {
        try { fn(record.session); } catch (e) { console.error(`[hooks] prompt listener: ${e.message}`); }
      }
    }
    const result = applyEvent(states.get(record.session), event);
    if (result) {
      states.set(record.session, result.next);
      onState(record, result.next, result.quiet);
    }
    return held;
  }

  // Claude Code treats an empty 2xx response as "nothing to add".
  const done = (res) => { res.writeHead(200, { 'Content-Length': 0 }); res.end(); };

  return {
    apply,
    onPrompt: (fn) => { prompted.add(fn); },
    watch: (fn) => { watchers.add(fn); },
    watchStatusline: (fn) => { meters.add(fn); },
    get: (session) => states.get(session),
    drop: (session) => states.delete(session),
    prune(names) {
      for (const name of states.keys()) if (!names.has(name)) states.delete(name);
    },
    register(route) {
      route('POST', '/hooks/claude', async (req, res, query) => {
        const record = authorize(req, query);
        const held = apply(record, await readJson(req, HOOK_BODY));
        if (held) await withTimeout(held, HOLD_MS).catch(() => {});
        done(res);
      }, { hook: true });
      route('POST', '/hooks/statusline', async (req, res, query) => {
        const record = authorize(req, query);
        const data = await readJson(req, STATUS_BODY);
        usage.record(record, data);
        tell(meters, record, data);
        done(res);
      }, { hook: true });
    }
  };
}

module.exports = { createHooks, isLocal };
