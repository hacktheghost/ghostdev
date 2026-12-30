'use strict';
/*
 * Plugins: a folder with a manifest that brings a theme, a panel, skills or MCP servers.
 * Installing one copies the files it names into <state dir>/plugins/<id> and does nothing else.
 * Enabling one is a separate step, for exactly the files the user was shown (their digest).
 * No file of a plugin is ever run here: a panel runs in the browser, in a sandboxed frame of no
 * origin; a skill and an MCP server run in the agent. Format, threat model and limits:
 * docs/plugins.md.
 */
const fs = require('fs');
const P = require('path');
const crypto = require('crypto');
const { fileURLToPath } = require('url');
const { confineFolder } = require('../lib/roots');
const { createMutex, renameRetry } = require('../lib/util');
const { MARK: PHONE } = require('./relay/upstream');
const manifests = require('./plugins/manifest');
const { collect, folderReader, gitReader, gitUrl } = require('./plugins/source');
const { review } = require('./plugins/review');
const { AGENTS, agentOf, keptNames, preview } = require('./harness/mcp-agents');

const fsp = fs.promises;
const MAX_PLUGINS = 100;
const MAX_SHOWN = 256 << 10;
// The page is one document with everything in it: it may run its own script and reach nothing.
// `sandbox` holds also when the address is opened by itself, outside the app's frame.
const PAGE_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; " +
  "connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'; sandbox allow-scripts";

// The first-party examples: next to the server in a checkout and in the desktop app, in
// /usr/local/share for an install (install.sh, Dockerfile), or where the variable says.
function catalogDir(env) {
  const candidates = [env.GHOSTDEV_PLUGIN_CATALOG, P.join(__dirname, '..', '..', 'plugins'), process.platform === 'win32' ? '' : '/usr/local/share/ghostdev/plugins'];
  return candidates.filter(Boolean).find((dir) => fs.existsSync(P.join(dir, 'catalog.json'))) || null;
}

