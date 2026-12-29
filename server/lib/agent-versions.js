'use strict';
// Versions of the agent CLIs: which one is installed, which one is the newest, and the terminal
// that installs or updates one. Everything is read from the `setup` field of the built-in
// agents (agents.js).
//
// Two rules hold this module together:
// - The newest version is asked of the public registry the vendor publishes to, with a plain
//   GET of the package name: no cookie, no header about this machine, no installed version.
//   GHOSTDEV_AGENT_UPDATES=off turns the question off.
// - Nothing is installed from here. prepare() opens a terminal session with the command typed
//   and leaves the Enter key to the user.
const http = require('http');
const https = require('https');
const os = require('os');
const { HttpError } = require('./http');
const { run } = require('./exec');
const { cached, logLimited, sleep } = require('./util');
const { createShellRegistry, interactiveArgv, shellEnv } = require('./shells');

const NPM_REGISTRY = 'https://registry.npmjs.org';
const INSTALLED_TTL = 5 * 60 * 1000;
const LATEST_TTL = 6 * 3600 * 1000;
const LATEST_RETRY = 15 * 60 * 1000; // after a failed lookup
const VERSION_TIMEOUT = 5000;
const REGISTRY_TIMEOUT = 5000;
const REGISTRY_MAX = 512 * 1024;
const VERSION_RE = /\d+\.\d+(?:\.\d+)+(?:-[0-9A-Za-z.]+)?/;
const PACKAGE_RE = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const ACTIONS = ['install', 'update'];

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

// GET <base>/<package>/latest -> its "version". No redirects, a size cap and a deadline.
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
          const version = JSON.parse(Buffer.concat(chunks).toString('utf8')).version;
          if (typeof version !== 'string' || parseVersion(version) !== version) throw new Error('registry answer has no version');
          done(resolve, version);
        } catch (e) { done(reject, e); }
      });
    });
    req.on('error', (e) => done(reject, e));
  });
}

function createAgentVersions({ cfg, agents, resolvePath, terminal, shells = createShellRegistry({ env: cfg.env, resolvePath }), platform = process.platform }) {
  const enabled = cfg.env.GHOSTDEV_AGENT_UPDATES !== 'off';
  const base = registryBase(cfg.env);
  const installed = new Map(); // agent id -> cached lookup
  const latest = new Map(); // package -> { version, at, pending }

  const known = () => agents.builtins().filter((d) => d.setup);

  function installedOf(def, fresh) {
    if (fresh || !installed.has(def.id)) {
      installed.set(def.id, cached(INSTALLED_TTL, async () => {
        const file = await agents.locate(def.command, { fresh });
        if (!file) return { available: false, version: null };
        if (!def.setup.version) return { available: true, version: null };
        try {
          const env = Object.assign({}, cfg.env, { PATH: await resolvePath() });
          const out = await run(file, def.setup.version, { timeout: VERSION_TIMEOUT, maxBuffer: 64 * 1024, baseEnv: env, cwd: os.tmpdir() });
          return { available: true, version: out.code === 0 ? parseVersion(out.stdout) || parseVersion(out.stderr) : null };
        } catch (e) {
          logLimited('agent-version-' + def.id, e);
          return { available: true, version: null };
        }
      }));
    }
    return installed.get(def.id)();
  }

  // Never throws: a registry that is down means "unknown", and is not asked again for a while.
  function latestOf(def) {
    const source = def.setup.latest;
    if (!enabled || !source || !source.npm) return Promise.resolve(null);
    const entry = latest.get(source.npm) || { version: null, at: 0, ok: false, pending: null };
    latest.set(source.npm, entry);
    if (entry.at && Date.now() - entry.at < (entry.ok ? LATEST_TTL : LATEST_RETRY)) return Promise.resolve(entry.version);
    if (!entry.pending) {
      entry.pending = npmLatest(base, source.npm).then(
        (version) => Object.assign(entry, { version, ok: true }),
        (e) => { logLimited('agent-latest', e); entry.ok = false; }
      ).then(() => { entry.at = Date.now(); entry.pending = null; return entry.version; });
    }
    return entry.pending;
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
      installed: mine.version, latest: newest,
      update: !!(mine.version && newest && compareVersions(newest, mine.version) > 0),
      source: enabled && def.setup.latest && def.setup.latest.npm ? 'npm' : null,
      installCommand: commandFor(def.setup, 'install', platform),
      updateCommand: commandFor(def.setup, 'update', platform),
      superseded: supersededOf(def)
    };
  }

  async function freeName(id) {
    const taken = new Set((await terminal.list()).map((s) => s.name));
    for (let n = 1; n <= 20; n++) {
      const name = `g-setup-${id}${n > 1 ? '-' + n : ''}`;
      if (!taken.has(name)) return name;
    }
    throw new HttpError(409, 'too many setup terminals are open', { code: 'agentSetup.tooMany', params: {} });
  }

  return {
    enabled,

    // { updates, agents: [...] }. `refresh` reads the installed versions again; the registry
    // keeps its own pace whatever the caller asks.
    async view({ refresh = false } = {}) {
      return { updates: enabled, agents: await Promise.all(known().map((def) => describe(def, refresh))) };
    },

    // Opens a terminal session with the install or update command typed, and stops there.
    async prepare({ id, action } = {}) {
      const def = typeof id === 'string' ? known().find((d) => d.id === id) : null;
      if (!def) throw new HttpError(400, 'unknown agent', { code: 'agent.unknown', params: {} });
      if (!ACTIONS.includes(action)) throw new HttpError(400, 'action must be install or update', { code: 'agentSetup.action', params: {} });
      const command = commandFor(def.setup, action, platform);
      if (!command) throw new HttpError(400, `${def.name} has no ${action} command on this system`, { code: 'agentSetup.noCommand', params: { agent: def.name, action } });
      const shell = (await shells()).default;
      const argv = interactiveArgv(shell);
      const session = await freeName(def.id);
      await terminal.newSession(session, argv.length > 1 ? argv : [argv[0], '-i'], { cwd: cfg.env.HOME || os.homedir(), env: shellEnv(shell) });
      try {
        await sleep(250); // let the shell draw its prompt, so the line is not echoed twice
        await terminal.send({ s: session, text: command }); // no `enter`: the user runs it
      } catch (e) {
        await terminal.kill(session).catch(() => {});
        throw e;
      }
      installed.delete(def.id);
      return { session, command, action, agent: def.id };
    }
  };
}

module.exports = { createAgentVersions, compareVersions, parseVersion, commandFor, registryBase, npmLatest };
