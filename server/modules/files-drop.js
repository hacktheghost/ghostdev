'use strict';
/*
 * Files the user hands to agents: dropped, pasted or picked in the interface, and asked for by
 * an agent (`ghostdev files request`). See docs/files-drop.md.
 *
 * For the interface:
 *   GET  /drops                              -> { enabled, limits, folder, keepDays, requests, offers }
 *   POST /drops/begin { s | ws | request | dir, items: [{ path, size }] } -> { id, files }
 *   PUT  /drops/chunk?id&n&at   raw bytes    -> { have }
 *   GET  /drops/state?id                     -> { id, files: [{ have, size }] }
 *   POST /drops/finish { id, note?, anyway? } -> { id, files, entries }
 *   POST /drops/cancel { id }
 *   POST /drops/insert { s, id | paths | urls, draft? } -> { inserted, text } | { inserted: false, reason }
 *   POST /drops/reveal { id } | { offer, n } -> { ticket }  for the desktop shell (lib/reveal.js)
 *   POST /drops/remove { id }
 *   POST /drops/decline { request, reason? }
 *   GET  /drops/offer?id&n                   the bytes of an offered file
 *   POST /drops/offer/dismiss { id }
 * For agents: /agent/files (GET), /agent/files/request (POST, GET), /cancel, /offer.
 *
 * Kept in <workspace>/.ghostdev/inbox, which ignores itself for git, or under the state directory
 * for sessions without a workspace.
 */
const fs = require('fs');
const P = require('path');
const crypto = require('crypto');
const fsapi = require('../lib/fsapi');
const { resolveIn, relBelow } = require('../lib/paths');
const { cfgFor, resolveShown, resolveShownDir } = require('../lib/roots');
const { promptPath, quotingOf } = require('../lib/agent-traits');
const { createTyper } = require('./shared/type-paths');
const { clip, oneLine, coded } = require('./orchestration/common');
const { accepts } = require('./files-drop/accept');
const { createUploads } = require('./files-drop/uploads');
const { createRequests } = require('./files-drop/requests');
const { createGone } = require('./files-drop/gone');

const fsp = fs.promises;
const FOLDER = '.ghostdev/inbox';
const MB = 1024 * 1024, HOUR = 60 * 60 * 1000;
const BEGIN_BODY = 4 * MB;       // the names of a large folder
const FOLDER_FILES = 5000;       // into a folder of the file explorer
const WAIT_MAX_MS = 25 * 1000;   // of one request: the command asks again
const OFFER_FILES = 20, OFFERS = 10;

const isImage = (type) => /^image\/(png|jpeg|gif|webp)$/.test(type || '');

function settingsOf(cfg) {
  const env = cfg.env || {};
  const num = (key, fallback, min = 0) => { const n = Number(env[key]); return env[key] !== undefined && env[key] !== '' && Number.isFinite(n) && n >= min ? n : fallback; };
  return {
    file: Math.min(cfg.maxUpload, num('GHOSTDEV_DROP_MAX_MB', 1024, 0.001) * MB),
    total: num('GHOSTDEV_DROP_TOTAL_MB', 4096, 0.001) * MB,
    files: Math.floor(num('GHOSTDEV_DROP_MAX_FILES', 1000, 1)),
    keepMs: num('GHOSTDEV_DROP_KEEP_DAYS', 30) * 24 * HOUR,
    expireMs: num('GHOSTDEV_FILES_REQUEST_HOURS', 24, 0.0001) * HOUR,
    pending: Math.floor(num('GHOSTDEV_FILES_REQUEST_PENDING', 5, 1)),
    staleMs: num('GHOSTDEV_DROP_STALE_MS', 30 * 60 * 1000, 1),
    goneMs: num('GHOSTDEV_DROP_GONE_MS', 2 * 60 * 1000)
  };
}

