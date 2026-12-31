'use strict';
// Versions of the agent CLIs: which one is installed, which one is the newest, and the terminal
// that installs or updates one. Everything is read from the `setup` field of the built-in
// agents (agents.js).
//
// Two rules hold this module together:
// - The newest version is asked of the public registry the vendor publishes to, with a plain
//   GET of the package name: no cookie, no header about this machine, no installed version.
//   GHOSTDEV_AGENT_UPDATES=off turns the question off.
// - Nothing is installed from here. prepare() (agent-setup/) opens a terminal session with the
//   command typed and leaves the Enter key to the user.
const http = require('http');
const https = require('https');
const os = require('os');
const { run } = require('./exec');
const { cached, logLimited } = require('./util');
const { createShellRegistry } = require('./shells');
const { createAgentSetup } = require('./agent-setup');
const { startProblem } = require('./agent-setup/classify');
const { CATALOG } = require('./agent-setup/catalog');

const NPM_REGISTRY = 'https://registry.npmjs.org';
const INSTALLED_TTL = 5 * 60 * 1000;
const LATEST_TTL = 6 * 3600 * 1000;
const LATEST_RETRY = 15 * 60 * 1000; // after a failed lookup
const VERSION_TIMEOUT = 5000;
const REGISTRY_TIMEOUT = 5000;
const REGISTRY_MAX = 512 * 1024;
const VERSION_RE = /\d+\.\d+(?:\.\d+)+(?:-[0-9A-Za-z.]+)?/;
const PACKAGE_RE = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;

// 1 when `a` is newer than `b`, -1 when older, 0 when equal or not comparable. Only the
// numbers count: "2.1.0-beta" and "2.1.0" are the same release here.
function compareVersions(a, b) {
  const parts = (v) => String(v || '').split('-')[0].split('.').map((n) => parseInt(n, 10));
  const x = parts(a), y = parts(b);
  if (x.some(Number.isNaN) || y.some(Number.isNaN)) return 0;
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

const parseVersion = (text) => (String(text || '').match(VERSION_RE) || [null])[0];

// The command line of `kind` ('install' or 'update') on this platform, or null.
function commandFor(setup, kind, platform = process.platform) {
  const value = setup && setup[kind];
  const line = typeof value === 'string' ? value : value && value[platform === 'win32' ? 'win32' : 'posix'];
  // A catalogue entry never asks for administrator rights; one that did is not offered.
  return typeof line === 'string' && line && !/\b(sudo|doas|runas)\b/i.test(line) ? line : null;
}

// The registry override exists for the tests and the interface stack: it is honoured only when
// it points at this machine, so a real server always asks the public registry.
function registryBase(env = {}) {
  const raw = String(env.GHOSTDEV_AGENT_REGISTRY || '').trim();
  if (!raw) return NPM_REGISTRY;
  try {
    const u = new URL(raw);
    if (u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) return u.origin;
  } catch (e) { /* not a URL */ }
  return NPM_REGISTRY;
}

// GET <base>/<package>/latest -> { version, engines }, the Node range or null. No redirects, a size cap and a deadline.
function npmLatest(base, name, { timeout = REGISTRY_TIMEOUT } = {}) {
  return new Promise((resolve, reject) => {
    if (!PACKAGE_RE.test(name)) return reject(new Error('bad package name'));
    const url = new URL(`${base}/${name}/latest`);
    const deadline = setTimeout(() => req.destroy(new Error('registry timed out')), timeout);
    const done = (fn, value) => { clearTimeout(deadline); fn(value); };
    const req = (url.protocol === 'https:' ? https : http).get(url, { agent: false, headers: { accept: 'application/json' } }, (res) => {
      if (res.statusCode !== 200) { res.destroy(); return done(reject, new Error('registry answered ' + res.statusCode)); }
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > REGISTRY_MAX) req.destroy(new Error('registry answer too large'));
        else chunks.push(c);
      });
      res.on('error', (e) => done(reject, e));
      res.on('end', () => {
        try {
          const { version, engines } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (typeof version !== 'string' || parseVersion(version) !== version) throw new Error('registry answer has no version');
          const node = engines && typeof engines.node === 'string' && engines.node.length < 200 ? engines.node : null;
          done(resolve, { version, engines: node });
        } catch (e) { done(reject, e); }
      });
    });
    req.on('error', (e) => done(reject, e));
  });
}

