'use strict';
// Core routes: health, stats, events, notices, usage, tmux sessions and the file explorer.
const { HttpError, readJson } = require('./http');
const fsapi = require('./fsapi');
const { allows, extraRoots, onlyFolders, resolveShown, resolveShownDir } = require('./roots');
const { fetchToDir } = require('./fetchurl');
const { createShellRegistry } = require('./shells');

const SAVE_BODY = 8 * 1024 * 1024;

function registerCore(route, { version, tmuxSocket = null, stats, sessions, events, notices, usage, watching, restore, shells = createShellRegistry() }) {
  route('GET', '/healthz', () => ({ ok: true, version, tmuxSocket }));
  route('GET', '/stats', () => stats());
  route('GET', '/usage', () => {
    if (usage.watch) usage.watch();
    return usage.get();
  });
  // Paths stay on the server: a page only needs to name a shell.
  route('GET', '/shells', async () => {
    const found = await shells();
    return { shells: found.shells.map(({ id, name }) => ({ id, name })), default: found.default.id };
  });
  route('GET', '/notices', (req, res, query) => notices.since(query.get('since'), query.get('limit')));
  route('GET', '/events', async (req, res) => {
    if (usage.watch) usage.watch();
    const gather = async () => {
      const list = await sessions.list();
      await restore.view();
      // What is not running first: a page keeps the tabs of those sessions.
      return [['restore', restore.now], ['sessions', list], ['usage', usage.get]];
    };
    // Somebody the server is shared with never gets the whole stream: without a view, none.
    const partial = req.person && req.person.role !== 'owner';
    return events.attach(req, res, gather, partial ? req.eventFor || (() => undefined) : null);
  });

  route('GET', '/sessions', (req, res, query) => (query.get('fresh') === '1' ? sessions.listNow() : sessions.list()));
  route('GET', '/sessions/peek', (req, res, query) => sessions.peek(query.get('s'), query.get('lines')));
  route('POST', '/sessions/kill', async (req) => sessions.kill((await readJson(req)).s));
  route('POST', '/sessions/rename', async (req) => { const j = await readJson(req); return sessions.rename(j.s, j.to); });
  route('POST', '/sessions/send', async (req) => sessions.send(await readJson(req)));
  // A clean repaint for the pages that show a session, and the sizes tmux has for them.
  route('POST', '/sessions/redraw', async (req) => sessions.redraw((await readJson(req)).s));
  // Sessions that died with the machine and agents that sleep: list them, start them again, or forget them.
  route('GET', '/sessions/restore', () => restore.view());
  route('POST', '/sessions/restore', async (req) => restore.run(await readJson(req)));
  route('POST', '/sessions/restore/dismiss', async (req) => restore.dismiss(await readJson(req)));
  route('GET', '/sessions/restore/settings', () => restore.settings());
  route('POST', '/sessions/restore/settings', async (req) => restore.configure(await readJson(req)));
  // A page says which sessions it has on screen (none when it is hidden).
  route('POST', '/sessions/watching', async (req) => watching.report(await readJson(req)));
}

// All confined to the allowed folders (roots.js), symlinks included.
// Somebody the server is shared with gets a configuration that allows the shared folders only.
function registerFiles(route, cfg, { isBlockedAddress, reveal }) {
  const cfgOf = (req) => (req.person && req.person.role !== 'owner' ? Object.assign(onlyFolders(cfg, req.folders || []), { filesRw: cfg.filesRw && req.person.role === 'editor' }) : cfg);
  const guard = (write, handler) => (req, res, query) => {
    if (!cfg.filesEnabled) throw new HttpError(403, 'file explorer disabled', { code: 'files.disabled', params: {} });
    if (write && !cfg.filesRw) throw new HttpError(403, 'read-only mode', { code: 'files.readOnly', params: {} });
    return handler(req, res, query);
  };
  const json = (path, operation, cap) => route('POST', path, guard(true, async (req) => operation(cfgOf(req), await readJson(req, cap))));

  route('GET', '/fs/list', guard(false, (req, res, query) => {
    const own = cfgOf(req);
    // The top holds what is not shared too: said to be empty, and where it is, which is what the
    // explorer needs to find the shared folders below it.
    if (own.only && !query.get('path') && !allows(own, own.filesRoot)) return { root: own.filesRoot, roots: extraRoots(own), path: '', atRoot: true, rw: false, entries: [] };
    return fsapi.list(own, query.get('path'));
  }));
  route('GET', '/fs/read', guard(false, async (req, res, query) => { await fsapi.read(cfgOf(req), req, res, query); }));
  // Desktop application: { path } -> { ticket } for the shell, which opens the system's file manager.
  route('POST', '/fs/reveal', guard(false, async (req) => reveal.issue(await resolveShown(cfg, (await readJson(req)).path))));
  route('PUT', '/fs/upload', guard(true, (req, res, query) => fsapi.upload(cfgOf(req), req, query)));
  json('/fs/save', fsapi.save, SAVE_BODY);
  json('/fs/create', fsapi.create);
  json('/fs/mkdir', fsapi.mkdir);
  json('/fs/rename', fsapi.rename);
  json('/fs/move', fsapi.move);
  json('/fs/delete', fsapi.remove);
  route('POST', '/fs/fetch-url', guard(true, async (req, res) => {
    const j = await readJson(req);
    if (!cfg.fetchUrl) throw new HttpError(403, 'URL fetch is disabled', { code: 'files.fetchDisabled', params: {} });
    const dir = await resolveShownDir(cfg, j.path);
    return Object.assign({ ok: true }, await fetchToDir(isBlockedAddress, res, dir, String(j.url || '')));
  }));
}

module.exports = { registerCore, registerFiles };
