'use strict';
/*
 * Artifacts: pages and documents an agent publishes for the user (`ghostdev artifact publish`),
 * with versions, comments the agent can read, and links for people without an account here.
 * See docs/artifacts.md.
 *
 * For the interface:
 *   GET  /artifacts[?ws=]                    -> { artifacts, links, limits }
 *   POST /artifacts/open { id, version? }    -> { path }   a page address for this browser
 *   GET  /artifacts/download?id&version      the file, or a .zip of the folder
 *   POST /artifacts/comment { id, version, text }, /artifacts/comment/remove { id, comment }
 *   POST /artifacts/remove { id }
 *   POST /artifacts/links { enabled }        share links on or off, for all
 *   POST /artifacts/share { id, version?, days? }, /artifacts/unshare { id, link }
 * For agents: /agent/artifacts (GET), /agent/artifacts/publish, /get, /comments, /remove.
 * For whoever has the address: GET /artifacts/page/<secret>/<file>, the only route without a
 * sign-in. The secret is a share link's or the one /artifacts/open made; it opens one artifact.
 *
 * On disk: <state>/artifacts/<id>/<n>/ holds the files of version n as 0, 1, 2..., and
 * <n>.json next to it their names. The rest is in the module's store.
 */
const fs = require('fs');
const P = require('path');
const crypto = require('crypto');
const { newId, oneLine, clip, coded, createValidators } = require('./orchestration/common');
const { createMutex, renameRetry } = require('../lib/util');
const { createCollector } = require('./artifacts/collect');
const page = require('./artifacts/page');
const { zip } = require('./artifacts/zip');

const fsp = fs.promises;
const MB = 1024 * 1024, DAY = 24 * 60 * 60 * 1000;
const PREFIX = '/artifacts/page/';
const SECRET = /^[A-Za-z0-9_-]{43}$/;     // 32 random bytes
const VIEW_MS = DAY / 2, MAX_VIEWS = 500;  // addresses for the app's own frames
const MAX_TITLE = 120, MAX_COMMENT = 4000, MAX_COMMENTS = 200, MAX_LINKS = 10, MAX_DAYS = 365;
const TELL_FOR_MS = 60 * 60 * 1000;        // how long a comment waits for an agent to be free

const digest = (text) => crypto.createHash('sha256').update(text).digest('hex');
const secret = () => crypto.randomBytes(32).toString('base64url');

function settingsOf(cfg) {
  const env = cfg.env || {};
  const num = (key, fallback, min) => { const n = Number(env[key]); return env[key] !== undefined && env[key] !== '' && Number.isFinite(n) && n >= min ? n : fallback; };
  return {
    size: Math.floor(num('GHOSTDEV_ARTIFACT_MAX_MB', 25, 0.001) * MB),
    files: Math.floor(num('GHOSTDEV_ARTIFACT_MAX_FILES', 500, 1)),
    versions: Math.floor(num('GHOSTDEV_ARTIFACT_VERSIONS', 20, 1)),
    count: Math.floor(num('GHOSTDEV_ARTIFACT_MAX', 100, 1)),
    total: Math.floor(num('GHOSTDEV_ARTIFACT_TOTAL_MB', 500, 0.001) * MB),
    // "off" takes share links away whatever the interface says.
    locked: /^(off|0|false|no)$/i.test(String(env.GHOSTDEV_ARTIFACT_LINKS || '').trim())
  };
}

