'use strict';
// The AI accounts behind the agent CLIs: who is signed in, and the terminal in which the CLI's
// own sign-in or sign-out runs. The rules this module keeps:
// - Signing in is the CLI's business. ghostdev starts its official command (account-catalog.js)
//   in a session the user sees, and reads from that session's screen only the address and the
//   one-time code the CLI prints for the user, to offer them as a link and a copy button.
// - The credential files of a CLI are never opened. Several accounts are several configuration
//   folders, through the variable the CLI documents for that.
// - API keys are write-only (account-keys.js).
const fs = require('fs');
const os = require('os');
const P = require('path');
const { HttpError, readJson } = require('./http');
const { run } = require('./exec');
const { newId, logLimited, exists } = require('./util');
const { createShellRegistry, interactiveArgv, shellEnv } = require('./shells');
const { CATALOG, readScreen } = require('./account-catalog');
const { createAccountKeys } = require('./account-keys');
const { protect } = require('./paths');

const DEFAULT = 'default';
const API_KEY = 'api-key';
const PROFILE_RE = /^[a-z0-9]{8}$/;
const MAX_PROFILES = 8;
const STATUS_TTL = 60 * 1000;
const STATUS_TIMEOUT = 10000;
const WATCH_MS = 1000;
const RECHECK_MS = 6000;       // asking the CLI while its sign-in is open
const FLOW_MAX_MS = 20 * 60 * 1000;
const FLOW_KEEP_MS = 10 * 60 * 1000; // an ended flow can still be read this long
const DONE_RE = /^\[ghostdev\] finished with status (\d+)/m;

// Runs the CLI and stays, so that what it said last can be read. $0 is `env` on purpose: the
// variables of the account go in front of the program, and nothing is parsed by a shell.
const WRAPPER = '"$0" "$@"; code=$?; printf "\\n[ghostdev] finished with status %s. Press Enter to close this terminal.\\n" "$code"; read -r _';

