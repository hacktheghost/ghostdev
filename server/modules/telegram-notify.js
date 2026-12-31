'use strict';
// Agent-to-human Telegram notifications: POST /agent/notify, GET /agent/notify?id=...
// Validates text, file confinement, size and rate limits, then writes a request to
// <stateDir>/telegram-outbox for ghostdev-telegram to send without exposing the bot token.
const fs = require('fs');
const P = require('path');
const { inside, lstatOrNull, realpathSoft } = require('../lib/paths');
const { allows } = require('../lib/roots');
const { HIDDEN, refuser, coded } = require('./orchestration/common');
const { newRequestId, botStatus, writeRequest, readResult, ID_RE, HEARTBEAT_STALE_MS } = require('./telegram-notify/outbox');

const fsp = fs.promises;

const BODY_CAP = 64 * 1024;
const MAX_TEXT = 4000;
const MAX_FILES = 5;
const DEFAULT_MAX_FILE_MB = 20;
const HARD_MAX_FILE_MB = 50;             // Telegram Bot API hard limit for sendDocument
const DEFAULT_PER_SESSION = 10;          // per session per hour
const DEFAULT_PER_HOUR = 30;             // across all sessions per hour
const RATE_WINDOW_MS = 60 * 60 * 1000;
const TRACKED_MAX = 500;

const isEnabled = (value) => !['false', 'off', '0'].includes(String(value === undefined ? 'true' : value).trim().toLowerCase());