function createAgentVersions({ cfg, agents, resolvePath, terminal, events = null, sessionsOf, shells = createShellRegistry({ env: cfg.env, resolvePath, stateDir: cfg.stateDir }), platform = process.platform }) {
  const enabled = cfg.env.GHOSTDEV_AGENT_UPDATES !== 'off';
  const base = registryBase(cfg.env);
  const installed = new Map(); // agent id -> cached lookup
  const latest = new Map(); // package -> { version, at, pending }

  const known = () => agents.builtins().filter((d) => d.setup);

  function installedOf(def, fresh) {
    if (fresh || !installed.has(def.id)) {
      installed.set(def.id, cached(INSTALLED_TTL, async () => {
        const file = await agents.locate(def.command, { fresh });
        if (!file) return { available: false, version: null, path: null, problem: null };
        if (!def.setup.version) return { available: true, version: null, path: file, problem: null };
        try {
          const env = Object.assign({}, cfg.env, { PATH: await resolvePath() });
          const out = await run(file, def.setup.version, { timeout: VERSION_TIMEOUT, maxBuffer: 64 * 1024, baseEnv: env, cwd: os.tmpdir() });
          const version = out.code === 0 ? parseVersion(out.stdout) || parseVersion(out.stderr) : null;
          return { available: true, version, path: file, problem: startProblem(out) };
        } catch (e) {
          logLimited('agent-version-' + def.id, e);
          return { available: true, version: null, path: file, problem: startProblem({ error: e }) };
        }
      }));
    }
    return installed.get(def.id)();
  }

  // Never throws: a registry that is down means "unknown", and is not asked again for a while.
  function newestOf(name, retry = LATEST_RETRY) {
    const entry = latest.get(name) || { version: null, engines: null, at: 0, ok: false, pending: null };
    latest.set(name, entry);
    if (entry.at && Date.now() - entry.at < (entry.ok ? LATEST_TTL : retry)) return Promise.resolve(entry);
    if (!entry.pending) {
      entry.pending = npmLatest(base, name).then(
        (found) => Object.assign(entry, found, { ok: true }),
        (e) => { logLimited('agent-latest', e); entry.ok = false; }
      ).then(() => { entry.at = Date.now(); entry.pending = null; return entry; });
    }
    return entry.pending;
  }
  async function latestOf(def) {
    const source = def.setup.latest;
    return enabled && source && source.npm ? (await newestOf(source.npm)).version : null;
  }
  // { ok, engines } of an agent's package: ok is whether the registry answered, null when it is
  // not asked. Somebody is about to install it, so a failure is not remembered for long.
  async function engines(def) {
    const { npm } = CATALOG[def.id] || {};
    if (!enabled || !npm) return { ok: null, engines: null };
    const entry = await newestOf(npm, 20 * 1000);
    return { ok: entry.ok, engines: entry.engines };
  }

  // { by, name, since } when the vendor replaced this CLI with another built-in one, else null.
  function supersededOf(def) {
    const mark = def.setup.superseded;
    const by = mark && agents.builtins().find((d) => d.id === mark.by);
    return by ? { by: by.id, name: by.name, since: mark.since } : null;
  }

  async function describe(def, fresh) {
    const mine = await installedOf(def, fresh);
    // Only an installed agent is looked up: an absent one has nothing to compare.
    const newest = mine.available ? await latestOf(def) : null;
    return {
      id: def.id, name: def.name, command: def.command, available: mine.available,
      installed: mine.version, latest: newest, path: mine.path, problem: mine.problem,
      update: !!(mine.version && newest && compareVersions(newest, mine.version) > 0),
      source: enabled && def.setup.latest && def.setup.latest.npm ? 'npm' : null,
      installCommand: commandFor(def.setup, 'install', platform),
      updateCommand: commandFor(def.setup, 'update', platform),
      superseded: supersededOf(def)
    };
  }

  const setup = createAgentSetup({
    cfg, agents, resolvePath, terminal, shells, events, sessionsOf, engines, platform, ask: enabled,
    registry: base === NPM_REGISTRY ? null : base,
    describe: async (def, fresh) => { const mine = await installedOf(def, fresh); return { available: mine.available, installed: mine.version, problem: mine.problem }; },
    forget: () => { agents.forget(); installed.clear(); }
  });

  return {
    enabled,
    known,
    // { available, version, path, problem } of a built-in agent, and what the vendor replaced it with.
    look: installedOf,
    supersededOf,
    npmLatest: (name) => npmLatest(base, name),
    npmBase: base,

    // The installed version of a built-in, or null: what it takes to know which options it has.
    installed: async (def) => (def.setup ? (await installedOf(def)).version : null),
    // [{ name, version, broken }] of the built-in agents found here: no path, and nobody is asked.
    async found() {
      const all = await Promise.all(known().map(async (def) => ({ def, mine: await installedOf(def) })));
      return all.filter(({ mine }) => mine.available).map(({ def, mine }) => ({ name: def.name, version: mine.version, broken: !!mine.problem }));
    },
    // { updates, agents: [...] }. `refresh` reads the installed versions again; the registry
    // keeps its own pace whatever the caller asks.
    async view({ refresh = false } = {}) {
      if (refresh) await setup.refresh();
      return { updates: enabled, agents: await Promise.all(known().map((def) => describe(def, refresh))) };
    },
    // Opens a terminal session with the install or update command typed, and stops there.
    prepare: setup.prepare,
    setup
  };
}

module.exports = { createAgentVersions, compareVersions, parseVersion, commandFor, registryBase, npmLatest };
