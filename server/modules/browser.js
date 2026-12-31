'use strict';
/*
 * Agent browsers: one real browser per workspace, driven by its agents with `ghostdev browser`
 * (/agent/browser/*) and shown live to the user, who can take over (/browser/*). A locally
 * installed Chromium, Chrome or Edge is used; nothing starts until somebody opens a page.
 *
 *   browser/policy.js    where it may connect          browser/proxy.js     the only way out
 *   browser/session.js   the process and its tabs      browser/actions.js   what is done in it
 *   browser/snapshot.js  a page as text                browser/live.js      the picture for the panel
 *
 * See docs/agent-browser.md and docs/SECURITY.md, "Agent browser".
 */
const fsp = require('fs').promises;
const os = require('os');
const P = require('path');
const { findBrowser } = require('../lib/cdp');
const { resolveIn, safeName } = require('../lib/paths');
const { descendants } = require('../lib/inspector');
const { createPolicy, parseRule, classify, plain, MODES, DEFAULT_ALLOW, MAX_RULES } = require('./browser/policy');
const { createSession, SIZES } = require('./browser/session');
const { createActions, redactUrl } = require('./browser/actions');
const { createLive } = require('./browser/live');

const FOLDER = '.ghostdev/browser';
const PORTS_MS = 1000;            // how long a scan of the workspace's ports is reused
const SWEEP_MS = 15 * 1000;
const GONE_MS = 60 * 1000;        // a user who left the panel no longer drives after this
const HANDS_OFF_MS = 10 * 60 * 1000; // nor one who does nothing
const MAX_QUEUE = 20;
const MAX_WAIT_S = 120, WAIT_S = 15;
const KEEP_SHOTS = 60;
const MAX_VIEWERS = 6;
const WS_ID = /^[a-z0-9]{8}$/;

const INSTALL = {
  linux: 'install Chromium (Debian, Ubuntu: apt install chromium) or Google Chrome',
  darwin: 'install Google Chrome or Chromium in /Applications',
  win32: 'install Google Chrome; Microsoft Edge, which Windows brings, works too'
};

const finite = (n, min, max) => (typeof n === 'number' && Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : null);

// The events of a panel, checked one by one: anything else is refused as a whole.
function readInput(events) {
  if (!Array.isArray(events) || events.length > 200) return null;
  const out = [];
  for (const e of events) {
    if (!e || typeof e !== 'object') return null;
    const mods = Number.isInteger(e.mods) && e.mods >= 0 && e.mods < 16 ? e.mods : 0;
    if (['move', 'down', 'up', 'wheel'].includes(e.t)) {
      const x = finite(e.x, 0, 1), y = finite(e.y, 0, 1);
      if (x === null || y === null) return null;
      const event = { t: e.t, x, y, mods };
      if (e.t === 'wheel') Object.assign(event, { dx: finite(e.dx, -5000, 5000) || 0, dy: finite(e.dy, -5000, 5000) || 0 });
      else if (e.t !== 'move' || e.button) {
        if (!['left', 'right', 'middle'].includes(e.button)) return null;
        Object.assign(event, { button: e.button, clicks: Number.isInteger(e.clicks) && e.clicks > 0 && e.clicks < 4 ? e.clicks : 1 });
      }
      out.push(event);
    } else if (e.t === 'text') {
      if (typeof e.text !== 'string' || !e.text || e.text.length > 20000) return null;
      out.push({ t: 'text', text: e.text });
    } else if (e.t === 'key') {
      if (typeof e.key !== 'string' || !e.key || e.key.length > 32) return null;
      const text = typeof e.text === 'string' && e.text.length <= 4 ? e.text : '';
      out.push({ t: 'key', down: e.down === true, key: e.key, code: typeof e.code === 'string' ? e.code.slice(0, 32) : '', vk: Number.isInteger(e.vk) && e.vk >= 0 && e.vk < 256 ? e.vk : 0, mods, text, repeat: e.repeat === true });
    } else return null;
  }
  return out;
}