function positiveNum(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function positiveInt(value, fallback) {
  const n = positiveNum(value, fallback);
  return Math.max(1, Math.floor(n));
}

function parseSettings(env, options = {}) {
  const maxMb = Math.min(positiveNum(env.GHOSTDEV_TELEGRAM_MAX_FILE_MB, DEFAULT_MAX_FILE_MB), HARD_MAX_FILE_MB);
  return {
    enabled: options.enabled !== undefined ? !!options.enabled : isEnabled(env.GHOSTDEV_TELEGRAM_AGENT_NOTIFY),
    maxFileBytes: options.maxFileBytes !== undefined ? options.maxFileBytes : Math.round(maxMb * 1024 * 1024),
    perSessionMax: options.perSessionMax !== undefined ? options.perSessionMax : positiveInt(env.GHOSTDEV_TELEGRAM_NOTIFY_PER_SESSION, DEFAULT_PER_SESSION),
    perHourMax: options.perHourMax !== undefined ? options.perHourMax : positiveInt(env.GHOSTDEV_TELEGRAM_NOTIFY_PER_HOUR, DEFAULT_PER_HOUR),
    rateWindowMs: options.rateWindowMs !== undefined ? options.rateWindowMs : RATE_WINDOW_MS,
    heartbeatStaleMs: options.heartbeatStaleMs !== undefined ? options.heartbeatStaleMs : HEARTBEAT_STALE_MS,
    checkPid: options.checkPid !== undefined ? options.checkPid : true,
    now: options.now || (() => Date.now())
  };
}

// Resolve an attachment path and verify it is a regular file within the workspace or an allowed folder.
async function resolveAttachment(input, { wsReal, filesRootReal, allowed, protectedPaths, maxFileBytes, refuse }) {
  if (typeof input !== 'string' || !input.trim() || input.includes('\0')) {
    throw refuse(400, 'notify.badFile', 'file path must be a non-empty string', { field: 'files' });
  }
  const base = wsReal || filesRootReal;
  const candidate = P.isAbsolute(input) ? P.resolve(input) : P.resolve(base, input);
  const lst = await lstatOrNull(candidate);
  let real;
  try {
    real = await fsp.realpath(candidate);
  } catch (e) {
    if (e.code === 'ELOOP' || (lst && lst.isSymbolicLink())) {
      throw refuse(403, 'fs.brokenLink', 'broken or looping symlink');
    }
    if (e.code === 'ENOENT') throw refuse(404, 'notify.fileNotFound', `file not found: ${P.basename(input)}`);
    throw refuse(400, 'notify.badFile', `cannot access file: ${e.message}`);
  }

  if (!(wsReal && inside(wsReal, real)) && !allowed(real)) {
    throw refuse(403, 'fs.outsideRoot', 'file is outside the workspace and the allowed folders');
  }
  for (const blocked of protectedPaths) {
    if (inside(blocked, real)) {
      throw refuse(403, 'fs.outsideRoot', 'file is inside a protected ghostdev state path');
    }
  }

  let st;
  try { st = await fsp.lstat(real); }
  catch (e) { throw refuse(404, 'notify.fileNotFound', `file not found: ${P.basename(input)}`); }
  if (!st.isFile()) {
    throw refuse(400, 'notify.notFile', 'only regular files can be sent');
  }
  if (st.size === 0) {
    throw refuse(400, 'notify.emptyFile', `file is empty: ${P.basename(real)}`);
  }
  if (st.size > maxFileBytes) {
    const maxMb = +(maxFileBytes / (1024 * 1024)).toFixed(2);
    throw refuse(413, 'notify.fileTooLarge', `file exceeds the ${maxMb} MB limit (${P.basename(real)})`,
      { maxBytes: maxFileBytes, size: st.size }, { maxMb, name: P.basename(real) });
  }
  return { path: real, name: P.basename(real), size: st.size };
}

exports.register = (app, options = {}) => {
  const { HttpError } = app;
  const refuse = refuser(HttpError);
  const cfg = parseSettings(app.cfg.env || {}, options);
  const sessionHits = new Map(); // session -> timestamps[]
  const globalHits = [];         // timestamps[] across all sessions
  const tracked = new Map();     // id -> { workspaceId, createdAt }

  const requireEnabled = () => {
    if (!cfg.enabled) {
      throw refuse(403, 'notify.disabled', 'agent Telegram notifications are turned off on this server');
    }
  };

  const me = ({ workspaceId }) => {
    const ws = app.workspaces.get(workspaceId);
    if (!ws) throw refuse(401, 'agent.workspaceGone', 'this workspace no longer exists', { auth: true });
    return ws;
  };

  function pruneHits(list, now) {
    const cutoff = now - cfg.rateWindowMs;
    while (list.length && list[0] <= cutoff) list.shift();
  }

  function checkRateLimits(session, now) {
    pruneHits(globalHits, now);
    const mine = sessionHits.get(session) || [];
    pruneHits(mine, now);
    if (!mine.length) sessionHits.delete(session);
    else sessionHits.set(session, mine);

    if (mine.length >= cfg.perSessionMax) {
      const retryAfter = Math.max(1, Math.ceil((mine[0] + cfg.rateWindowMs - now) / 1000));
      throw refuse(429, 'notify.rate', `session notification limit reached (${cfg.perSessionMax}/hour); wait ${retryAfter}s`,
        { rate: true, scope: 'session', retryAfter }, { retryAfter, scope: 'session', max: cfg.perSessionMax });
    }
    if (globalHits.length >= cfg.perHourMax) {
      const retryAfter = Math.max(1, Math.ceil((globalHits[0] + cfg.rateWindowMs - now) / 1000));
      throw refuse(429, 'notify.rate', `hourly notification limit reached (${cfg.perHourMax}/hour); wait ${retryAfter}s`,
        { rate: true, scope: 'hour', retryAfter }, { retryAfter, scope: 'hour', max: cfg.perHourMax });
    }
  }

  function recordHit(session, now) {
    const mine = sessionHits.get(session) || [];
    mine.push(now);
    sessionHits.set(session, mine);
    globalHits.push(now);
  }

  function remember(id, workspaceId, now) {
    tracked.set(id, { workspaceId, createdAt: now });
    if (tracked.size > TRACKED_MAX) {
      const oldest = tracked.keys().next().value;
      if (oldest) tracked.delete(oldest);
    }
  }

  function protectedStatePaths() {
    const stateReal = realpathSoft(app.cfg.stateDir);
    return [
      P.join(stateReal, 'run'),
      P.join(stateReal, 'telegram-outbox'),
      P.join(stateReal, 'state.json')
    ];
  }

  // Money is running out somewhere (lib/providers), or an agent could not be updated by itself
  // (lib/software): the owner hears it where they are, in the words of the notice. Without the Telegram service it stays in the inbox.
  async function tellMoney(notice) {
    const now = cfg.now();
    const status = await botStatus(app.cfg.stateDir, { now, staleMs: cfg.heartbeatStaleMs, checkPid: cfg.checkPid });
    if (!status.running || status.privateChats <= 0) return;
    await writeRequest(app.cfg.stateDir, { id: newRequestId(), createdAt: now, workspaceId: null, workspaceName: notice.title, projectName: null, session: null, text: notice.body, files: [] }, { now });
  }
  app.events.on('notice', (notice) => {
    if (cfg.enabled && notice.level === 'attention' && /^(?:provider\.|software\.updateFailed$)/.test(notice.code || '')) tellMoney(notice).catch((e) => console.error(`[telegram-notify] ${e.message}`));
  });

  app.agentRoute('POST', '/agent/notify', coded(HttpError, async (req, res, query, agent) => {
    requireEnabled();
    const body = await app.readJson(req, BODY_CAP);
    const ws = me(agent);

    // Text: optional when files are attached; strip hidden control characters and cap length.
    let text = '';
    if (body.text !== undefined && body.text !== null) {
      if (typeof body.text !== 'string') {
        throw refuse(400, 'field.type', 'text must be a string', { field: 'text' }, { field: 'text' });
      }
      text = body.text.replace(/\r\n?/g, '\n').replace(HIDDEN, '').trim();
      if (Array.from(text).length > MAX_TEXT) {
        throw refuse(400, 'field.tooLong', `text is too long (${MAX_TEXT} characters at most)`,
          { field: 'text', max: MAX_TEXT }, { field: 'text', max: MAX_TEXT });
      }
    }

    // Files: optional array of paths, capped at MAX_FILES.
    let rawFiles = [];
    if (body.files !== undefined && body.files !== null) {
      if (!Array.isArray(body.files)) {
        throw refuse(400, 'field.type', 'files must be an array of paths', { field: 'files' }, { field: 'files' });
      }
      if (body.files.length > MAX_FILES) {
        throw refuse(400, 'notify.tooManyFiles', `at most ${MAX_FILES} files per notification`,
          { field: 'files', max: MAX_FILES }, { max: MAX_FILES });
      }
      rawFiles = body.files;
    }

    if (!text && !rawFiles.length) {
      throw refuse(400, 'notify.empty', 'provide text or at least one file');
    }

    let wsReal = null;
    try {
      const wsPath = app.workspaces.path(ws.id);
      if (wsPath) wsReal = await fsp.realpath(wsPath);
    } catch (e) { /* workspace without an existing folder falls back to filesRoot */ }
    const filesRootReal = await fsp.realpath(app.cfg.filesRoot).catch(() => P.resolve(app.cfg.filesRoot));
    const protectedPaths = protectedStatePaths();

    const files = [];
    for (const input of rawFiles) {
      files.push(await resolveAttachment(input, { wsReal, filesRootReal, allowed: (real) => allows(app.cfg, real), protectedPaths, maxFileBytes: cfg.maxFileBytes, refuse }));
    }

    const now = cfg.now();
    checkRateLimits(agent.session, now);

    const status = await botStatus(app.cfg.stateDir, { now, staleMs: cfg.heartbeatStaleMs, checkPid: cfg.checkPid });
    if (!status.running) {
      if (status.reason === 'disabled') {
        throw refuse(403, 'notify.disabled', 'agent Telegram notifications are turned off in the Telegram service');
      }
      throw refuse(503, 'notify.botDown', 'the Telegram service is not installed or not running');
    }
    if (status.privateChats <= 0) {
      throw refuse(503, 'notify.noPrivateChats', 'the Telegram service has no allowed private chats configured');
    }

    recordHit(agent.session, now);

    const project = ws.projectId ? app.projects.get(ws.projectId) : null;
    const id = newRequestId();
    const request = {
      id,
      createdAt: now,
      workspaceId: ws.id,
      workspaceName: ws.name,
      projectName: project ? project.name : null,
      session: agent.session,
      text,
      files
    };
    await writeRequest(app.cfg.stateDir, request, { now });
    remember(id, ws.id, now);

    return {
      id,
      status: 'pending',
      files: files.map(({ name, size }) => ({ name, size }))
    };
  }));

  // What the server itself has to say (the report of a company): the same outbox, bot and limits.
  // `key` stands for the session in the hourly limit.
  app.telegram.provide(async ({ text, label = 'ghostdev', key = 'server' }) => {
    if (!cfg.enabled) return { queued: false, reason: 'notify.disabled' };
    const now = cfg.now();
    const status = await botStatus(app.cfg.stateDir, { now, staleMs: cfg.heartbeatStaleMs, checkPid: cfg.checkPid });
    if (!status.running) return { queued: false, reason: 'notify.botDown' };
    if (status.privateChats <= 0) return { queued: false, reason: 'notify.noPrivateChats' };
    checkRateLimits(key, now);
    recordHit(key, now);
    const id = newRequestId();
    const plain = String(text).replace(/\r\n?/g, '\n').replace(HIDDEN, '').trim();
    await writeRequest(app.cfg.stateDir, {
      id, createdAt: now, workspaceId: null, workspaceName: label, projectName: null, session: key,
      text: Array.from(plain).slice(0, MAX_TEXT).join(''), files: []
    }, { now });
    return { queued: true, id };
  });

  app.agentRoute('GET', '/agent/notify', coded(HttpError, async (req, res, query, agent) => {
    requireEnabled();
    const ws = me(agent);
    const id = query.get('id') || '';
    if (!ID_RE.test(id)) throw refuse(400, 'notify.badId', 'invalid notification id', { field: 'id' });

    const known = tracked.get(id);
    if (known && known.workspaceId !== ws.id) {
      throw refuse(404, 'notify.notFound', 'no such notification');
    }
    const result = await readResult(app.cfg.stateDir, id);
    if (!result) throw refuse(404, 'notify.notFound', 'no such notification');
    if (result.workspaceId && result.workspaceId !== ws.id) {
      throw refuse(404, 'notify.notFound', 'no such notification');
    }
    if (!known && !result.workspaceId) {
      throw refuse(404, 'notify.notFound', 'no such notification');
    }

    if (result.status === 'pending') {
      const now = cfg.now();
      const status = await botStatus(app.cfg.stateDir, { now, staleMs: cfg.heartbeatStaleMs, checkPid: cfg.checkPid });
      if (!status.running) {
        return {
          id,
          status: 'failed',
          error: 'the Telegram service stopped before delivering the notification',
          code: 'notify.botDown'
        };
      }
      return { id, status: 'pending' };
    }

    return {
      id: result.id,
      status: result.status,
      sentTo: result.sentTo,
      sent: result.sent,
      error: result.error,
      warning: result.warning,
      finishedAt: result.finishedAt
    };
  }));
};

exports.MAX_TEXT = MAX_TEXT;
exports.MAX_FILES = MAX_FILES;
exports.parseSettings = parseSettings;
exports.resolveAttachment = resolveAttachment;
