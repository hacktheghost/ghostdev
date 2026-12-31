'use strict';
/*
 * The allowed folders beside the files root (lib/roots.js): GET /roots, POST /roots/check,
 * /roots/add, /roots/remove. Adding one gives the file explorer, agents and terminals a place
 * they could not use before, so it takes the user, on this machine's own interface: not an agent,
 * not a paired phone, and not another ghostdev (machines/shared.js does not share /roots).
 * GET /roots/browse lists folders to choose one from (lib/browse.js), on the whole machine for
 * whoever may allow one, and in the allowed folders for the rest.
 */
const fsp = require('fs').promises;
const { allows } = require('../lib/roots');
const { createBrowse } = require('../lib/browse');
const { MARK: PHONE } = require('./relay/upstream');

exports.register = (app) => {
  const { cfg } = app;
  const fail = (status, message, code, params = {}) => new app.HttpError(status, message, { code, params });

  // Why this request may not change the list, or null.
  function barred(req) {
    if (req.headers[PHONE] !== undefined) return fail(403, 'folders are allowed on the computer, not through the relay', 'root.fromPhone');
    if (req.headers['x-ghostdev-agent'] !== undefined) return fail(403, 'agents cannot allow folders', 'root.fromAgent');
    if (app.auth.enabled && !app.auth.sessionOf(req)) return fail(403, 'sign in to allow folders', 'root.needsSession');
    return null;
  }
  function manage(req) {
    const why = barred(req);
    if (why) { req.resume(); throw why; }
  }

  // What would be left outside without the root `id`.
  function usedBy(id) {
    const orphan = (path) => !!path && allows(cfg, path) && !allows(cfg, path, { without: id });
    return {
      projects: app.projects.list().filter((p) => orphan(p.path)).map((p) => p.name),
      workspaces: app.workspaces.list().filter((w) => orphan(w.path)).map((w) => w.name),
      worktrees: orphan(cfg.worktreesDir)
    };
  }
  const view = async (root) => Object.assign({}, root, { missing: !await fsp.stat(root.path).then((st) => st.isDirectory(), () => false) });

  app.route('GET', '/roots', async (req) => {
    const why = barred(req);
    return {
      main: cfg.filesRoot, roots: await Promise.all(cfg.roots.list().map(view)),
      canChange: !why, reason: why && { code: why.extra.code, params: why.extra.params }
    };
  });

  const browse = createBrowse({ cfg });
  app.route('GET', '/roots/browse', async (req, res, query) => {
    const why = barred(req);
    const answer = await browse({
      path: query.get('path'), find: query.get('find'), hidden: query.get('hidden') === '1', places: query.get('places') === '1', limited: !!why
    });
    return { ...answer, limited: why && { code: why.extra.code, params: why.extra.params } };
  });

  app.route('POST', '/roots/check', async (req) => {
    manage(req);
    return cfg.roots.describe(cfg, (await app.readJson(req)).path);
  });

  app.route('POST', '/roots/add', async (req) => {
    manage(req);
    const root = await cfg.roots.add(cfg, (await app.readJson(req)).path);
    app.events.emit('roots', {});
    return view(root);
  });

  app.route('POST', '/roots/remove', async (req) => {
    manage(req);
    const { id } = await app.readJson(req);
    const used = usedBy(id);
    if (used.worktrees) throw fail(409, 'GHOSTDEV_WORKTREES_DIR is in this folder', 'root.holdsWorktrees');
    const names = [...used.projects, ...used.workspaces];
    if (names.length) throw fail(409, `still in use by: ${names.join(', ')}`, 'root.inUse', { names });
    cfg.roots.remove(id);
    app.events.emit('roots', {});
    return { ok: true };
  });
};