// options (tests): lookup, launch, platform, limits, idleMs, goneMs, sweepMs.
exports.register = (app, options = {}) => {
  const { cfg } = app;
  const { env } = cfg;
  const platform = options.platform || process.platform;
  const number = (name, fallback, min = 0) => { const n = Number(env[name]); return env[name] !== undefined && env[name] !== '' && Number.isFinite(n) && n >= min ? n : fallback; };
  const limits = Object.assign({
    browsers: number('GHOSTDEV_BROWSER_MAX', 3, 1), tabs: number('GHOSTDEV_BROWSER_TABS', 8, 1),
    idleMs: number('GHOSTDEV_BROWSER_IDLE_MINUTES', 15, 0.01) * 60000, memoryMb: number('GHOSTDEV_BROWSER_MAX_MEMORY_MB', 1536, 200), freeMb: number('GHOSTDEV_BROWSER_MIN_FREE_MB', 500),
    downloadBytes: number('GHOSTDEV_BROWSER_DOWNLOAD_MB', 50) * 1048576, downloads: 50, navigationMs: number('GHOSTDEV_BROWSER_NAVIGATION_MS', 30000, 1000)
  }, options.limits);
  const goneMs = options.goneMs === undefined ? GONE_MS : options.goneMs;
  const root = P.join(cfg.stateDir, 'browser');
  const slots = new Map(); // workspace id -> slot
  let closing = false;

  // `code` and `params` are for translation; the message is the English fallback.
  const fail = (status, code, message, params = {}, flags = {}) => new app.HttpError(status, message, Object.assign({ code: `browser.${code}`, params }, flags));

  // ---- is there a browser ------------------------------------------------------

  const given = String(env.GHOSTDEV_BROWSER_BIN || '').trim();
  let looked = null;
  async function installed() {
    if (looked && (looked.binary || Date.now() - looked.at < 5000)) return looked;
    if (given === 'off') looked = { binary: null, reason: 'off', message: 'agent browsers are turned off on this server (GHOSTDEV_BROWSER_BIN=off)' };
    else if (!cfg.canLaunch) looked = { binary: null, reason: 'user', message: 'this server runs as another user than its terminals, so it starts no browser' };
    else {
      const binary = findBrowser({ given, env, platform, path: [await app.resolvePath(), env.PATH || env.Path].filter(Boolean).join(platform === 'win32' ? ';' : ':') });
      looked = binary ? { binary } : { binary: null, reason: given ? 'given' : 'missing',
        message: given ? `GHOSTDEV_BROWSER_BIN names ${given}, which is not there` : `no browser was found on this machine: ${INSTALL[platform] || INSTALL.linux}, or set GHOSTDEV_BROWSER_BIN` };
    }
    looked.at = Date.now();
    return looked;
  }

  // ---- where it may go ------------------------------------------------------------

  const settings = () => { const s = app.store.get('settings') || {}; return { mode: MODES.includes(s.mode) ? s.mode : 'allowlist', allow: Array.isArray(s.allow) ? s.allow : DEFAULT_ALLOW, eval: s.eval === true }; };

  // Where ghostdev is reached: what the configuration says, and what requests to it show.
  const ownOrigins = new Set(), ownPorts = new Set([cfg.port, Number(env.GHOSTDEV_TTYD_PORT) || 7681, Number(env.GHOSTDEV_PREVIEW_PORT)].filter(Boolean));
  function learn(text) {
    let url;
    try { url = new URL(text); } catch (e) { return; }
    const host = plain(url.hostname.toLowerCase());
    const port = Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
    if (ownOrigins.size < 64) ownOrigins.add(`${host}:${port}`);
    if ((host === 'localhost' || (/^[\d.]+$|:/.test(host) && classify(host) === 'self')) && ownPorts.size < 64) ownPorts.add(port);
  }
  for (const text of `${cfg.publicOrigin || env.GHOSTDEV_PUBLIC_ORIGIN || ''} ${env.GHOSTDEV_PREVIEW_ORIGIN || ''}`.split(/[\s,]+/).filter(Boolean)) learn(text);
  function learnFrom(req) {
    if (req.socket.localPort) ownPorts.add(req.socket.localPort);
    if (req.agent) return;
    if (req.headers.origin) learn(req.headers.origin);
    if (req.headers.host) learn(`http://${req.headers.host}`);
  }
  const reserved = (port) => ownPorts.has(port) || [...slots.values()].some((s) => s.session && s.session.proxyPort === port);

  // The ports of the workspace's own processes, as the preview does (preview.js): a scan
  // approves the process it saw, not the number.
  function portsOf(id) {
    let seen = null;
    const scan = () => {
      const own = new RegExp(`^gw-${id}-[0-9]+$`);
      const ports = app.terminal.panePids().catch(() => new Map())
        .then((all) => app.inspector.listeningPorts(new Map([...all].filter(([name]) => own.test(name))), { exclude: [...ownPorts] }))
        .catch(() => []);
      seen = { at: Date.now(), ports };
      return ports;
    };
    return async (port) => {
      const old = seen && Date.now() - seen.at < PORTS_MS ? seen : null;
      const found = old && (await old.ports).find((p) => p.port === port);
      if (found && await app.inspector.sameListener(found).catch(() => false)) return found.host;
      const again = (await (old && Date.now() - old.at < 200 ? old.ports : scan())).find((p) => p.port === port);
      return again ? again.host : null;
    };
  }

  // ---- a workspace's slot --------------------------------------------------------------

  function workspace(id) {
    const ws = typeof id === 'string' && WS_ID.test(id) ? app.workspaces.get(id) : null;
    if (!ws) throw fail(404, 'noWorkspace', 'no such workspace');
    return ws;
  }
  function slotOf(id) {
    let slot = slots.get(id);
    if (!slot) {
      slot = { id, session: null, actions: null, starting: null, control: 'agent', driver: null, driverGone: 0, before: null, returning: null, last: null, acting: 0, chain: Promise.resolve(), queued: 0, usedAt: Date.now(), handsAt: 0,
        ended: null, telling: null, told: '' };
      slot.live = createLive();
      slot.policy = createPolicy({ settings, ownPort: options.ownPort ? (port) => options.ownPort(id, port) : portsOf(id), reserved, ownOrigins: () => ownOrigins, lookup: options.lookup });
      slots.set(id, slot);
    }
    return slot;
  }

  async function publicState(slot) {
    const { session } = slot;
    const tab = session && session.active();
    const found = await installed();
    return {
      ws: slot.id, available: !!found.binary, reason: found.reason || null, running: !!session, starting: !!slot.starting, ended: slot.ended,
      control: slot.control, driver: slot.driver, acting: slot.acting > 0, last: slot.last,
      active: tab ? tab.id : null, viewport: session ? session.viewport() : SIZES.desktop,
      tabs: session ? [...session.tabs.values()].map((t) => ({ id: t.id, url: t.url, title: t.title, loading: t.loading })) : [],
      history: tab ? await slot.actions.historyState(tab) : { back: false, forward: false },
      dialog: tab && tab.dialog ? { type: tab.dialog.type, message: tab.dialog.message, value: tab.dialog.value } : null
    };
  }
  // Tells the panels, and everybody else the part that is news to them; several at once are one.
  function tell(slot) {
    if (slot.telling || closing) return;
    slot.telling = setTimeout(async () => {
      slot.telling = null;
      const state = await publicState(slot).catch(() => null);
      if (!state || closing) return;
      slot.live.tell('state', state);
      const news = { ws: slot.id, running: state.running, control: state.control, acting: state.acting, last: state.last };
      const text = JSON.stringify(news);
      if (text !== slot.told) { slot.told = text; app.events.emit('browser', news); }
    }, 60);
    if (slot.telling.unref) slot.telling.unref();
  }

  // <workspace>/.ghostdev/browser/<name>: ignored by git by its own .gitignore. Symbolic links
  // are resolved, so a repository cannot point it outside its work tree.
  async function outFolder(id, name) {
    const top = await fsp.realpath(app.workspaces.path(id));
    const base = await resolveIn(top, FOLDER);
    await fsp.mkdir(base, { recursive: true });
    await fsp.writeFile(P.join(base, '.gitignore'), '*\n', { flag: 'wx' }).catch((e) => { if (e.code !== 'EEXIST') throw e; });
    const dir = await resolveIn(top, `${FOLDER}/${name}`);
    await fsp.mkdir(dir, { recursive: true });
    return { dir, rel: `${FOLDER}/${name}` };
  }
  async function saveDownload(id, file, suggested) {
    const { dir, rel } = await outFolder(id, 'downloads');
    let name = 'download';
    try { name = safeName(P.basename(String(suggested).replace(/[\\:*?"<>|\u0000-\u001f\u007f]/g, '_')).replace(/^\.+/, '').slice(-120) || 'download'); } catch (e) { /* keep the plain one */ }
    const ext = P.extname(name), stem = name.slice(0, name.length - ext.length);
    for (let n = 0; n < 200; n++) {
      const to = n ? `${stem}-${n}${ext}` : name;
      try {
        await fsp.copyFile(file, P.join(dir, to), require('fs').constants.COPYFILE_EXCL);
        await fsp.chmod(P.join(dir, to), 0o600).catch(() => {}); // never something to run
        return `${rel}/${to}`;
      } catch (e) { if (e.code !== 'EEXIST') throw e; }
    }
    throw new Error('too many files of that name');
  }
  async function saveShot(id, png) {
    const { dir, rel } = await outFolder(id, 'shots');
    const old = (await fsp.readdir(dir)).filter((n) => /^\d{8}-\d{6}-\d{3}(-\d+)?\.png$/.test(n)).sort();
    for (const name of old.slice(0, Math.max(0, old.length - KEEP_SHOTS + 1))) await fsp.rm(P.join(dir, name), { force: true });
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').replace('.', '-').replace('Z', '');
    for (let n = 0; ; n++) {
      const name = `${stamp}${n ? `-${n}` : ''}.png`;
      try { await fsp.writeFile(P.join(dir, name), png, { flag: 'wx', mode: 0o600 }); return { path: P.join(dir, name), file: `${rel}/${name}` }; } catch (e) { if (e.code !== 'EEXIST' || n > 20) throw e; }
    }
  }

  // ---- starting and ending ------------------------------------------------------------------

  async function room(slot) {
    const running = [...slots.values()].filter((s) => s !== slot && (s.session || s.starting));
    if (running.length >= limits.browsers) {
      // One nobody has looked at or used for a while makes way.
      const spare = running.filter((s) => s.session && !s.acting && !s.live.viewers.size && Date.now() - s.usedAt > 120000).sort((a, b) => a.usedAt - b.usedAt)[0];
      if (!spare) throw fail(409, 'limit', `${limits.browsers} browsers are running, which is the limit: close one (ghostdev browser close --all in its workspace)`, { max: limits.browsers });
      await end(spare, 'room');
    }
    const free = Math.round(os.freemem() / 1048576);
    if (['linux', 'win32'].includes(process.platform) && free < limits.freeMb) throw fail(409, 'memory', `only ${free} MB of memory are free; a browser is not started below ${limits.freeMb} MB`, { free, min: limits.freeMb });
    app.machine.require({ kind: 'browser' }); // lib/guard
  }
  // On a machine that cannot go on, a browser nobody looks at can be opened again later.
  app.machine.provide({ async spare() {
    const slot = [...slots.values()].filter((s) => s.session && !s.acting && !s.live.viewers.size).sort((a, b) => a.usedAt - b.usedAt)[0];
    if (!slot) return null;
    await end(slot, 'room');
    return 'agent browser';
  } });

  function begin(slot) {
    if (slot.session) return Promise.resolve();
    if (slot.starting) return slot.starting;
    const work = async () => {
      const found = await installed();
      if (!found.binary) throw fail(501, 'unavailable', found.message, { reason: found.reason });
      await room(slot);
      let session = null;
      try {
        session = await createSession({
          binary: found.binary, dir: P.join(root, slot.id), env, noSandbox: env.GHOSTDEV_BROWSER_NO_SANDBOX === '1', limits, launch: options.launch,
          check: (host, port) => slot.policy.check(host, port),
          saveDownload: (file, name) => saveDownload(slot.id, file, name),
          userInControl: () => slot.control === 'user',
          changed: (what) => { if (what === 'tab') slot.live.sync(); tell(slot); },
          frame: (tab, params) => slot.live.frame(tab, params),
          ended: (reason) => {
            if (session && slot.session !== session) return;
            Object.assign(slot, { session: null, actions: null, ended: reason, control: 'agent', driver: null, before: null });
            slot.live.attach(null);
            tell(slot);
          }
        });
      } catch (e) {
        if (e.status) throw e;
        const sandbox = /sandbox|namespace/i.test(e.message);
        throw fail(502, 'start', `the browser did not start: ${String(e.message).slice(0, 400)}${sandbox ? ' (on Ubuntu, install Google Chrome from its .deb package; in a container without user namespaces, set GHOSTDEV_BROWSER_NO_SANDBOX=1; see docs/agent-browser.md)' : ''}`, { detail: String(e.message).slice(0, 200) });
      }
      if (closing || session.stopped()) { await session.stop('stopped'); throw fail(409, 'ended', 'the browser was closed'); }
      Object.assign(slot, { session, ended: null, usedAt: Date.now(), actions: createActions({ session, policy: slot.policy, navigationMs: limits.navigationMs,
        fail: (status, code, message, params) => fail(status, code, message, params) }) });
      slot.live.attach(session);
    };
    slot.starting = work().finally(() => { slot.starting = null; tell(slot); });
    tell(slot);
    return slot.starting;
  }

  async function end(slot, reason) {
    if (slot.starting) await slot.starting.catch(() => {});
    const { session } = slot;
    if (session) await session.stop(reason);
  }

  // ---- who drives ------------------------------------------------------------------------------

  async function values(slot) {
    const all = new Set();
    if (slot.session) for (const tab of [...slot.session.tabs.values()]) for (const v of await slot.actions.fieldValues(tab)) all.add(v);
    return all;
  }
  async function take(slot, viewer) {
    await slot.returning;
    const fresh = slot.control !== 'user';
    Object.assign(slot, { control: 'user', driver: viewer, driverGone: 0, handsAt: Date.now(), usedAt: Date.now() });
    tell(slot); // from here on the agent is refused
    if (fresh) slot.before = values(slot);
    await slot.before;
  }
  // What the fields hold now and did not before was typed by the user: the agent is not told.
  function handBack(slot) {
    if (slot.control !== 'user' || slot.returning) return slot.returning;
    const work = async () => {
      slot.driver = null; // nothing more is typed from here on
      const { session } = slot;
      if (!session) return;
      for (const tab of session.tabs.values()) if (tab.dialog) tab.dialog.answer(false);
      const before = (await slot.before) || new Set();
      for (const value of await values(slot)) if (!before.has(value)) session.hidden.add(value);
    };
    slot.returning = work().catch((e) => console.error(`[browser] ${e.message}`)).then(() => {
      Object.assign(slot, { returning: null, control: 'agent', before: null, usedAt: Date.now() });
      tell(slot);
    });
    return slot.returning;
  }

  // ---- for agents ------------------------------------------------------------------------------------

  const READING = { snapshot: 'read the page', console: 'read the console', network: 'read the failed requests' };
  const refuseUser = () => fail(409, 'userControl', 'the user is using the browser right now: wait with "ghostdev browser wait user", or go on with something else');

  // One at a time per workspace, in the order they came.
  function serial(slot, work) {
    if (slot.queued >= MAX_QUEUE) throw fail(429, 'busy', 'too many browser commands are waiting');
    slot.queued++;
    const run = slot.chain.then(work);
    slot.chain = run.catch(() => {}).then(() => { slot.queued--; });
    return run;
  }

  // Runs a verb for the agent: refused while the user drives, recorded as the last action.
  async function act(slot, work, { starts = false, queue = true, verb = '' } = {}) {
    const go = async () => {
      if (slot.control === 'user') throw refuseUser();
      if (!slot.session) {
        if (!starts) throw fail(409, 'notOpen', slot.ended === 'idle' ? 'the browser was closed after a time without use: ghostdev browser open <url>' : 'no page is open: ghostdev browser open <url>');
        await begin(slot);
      }
      slot.usedAt = Date.now();
      slot.acting++;
      tell(slot);
      try {
        const { session } = slot;
        const answer = await work(slot.actions, session);
        // Read before the user got here, answered after: it may show what they are typing.
        if (slot.control === 'user') throw refuseUser();
        // verb and target are for the panel, which says it in the user's language.
        const did = answer.did || READING[verb];
        if (did) slot.last = { did: String(did).slice(0, 200), verb, target: String(answer.target || '').slice(0, 120), at: Date.now() };
        const notes = session.takeNotes();
        return notes.length ? Object.assign(answer, { notes }) : answer;
      } catch (e) {
        if (e.status) throw e;
        if (!slot.session) throw fail(409, 'ended', 'the browser ended meanwhile: ghostdev browser open <url>');
        throw fail(e.timeout ? 504 : 502, e.timeout ? 'timeout' : 'failed', e.timeout ? 'the page did not answer in time; it may be busy or waiting for a dialog' : `the browser could not do that: ${String(e.message).slice(0, 300)}`);
      } finally { slot.acting--; slot.usedAt = Date.now(); tell(slot); }
    };
    return queue ? serial(slot, go) : go();
  }

  const text = (value, name, max = 20000) => {
    if (typeof value !== 'string' || value.length > max) throw fail(400, 'field', `${name} must be text of at most ${max} characters`, { field: name });
    return value;
  };
  const flag = (value) => value === true;
  const sizeOf = (value) => {
    if (SIZES[value]) return SIZES[value];
    const m = /^(\d{3,4})x(\d{3,4})$/.exec(String(value));
    if (!m || Number(m[1]) < 240 || Number(m[2]) < 240 || Number(m[1]) > 2560 || Number(m[2]) > 2560) throw fail(400, 'size', 'a size is phone, tablet, desktop, or WIDTHxHEIGHT between 240 and 2560');
    return { width: Number(m[1]), height: Number(m[2]), mobile: Number(m[1]) <= 480 };
  };
  const agentRoute = (verb, work, how) => app.agentRoute('POST', `/agent/browser/${verb}`, async (req, res, query, agent) => {
    learnFrom(req);
    const body = await app.readJson(req, 128 * 1024);
    const slot = slotOf(agent.workspaceId); // whatever the body says: the token decides
    return act(slot, (actions, session) => work(actions, body, slot, session), Object.assign({ verb }, how));
  });

  app.agentRoute('GET', '/agent/browser/status', async (req, res, query, agent) => {
    learnFrom(req);
    const found = await installed();
    const slot = slotOf(agent.workspaceId);
    const s = settings();
    const tab = slot.session && slot.session.active();
    return { available: !!found.binary, message: found.message || null, running: !!slot.session, control: slot.control, mode: s.mode, allow: s.mode === 'workspace' ? [] : s.allow, eval: s.eval,
      tab: tab && slot.control !== 'user' ? { id: tab.id, url: redactUrl(tab.url), title: tab.title } : null, limits: { tabs: limits.tabs, browsers: limits.browsers } };
  });
  agentRoute('open', async (actions, body, slot, session) => {
    if (body.size) await session.resize(sizeOf(body.size));
    const answer = await actions.open(text(body.url, 'url', 4096), { fresh: flag(body.fresh) });
    return Object.assign(answer, { did: `opened ${answer.url}`, target: answer.url });
  }, { starts: true });
  agentRoute('tabs', (actions, body, slot, session) => {
    const active = session.active();
    return { tabs: [...session.tabs.values()].map((t) => Object.assign(actions.where(t), { active: t === active, loading: t.loading })) };
  });
  agentRoute('tab', (actions, body, slot, session) => { const tab = actions.current(text(body.tab, 'tab', 10)); session.activate(tab.id); return Object.assign(actions.where(tab), { did: `switched to ${tab.id}` }); });
  agentRoute('snapshot', (actions, body) => actions.snapshot({ ref: body.ref === undefined ? undefined : text(body.ref, 'ref', 40), interactive: flag(body.interactive), all: flag(body.all), maxLines: Number.isInteger(body.max) && body.max > 0 ? Math.min(body.max, 5000) : undefined }));
  const accept = (body) => (typeof body.accept === 'string' ? body.accept.slice(0, 2000) : flag(body.accept));
  agentRoute('click', (actions, body) => actions.click(text(body.ref, 'ref', 40), { accept: accept(body), double: flag(body.double), right: flag(body.right) }));
  agentRoute('hover', (actions, body) => actions.hover(text(body.ref, 'ref', 40)));
  agentRoute('type', (actions, body) => actions.type(text(body.ref, 'ref', 40), text(body.text, 'text', 100000), { append: flag(body.append), submit: flag(body.submit), accept: accept(body) }));
  agentRoute('press', (actions, body) => actions.press(text(body.key, 'key', 40), { ref: body.ref === undefined ? undefined : text(body.ref, 'ref', 40), accept: accept(body) }));
  agentRoute('select', (actions, body) => {
    if (!Array.isArray(body.values) || !body.values.length || body.values.length > 100) throw fail(400, 'field', 'values must be a list of options', { field: 'values' });
    return actions.select(text(body.ref, 'ref', 40), body.values.map((v) => text(v, 'option', 1000)));
  });
  agentRoute('scroll', (actions, body) => actions.scroll(body.to === undefined ? 'down' : text(body.to, 'to', 40), { ref: body.ref === undefined ? undefined : text(body.ref, 'ref', 40), amount: finite(body.amount, 1, 20000) || undefined }));
  for (const [verb, go] of [['back', (a) => a.history(-1)], ['forward', (a) => a.history(1)], ['reload', (a) => a.reload()]]) {
    agentRoute(verb, async (actions) => Object.assign(await go(actions), { did: { back: 'went back', forward: 'went forward', reload: 'reloaded the page' }[verb] }));
  }
  agentRoute('resize', async (actions, body, slot, session) => { const size = sizeOf(body.size); await session.resize(size); return Object.assign(actions.where(actions.current()), { did: `resized to ${size.width}x${size.height}`, viewport: { width: size.width, height: size.height } }); });
  agentRoute('console', (actions, body) => actions.consoleLog({ all: flag(body.all) }));
  agentRoute('network', (actions, body) => actions.networkLog({ all: flag(body.all) }));
  agentRoute('eval', (actions, body) => {
    if (!settings().eval) throw fail(409, 'evalOff', 'running JavaScript is turned off: the user can allow it in the settings of ghostdev, under Agent browser');
    return actions.evaluate(text(body.expression, 'expression', 100000)).then((r) => Object.assign(r, { did: 'ran JavaScript in the page' }));
  });
  agentRoute('screenshot', async (actions, body, slot) => {
    const { png, result } = await actions.screenshot({ full: flag(body.full), ref: body.ref === undefined ? undefined : text(body.ref, 'ref', 40) });
    // Taken before the user got here, looked at after: not handed out.
    if (slot.control === 'user') throw refuseUser();
    return Object.assign(result, await saveShot(slot.id, png));
  });
  agentRoute('close', async (actions, body, slot, session) => {
    const all = flag(body.all) || (!body.tab && session.tabs.size <= 1);
    if (all) { await session.stop('closed'); return { did: 'closed the browser', closed: 'browser' }; }
    const tab = actions.current(body.tab === undefined ? undefined : text(body.tab, 'tab', 10));
    if (session.tabs.size <= 1) { await session.stop('closed'); return { did: 'closed the browser', closed: 'browser' }; }
    await session.closeTab(tab);
    return { did: `closed ${tab.id}`, closed: tab.id };
  });

  app.agentRoute('POST', '/agent/browser/wait', async (req, res, query, agent) => {
    learnFrom(req);
    const body = await app.readJson(req);
    const slot = slotOf(agent.workspaceId);
    const seconds = finite(body.seconds, 0, MAX_WAIT_S);
    const ms = (seconds === null ? WAIT_S : seconds) * 1000;
    if (body.for === 'user') {
      const deadline = Date.now() + ms;
      while (slot.control === 'user' || slot.returning) {
        if (Date.now() > deadline || res.destroyed) throw fail(409, 'waitTimeout', `the user is still using the browser after ${Math.round(ms / 1000)} seconds`, { seconds: Math.round(ms / 1000) });
        await new Promise((r) => setTimeout(r, 200));
      }
      const tab = slot.session && slot.session.active();
      return Object.assign({ did: 'the browser is yours' }, tab ? slot.actions.where(tab) : { running: false });
    }
    // Not in the queue: what is waited for may come from a command given meanwhile.
    return act(slot, (actions) => actions.wait(text(body.for, 'for', 20), body.value === undefined ? undefined : text(body.value, 'value', 2000), { ms, stop: () => slot.control === 'user' || res.destroyed }), { queue: false, verb: 'wait' });
  });

  // ---- for the panel ---------------------------------------------------------------------------------

  const guard = (handler) => async (req, res, query) => {
    if (req.headers['x-ghostdev-agent'] !== undefined) throw fail(403, 'agent', 'agents use the ghostdev browser commands');
    learnFrom(req);
    return handler(req, res, query);
  };
  // The slot, and proof that the request comes from a panel that is showing it now.
  async function panel(req, { leaving = false } = {}) {
    const body = await app.readJson(req, 256 * 1024);
    const ws = workspace(body.ws);
    if (ws.status === 'archived') throw fail(409, 'archived', 'the workspace is archived');
    const slot = slotOf(ws.id);
    const viewer = typeof body.viewer === 'string' ? slot.live.viewers.get(body.viewer) : null;
    // One that drives and closes hands back as it goes: its stream may be gone before that arrives.
    if (!viewer && leaving && body.take === false && slot.driver && slot.driver === body.viewer) return { body, slot, viewer: { id: slot.driver } };
    if (!viewer) throw fail(409, 'noViewer', 'open the browser panel first');
    return { body, slot, viewer };
  }
  const driving = (slot, viewer) => { if (slot.control !== 'user' || slot.driver !== viewer.id) throw fail(409, 'notDriving', 'take over first'); };

  app.route('GET', '/browser/status', guard((req, res, query) => publicState(slotOf(workspace(query.get('ws')).id))));

  app.route('GET', '/browser/stream', guard(async (req, res, query) => {
    const ws = workspace(query.get('ws'));
    if (ws.status === 'archived') throw fail(409, 'archived', 'the workspace is archived');
    const slot = slotOf(ws.id);
    if (slot.live.viewers.size >= MAX_VIEWERS) throw fail(503, 'viewers', 'too many panels are showing this browser');
    const state = await publicState(slot);
    if (res.destroyed) return undefined;
    if (req.method === 'HEAD') { res.writeHead(200).end(); return undefined; }
    slot.live.add(req, res, {
      width: Math.round(finite(Number(query.get('w')), 320, 1600) || 1280), state,
      gone: (viewer) => { if (slot.driver === viewer.id) slot.driverGone = Date.now(); slot.usedAt = Date.now(); }
    });
    return undefined;
  }));

  app.route('POST', '/browser/drawn', guard(async (req) => {
    const { body, slot, viewer } = await panel(req);
    if (Number.isInteger(body.seq)) slot.live.drawn(viewer, body.seq);
    return { ok: true };
  }));

  app.route('POST', '/browser/control', guard(async (req) => {
    const { body, slot, viewer } = await panel(req, { leaving: true });
    if (body.take === true) {
      if (!slot.session) throw fail(409, 'notOpen', 'no page is open');
      await take(slot, viewer.id);
    } else await handBack(slot);
    return { control: slot.control };
  }));

  app.route('POST', '/browser/input', guard(async (req) => {
    const { body, slot, viewer } = await panel(req);
    driving(slot, viewer);
    const events = readInput(body.events);
    if (!events) throw fail(400, 'input', 'that is not input');
    if (!slot.session) throw fail(409, 'notOpen', 'no page is open');
    await slot.before; // what was in the fields is known before anything is typed into them
    slot.handsAt = slot.usedAt = Date.now();
    slot.actions.input(events);
    return { ok: true };
  }));

  // The bar of the panel. Using it is taking over.
  const DO = {
    back: (a) => a.history(-1), forward: (a) => a.history(1), reload: (a) => a.reload(),
    open: async (a, body, session) => { if (body.size) await session.resize(sizeOf(body.size)); return a.open(text(body.url, 'url', 4096), { fresh: flag(body.fresh) }); },
    tab: (a, body, session) => { session.activate(a.current(text(body.tab, 'tab', 10)).id); return {}; },
    closeTab: async (a, body, session) => { const tab = a.current(text(body.tab, 'tab', 10)); if (session.tabs.size <= 1) await session.stop('closed'); else await session.closeTab(tab); return {}; },
    size: async (a, body, session) => { await session.resize(sizeOf(body.size)); return {}; },
    dialog: (a, body) => { const { dialog } = a.current(); if (dialog) dialog.answer(flag(body.accept), typeof body.text === 'string' ? body.text.slice(0, 2000) : undefined); return {}; }
  };
  app.route('POST', '/browser/do', guard(async (req) => {
    const { body, slot, viewer } = await panel(req);
    const work = Object.prototype.hasOwnProperty.call(DO, body.do) ? DO[body.do] : null;
    if (!work) throw fail(400, 'field', 'unknown action', { field: 'do' });
    if (!slot.session) {
      if (body.do !== 'open') throw fail(409, 'notOpen', 'no page is open');
      await begin(slot);
    }
    await take(slot, viewer.id);
    try { await work(slot.actions, body, slot.session); } catch (e) {
      if (e.status) throw e;
      if (body.do === 'closeTab') return { ok: true };
      throw fail(502, 'failed', `the browser could not do that: ${String(e.message).slice(0, 300)}`);
    }
    return { ok: true };
  }));

  // forget: also its cookies, storage and cache.
  app.route('POST', '/browser/stop', guard(async (req) => {
    const body = await app.readJson(req);
    const slot = slotOf(workspace(body.ws).id);
    await end(slot, 'closed');
    if (body.forget === true) await fsp.rm(P.join(root, slot.id), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    return { ok: true };
  }));

  const settingsView = async () => { const found = await installed(); return Object.assign(settings(), { defaults: DEFAULT_ALLOW, available: !!found.binary, reason: found.reason || null, browser: found.binary || null }); };
  app.route('GET', '/browser/settings', guard(settingsView));
  app.route('POST', '/browser/settings', guard(async (req) => {
    const body = await app.readJson(req);
    const next = Object.assign({}, app.store.get('settings'));
    if (body.mode !== undefined) { if (!MODES.includes(body.mode)) throw fail(400, 'field', `mode must be one of ${MODES.join(', ')}`, { field: 'mode' }); next.mode = body.mode; }
    if (body.eval !== undefined) { if (typeof body.eval !== 'boolean') throw fail(400, 'field', 'eval must be true or false', { field: 'eval' }); next.eval = body.eval; }
    if (body.allow === null) delete next.allow;
    else if (body.allow !== undefined) {
      if (!Array.isArray(body.allow) || body.allow.length > MAX_RULES) throw fail(400, 'field', `allow must be a list of at most ${MAX_RULES} hosts`, { field: 'allow' });
      const rules = body.allow.map((line) => { const rule = typeof line === 'string' ? parseRule(line) : null; if (!rule) throw fail(400, 'rule', `"${String(line).slice(0, 80)}" is not a host, a *.host, a host:port or a network such as 10.0.0.0/24`, { line: String(line).slice(0, 80) }); return rule.text; });
      next.allow = [...new Set(rules)];
    }
    app.store.set('settings', next);
    for (const slot of slots.values()) if (slot.session) slot.session.resetConnections();
    return settingsView();
  }));

  // ---- looking after them ---------------------------------------------------------------------------------

  // What the browser and its helpers really use, in MB; null where that cannot be told.
  async function memoryOf(pid) {
    if (process.platform !== 'linux') return null;
    let kb = 0;
    for (const one of await descendants([pid])) {
      const m = /^Pss:\s+(\d+) kB/m.exec(await fsp.readFile(`/proc/${one}/smaps_rollup`, 'utf8').catch(() => ''));
      if (m) kb += Number(m[1]);
    }
    return kb / 1024;
  }
  async function sweep() {
    for (const slot of [...slots.values()]) {
      const { session } = slot;
      if (!session) continue;
      const now = Date.now();
      if (slot.control === 'user' && ((slot.driverGone && !slot.live.viewers.has(slot.driver) && now - slot.driverGone > goneMs) || now - slot.handsAt > HANDS_OFF_MS)) await handBack(slot);
      if (!slot.live.viewers.size && !slot.acting && now - slot.usedAt > limits.idleMs) { await end(slot, 'idle'); continue; }
      const used = await memoryOf(session.pid);
      if (used !== null && used > limits.memoryMb && slot.session === session) {
        await end(slot, 'memory');
        slot.last = { did: `closed the browser: it used ${Math.round(used)} MB, more than the ${limits.memoryMb} allowed`, verb: 'memory', target: String(Math.round(used)), at: Date.now(), ok: false };
        tell(slot);
      }
    }
  }
  let sweeping = false;
  const timer = setInterval(() => {
    if (sweeping) return;
    sweeping = true;
    sweep().catch((e) => console.error(`[browser] ${e.message}`)).finally(() => { sweeping = false; });
  }, options.sweepMs || number('GHOSTDEV_BROWSER_SWEEP_MS', SWEEP_MS, 50));
  if (timer.unref) timer.unref();

  async function drop(id, { forget }) {
    const slot = slots.get(id);
    if (slot) {
      await end(slot, 'archived');
      slot.live.close();
      clearTimeout(slot.telling);
      slots.delete(id);
    }
    if (forget && WS_ID.test(id)) await fsp.rm(P.join(root, id), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
  const logged = (promise) => promise.catch((e) => console.error(`[browser] ${e.message}`));
  app.events.on('workspace', (ws) => { if (ws && ws.status === 'archived' && slots.has(ws.id)) logged(drop(ws.id, { forget: false })); });
  app.events.on('workspace-removed', ({ id } = {}) => { if (id) logged(drop(id, { forget: true })); });
  app.events.on('shutdown', ({ waitUntil } = {}) => {
    closing = true;
    clearInterval(timer);
    const all = Promise.all([...slots.values()].map(async (slot) => { slot.live.close(); clearTimeout(slot.telling); await end(slot, 'shutdown'); })).catch(() => {});
    if (waitUntil) waitUntil(all);
  });

  return { slots, sweep, installed };
};
exports.readInput = readInput;