// options (tests): now.
exports.register = (app, { now = Date.now } = {}) => {
  const { cfg, HttpError } = app;
  const settings = settingsOf(cfg);
  const refuse = (status, code, message, params = {}) => new HttpError(status, message, { code, params });
  const check = createValidators(HttpError);
  const base = P.join(cfg.stateDir, 'artifacts');
  const collector = createCollector({ refuse, limits: settings });
  const serially = createMutex();

  const all = () => app.store.get('list') || [];
  const save = (list) => app.store.set('list', list);
  const patch = (id, change) => save(all().map((a) => (a.id === id ? change(a) || a : a)));
  const changed = (ws) => app.events.emit('artifacts', { ws });
  const linksOn = () => !settings.locked && app.store.get('links') === true;
  const live = (link) => !link.expires || link.expires > now();

  function find(id, ws) {
    const a = typeof id === 'string' ? all().find((x) => x.id === id && (ws === undefined || x.ws === ws)) : null;
    if (!a) throw refuse(404, 'artifacts.notFound', 'no such artifact');
    return a;
  }
  function versionOf(a, n) {
    const v = n === undefined || n === null ? a.versions[a.versions.length - 1] : a.versions.find((x) => x.n === Number(n));
    if (!v) throw refuse(404, 'artifacts.noVersion', 'no such version');
    return v;
  }

  // ---- files -----------------------------------------------------------------

  const dirOf = (id, n) => P.join(base, id, String(n));
  const listFile = (id, n) => P.join(base, id, `${n}.json`);
  const filesOf = async (id, n) => JSON.parse(await fsp.readFile(listFile(id, n), 'utf8'));
  async function dropVersion(id, n) {
    await fsp.rm(listFile(id, n), { force: true });
    await fsp.rm(dirOf(id, n), { recursive: true, force: true });
  }
  const dropFiles = (id) => fsp.rm(P.join(base, id), { recursive: true, force: true });

  // What a crash or a removal that failed left behind.
  async function clean() {
    const known = new Map(all().map((a) => [a.id, new Set(a.versions.flatMap((v) => [String(v.n), `${v.n}.json`]))]));
    for (const id of await fsp.readdir(base).catch(() => [])) {
      const kept = known.get(id);
      if (!kept) { await fsp.rm(P.join(base, id), { recursive: true, force: true }); continue; }
      for (const name of await fsp.readdir(P.join(base, id)).catch(() => [])) if (!kept.has(name)) await fsp.rm(P.join(base, id, name), { recursive: true, force: true });
    }
  }

  const ready = clean().catch((e) => console.error(`[artifacts] ${e.message}`)); // before anything new is there

  // ---- publishing ------------------------------------------------------------

  // The title of a page that was given none: its own, or the name of the file.
  async function titleFrom(dir, made, located) {
    const index = made.files.findIndex((f) => f.path === made.entry);
    let text = '';
    if (made.kind !== 'image' && made.files[index].size <= MB) text = await fsp.readFile(P.join(dir, String(index)), 'utf8');
    const own = made.kind === 'markdown' ? /^#[ ]([^\n]{1,300})/m.exec(text) : made.kind === 'html' || made.kind === 'site' ? /<title>([^<]{1,300})<\/title>/i.exec(text) : null;
    return clip(oneLine(own ? own[1].replace(/&amp;/g, '&') : '') || oneLine(P.basename(located.path)) || 'artifact', MAX_TITLE);
  }

  async function publish(agent, body) {
    await ready;
    const ws = app.workspaces.get(agent.workspaceId);
    if (!ws) throw refuse(404, 'workspace.notFound', 'no such workspace');
    const title = body.title === undefined ? null : check.title(body.title, 'title', MAX_TITLE);
    const named = body.id === undefined ? null : find(body.id, ws.id);
    const root = await fsp.realpath(app.workspaces.path(ws.id));
    const located = await collector.locate(root, body.path);
    const before = named || all().find((a) => a.ws === ws.id && a.source === located.rel && a.dir === located.dir) || null;
    if (!before && all().filter((a) => a.ws === ws.id).length >= settings.count) throw refuse(409, 'artifacts.tooManyArtifacts', `this workspace has ${settings.count} artifacts already: remove one first (ghostdev artifact remove <id>)`, { max: settings.count });
    const id = before ? before.id : newId();
    const last = before && before.versions[before.versions.length - 1];
    const temporary = P.join(base, `new-${id}-${newId()}`);
    try {
      const made = await collector.take(located, temporary);
      const says = { skipped: made.skipped, warnings: made.warnings };
      if (last && last.hash === made.hash && last.kind === made.kind) {
        if (title && title !== before.title) { patch(id, (a) => { a.title = title; }); changed(ws.id); }
        await fsp.rm(temporary, { recursive: true, force: true });
        return Object.assign(agentView(find(id)), says, { version: last.n, unchanged: true });
      }
      const n = before ? before.next : 1;
      // The oldest make room, except those a link still shows.
      const pinned = new Set(before ? before.links.filter(live).map((l) => l.version) : []);
      const spare = before ? before.versions.filter((v) => !pinned.has(v.n)) : [];
      const gone = before ? spare.slice(0, Math.max(0, before.versions.length + 1 - settings.versions)) : [];
      const used = all().filter((a) => a.ws === ws.id).flatMap((a) => a.versions.map((v) => (a.id === id && gone.some((g) => g.n === v.n) ? 0 : v.size))).reduce((x, y) => x + y, 0);
      if (used + made.size > settings.total) throw refuse(409, 'artifacts.full', `the artifacts of this workspace take ${Math.round(settings.total / MB)} MB at most together: remove one first (ghostdev artifact remove <id>)`, { max: settings.total });
      const name = title || (before ? before.title : await titleFrom(temporary, made, located));
      await fsp.mkdir(P.join(base, id), { recursive: true, mode: 0o700 });
      await fsp.writeFile(listFile(id, n), JSON.stringify(made.files), { mode: 0o600 });
      await renameRetry(temporary, dirOf(id, n));
      if (!app.workspaces.get(ws.id) || (before && !all().some((a) => a.id === id))) { await dropFiles(id); throw refuse(404, 'artifacts.notFound', 'the artifact was removed meanwhile'); }
      const version = { n, at: now(), kind: made.kind, entry: made.entry, size: made.size, files: made.files.length, hash: made.hash, session: agent.session };
      if (before) {
        patch(id, (a) => Object.assign(a, { title: name, source: located.rel, dir: located.dir, session: agent.session, next: n + 1, versions: [...a.versions.filter((v) => !gone.some((g) => g.n === v.n)), version] }));
        for (const v of gone) await dropVersion(id, v.n).catch((e) => console.error(`[artifacts] ${e.message}`));
      } else save([...all(), { id, ws: ws.id, session: agent.session, source: located.rel, dir: located.dir, title: name, at: now(), next: 2, versions: [version], comments: [], links: [] }]);
      app.notify({ level: 'info', workspaceId: ws.id, session: agent.session, title: ws.name, body: n === 1 ? `Published "${name}"` : `Published version ${n} of "${name}"`,
        code: 'artifact.published', params: { id, title: name, version: n } });
      changed(ws.id);
      return Object.assign(agentView(find(id)), says, { version: n, unchanged: false });
    } finally { await fsp.rm(temporary, { recursive: true, force: true }).catch(() => {}); }
  }

  async function remove(id) {
    const a = find(id);
    save(all().filter((x) => x.id !== id));
    for (const [key, view] of views) if (view.id === id) views.delete(key);
    changed(a.ws);
    await dropFiles(id).catch((e) => console.error(`[artifacts] ${e.message}`));
    return { ok: true };
  }

  // ---- what each side sees -----------------------------------------------------

  const versionView = ({ n, at, kind, size, files }) => ({ n, at, kind, size, files });
  function agentView(a) {
    const last = a.versions[a.versions.length - 1];
    return { id: a.id, title: a.title, source: a.source || '.', kind: last.kind, at: last.at, latest: last.n, versions: a.versions.map(versionView),
      comments: a.comments.length, unread: a.comments.filter((c) => !c.seen).length, shared: linksOn() && a.links.some(live) };
  }
  const linkView = (l) => ({ id: l.id, path: `artifacts/page/${l.token}/`, version: l.version, at: l.at, expires: l.expires, live: live(l) });
  const userView = (a) => ({ id: a.id, workspaceId: a.ws, title: a.title, source: a.source || '.', session: a.session, at: a.at, versions: a.versions.map(versionView),
    comments: a.comments.map(({ id, version, text, at, seen, by }) => Object.assign({ id, version, text, at, seen: !!seen }, by ? { by: by.user } : {})), links: a.links.map(linkView) });

  // ---- for the interface ---------------------------------------------------------

  if (app.access) app.access.provide('artifact', (id, view) => all().some((a) => a.id === id && view.ws(a.ws)));
  // Somebody the server is shared with, or null: the Owner, or nobody in particular.
  const guest = (req) => (req.person && req.person.role !== 'owner' ? { id: req.person.id, user: req.person.user } : null);

  const route = (method, path, handler) => app.route(method, path, coded(HttpError, async (req, res, query) => {
    if (req.headers['x-ghostdev-agent'] !== undefined) throw refuse(403, 'artifacts.agent', 'agents use "ghostdev artifact"');
    return handler(method === 'POST' ? await app.readJson(req) : query, req, res);
  }));

  const linkState = () => ({ enabled: linksOn(), locked: settings.locked, origin: String(cfg.publicOrigin || cfg.env.GHOSTDEV_PUBLIC_ORIGIN || '').split(/[\s,]+/)[0] || null });
  route('GET', '/artifacts', (query) => {
    const ws = query.get('ws');
    return { artifacts: all().filter((a) => !ws || a.ws === ws).map(userView), links: linkState(), limits: { size: settings.size, files: settings.files, versions: settings.versions } };
  });

  const views = new Map(); // SHA-256 of the secret -> { id, n, session, until }
  route('POST', '/artifacts/open', ({ id, version }, req) => {
    const a = find(id), { n } = versionOf(a, version);
    const session = app.auth.sessionOf(req);
    if (app.auth.enabled && !session) throw refuse(403, 'artifacts.needsSession', 'an artifact opens in a signed-in browser');
    for (const [key, view] of views) if (view.until <= now() || views.size >= MAX_VIEWS) views.delete(key); else break; // the oldest are first
    const token = secret();
    views.set(digest(token), { id, n, session, until: now() + VIEW_MS });
    return { path: `artifacts/page/${token}/`, version: n };
  });

  const disposition = (name) => `attachment; filename="${name.replace(/[^\x20-\x7e]|["\\%]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}`;
  route('GET', '/artifacts/download', async (query, req, res) => {
    const a = find(query.get('id')), v = versionOf(a, query.get('version') || undefined);
    const files = await filesOf(a.id, v.n);
    const read = (n) => fsp.readFile(P.join(dirOf(a.id, v.n), String(n)));
    const whole = v.kind !== 'site';
    const name = whole ? files[0].path : `${oneLine(a.title).replace(/[<>:"/\\|?*]/g, '_').replace(/^\.+|[. ]+$/g, '') || 'artifact'}-v${v.n}.zip`;
    const data = whole ? await read(0) : zip(await Promise.all(files.map(async (f, n) => ({ name: f.path, data: await read(n) }))), new Date(v.at));
    page.headers(res, page.CSP_FILE);
    res.removeHeader('Access-Control-Allow-Origin');
    res.writeHead(200, { 'Content-Type': whole ? 'application/octet-stream' : 'application/zip', 'Content-Length': data.length, 'Content-Disposition': disposition(name) });
    res.end(req.method === 'HEAD' ? undefined : data);
  });

  route('POST', '/artifacts/remove', ({ id }) => serially(find(id).ws, () => remove(id)));

  route('POST', '/artifacts/comment', ({ id, version, text }, req) => {
    const a = find(id), { n } = versionOf(a, version);
    const said = check.text(text, 'text', { max: MAX_COMMENT, required: true });
    if (a.comments.length >= MAX_COMMENTS) throw refuse(409, 'artifacts.tooManyComments', `an artifact takes ${MAX_COMMENTS} comments: delete some`, { max: MAX_COMMENTS });
    const by = guest(req);
    const comment = Object.assign({ id: newId(), version: n, text: said, at: now(), seen: false, told: false }, by ? { by } : {});
    patch(id, (x) => { x.comments.push(comment); });
    changed(a.ws);
    tell().catch((e) => console.error(`[artifacts] ${e.message}`));
    return { id: comment.id };
  });
  route('POST', '/artifacts/comment/remove', ({ id, comment }, req) => {
    const a = find(id), by = guest(req);
    const found = a.comments.find((c) => c.id === comment);
    if (!found) throw refuse(404, 'artifacts.noComment', 'no such comment');
    if (by && !(found.by && found.by.id === by.id)) throw refuse(403, 'artifacts.notYours', 'only the owner deletes what somebody else wrote');
    patch(id, (x) => { x.comments = x.comments.filter((c) => c.id !== comment); });
    changed(a.ws);
    return { ok: true };
  });

  // ---- links for other people -------------------------------------------------------

  route('POST', '/artifacts/links', ({ enabled }) => {
    if (typeof enabled !== 'boolean') throw refuse(400, 'artifacts.badValue', 'enabled must be true or false');
    if (enabled && settings.locked) throw refuse(409, 'artifacts.linksLocked', 'share links are turned off on this server (GHOSTDEV_ARTIFACT_LINKS)');
    app.store.set('links', enabled);
    changed(null);
    return linkState();
  });
  // version null: always the newest one, also what is published later.
  route('POST', '/artifacts/share', ({ id, version = null, days = null }) => {
    const a = find(id);
    if (!linksOn()) throw refuse(409, 'artifacts.linksOff', 'share links are off');
    if (version !== null) versionOf(a, version);
    if (days !== null && !(typeof days === 'number' && days > 0 && days <= MAX_DAYS)) throw refuse(400, 'artifacts.badDays', `days is a number up to ${MAX_DAYS}, or null for no end`, { max: MAX_DAYS });
    const links = a.links.filter(live);
    if (links.length >= MAX_LINKS) throw refuse(409, 'artifacts.tooManyLinks', `an artifact has ${MAX_LINKS} links at most: withdraw one`, { max: MAX_LINKS });
    const link = { id: newId(), token: secret(), version: version === null ? null : Number(version), at: now(), expires: days === null ? null : now() + days * DAY };
    patch(id, (x) => { x.links = [...links, link]; });
    changed(a.ws);
    return linkView(link);
  });
  route('POST', '/artifacts/unshare', ({ id, link }) => {
    const a = find(id);
    if (!a.links.some((l) => l.id === link)) throw refuse(404, 'artifacts.noLink', 'no such link');
    patch(id, (x) => { x.links = x.links.filter((l) => l.id !== link); });
    changed(a.ws);
    return { ok: true };
  });

  // ---- the pages ---------------------------------------------------------------------

  // What a secret opens: { artifact, version } or null. Looked up by its hash, so how long it
  // takes says nothing about the secrets there are.
  function opened(token) {
    if (!SECRET.test(token)) return null;
    const key = digest(token);
    const view = views.get(key);
    let id = null, n = null;
    if (view) {
      if (view.until <= now() || (app.auth.enabled && !app.auth.isAlive(view.session))) { views.delete(key); return null; }
      ({ id, n } = view);
    } else {
      if (!linksOn()) return null;
      for (const a of all()) for (const l of a.links) if (digest(l.token) === key && live(l)) { id = a.id; n = l.version; }
    }
    const artifact = id && all().find((a) => a.id === id);
    const version = artifact && (n === null ? artifact.versions[artifact.versions.length - 1] : artifact.versions.find((v) => v.n === n));
    return version ? { artifact, version } : null;
  }

  function send(req, res, status, type, csp, body) {
    page.headers(res, csp);
    res.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(body) });
    res.end(req.method === 'HEAD' ? undefined : body);
  }
  const gone = (req, res) => send(req, res, 404, 'text/html; charset=utf-8', page.CSP_PAGE, page.gonePage(req.headers['accept-language']));

  async function serve(req, res, rest) {
    const slash = rest.indexOf('/');
    const found = opened(slash < 0 ? rest : rest.slice(0, slash));
    if (!found) return gone(req, res);
    const { artifact, version } = found;
    const redirect = (to) => { page.headers(res, page.CSP_FILE); res.writeHead(302, { Location: to, 'Content-Length': 0 }); res.end(); };
    if (slash < 0) return redirect(`${rest}/`);
    let path;
    try { path = decodeURIComponent(rest.slice(slash + 1)); } catch (e) { return gone(req, res); }
    const files = await filesOf(artifact.id, version.n);
    const dir = dirOf(artifact.id, version.n);
    if (path === '' && version.kind !== 'site' && version.kind !== 'html') {
      const text = version.kind === 'image' ? '' : await fsp.readFile(P.join(dir, '0'), 'utf8');
      return send(req, res, 200, 'text/html; charset=utf-8', page.CSP_PAGE, page.pageFor(version.kind, { title: artifact.title, name: files[0].path, text }));
    }
    // Compared with the names that were published, never joined to a folder.
    const wanted = path === '' ? version.entry : path.endsWith('/') ? `${path}index.html` : path;
    const n = files.findIndex((f) => f.path === wanted);
    if (n < 0) {
      if (files.some((f) => f.path === `${wanted}/index.html`)) return redirect(`${encodeURIComponent(wanted.split('/').pop())}/`);
      return gone(req, res);
    }
    const handle = await fsp.open(P.join(dir, String(n)), 'r');
    page.headers(res, page.isHtml(wanted) ? page.CSP_HTML : page.CSP_FILE);
    res.writeHead(200, { 'Content-Type': files[n].type, 'Content-Length': files[n].size });
    if (req.method === 'HEAD') { await handle.close(); res.end(); return undefined; }
    return new Promise((resolve) => {
      const stream = handle.createReadStream(); // closes the handle
      stream.on('error', () => res.destroy());
      stream.on('close', resolve);
      res.on('close', () => stream.destroy());
      stream.pipe(res);
    });
  }
  app.publicRoute(PREFIX, (req, res, rest) => serve(req, res, rest).catch((e) => {
    // A version that was removed while it was being read, or a disk that failed.
    if (e.code !== 'ENOENT') console.error(`[artifacts] ${e.message}`);
    if (res.headersSent) res.destroy(); else gone(req, res);
  }));

  // ---- the agent's side ----------------------------------------------------------------

  const agentRoute = (method, path, handler) => app.agentRoute(method, path, coded(HttpError, handler));
  agentRoute('POST', '/agent/artifacts/publish', async (req, res, query, agent) => {
    const body = await app.readJson(req);
    return serially(agent.workspaceId, () => publish(agent, body));
  });
  agentRoute('GET', '/agent/artifacts', (req, res, query, agent) => ({ artifacts: all().filter((a) => a.ws === agent.workspaceId).map(agentView) }));
  agentRoute('GET', '/agent/artifacts/get', (req, res, query, agent) => agentView(find(query.get('id'), agent.workspaceId)));
  // Reading them marks them read, which the user sees.
  agentRoute('GET', '/agent/artifacts/comments', (req, res, query, agent) => {
    const a = find(query.get('id'), agent.workspaceId);
    if (a.comments.some((c) => !c.seen)) {
      patch(a.id, (x) => { for (const c of x.comments) Object.assign(c, { seen: true, told: true }); });
      changed(a.ws);
    }
    return { id: a.id, title: a.title, source: a.source || '.', latest: a.versions[a.versions.length - 1].n, comments: a.comments.map(({ version, text, at, seen, by }) => Object.assign({ version, text, at, new: !seen }, by ? { by: by.user } : {})) };
  });
  agentRoute('POST', '/agent/artifacts/remove', async (req, res, query, agent) => {
    const { id } = await app.readJson(req);
    return serially(agent.workspaceId, () => remove(find(id, agent.workspaceId).id));
  });
  // Only what reads: publishing and removing follow the session's permission mode.
  app.agents.allowCommands(() => ['artifact list', 'artifact show', 'artifact comments']);

  // A comment is there for the agent to act on: once it is at its prompt, one line is typed that
  // says where to read it. The line is ours, nothing the user or an agent wrote is in it.
  let telling = false, again = false;
  async function tell() {
    if (telling) { again = true; return; }
    telling = true;
    try {
      do {
        again = false;
        for (const { id, ws, session, comments } of all()) {
          const waiting = comments.filter((c) => !c.told);
          if (!waiting.length) continue;
          const done = (ids) => patch(id, (a) => { for (const c of a.comments) if (ids.has(c.id)) c.told = true; });
          const late = waiting.filter((c) => now() - c.at > TELL_FOR_MS);
          if (late.length === waiting.length) { done(new Set(late.map((c) => c.id))); continue; }
          // The session that published it, or another agent of the workspace when it is gone.
          const agents = (await app.sessions.list()).filter((s) => s.workspaceId === ws && s.agent && s.agent !== 'shell');
          const to = agents.find((s) => s.name === session) || agents[0];
          if (!to) continue;
          const text = `[ghostdev] the user commented on your artifact ${id}. Read it with: ghostdev artifact comments ${id}`;
          const answer = await app.sessions.deliver({ s: to.name, text }).catch(() => ({ delivered: false }));
          if (answer.delivered) done(new Set(waiting.map((c) => c.id)));
        }
      } while (again);
    } finally { telling = false; }
  }
  const later = () => { tell().catch((e) => console.error(`[artifacts] ${e.message}`)); };
  app.events.on('sessions', later);

  // ---- what goes away --------------------------------------------------------------------

  app.events.on('workspace-removed', ({ id }) => {
    serially(id, async () => { for (const a of all().filter((x) => x.ws === id)) await remove(a.id); }).catch((e) => console.error(`[artifacts] ${e.message}`));
  });
  const timer = setInterval(later, 60 * 1000);
  timer.unref();
  app.events.on('shutdown', () => clearInterval(timer));
};

exports.settingsOf = settingsOf;