exports.register = (app) => {
  const { cfg } = app;
  const root = P.join(cfg.stateDir, 'plugins');
  const locked = createMutex();
  const change = (work) => locked('plugins', work); // one at a time
  const fail = (status, message, code, params = {}) => new app.HttpError(status, message, { code, params });

  // ---- who may ----

  // Third-party code comes in here: people only, and at the computer. The local token is that of
  // a program that can read the state directory (`ghostdev plugins` with the sign-in on).
  function barred(req) {
    if (req.headers[PHONE] !== undefined) return fail(403, 'plugins are managed on the computer, not through the relay', 'plugin.fromPhone');
    if (req.headers['x-ghostdev-agent'] !== undefined) return fail(403, 'agents cannot change plugins', 'plugin.fromAgent');
    if (app.auth.enabled && !app.auth.sessionOf(req) && !req.authLocal) return fail(403, 'sign in to change plugins', 'plugin.needsSession');
    return null;
  }
  async function bodyOf(req) {
    const why = barred(req);
    if (why) { req.resume(); throw why; }
    return app.readJson(req);
  }

  // ---- what is installed ----
  // The record says which files a plugin has and what the user allowed; the files are on disk.

  const records = () => app.store.get('installed') || {};
  const recordOf = (id) => {
    const all = records();
    if (typeof id !== 'string' || !Object.prototype.hasOwnProperty.call(all, id)) throw fail(404, 'no such plugin', 'plugin.notFound');
    return all[id];
  };
  const save = (record) => app.store.update('installed', (all) => Object.assign({}, all, { [record.id]: record }));
  const changed = () => app.events.emit('plugins', {});

  const folderOf = (id) => P.join(root, id);
  const stagedOf = (id) => P.join(root, `.staged-${id}`);

  // Never half a plugin: written beside its place, then moved into it.
  async function store(files, place) {
    await fsp.mkdir(root, { recursive: true, mode: 0o700 });
    const temporary = P.join(root, `.tmp-${crypto.randomBytes(6).toString('hex')}`);
    try {
      for (const [path, bytes] of files) {
        const file = P.join(temporary, ...path.split('/'));
        await fsp.mkdir(P.dirname(file), { recursive: true, mode: 0o700 });
        await fsp.writeFile(file, bytes, { flag: 'wx', mode: 0o600 });
      }
      await fsp.rm(place, { recursive: true, force: true });
      await renameRetry(temporary, place);
    } finally { await fsp.rm(temporary, { recursive: true, force: true }); }
  }

  // The files of a plugin, checked against `digest`: they lie in a folder other programs of the
  // user can write to, and only what was confirmed may be used.
  async function load(place, digest) {
    let found;
    try { found = await collect(folderReader(await fsp.realpath(place), fail), fail); } catch (e) {
      if (!(e instanceof app.HttpError) && e.code !== 'ENOENT') throw e;
      throw fail(409, 'its files are missing or were changed: install it again', 'plugin.damaged');
    }
    if (found.digest !== digest) throw fail(409, 'its files were changed since it was installed: install it again', 'plugin.damaged');
    return found;
  }

  async function view(record) {
    const base = {
      id: record.id, source: record.source, installedAt: record.installedAt, updatedAt: record.updatedAt, enabled: record.enabled, digest: record.digest,
      targets: record.targets.map((t) => ({ project: t.project, projectName: (app.projects.get(t.project) || {}).name || null, scope: t.scope, agents: t.agents || ['claude'] }))
    };
    try { return Object.assign(base, review(await load(folderOf(record.id), record.digest))); } catch (e) {
      if (!(e instanceof app.HttpError)) throw e;
      return Object.assign(base, { name: record.name, version: record.version, kinds: [], damaged: true });
    }
  }

  // ---- where plugins come from ----

  const catalog = catalogDir(cfg.env);
  async function catalogEntries() {
    if (!catalog) return [];
    const list = JSON.parse(await fsp.readFile(P.join(catalog, 'catalog.json'), 'utf8')).plugins;
    return list.filter((entry) => manifests.relPath(entry.path));
  }

  // { manifest, files, digest, source }
  async function fetchFrom({ type, location }) {
    if (type === 'catalog') {
      const entry = (await catalogEntries()).find((e) => e.id === location);
      if (!entry) throw fail(404, 'that plugin is not in the catalog', 'plugin.notInCatalog');
      const dir = await fsp.realpath(P.join(catalog, ...entry.path.split('/')));
      return Object.assign(await collect(folderReader(dir, fail), fail), { source: { type, location } });
    }
    if (type === 'folder') {
      const dir = await confineFolder(cfg, location);
      return Object.assign(await collect(folderReader(dir, fail), fail), { source: { type, location: dir } });
    }
    const git = gitUrl(location);
    if (!git) throw fail(400, 'use an address like https://host/plugin.git, ssh://… or git@host:plugin.git, without a password in it', 'plugin.url');
    if (git.scheme === 'file') {
      let path;
      try { path = fileURLToPath(git.url); } catch (e) { throw fail(400, 'that is not the address of a folder', 'plugin.url'); }
      await confineFolder(cfg, path);
    }
    await fsp.mkdir(root, { recursive: true, mode: 0o700 });
    const temporary = P.join(root, `.git-${crypto.randomBytes(6).toString('hex')}`);
    try {
      const { reader, commit } = await gitReader(cfg, git.url, temporary, fail);
      return Object.assign(await collect(reader, fail), { source: { type: 'git', location: git.url, commit } });
    } finally { await fsp.rm(temporary, { recursive: true, force: true, maxRetries: 5 }); }
  }

  // ---- skills and MCP servers, through the harness ----

  const bundles = () => {
    const found = app.bundles.get();
    if (!found) throw fail(503, 'the agent setup module is not running', 'plugin.noHarness');
    return found;
  };
  // { server: [NAME] } of `target` as a change to `manifest` leaves it.
  const stillTyped = (target, manifest) => Object.fromEntries(manifest.servers.map((s) => {
    const was = target.servers.find((x) => x.name === s.name);
    const names = Object.entries(target.typed || {}).filter(([name]) => name === s.name).flatMap(([, x]) => x);
    return [s.name, keptNames(was && was.config, s.config, names)];
  }).filter(([, names]) => names.length));

  const wanted = ({ manifest, files }, secrets = {}, agents = ['claude']) => ({
    agents,
    skills: manifest.skills.map((skill) => ({
      name: skill.name,
      files: Object.fromEntries([...files].filter(([path]) => path.startsWith(`${skill.path}/`)).map(([path, bytes]) => [path.slice(skill.path.length + 1), bytes]))
    })),
    servers: manifest.servers.map((server) => ({ name: server.name, config: server.config, secrets: secrets[server.name] || {} }))
  });

  // { server: { NAME: value } }, only what the plugin asks for; an empty value is none.
  function secretsFrom(given, { servers }) {
    if (given === undefined) return {};
    const wrong = () => fail(400, 'secrets are texts of one line, for what the plugin asks for', 'plugin.secrets');
    const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
    if (!isObject(given)) throw wrong();
    const out = {};
    for (const [name, values] of Object.entries(given)) {
      const server = servers.find((s) => s.name === name);
      if (!server || !isObject(values)) throw wrong();
      out[name] = {};
      for (const [key, value] of Object.entries(values)) {
        if (!Object.prototype.hasOwnProperty.call(server.secrets, key) || typeof value !== 'string' || value.length > 8000 || /[\0\r\n]/.test(value)) throw wrong();
        if (value) out[name][key] = value;
      }
    }
    return out;
  }

  // Takes a plugin out of the given places. A project that is gone from ghostdev, or whose
  // folder is, is let go with what it holds.
  async function withdraw(req, record, targets) {
    const kept = [];
    for (const target of targets) {
      try { kept.push(...(await bundles().apply(req, target, { remove: target })).kept); } catch (e) {
        if (!e.extra || !['harness.project', 'harness.outside'].includes(e.extra.code)) throw e;
        kept.push(...target.skills.map((s) => `${s.root || '.claude/skills'}/${s.name}`), ...target.servers.map((s) => `${agentOf(s.agent).file}: ${s.name}`));
      }
      record.targets = record.targets.filter((t) => t !== target);
      save(record); // what is out is out, also when the next one fails
    }
    return kept;
  }

  // ---- routes ----

  async function list(req) {
    const why = barred(req);
    const all = Object.values(records()).sort((a, b) => a.id.localeCompare(b.id));
    const offered = [];
    try {
      for (const entry of await catalogEntries()) {
        const { id, name, description, version, kinds } = review(await fetchFrom({ type: 'catalog', location: entry.id }));
        offered.push({ id, name, description, version, kinds, installed: all.some((r) => r.id === id) });
      }
    } catch (e) { console.error(`[plugins] catalog: ${e.message}`); }
    return {
      plugins: await Promise.all(all.map(view)), catalog: offered, canChange: !why, reason: why && { code: why.extra.code, params: why.extra.params },
      // The relay's page loads frames through its own worker, which a frame without origin has not.
      panels: req.headers[PHONE] === undefined
    };
  }
  app.route('GET', '/plugins', list);
  // For `ghostdev plugins` inside a workspace: which there are, nothing else.
  app.agentRoute('GET', '/agent/plugins', async () => ({
    plugins: (await Promise.all(Object.values(records()).map(view))).map(({ id, name, version, description, kinds, enabled }) => ({ id, name, version, description, kinds, enabled }))
  }));

  app.route('POST', '/plugins/install', async (req) => {
    const { type, location } = await bodyOf(req);
    if (!['catalog', 'folder', 'git'].includes(type) || typeof location !== 'string') throw fail(400, 'type is catalog, folder or git, and location says which', 'plugin.source');
    return change(async () => {
      const found = await fetchFrom({ type, location });
      const { id, name, version } = found.manifest;
      const all = records();
      if (Object.prototype.hasOwnProperty.call(all, id)) throw fail(409, `there is a plugin "${id}" already: update or remove it`, 'plugin.exists', { id, name: all[id].name });
      if (Object.keys(all).length >= MAX_PLUGINS) throw fail(409, `at most ${MAX_PLUGINS} plugins`, 'plugin.tooMany', { limit: MAX_PLUGINS });
      await store(found.files, folderOf(id));
      const at = Date.now();
      const record = { id, name, version, source: found.source, digest: found.digest, installedAt: at, updatedAt: at, enabled: false, targets: [] };
      save(record);
      changed();
      return view(record);
    });
  });

  app.route('POST', '/plugins/enable', async (req) => {
    const { id, digest, project, scope = 'project', secrets, agents = ['claude'] } = await bodyOf(req);
    return change(async () => {
      const record = recordOf(id);
      if (digest !== record.digest) throw fail(409, 'the plugin is not the one that was shown: look at it again', 'plugin.moved');
      const found = await load(folderOf(id), record.digest);
      const typed = secretsFrom(secrets, found.manifest);
      if (manifests.needsProject(found.manifest)) {
        if (typeof project !== 'string' || !project) throw fail(400, 'say in which project', 'plugin.needsProject');
        if (!['project', 'user'].includes(scope)) throw fail(400, 'scope is project or user', 'plugin.scope');
        if (scope === 'user' && found.manifest.servers.length) throw fail(400, 'MCP servers are added to one project', 'plugin.mcpScope');
        if (record.targets.some((t) => (scope === 'user' ? t.scope === 'user' : t.scope === scope && t.project === project))) throw fail(409, 'it is enabled there already', 'plugin.enabledThere');
        const known = Array.isArray(agents) && agents.length && new Set(agents).size === agents.length && agents.every((a) => typeof a === 'string' && agentOf(a));
        if (!known || (scope === 'user' && agents.join() !== 'claude')) throw fail(400, `agents is a list of: ${AGENTS.map((a) => a.id).join(', ')}; in your own configuration only claude`, 'plugin.agents');
        // Nothing would be written for it, and yet it would be listed.
        const idle = agents.map(agentOf).find((a) => !a.skills && !found.manifest.servers.length);
        if (idle) throw fail(400, `${idle.name} takes nothing this plugin has`, 'plugin.agentNothing', { agent: idle.name });
        const done = await bundles().apply(req, { project, scope }, { add: wanted(found, typed, agents) });
        // The names of what was typed, not the values: an update says what becomes of them.
        const names = Object.fromEntries(Object.entries(typed).map(([server, values]) => [server, Object.keys(values)]));
        record.targets.push({ project, scope, agents, typed: names, skills: done.skills, servers: done.servers });
      } else if (project !== undefined) throw fail(400, 'this plugin is not for one project', 'plugin.noProject');
      record.enabled = true;
      save(record);
      changed();
      return view(record);
    });
  });

  app.route('POST', '/plugins/disable', async (req) => {
    const { id, project, scope = 'project' } = await bodyOf(req);
    return change(async () => {
      const record = recordOf(id);
      const targets = project === undefined ? record.targets : record.targets.filter((t) => t.project === project && t.scope === scope);
      if (project !== undefined && !targets.length) throw fail(404, 'it is not enabled there', 'plugin.notThere');
      const kept = await withdraw(req, record, [...targets]);
      if (!record.targets.length) record.enabled = false;
      save(record);
      changed();
      return Object.assign(await view(record), { kept });
    });
  });

  // Without a digest: looks for a newer version and says what it would be. With the digest that
  // was answered: puts it in place, everywhere the plugin is enabled.
  app.route('POST', '/plugins/update', async (req) => {
    const { id, digest } = await bodyOf(req);
    return change(async () => {
      const record = recordOf(id);
      if (digest === undefined) {
        const found = await fetchFrom(record.source);
        if (found.manifest.id !== id) throw fail(409, `what is there now is another plugin, "${found.manifest.id}"`, 'plugin.otherId', { id: found.manifest.id });
        const intact = await load(folderOf(id), record.digest).then(() => true, () => false);
        if (found.digest === record.digest && intact) {
          await fsp.rm(stagedOf(id), { recursive: true, force: true });
          delete record.staged;
          save(record);
          return { changed: false };
        }
        await store(found.files, stagedOf(id));
        record.staged = { digest: found.digest, source: found.source };
        save(record);
        return { changed: true, next: review(found) };
      }
      if (!record.staged || record.staged.digest !== digest) throw fail(409, 'the plugin is not the one that was shown: look at it again', 'plugin.moved');
      const next = await load(stagedOf(id), digest);
      const fits = manifests.needsProject(next.manifest);
      const kept = [];
      if (!fits) kept.push(...await withdraw(req, record, [...record.targets]));
      for (const target of record.targets) {
        const done = await bundles().apply(req, target, { remove: target, add: wanted(next, {}, target.agents) });
        kept.push(...done.kept);
        Object.assign(target, { typed: stillTyped(target, next.manifest), skills: done.skills, servers: done.servers });
        save(record);
      }
      await store(next.files, folderOf(id));
      // It asks for a project now and has none: off until the user picks one.
      Object.assign(record, { name: next.manifest.name, version: next.manifest.version, digest, source: record.staged.source, updatedAt: Date.now(),
        enabled: record.enabled && (!fits || record.targets.length > 0) });
      delete record.staged;
      save(record);
      await fsp.rm(stagedOf(id), { recursive: true, force: true });
      changed();
      return Object.assign(await view(record), { kept });
    });
  });

  app.route('POST', '/plugins/remove', async (req) => {
    const { id } = await bodyOf(req);
    return change(async () => {
      const record = recordOf(id);
      const kept = await withdraw(req, record, [...record.targets]);
      app.store.update('installed', (all) => { delete all[id]; return all; });
      for (const dir of [folderOf(id), stagedOf(id)]) await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5 });
      changed();
      return { ok: true, kept };
    });
  });

  // Where the plugin's skills and servers could go, for the confirmation.
  app.route('GET', '/plugins/places', async () => {
    const projects = [];
    for (const { id } of app.projects.list()) {
      try { projects.push(await bundles().place(id)); } catch (e) { if (!e.extra) throw e; } // its folder is not there now
    }
    return { projects };
  });

  // What enabling writes, per agent: the very text, for the confirmation. `next` as below; `typed`
  // (SERVER:NAME, with commas between) says which secrets will be typed: they are dots here.
  app.route('GET', '/plugins/writes', async (req, res, query) => {
    const record = recordOf(query.get('id'));
    const next = query.get('next') === '1' && record.staged;
    const { manifest } = next ? await load(stagedOf(record.id), record.staged.digest) : await load(folderOf(record.id), record.digest);
    const typed = Object.create(null);
    if (next) for (const target of record.targets) for (const [name, names] of Object.entries(stillTyped(target, manifest))) typed[name] = names;
    for (const [server, name] of (query.get('typed') || '').split(',').filter(Boolean).slice(0, 100).map((v) => v.split(':'))) (typed[server] = typed[server] || []).push(name);
    const installed = new Set((await app.agents.list()).filter((a) => a.available).map((a) => a.id));
    return {
      agents: AGENTS.filter((a) => a.skills || manifest.servers.length).map((agent) => {
        const { writes, problems } = preview(agent, manifest.servers, typed);
        const skills = manifest.skills.map((s) => (agent.skills ? { path: `${agent.skills}/${s.name}/`, skill: s.name } : null)).filter(Boolean);
        return { id: agent.id, name: agent.name, installed: installed.has(agent.id), writes: [...skills, ...writes], problems, skipsSkills: !agent.skills && manifest.skills.length > 0 };
      })
    };
  });

  // A file as text, to read before saying yes; `next` for the version an update would bring.
  app.route('GET', '/plugins/file', async (req, res, query) => {
    const record = recordOf(query.get('id'));
    const next = query.get('next') === '1' && record.staged;
    const { files } = next ? await load(stagedOf(record.id), record.staged.digest) : await load(folderOf(record.id), record.digest);
    const bytes = files.get(query.get('path'));
    if (!bytes) throw fail(404, 'the plugin has no such file', 'plugin.noFile');
    const binary = bytes.includes(0);
    return { path: query.get('path'), size: bytes.length, binary, truncated: bytes.length > MAX_SHOWN, text: binary ? '' : bytes.subarray(0, MAX_SHOWN).toString('utf8') };
  });

  // The page of an enabled panel: the only thing of a plugin a browser runs.
  app.route('GET', '/plugins/page', async (req, res, query) => {
    const record = recordOf(query.get('id'));
    if (!record.enabled) throw fail(403, 'the plugin is not enabled', 'plugin.off');
    const { manifest, files } = await load(folderOf(record.id), record.digest);
    if (!manifest.panel) throw fail(404, 'the plugin has no panel', 'plugin.noFile');
    const page = files.get(manifest.panel.page);
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8', 'Content-Length': page.length, 'Cache-Control': 'no-store', 'Content-Security-Policy': PAGE_CSP,
      'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'SAMEORIGIN', 'Referrer-Policy': 'no-referrer', 'X-DNS-Prefetch-Control': 'off',
      'Cross-Origin-Resource-Policy': 'same-origin'
    });
    res.end(req.method === 'HEAD' ? undefined : page);
  });

  // What a server that was killed left half done.
  change(async () => {
    for (const name of await fsp.readdir(root).catch(() => [])) if (/^\.(tmp|git)-/.test(name)) await fsp.rm(P.join(root, name), { recursive: true, force: true });
  }).catch((e) => console.error(`[plugins] ${e.message}`));
};