// The same command as a line typed into the user's shell (Windows, where the session host has
// no such wrapper). Every part is a path or an argument of the catalogue.
function typedLine(shell, file, args) {
  const words = args.join(' ');
  const quoted = `"${file}"`;
  if (shell.id === 'pwsh' || shell.id === 'powershell') return `& '${file.replace(/'/g, "''")}' ${words}`.trim();
  if (shell.id === 'cmd') return `${quoted} ${words}`.trim();
  return `'${file.replace(/\\/g, '/').replace(/'/g, `'\\''`)}' ${words}`.trim();
}

function createAccounts({ cfg, store, events, agents, launches, terminal, resolvePath, changed = () => {}, platform = process.platform,
  shells = createShellRegistry({ env: cfg.env, resolvePath, stateDir: cfg.stateDir }), codexAccount = null, now = Date.now, watchMs = WATCH_MS }) {
  const home = cfg.env.HOME || os.homedir();
  const root = P.join(cfg.stateDir, 'accounts');
  const keys = createAccountKeys({ stateDir: cfg.stateDir });
  // Keys, the sign-ins of the extra accounts, and the environment files of running sessions.
  for (const dir of [keys.dir, root, P.join(cfg.stateDir, 'run')]) protect(dir);

  const statuses = new Map(); // "agent/account" -> { at, value, pending }
  const flows = new Map();    // session -> flow

  const entryOf = (id) => (typeof id === 'string' && Object.prototype.hasOwnProperty.call(CATALOG, id) ? CATALOG[id] : null);
  const profilesOf = (id) => ((store.get('accounts') || {})[id] || {}).profiles || [];
  const profileDir = (id, profile) => P.join(root, id, profile);

  function require_(id) {
    const def = agents.builtins().find((d) => d.id === id);
    const entry = def && entryOf(id);
    if (!entry) throw new HttpError(400, 'unknown agent', { code: 'agent.unknown', params: {} });
    return { def, entry };
  }

  const has = (id, account) => account === DEFAULT || (account === API_KEY ? !!keys.describe(id) : profilesOf(id).some((p) => p.id === account));
  function activeOf(id) {
    const chosen = ((store.get('accounts') || {})[id] || {}).active || DEFAULT;
    return has(id, chosen) ? chosen : DEFAULT;
  }
  function patch(id, change) {
    store.update('accounts', (all = {}) => {
      all[id] = Object.assign({ active: DEFAULT, profiles: [] }, all[id]);
      change(all[id]);
      return all;
    });
  }
  function requireAccount(id, account) {
    if (typeof account !== 'string' || !has(id, account)) throw new HttpError(404, 'no such account', { code: 'account.notFound', params: {} });
    return account;
  }

  // The variables that make the CLI use `account`; {} for the default one.
  const homeEnv = (id, account) => (PROFILE_RE.test(account) && entryOf(id).home ? { [entryOf(id).home.env]: profileDir(id, account) } : {});

  // What a session of `id` needs: { account, env, settings }. A chosen account that is gone falls
  // back to the active one.
  function forSession(id, wanted) {
    const entry = entryOf(id);
    if (!entry) return { account: null, env: {}, settings: null };
    const account = typeof wanted === 'string' && has(id, wanted) ? wanted : activeOf(id);
    if (account !== API_KEY) return { account, env: homeEnv(id, account), settings: null };
    return { account, env: { [entry.apiKey.env]: keys.reveal(id) }, settings: entry.apiKey.settings || null };
  }

  // ---- status ----------------------------------------------------------------

  async function ask(def, entry, account) {
    const env = Object.assign({}, cfg.env, { PATH: await resolvePath() }, homeEnv(def.id, account));
    if (!entry.status) {
      if (entry.check) return Object.assign({ state: 'unknown', label: null, plan: null, method: null, by: 'file' }, await entry.check(env, home));
      const saved = entry.file ? await exists(entry.file(env, home)) : false;
      return { state: saved ? 'saved' : 'unknown', label: null, plan: null, method: null, by: entry.file ? 'file' : 'none' };
    }
    const file = await agents.locate(def.command);
    const out = await run(file, entry.status.args, { timeout: STATUS_TIMEOUT, maxBuffer: 64 * 1024, baseEnv: env, cwd: os.tmpdir() });
    const value = Object.assign(entry.status.parse(out), { by: 'command' });
    if (def.id === 'codex' && value.state === 'in' && codexAccount) Object.assign(value, await codexAccount(homeEnv(def.id, account)).catch(() => null));
    return value;
  }

  function statusOf(def, entry, account, fresh) {
    const key = `${def.id}/${account}`;
    const kept = statuses.get(key);
    if (kept && kept.pending) return kept.pending;
    if (kept && !fresh && now() - kept.at < STATUS_TTL) return Promise.resolve(kept.value);
    const pending = ask(def, entry, account).catch((e) => {
      logLimited('account-status-' + def.id, e);
      return { state: 'unknown', label: null, plan: null, method: null, by: 'failed' };
    }).then((value) => {
      const done = Object.assign(value, { checkedAt: now() });
      statuses.set(key, { at: now(), value: done });
      return done;
    });
    statuses.set(key, { at: 0, pending });
    return pending;
  }

  const forget = (id) => { for (const key of statuses.keys()) if (key.startsWith(id + '/')) statuses.delete(key); };

  async function describe(def, fresh) {
    const entry = entryOf(def.id);
    const installed = !!(await agents.locate(def.command, { fresh }));
    const active = activeOf(def.id);
    const list = [{ id: DEFAULT, name: null }, ...profilesOf(def.id)];
    const accounts = await Promise.all(list.map(async ({ id, name }) => Object.assign({ id, name, active: id === active },
      installed ? await statusOf(def, entry, id, fresh) : { state: 'unknown', label: null, plan: null, method: null, by: 'none', checkedAt: null })));
    const key = keys.describe(def.id);
    if (key) accounts.push({ id: API_KEY, name: null, active: active === API_KEY, state: 'key', label: null, plan: null, method: 'api-key', by: 'ghostdev', checkedAt: null, last4: key.last4, savedAt: key.savedAt });
    const flow = [...flows.values()].find((f) => f.agent === def.id && f.state === 'running');
    return {
      id: def.id, name: def.name, provider: entry.provider, installed, superseded: !!def.setup.superseded, accounts,
      signin: { flow: entry.flow, inside: entry.inside || null, command: [def.command, ...entry.signin.remote].join(' '), localCommand: [def.command, ...entry.signin.local].join(' ') },
      signout: entry.signout ? [def.command, ...entry.signout].join(' ') : null,
      statusCommand: entry.status ? [def.command, ...entry.status.args].join(' ') : null,
      apiKey: entry.apiKey ? { env: entry.apiKey.env, page: entry.apiKey.page } : null,
      multiple: !!entry.home,
      flow: flow ? flow.session : null
    };
  }

  // refresh: ask the CLIs again; with `only`, just that one.
  async function view({ refresh = false, only = null } = {}) {
    return { agents: await Promise.all(agents.builtins().filter((d) => entryOf(d.id)).map((d) => describe(d, refresh && (!only || only === d.id)))) };
  }

  // ---- the terminal of a sign-in or sign-out ----------------------------------

  const publicFlow = ({ session, agent, account, action, state, url, code, status, kind, mode, inside }) => ({ session, agent, account, action, state, url, code, status, kind, mode, inside });

  function finish(flow, state, status) {
    if (flow.state !== 'running') return;
    Object.assign(flow, { state, status: status === undefined ? null : status, endedAt: now(), url: null, code: null });
    clearTimeout(flow.timer);
    forget(flow.agent);
    events.emit('accounts', { agent: flow.agent, session: flow.session, state });
    setTimeout(() => flows.delete(flow.session), FLOW_KEEP_MS).unref();
  }

  const settled = (flow, value) => value.state === (flow.action === 'signin' ? 'in' : 'out');

  async function look(flow) {
    const { def, entry } = require_(flow.agent);
    const fresh = () => statusOf(def, entry, flow.account, true);
    const pane = (await terminal.list()).find((s) => s.name === flow.session);
    if (!pane) {
      const value = await fresh();
      return finish(flow, settled(flow, value) ? 'done' : 'ended');
    }
    const { text } = await terminal.peek(flow.session, 200);
    const done = DONE_RE.exec(text);
    if (done) {
      const value = await fresh();
      // Without a status command, the CLI's own exit status is the answer.
      const ok = entry.status && value.state !== 'unknown' ? settled(flow, value) : done[1] === '0';
      return finish(flow, ok ? 'done' : 'ended', Number(done[1]));
    }
    if (flow.action === 'signin') {
      const cols = Number(String((pane.panes[0] || {}).size || '').split('x')[0]) || 0;
      const seen = readScreen(entry, text, cols);
      if (seen.url) Object.assign(flow, seen); // stays when it scrolls away
    }
    if (entry.status && now() - flow.asked >= RECHECK_MS) {
      flow.asked = now();
      const value = await fresh();
      // Signed in before the flow began: only the end of the command tells.
      if (!flow.settledBefore && settled(flow, value)) return finish(flow, 'done');
    }
    if (now() - flow.startedAt > FLOW_MAX_MS) finish(flow, 'ended');
  }

  function watch(flow) {
    flow.timer = setTimeout(async () => {
      try { await look(flow); } catch (e) { logLimited('account-flow', e); }
      if (flow.state === 'running' && !stopped) watch(flow);
    }, watchMs);
    flow.timer.unref();
  }

  async function freeName(id) {
    const taken = new Set((await terminal.list()).map((s) => s.name));
    for (let n = 1; n <= 20; n++) {
      const name = `g-account-${id}${n > 1 ? '-' + n : ''}`;
      if (!taken.has(name) && !flows.has(name)) return name;
    }
    throw new HttpError(409, 'too many sign-in terminals are open', { code: 'account.tooMany', params: {} });
  }

  async function open(id, account, action, mode) {
    const { def, entry } = require_(id);
    if (account === API_KEY) throw new HttpError(400, 'an API key has no sign-in: remove it instead', { code: 'account.isKey', params: {} });
    requireAccount(id, account);
    const args = action === 'signin' ? entry.signin[mode] : entry.signout;
    if (!args) throw new HttpError(400, `${def.name} has no sign-out command: use ${entry.inside} inside it`, { code: 'account.noSignOut', params: { agent: def.name, command: entry.inside || '' } });
    // The same request twice (two devices, a double tap) shows the terminal that is open.
    const same = [...flows.values()].find((f) => f.state === 'running' && f.agent === id && f.account === account && f.action === action && f.mode === mode);
    if (same && await terminal.has(same.session)) return Object.assign({ command: same.command }, publicFlow(same));
    const file = await agents.locate(def.command, { fresh: true });
    if (!file) throw new HttpError(400, `${def.name} is not installed (no "${def.command}" on PATH)`, { code: 'agent.notInstalled', params: { agent: def.name, command: def.command } });

    const env = homeEnv(id, account);
    // Codex wants its folder to exist; the others make it. Private either way.
    for (const dir of Object.values(env)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const before = entry.status ? await statusOf(def, entry, account, true) : { state: 'unknown' };
    const session = await freeName(id);
    if (platform === 'win32') {
      const shell = (await shells()).default;
      const argv = interactiveArgv(shell);
      await terminal.newSession(session, argv, { cwd: home, env: Object.assign(shellEnv(shell), env) });
      await new Promise((r) => setTimeout(r, 400)); // let the shell draw its prompt
      await terminal.send({ s: session, text: typedLine(shell, file, args), enter: true });
    } else {
      const vars = Object.entries(Object.assign({ PATH: await resolvePath() }, env)).map(([k, v]) => `${k}=${v}`);
      await terminal.newSession(session, ['/bin/sh', '-c', WRAPPER, 'env', ...vars, file, ...args], { cwd: home });
    }
    const flow = {
      session, agent: id, account, action, mode, kind: action === 'signin' ? entry.flow : null, inside: args.length ? null : entry.inside || null,
      command: [def.command, ...args].join(' '), state: 'running', status: null, url: null, code: null,
      startedAt: now(), asked: now(), endedAt: null, settledBefore: before.state === (action === 'signin' ? 'in' : 'out'), timer: null
    };
    flows.set(session, flow);
    watch(flow);
    changed();
    events.emit('accounts', { agent: id, session, state: 'running' });
    return Object.assign({ command: flow.command }, publicFlow(flow));
  }

  // ---- accounts and keys -------------------------------------------------------

  function announce(id) {
    forget(id);
    events.emit('accounts', { agent: id });
  }

  function add({ id, name } = {}) {
    const { def, entry } = require_(id);
    if (!entry.home) throw new HttpError(400, `${def.name} documents no way to keep several accounts`, { code: 'account.single', params: { agent: def.name } });
    const label = typeof name === 'string' ? name.replace(/[\x00-\x1f\x7f]/g, '').trim() : '';
    if (!label || label.length > 40) throw new HttpError(400, 'name is required (at most 40 characters)', { code: 'account.name', params: { max: 40 } });
    const list = profilesOf(id);
    if (list.length >= MAX_PROFILES) throw new HttpError(400, 'too many accounts', { code: 'account.max', params: { max: MAX_PROFILES } });
    if (list.some((p) => p.name.toLowerCase() === label.toLowerCase())) throw new HttpError(409, 'an account with that name exists', { code: 'account.nameTaken', params: {} });
    const account = newId();
    if (!PROFILE_RE.test(account)) throw new Error('unexpected id');
    fs.mkdirSync(profileDir(id, account), { recursive: true, mode: 0o700 });
    fs.writeFileSync(P.join(root, '.gitignore'), '*\n', { mode: 0o600 });
    patch(id, (a) => { a.profiles.push({ id: account, name: label }); });
    announce(id);
    return { ok: true, account };
  }

  function use({ id, account } = {}) {
    require_(id);
    requireAccount(id, account);
    patch(id, (a) => { a.active = account; });
    announce(id);
    return { ok: true, active: account };
  }

  // Forgets an extra account and deletes its folder: sign-in, settings and history of that
  // account. Never the default one, whose folder is the user's own.
  async function removeAccount({ id, account } = {}) {
    require_(id);
    requireAccount(id, account);
    if (!PROFILE_RE.test(account)) throw new HttpError(400, 'this account cannot be removed', { code: 'account.default', params: {} });
    const used = launches.all().filter((r) => r.agent === id && r.account === account && r.exitCode === null).length;
    if (used) throw new HttpError(409, `${used} session(s) still use this account`, { code: 'account.inUse', params: { count: used } });
    patch(id, (a) => {
      a.profiles = a.profiles.filter((p) => p.id !== account);
      if (a.active === account) a.active = DEFAULT;
    });
    await fs.promises.rm(profileDir(id, account), { recursive: true, force: true });
    announce(id);
    return { ok: true };
  }

  // The launch directory of a running session holds its environment (0600): a key that was
  // replaced or removed does not stay behind there.
  async function scrub(id) {
    const name = entryOf(id).apiKey.env;
    await Promise.all(launches.all().filter((r) => r.agent === id && r.account === API_KEY)
      .map((r) => fs.promises.rm(P.join(launches.runDir(r.session), 'env', name), { force: true }).catch(() => {})));
  }

  function requireKey(id) {
    const { def, entry } = require_(id);
    if (!entry.apiKey) throw new HttpError(400, `${def.name} documents no API key for its sessions`, { code: 'account.noKey', params: { agent: def.name } });
  }

  async function setKey({ id, key } = {}) {
    requireKey(id);
    keys.set(id, key);
    await scrub(id);
    patch(id, (a) => { a.active = API_KEY; });
    announce(id);
    return Object.assign({ ok: true }, keys.describe(id));
  }

  async function removeKey({ id } = {}) {
    requireKey(id);
    keys.remove(id);
    await scrub(id);
    patch(id, (a) => { if (a.active === API_KEY) a.active = DEFAULT; });
    announce(id);
    return { ok: true };
  }

  let stopped = false;
  return {
    view, forSession, activeOf, add, use, removeAccount, setKey, removeKey,
    homeEnv: (id) => homeEnv(id, activeOf(id)),
    // null for the default account: the name of another one.
    nameOf: (id, account) => (profilesOf(id).find((p) => p.id === account) || {}).name || null,
    flow(session) {
      const flow = flows.get(session);
      if (!flow) throw new HttpError(404, 'no such sign-in', { code: 'account.noFlow', params: {} });
      return publicFlow(flow);
    },
    routes(route) {
      const post = (path, fn) => route('POST', path, async (req) => fn(await readJson(req)));
      const body = (j) => (j && typeof j === 'object' ? j : {});
      route('GET', '/accounts', (req, res, query) => view({ refresh: query.get('refresh') === '1', only: query.get('id') }));
      route('GET', '/accounts/flow', (req, res, query) => this.flow(query.get('session')));
      post('/accounts/signin', (j) => {
        const { id, account = DEFAULT, mode = 'remote' } = body(j);
        if (!['remote', 'local'].includes(mode)) throw new HttpError(400, 'mode must be remote or local', { code: 'account.mode', params: {} });
        return open(id, account, 'signin', mode);
      });
      post('/accounts/signout', (j) => { const { id, account = DEFAULT } = body(j); return open(id, account, 'signout', 'remote'); });
      post('/accounts/add', (j) => add(body(j)));
      post('/accounts/use', (j) => use(body(j)));
      post('/accounts/remove', (j) => removeAccount(body(j)));
      post('/accounts/key', (j) => setKey(body(j)));
      post('/accounts/key/delete', (j) => removeKey(body(j)));
    },
    stop() {
      stopped = true;
      for (const flow of flows.values()) clearTimeout(flow.timer);
    }
  };
}

module.exports = { createAccounts, typedLine, DEFAULT, API_KEY };
