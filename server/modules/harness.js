'use strict';
// The agent harness of a project: what Claude Code loads for it (memory, rules, skills, subagents,
// commands, hooks, MCP servers, permissions) and safe edits of those files.
const fs = require('fs');
const os = require('os');
const P = require('path');
const files = require('./harness/files');
const secrets = require('./harness/secrets');
const validate = require('./harness/validate');
const settings = require('./harness/settings');
const frontmatter = require('./harness/frontmatter');
const starters = require('./harness/starters');
const trash = require('./harness/trash');
const { inventory } = require('./harness/inventory');
const { createOrigin } = require('./harness/origin');
const { createBundles } = require('./harness/bundle');
const { realpathSoft, lstatOrNull } = require('../lib/paths');
const { allows, rootOf, shownPath } = require('../lib/roots');

const fsp = fs.promises;
const AUDIT_KEEP = 500;
const BODY_CAP = 3 << 20;
const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const JSON_KINDS = ['settings', 'mcp'];
const RESERVED_NAMES = ['synced', 'anthropic-skills'];

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const nameOf = (info) => {
  const parts = info.rest.split('/');
  return info.kind === 'skill' ? parts[parts.length - 2] : parts[parts.length - 1].replace(/\.md$/, '');
};

function register(app) {
  const { cfg, HttpError } = app;
  const userWriteAllowed = cfg.env.GHOSTDEV_HARNESS_USER_WRITE === 'true';
  const told = createOrigin(cfg.env.GHOSTDEV_TRUSTED_PROXIES);
  // With a sign-in on, who it is was checked (lib/auth.js): not what a header says.
  const origin = (req) => Object.assign(told(req), req.person ? { user: req.person.user.slice(0, 100) } : {});
  const fail = (status, message, extra) => new HttpError(status, message, extra);
  const bad = (field, message, code = 'harness.input') => fail(400, message, { field, code });

  // Where everything is for one project.
  async function context(projectId) {
    if (!cfg.filesEnabled) throw fail(403, 'file access is turned off', { code: 'harness.disabled' });
    if (typeof projectId !== 'string' || !projectId) throw bad('project', 'project is required');
    const project = app.projects.get(projectId);
    if (!project) throw fail(404, 'no such project', { code: 'harness.project' });
    let root;
    try { root = await fsp.realpath(project.path); }
    catch (e) { throw fail(404, 'the project folder is missing', { code: 'harness.project' }); }
    const holder = rootOf(cfg, root);
    if (!holder) throw fail(403, 'the project is outside the files root', { code: 'harness.outside' });

    const env = cfg.env;
    const home = realpathSoft(env.HOME || os.homedir());
    const configDir = env.CLAUDE_CONFIG_DIR ? P.resolve(env.CLAUDE_CONFIG_DIR) : P.join(home, '.claude');
    const userDir = realpathSoft(configDir);
    const claudeJson = realpathSoft(P.join(env.CLAUDE_CONFIG_DIR ? configDir : home, '.claude.json'));
    const userRoot = rootOf(cfg, userDir);
    const available = !!userRoot;
    return {
      project, root, home, stateDir: cfg.stateDir, fail,
      // How far up the project's parents and the user's own files may reach, and what else is ours to look at.
      projectRoot: holder.path, userRoot: available ? userRoot.path : null,
      allows: (abs) => allows(cfg, abs), shown: (abs) => shownPath(cfg, abs),
      userDir: available ? userDir : null, claudeJson,
      writable: cfg.filesRw, userWrite: available && cfg.filesRw && userWriteAllowed
    };
  }

  // Changing hooks, MCP servers or permissions changes what agents may run: people only.
  function person(req) {
    if (req.headers['x-ghostdev-agent'] !== undefined) throw fail(403, 'agents cannot change the harness here', { code: 'harness.agent' });
    if (!cfg.filesRw) throw fail(403, 'files are read-only', { code: 'harness.read-only' });
  }

  function target(path) {
    const info = files.classify(path);
    if (!info) throw bad('path', 'not a file of the harness', 'harness.path');
    return info;
  }

  function mayWrite(ctx, info, scope) {
    if (info.scope === 'parent') throw fail(403, 'files above the project are read-only here', { code: 'harness.read-only' });
    if (info.scope !== 'user') return;
    if (!ctx.userDir) throw fail(403, 'your configuration folder is outside the files root', { code: 'harness.user-unavailable' });
    if (scope !== 'user') throw bad('scope', 'say scope: "user" to change your own configuration', 'harness.user-scope');
    if (!ctx.userWrite) {
      throw fail(403, 'your configuration is read-only: set GHOSTDEV_HARNESS_USER_WRITE=true to change it', { code: 'harness.user-read-only' });
    }
  }

  // One change at a time: each reads, checks and writes.
  let queue = Promise.resolve();
  const serialize = (work) => {
    const next = queue.then(work);
    queue = next.catch(() => {});
    return next;
  };

  function record(req, ctx, action, info, extra) {
    app.store.update('audit', (list) => [...(Array.isArray(list) ? list : []), Object.assign({
      at: Date.now(), project: ctx.project.id, action, path: info.path, scope: info.scope
    }, origin(req), extra)].slice(-AUDIT_KEEP));
    // A change to the user's own files concerns every project.
    app.events.emit('harness', { project: ctx.project.id, scope: info.scope });
  }

  // The file as it is now: { text, hash, mtime, size } or null.
  async function current(ctx, info) {
    const file = await files.read(ctx, info);
    return file && { text: file.bytes.toString('utf8'), hash: files.hashOf(file.bytes), mtime: Math.round(file.stat.mtimeMs), size: file.stat.size };
  }

  const masked = (info, text) => secrets.maskDocument(text, JSON_KINDS.includes(info.kind));
  const MOVED = 'a secret placeholder was moved to where its value would be shown: leave it where it was, or type the value';

  // Optimistic concurrency: the caller names what it last saw (null: no file).
  function unchanged(info, now, hash) {
    if (hash !== null && typeof hash !== 'string') throw bad('hash', 'hash is required: null for a new file');
    if ((now ? now.hash : null) === hash) return;
    throw fail(409, 'the file changed on disk', {
      code: 'harness.changed',
      current: now ? { content: masked(info, now.text).text, hash: now.hash, mtime: now.mtime } : { content: null, hash: null, mtime: null }
    });
  }

  const modeFor = (info, text) => (text.startsWith('#!') ? 0o755
    : info.kind === 'settings' && info.scope !== 'project' ? 0o600 : 0o644);

  async function write(ctx, info, text) {
    if (Buffer.byteLength(text) > files.MAX_DOC) throw fail(413, 'file too large', { code: 'harness.too-large', params: { limit: files.MAX_DOC } });
    const done = await files.write(ctx, info, text, modeFor(info, text));
    return {
      path: info.path, scope: info.scope, hash: done.hash, mtime: Math.round(done.stat.mtimeMs), size: done.stat.size,
      problems: validate.check(info.kind, text, { name: nameOf(info), scope: info.scope })
    };
  }

  // For modules/plugins.js: skills and MCP servers put in and taken out under these same rules.
  app.bundles.provide(createBundles({ context, target, person, mayWrite, serialize, current, write, record, fail }));

  app.route('GET', '/harness', async (req, res, query) => {
    const ctx = await context(query.get('project'));
    const user = { available: !!ctx.userDir, writable: ctx.userWrite };
    if (!ctx.userWrite) user.reason = !ctx.userDir ? 'outside-files-root' : !cfg.filesRw ? 'read-only' : 'not-enabled';
    const { id, name, path } = ctx.project;
    return Object.assign({ project: { id, name, path }, user, writable: ctx.writable }, await inventory(ctx));
  });

  app.route('GET', '/harness/starters', () => ({ starters: starters.list() }));

  app.route('GET', '/harness/file', async (req, res, query) => {
    const ctx = await context(query.get('project'));
    const info = target(query.get('path'));
    if (info.scope === 'user' && !ctx.userDir) throw fail(403, 'your configuration folder is outside the files root', { code: 'harness.user-unavailable' });
    const now = await current(ctx, info);
    const writable = info.scope === 'parent' ? false : info.scope === 'user' ? ctx.userWrite : ctx.writable;
    const base = { path: info.path, scope: info.scope, kind: info.kind, writable };
    if (!now) return Object.assign(base, { exists: false, content: '', hash: null, mtime: null, size: 0, masked: 0, problems: [] });
    const { text, masked: hidden } = masked(info, now.text);
    return Object.assign(base, {
      exists: true, content: text, hash: now.hash, mtime: now.mtime, size: now.size, masked: hidden,
      problems: validate.check(info.kind, now.text, { name: nameOf(info), scope: info.scope })
    });
  });

  app.route('POST', '/harness/file/save', async (req) => {
    person(req);
    const body = await app.readJson(req, BODY_CAP);
    const ctx = await context(body.project);
    const info = target(body.path);
    mayWrite(ctx, info, body.scope);
    if (typeof body.content !== 'string' || body.content.includes('\0')) throw bad('content', 'content is text');
    return serialize(async () => {
      const now = await current(ctx, info);
      unchanged(info, now, body.hash);
      let text;
      try {
        const restored = (now ? masked(info, now.text).vault : secrets.createVault()).restoreSpans(body.content);
        text = restored.text;
        if (!secrets.staysHidden(text, JSON_KINDS.includes(info.kind), restored.spans)) throw Object.assign(new Error(MOVED), { secret: true });
      } catch (e) { throw e.secret ? bad('content', e.message, 'harness.secret') : e; }
      // Editors in a browser turn CRLF into LF: keep the endings the file has.
      if (now && now.text.includes('\r\n') && !text.includes('\r')) text = text.replace(/\n/g, '\r\n');
      if (JSON_KINDS.includes(info.kind)) {
        // Claude Code would ignore the whole file: refuse what is not a JSON object.
        const fatal = ['invalid-json', info.kind === 'mcp' ? 'shape' : 'not-object'];
        const problem = validate.check(info.kind, text, { scope: info.scope }).find((p) => fatal.includes(p.code));
        if (problem) throw fail(400, problem.message, { code: 'harness.json', line: problem.line, column: problem.column });
      }
      if (now && now.text === text) {
        return { path: info.path, scope: info.scope, hash: now.hash, mtime: now.mtime, size: now.size, changed: false,
          problems: validate.check(info.kind, text, { name: nameOf(info), scope: info.scope }) };
      }
      const done = await write(ctx, info, text);
      record(req, ctx, now ? 'save' : 'create', info);
      return Object.assign(done, { changed: true });
    });
  });

  app.route('POST', '/harness/item/create', async (req) => {
    person(req);
    const body = await app.readJson(req);
    const ctx = await context(body.project);
    const { kind, name } = body;
    if (!['skill', 'agent', 'command', 'rule'].includes(kind)) throw bad('kind', 'kind is skill, agent, command or rule');
    const parts = typeof name === 'string' ? name.split(':') : [];
    if (!parts.length || parts.length > (kind === 'command' ? 4 : 1) || !parts.every((p) => NAME.test(p))) {
      throw bad('name', 'a name has lowercase letters, numbers and "-"', 'harness.name');
    }
    if (kind === 'skill' && RESERVED_NAMES.includes(name)) throw bad('name', 'that name is reserved', 'harness.name-reserved');
    const starter = starters.find(kind, body.starter);
    if (!starter) throw bad('starter', 'no such starter');
    const { description } = body;
    if (description !== undefined && (typeof description !== 'string' || description.length > 1536)) {
      throw bad('description', 'description is text of at most 1536 characters');
    }
    const scope = body.scope === 'user' ? 'user' : 'project';
    const file = kind === 'skill' ? `skills/${name}/SKILL.md` : kind === 'agent' ? `agents/${name}.md`
      : kind === 'rule' ? `rules/${name}.md` : `commands/${parts.join('/')}.md`;
    const info = target(`${scope === 'user' ? '~/' : ''}.claude/${file}`);
    mayWrite(ctx, info, body.scope);

    return serialize(async () => {
      const at = await files.resolve(ctx, info);
      if (at.external) throw files.outside(ctx);
      if (await lstatOrNull(at.real)) throw fail(409, 'it already exists', { code: 'harness.exists', path: info.path });
      let text = starters.fill(starter.content, parts[parts.length - 1]);
      if (description && kind !== 'rule') text = frontmatter.setField(text, 'description', description.replace(/\s+/g, ' ').trim());
      const done = await write(ctx, info, text);
      record(req, ctx, 'create', info);
      return Object.assign(done, { content: text });
    });
  });

  app.route('POST', '/harness/item/delete', async (req) => {
    person(req);
    const body = await app.readJson(req);
    const ctx = await context(body.project);
    const info = target(body.path);
    mayWrite(ctx, info, body.scope);
    return serialize(async () => {
      const meta = await trash.discard(ctx, info, { hash: body.hash });
      record(req, ctx, 'delete', info, { trash: meta.id });
      return { trashed: { id: meta.id, at: meta.at, path: meta.path, scope: meta.scope, kind: meta.kind, directory: meta.directory } };
    });
  });

  app.route('GET', '/harness/trash', async (req, res, query) => {
    const ctx = await context(query.get('project'));
    return { items: await trash.list(ctx) };
  });

  app.route('POST', '/harness/item/restore', async (req) => {
    person(req);
    const body = await app.readJson(req);
    const ctx = await context(body.project);
    return serialize(async () => {
      const meta = await trash.metaOf(ctx, body.id);
      if (!meta) throw fail(404, 'no such item in the trash', { code: 'harness.trash-missing' });
      const info = target(meta.path);
      mayWrite(ctx, info, body.scope);
      await trash.restore(ctx, meta.id);
      record(req, ctx, 'restore', info, { trash: meta.id });
      return { restored: { id: meta.id, path: meta.path, scope: meta.scope, kind: meta.kind } };
    });
  });

  app.route('POST', '/harness/settings/patch', async (req) => {
    person(req);
    const body = await app.readJson(req);
    const ctx = await context(body.project);
    const info = target(body.path);
    if (!JSON_KINDS.includes(info.kind)) throw bad('path', 'only settings files and .mcp.json can be patched', 'harness.path');
    mayWrite(ctx, info, body.scope);
    return serialize(async () => {
      const now = await current(ctx, info);
      unchanged(info, now, body.hash);
      const before = now ? now.text : '{}\n';
      const shown = masked(info, before);
      const text = settings.patch(before, body.ops, { kind: info.kind, vault: shown.vault, fail });
      // A placeholder put where its value is not hidden would show the secret on the next read.
      const after = masked(info, text).text;
      if (shown.vault.secretsIn(JSON.stringify(body.ops)).some((secret) => after.includes(secret) && !shown.text.includes(secret))) {
        throw fail(400, MOVED, { code: 'harness.secret' });
      }
      if (now && text === before) {
        return { path: info.path, scope: info.scope, hash: now.hash, mtime: now.mtime, size: now.size, changed: false,
          problems: validate.check(info.kind, text, { scope: info.scope }) };
      }
      const done = await write(ctx, info, text);
      // Names of the operations only: their values may be secrets.
      record(req, ctx, 'patch', info, { ops: body.ops.map((op) => op.op) });
      return Object.assign(done, { changed: true });
    });
  });

  app.route('GET', '/harness/audit', async (req, res, query) => {
    const ctx = await context(query.get('project'));
    const list = app.store.get('audit');
    return { entries: (Array.isArray(list) ? list : []).filter((e) => isObject(e) && e.project === ctx.project.id).reverse() };
  });
}

module.exports = { register };