exports.register = (app) => {
  const { cfg, HttpError } = app;
  const settings = settingsOf(cfg);
  const refuse = (status, code, message, params = {}, flags = {}) => new HttpError(status, message, Object.assign({ code, params }, flags));
  // Another user's tmux (a server running as root) has to be able to read the file.
  const mode = cfg.canLaunch ? 0o600 : 0o644;
  const records = () => app.store.get('drops') || [];
  const offers = () => app.store.get('offers') || [];
  const changed = (ws) => { app.events.emit('drops', { ws: ws || null }); app.needsUser.changed(); };
  const typer = createTyper(app);
  const uploads = createUploads({ refuse, staleMs: settings.staleMs, parts: { list: () => app.store.get('parts') || [], set: (list) => app.store.set('parts', list) } });
  const requests = createRequests({ app, refuse, settings, changed });

  // What somebody the server is shared with may name: things of a workspace shared with them, and
  // of the uploads those they began themselves.
  if (app.access) {
    const placed = (list) => (id, view) => { const found = list().find((x) => x.id === id); return !!found && view.ws(found.ws); };
    app.access.provide('drop', placed(records));
    app.access.provide('offer', placed(offers));
    app.access.provide('request', placed(requests.all));
    app.access.provide('upload', (id, view) => {
      const about = uploads.peek(id);
      return !!about && !!view.id && about.by === view.id && (about.kind === 'folder' ? view.holds(about.dir) : view.ws(about.ws));
    });
  }
  const byOf = (req) => (req.person ? req.person.id : '');

  const writable = () => {
    if (!cfg.filesEnabled) throw refuse(403, 'files.disabled', 'file explorer disabled');
    if (!cfg.filesRw) throw refuse(403, 'files.readOnly', 'read-only mode');
  };
  const guard = (handler, { write = true } = {}) => coded(HttpError, async (req, res, query) => {
    if (req.headers['x-ghostdev-agent'] !== undefined) throw refuse(403, 'drops.agent', 'agents ask for files with "ghostdev files request"');
    if (write) writable();
    return handler(req, res, query);
  });

  // ---- where files go -------------------------------------------------------

  // The folder ignores everything in it, itself included, before anything is written there. A
  // file that says something else, or a link in its place, is replaced.
  async function ignore(dir) {
    const file = P.join(dir, '.gitignore');
    const st = await fsp.lstat(file).catch(() => null);
    if (st && st.isFile() && st.size === 2 && await fsp.readFile(file, 'utf8') === '*\n') return;
    if (st) await fsp.rm(file, { recursive: true, force: true });
    await fsp.writeFile(file, '*\n', { flag: 'wx' }).catch((e) => { if (e.code !== 'EEXIST') throw e; });
  }

  async function inboxOf(ws, session) {
    if (ws && app.workspaces.get(ws)) {
      const root = await fsp.realpath(app.workspaces.path(ws));
      // Symlinks are resolved: a repository cannot point this folder outside its work tree.
      const dir = await resolveIn(root, FOLDER);
      await fsp.mkdir(dir, { recursive: true });
      await ignore(dir);
      return { dir, root };
    }
    const dir = P.join(await fsp.realpath(cfg.stateDir), 'inbox', session);
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    return { dir, root: null };
  }

  const FOLDER_LIMITS = { file: cfg.maxUpload, total: Infinity, files: FOLDER_FILES };

  app.route('POST', '/drops/begin', guard(async (req) => {
    const body = await app.readJson(req, BEGIN_BODY);
    let drop;
    if (typeof body.dir === 'string') { // the file explorer: into that folder, for nobody in particular
      const dir = await resolveShownDir(cfgFor(cfg, req), body.dir);
      drop = await uploads.begin({ items: body.items, limits: FOLDER_LIMITS, dir, mode: 0o666, about: { kind: 'folder', dir, by: byOf(req) } });
    } else {
      let ws = null, session = null, request = null;
      if (body.request !== undefined) {
        const r = requests.pendingOf(body.request);
        ({ ws, session } = r);
        request = r.id;
      } else if (body.s !== undefined) {
        const found = await typer.sessionNamed(body.s);
        ws = found.workspaceId;
        session = found.name;
      } else if (typeof body.ws === 'string') ws = body.ws;
      else throw refuse(400, 'drops.noTarget', 'a session, a workspace or a folder is required');
      if (ws && !app.workspaces.get(ws)) throw refuse(404, 'workspace.notFound', 'no such workspace');
      const { dir, root } = await inboxOf(ws, session);
      drop = await uploads.begin({ items: body.items, limits: settings, dir, mode, about: { kind: 'inbox', ws, session, request, root, by: byOf(req) } });
    }
    return { id: drop.id, files: drop.items.map(() => ({ have: 0 })) };
  }));

  app.route('PUT', '/drops/chunk', guard((req, res, query) => uploads.chunk(req, { id: query.get('id'), n: Number(query.get('n')), at: Number(query.get('at')) })));
  app.route('GET', '/drops/state', guard((req, res, query) => uploads.state(query.get('id'))));
  app.route('POST', '/drops/cancel', guard(async (req) => { await uploads.cancel((await app.readJson(req)).id); return { ok: true }; }));

  app.route('POST', '/drops/finish', guard(async (req) => {
    const { id, note, anyway } = await app.readJson(req);
    const { about } = uploads.find(id);
    const request = about.request ? requests.pendingOf(about.request) : null;
    if (request) requests.checkNote(note);
    let other = false;
    const { files, entries } = await uploads.finish(id, (items) => {
      if (!request) return;
      const wrong = items.filter((item) => !accepts(request.accept, item)).map((item) => item.name);
      const count = new Set(items.map((item) => (item.segments.length > 1 ? `d:${item.top}` : `f:${items.indexOf(item)}`))).size;
      other = wrong.length > 0 || (request.max !== null && count > request.max);
      if (anyway === true || !other) return;
      if (wrong.length) throw refuse(409, 'drops.notAccepted', 'not the kind of file that was asked for', { names: wrong.slice(0, 5).join(', '), n: wrong.length }, { names: wrong.slice(0, 50) });
      throw refuse(409, 'drops.moreThanAsked', `at most ${request.max} file(s) were asked for`, { max: request.max });
    });
    if (about.kind === 'folder') return { id, files: files.map(({ name, size, type }) => ({ name, size, type })), entries: entries.map((e) => P.basename(e.path)) };
    app.store.set('drops', [...records(), { id, ws: about.ws, s: about.session, at: Date.now(), entries, files: files.map((f) => f.path) }]);
    if (request) {
      try { requests.pendingOf(request.id); } catch (e) { await drop((r) => r.id === id); throw e; } // decided on another screen meanwhile
      requests.give(request.id, { files, note, other });
    }
    sweep().catch(() => {});
    return { id, files: files.map((f) => Object.assign({ rel: about.root ? relBelow(about.root, f.path) : null }, f)), entries: entries.map((e) => e.path) };
  }));

  // ---- naming them to an agent ------------------------------------------------

  const formOf = (session) => (session.agent && session.agent !== 'shell' ? app.agents.trait(session.agent, 'filePath') : null);

  // The shell that will read what is typed, or undefined where an agent does.
  const readerOf = (session) => (session.agent && session.agent !== 'shell' ? undefined : quotingOf(session.cmd));

  async function named(session, body, own) {
    const form = formOf(session);
    const shell = readerOf(session);
    if (body.id !== undefined) {
      const record = records().find((r) => r.id === body.id);
      // Files go only into the sessions of where they were stored.
      if (!record || (record.ws ? record.ws !== session.workspaceId : record.s !== session.name)) throw refuse(404, 'drops.notFound', 'no such files');
      return record.entries.map((e) => promptPath(form, { path: e.path, image: isImage(e.type), shell }));
    }
    if (Array.isArray(body.paths) && body.paths.length && body.paths.length <= 100) {
      const out = [];
      for (const rel of body.paths) {
        const path = await resolveShown(own, rel);
        await fsp.access(path);
        if (/[\x00-\x1f\x7f]/.test(path)) throw refuse(400, 'fs.badName', 'invalid name'); // would press Enter
        out.push(promptPath(form, { path, image: /\.(png|jpe?g|gif|webp)$/i.test(path), shell }));
      }
      return out;
    }
    if (Array.isArray(body.urls) && body.urls.length && body.urls.length <= 20) {
      return body.urls.map((text) => {
        let url = null;
        try { url = new URL(String(text)); } catch (e) { /* refused below */ }
        if (!url || !/^https?:$/.test(url.protocol) || url.href.length > 4096) throw refuse(400, 'drops.badLink', 'only web addresses');
        const { href } = url;
        if (shell === undefined) return href;
        return shell === 'cmd' ? `"${href}"` : `'${href.replace(/'/g, '%27')}'`; // an address has no double quote
      });
    }
    throw refuse(400, 'drops.noFiles', 'no files');
  }

  app.route('POST', '/drops/insert', guard(async (req) => {
    const body = await app.readJson(req);
    const session = await typer.sessionNamed(body.s);
    const text = `${(await named(session, body, cfgFor(cfg, req))).join(' ')} `;
    // The message box of the chat view puts it at its own cursor.
    if (body.draft === true) return { inserted: false, reason: 'draft', text };
    return typer.type(session, text);
  }));

  // ---- keeping and deleting ---------------------------------------------------

  // Only what was recorded here is ever deleted, never through a link, and the folders a dropped
  // folder left empty.
  async function unlink(record) {
    const base = record.ws && app.workspaces.get(record.ws) ? (await inboxOf(record.ws)).dir : null;
    for (const path of record.files) {
      const dir = P.dirname(path);
      if (await fsp.realpath(dir).catch(() => null) !== dir) continue;
      await fsp.rm(path, { force: true });
    }
    for (const entry of record.entries.filter((e) => e.dir)) {
      const dirs = [...new Set(record.files.filter((f) => f.startsWith(entry.path + P.sep)).flatMap((f) => {
        const up = [];
        for (let d = P.dirname(f); d.startsWith(entry.path); d = P.dirname(d)) up.push(d);
        return up;
      }))].sort((a, b) => b.length - a.length);
      for (const dir of dirs) if (dir !== base) await fsp.rmdir(dir).catch(() => {});
    }
  }
  async function drop(match) {
    const gone = records().filter(match);
    if (!gone.length) return;
    const ids = new Set(gone.map((r) => r.id));
    app.store.set('drops', records().filter((r) => !ids.has(r.id)));
    for (const record of gone) await unlink(record).catch((e) => console.error(`[files-drop] ${e.message}`));
  }
  async function sweep() {
    requests.expire();
    const at = Date.now();
    const stale = offers().filter((o) => at - o.at > settings.expireMs);
    if (stale.length) { app.store.set('offers', offers().filter((o) => !stale.includes(o))); changed(); }
    await uploads.sweep();
    if (settings.keepMs) await drop((r) => at - r.at > settings.keepMs);
  }

  // The first of what was given, or one offered file.
  app.route('POST', '/drops/reveal', guard(async (req) => {
    const { id, offer: offered, n = 0 } = await app.readJson(req);
    if (offered !== undefined) return app.reveal.issue(await offeredFile(offered, n));
    const record = records().find((r) => r.id === id);
    if (!record) throw refuse(404, 'drops.notFound', 'no such files');
    return app.reveal.issue(record.entries[0].path);
  }, { write: false }));

  app.route('POST', '/drops/remove', guard(async (req) => {
    const { id } = await app.readJson(req);
    if (!records().some((r) => r.id === id)) throw refuse(404, 'drops.notFound', 'no such files');
    await drop((r) => r.id === id);
    return { ok: true };
  }));

  // ---- the user's side of requests and offers -----------------------------------

  app.route('GET', '/drops', guard(() => ({
    enabled: cfg.filesEnabled && cfg.filesRw, folder: FOLDER, keepDays: settings.keepMs / (24 * HOUR),
    limits: { file: settings.file, total: settings.total, files: settings.files, folderFile: cfg.maxUpload, folderFiles: FOLDER_FILES },
    requests: requests.pending(),
    offers: offers().map((o) => ({ id: o.id, session: o.session, workspaceId: o.ws, note: o.note, at: o.at, files: o.files.map(({ name, size }) => ({ name, size })) }))
  }), { write: false }));

  app.route('POST', '/drops/decline', guard(async (req) => {
    const { request, reason } = await app.readJson(req);
    const answer = requests.decline(request, reason);
    await uploads.cancelWhere((about) => about.request === request);
    return answer;
  }, { write: false }));

  // -> { ws, rel } of an offered file.
  function offerOf(id, n) {
    const offer = offers().find((o) => o.id === id);
    const file = offer && offer.files[Number(n)];
    if (!file || !app.workspaces.get(offer.ws)) throw refuse(404, 'drops.notFound', 'no such files');
    return { ws: offer.ws, rel: file.rel };
  }
  async function offeredFile(id, n) {
    const { ws, rel } = offerOf(id, n);
    return resolveIn(await fsp.realpath(app.workspaces.path(ws)), rel);
  }

  app.route('GET', '/drops/offer', guard(async (req, res, query) => {
    const { ws, rel } = offerOf(query.get('id'), query.get('n'));
    // Resolved again: what was a file of the workspace may be a link out of it by now.
    const root = await fsp.realpath(app.workspaces.path(ws));
    await fsapi.read({ filesRoot: root }, req, res, new URLSearchParams({ path: rel, dl: '1' }));
  }, { write: false }));

  app.route('POST', '/drops/offer/dismiss', guard(async (req) => {
    const { id } = await app.readJson(req);
    const offer = offers().find((o) => o.id === id);
    if (offer) { app.store.set('offers', offers().filter((o) => o.id !== id)); changed(offer.ws); }
    return { ok: true };
  }, { write: false }));

  // ---- the agent's side ------------------------------------------------------------

  const agentRoute = (method, path, handler) => app.agentRoute(method, path, coded(HttpError, handler));

  agentRoute('POST', '/agent/files/request', async (req, res, query, agent) => {
    const body = await app.readJson(req);
    if (!cfg.filesEnabled || !cfg.filesRw) throw refuse(409, 'drops.off', 'the user cannot give files here: files are disabled or read-only on this server');
    return requests.ask(agent, body);
  });
  agentRoute('GET', '/agent/files/request', (req, res, query, agent) => {
    const seconds = Number(query.get('wait') || 0);
    return requests.wait(agent, query.get('id'), Math.min(WAIT_MAX_MS, seconds > 0 ? seconds * 1000 : 0), res);
  });
  agentRoute('POST', '/agent/files/cancel', async (req, res, query, agent) => {
    const { id } = await app.readJson(req);
    const answer = requests.withdraw(agent, id);
    await uploads.cancelWhere((about) => about.request === id);
    return answer;
  });
  // What the user put in this workspace: asked for or not.
  agentRoute('GET', '/agent/files', async (req, res, query, agent) => {
    const files = [];
    for (const r of records().filter((x) => x.ws === agent.workspaceId)) {
      for (const path of r.files) {
        const st = await fsp.lstat(path).catch(() => null);
        if (st && st.isFile()) files.push({ path, name: P.basename(path), size: st.size, at: r.at });
      }
    }
    return { requests: requests.list(agent), files };
  });

  agentRoute('POST', '/agent/files/offer', async (req, res, query, agent) => {
    const { paths, note } = await app.readJson(req);
    if (!Array.isArray(paths) || !paths.length || paths.length > OFFER_FILES || !paths.every((p) => typeof p === 'string' && p)) throw refuse(400, 'drops.badOffer', `name 1 to ${OFFER_FILES} files`, { max: OFFER_FILES });
    const mine = offers().filter((o) => o.ws === agent.workspaceId);
    if (mine.length >= OFFERS) throw refuse(429, 'drops.tooManyOffers', `${OFFERS} offers of this workspace are open already`, { max: OFFERS });
    const root = await fsp.realpath(app.workspaces.path(agent.workspaceId));
    const files = [];
    for (const path of paths) {
      const real = await fsp.realpath(P.resolve(root, path)).catch(() => null);
      if (!real) throw refuse(404, 'fs.notFound', `file not found: ${clip(oneLine(path), 100)}`);
      const rel = relBelow(root, real);
      if (!rel) throw refuse(403, 'fs.outsideRoot', `not a file of this workspace: ${clip(oneLine(path), 100)}`);
      const st = await fsp.stat(await resolveIn(root, rel));
      if (!st.isFile()) throw refuse(400, 'fs.notFile', `not a regular file: ${clip(oneLine(path), 100)}`);
      files.push({ rel, name: oneLine(P.basename(real)), size: st.size });
    }
    const ws = app.workspaces.get(agent.workspaceId);
    const offer = { id: crypto.randomBytes(5).toString('hex'), ws: agent.workspaceId, session: agent.session, note: clip(oneLine(note || ''), 300), at: Date.now(), files };
    app.store.set('offers', [...offers(), offer]);
    app.notify({ level: 'info', workspaceId: ws.id, session: agent.session, title: ws.name, body: `Has ${files.length} file(s) for you: ${clip(files.map((f) => f.name).join(', '), 200)}`,
      code: 'files.offer', params: { id: offer.id, n: files.length, names: clip(files.map((f) => f.name).join(', '), 200) } });
    changed(ws.id);
    return { id: offer.id, files: files.map(({ name, size }) => ({ name, size })) };
  });

  // Only what reads, as for the board: asking and offering follow the session's permission mode.
  app.agents.allowCommands(() => ['files wait', 'files list']);
  app.needsUser.add(requests.needs);

  // ---- what goes away ----------------------------------------------------------------

  app.events.on('workspace-removed', ({ id }) => {
    requests.forget(id);
    app.store.set('offers', offers().filter((o) => o.ws !== id));
    changed(id);
    uploads.cancelWhere((about) => about.ws === id).then(() => drop((r) => r.ws === id)).catch((e) => console.error(`[files-drop] ${e.message}`));
  });
  const gone = createGone({ sessions: async () => (await app.sessions.list()).map((s) => s.name), pending: requests.pending, ended: requests.ended, goneMs: settings.goneMs });
  app.events.on('sessions', () => {
    gone.look().catch((e) => console.error(`[files-drop] ${e.message}`));
    requests.tell().catch(() => {});
  });

  const timer = setInterval(() => { sweep().then(gone.look).then(() => requests.tell()).catch((e) => console.error(`[files-drop] ${e.message}`)); }, Math.min(60 * 1000, settings.staleMs));
  timer.unref();
  app.events.on('shutdown', () => { clearInterval(timer); gone.stop(); requests.stop(); });
  uploads.clean().then(sweep).catch((e) => console.error(`[files-drop] ${e.message}`));
};

exports.settingsOf = settingsOf;
