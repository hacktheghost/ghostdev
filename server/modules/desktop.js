'use strict';
/*
 * Updates of the desktop application (docs/desktop-updates.md). Every few hours this reads the
 * manifest of an update server; when that names something newer, it fetches the package for this
 * copy, checks it and says that it is ready. Installing is the application's: it reads
 * <state>/updates/ready.json, checks the signature again against the keys compiled into it and
 * runs the installer (desktop/shell/src-tauri/src/update.rs). What became of that it leaves in
 * <state>/updates/attempt.json. Nothing about the user or the machine is sent.
 *
 * GET /desktop/update, POST /desktop/update, /desktop/update/check, /desktop/update/download.
 * Only a server the application started has it (GHOSTDEV_DESKTOP_VERSION); anywhere else the
 * state is { desktop: false }.
 */
const fs = require('fs');
const P = require('path');
const { CHANNELS, TARGETS, parseVersion, compareVersions, channelOf, sourceUrl, manifestUrl, readManifest, fetchText } = require('./desktop/manifest');
const { download } = require('./desktop/download');
const { metered: askMetered } = require('./desktop/metered');
const { loadPublisher } = require('../lib/publisher');
const { PROTOCOL } = require('../lib/host-driver');

const fsp = fs.promises;
const HOUR = 3600 * 1000;
const EVERY = 6 * HOUR;
const RETRY = HOUR; // after a failed check: the machine may have been offline
const FIRST = 20 * 1000; // the start has better things to do
const TELL_EVERY = 250; // progress, at most this often
const EXTENSIONS = { 'windows-x86_64-nsis': 'exe', 'linux-x86_64-appimage': 'AppImage' }; // what replaces itself

// options (tests): first, every, retry (ms), random, now, metered.
exports.register = (app, options = {}) => {
  const { env } = app.cfg;
  const { first = FIRST, every = EVERY, retry = RETRY, now = Date.now, random = Math.random, metered = () => askMetered(app.exec) } = options;
  const current = parseVersion(env.GHOSTDEV_DESKTOP_VERSION) ? env.GHOSTDEV_DESKTOP_VERSION : null;
  if (!current) {
    const refuseAll = async (req) => { req.resume(); throw new app.HttpError(409, 'only the desktop application has updates', { code: 'desktopUpdate.notDesktop', params: {} }); };
    app.route('GET', '/desktop/update', async () => ({ desktop: false }));
    for (const path of ['', '/check', '/download']) app.route('POST', `/desktop/update${path}`, refuseAll);
    return { state: () => ({ desktop: false }) };
  }

  const { updates: publisher } = loadPublisher(env.GHOSTDEV_PUBLISHER_FILE || undefined);
  const target = TARGETS[env.GHOSTDEV_DESKTOP_PACKAGE] || null;
  const address = String(env.GHOSTDEV_UPDATE_URL || '').trim();
  const source = address === 'off' ? null : sourceUrl(address || publisher.url, { lan: env.GHOSTDEV_UPDATE_ALLOW_HTTP === '1' });
  // Why there is nothing to ask; the switch in the settings cannot change it.
  const fixed = source ? null : address === 'off' ? 'off' : address ? 'badAddress' : 'notConfigured';
  if (fixed === 'badAddress') console.error('[desktop] GHOSTDEV_UPDATE_URL is not an address updates may come from: https, or http from this computer (docs/desktop-updates.md)');

  const folder = P.join(app.cfg.stateDir, 'updates');
  const READY = P.join(folder, 'ready.json'), ATTEMPT = P.join(folder, 'attempt.json');
  const abort = new AbortController();
  let timer = null, running = null, failure = null;
  let fetching = null; // { version, got, total, stop }
  let broken = null;   // { version, code, detail }: the last download or installation that failed
  let ready = null;    // the version whose package is there, checked
  let told = 0;
  let rev = 0;         // which of two states is the newer one: an answer and an event may cross

  // { off, skipped, checkedAt, latest, asked, channel, download, onQuit, bucket, seen, news }
  const saved = () => app.store.get('update') || {};
  const save = (patch) => app.store.set('update', Object.assign({}, saved(), patch));
  const enabled = () => !fixed && !saved().off;
  const channel = () => (CHANNELS.includes(saved().channel) ? saved().channel : channelOf(current));
  const automatic = () => ({ download: saved().download !== false, onQuit: saved().onQuit === true });

  // A slow release reaches an installation when its own number is below the share. The number is
  // made here, once, and told to nobody.
  function bucket() {
    if (!Number.isInteger(saved().bucket)) save({ bucket: Math.floor(random() * 100) });
    return saved().bucket;
  }

  // The newer version that is offered, or null.
  function offer() {
    const { latest, asked } = saved();
    if (!enabled() || !latest || !latest.packages || compareVersions(latest.version, current) <= 0) return null;
    return latest.rollout >= 100 || bucket() < latest.rollout || asked === latest.version ? latest : null;
  }
  // Why this copy cannot put that version in its own place; null when it can.
  function byHand(latest) {
    if (!target) return 'notPackaged';
    const pack = latest.packages[target];
    if (!pack) return 'noPackage';
    if (!EXTENSIONS[target]) return 'package';
    if (latest.minimumVersion && compareVersions(current, latest.minimumVersion) < 0) return 'tooOld';
    if (!publisher.keys.length) return 'noKey';
    return pack.signature ? null : 'unsigned';
  }

  function state() {
    const { checkedAt = null, skipped = null, news = null } = saved();
    const latest = offer();
    const hand = latest && byHand(latest);
    const pack = latest && target ? latest.packages[target] : null;
    const failed = latest && broken && broken.version === latest.version ? broken : null;
    rev = Math.max(rev + 1, now());
    return {
      desktop: true, rev, current, package: env.GHOSTDEV_DESKTOP_PACKAGE || null, enabled: enabled(), fixed, source: source ? source.origin : null,
      channel: channel(), channels: CHANNELS, auto: automatic(), checking: !!running, checkedAt, error: failure,
      update: latest && {
        version: latest.version, notes: latest.notes, date: latest.date, page: latest.page, skipped: skipped === latest.version,
        byHand: hand, size: pack ? pack.size : null,
        // After a signature that is wrong the same server is no place to send anybody to.
        download: pack && !(failed && ['desktopUpdate.signature', 'desktopUpdate.checksum'].includes(failed.code)) ? pack.url : null,
        status: fetching ? 'downloading' : failed ? 'failed' : ready === latest.version ? 'ready' : 'available',
        ready: ready === latest.version, progress: fetching && { got: fetching.got, total: fetching.total },
        failure: failed && { code: failed.code, detail: failed.detail },
        // The session host of this version goes on when the next one speaks the same protocol.
        sessions: latest.hostProtocol === null || latest.hostProtocol === PROTOCOL ? 'keep' : 'end'
      },
      news
    };
  }
  const tell = () => { told = now(); app.events.emit('desktop-update', state()); };

  // ---- what is on disk --------------------------------------------------------------------

  const readFile = async (file) => { try { return JSON.parse(await fsp.readFile(file, 'utf8')); } catch (e) { return null; } };
  async function writeReady(latest, file) {
    const { url, signature } = latest.packages[target];
    const text = JSON.stringify({ version: latest.version, file, onQuit: automatic().onQuit, manifest: { version: latest.version, platforms: { [target]: { url, signature } } } });
    await fsp.writeFile(`${READY}.new`, text, { mode: 0o600 });
    await fsp.rename(`${READY}.new`, READY);
  }
  // Everything but `keep` goes: packages of other versions, parts, what was ready.
  async function clear(keep = []) {
    for (const name of await fsp.readdir(folder).catch(() => [])) if (!keep.includes(name)) await fsp.rm(P.join(folder, name), { force: true, recursive: true }).catch(() => {});
  }
  const packageName = (version) => `ghostdev-${version}.${EXTENSIONS[target]}`;

  // Changes of the folder one after the other.
  let queue = Promise.resolve();
  const serially = (fn) => { const next = queue.then(fn, fn); queue = next.catch((e) => console.error(`[desktop] ${e.message}`)); return next; };

  // What the application left: how an installation ended.
  async function settle() {
    const attempt = await readFile(ATTEMPT);
    if (!attempt || !parseVersion(attempt.version)) return;
    // Under way: this server is about to be stopped for it.
    if (!attempt.error && attempt.server === process.pid) return;
    await fsp.rm(ATTEMPT, { force: true });
    if (compareVersions(attempt.version, current) > 0) broken = { version: attempt.version, code: /^desktopUpdate\.\w+$/.test(attempt.error) ? attempt.error : 'desktopUpdate.notInstalled', detail: String(attempt.detail || '').slice(0, 500) };
  }

  async function begin() {
    await settle();
    const { seen, latest } = saved();
    // Started for the first time as a newer version, however it got here.
    if (parseVersion(seen) && compareVersions(current, seen) > 0) save({ news: { from: seen, version: current, notes: latest && latest.version === current ? latest.notes : {} } });
    if (seen !== current) save({ seen: current });
    const there = await readFile(READY);
    const found = offer();
    if (there && found && there.version === found.version && !byHand(found) && there.file === packageName(found.version) && fs.existsSync(P.join(folder, there.file))) {
      ready = found.version;
      await writeReady(found, there.file);
      await clear([there.file, 'ready.json']);
    } else await clear(found && !byHand(found) ? [`${packageName(found.version)}.part`] : []);
  }

  // ---- looking, and fetching --------------------------------------------------------------

  function plan(ms) {
    clearTimeout(timer);
    if (!enabled() || abort.signal.aborted) return;
    timer = setTimeout(async () => {
      // Not on a connection somebody pays by volume; a hand on the button still can.
      if (await metered()) return plan(retry);
      return check();
    }, ms);
    timer.unref();
  }
  // Not all installations at the same moment, nor always at the same minute.
  const spread = (ms) => ms * (0.75 + random() * 0.5);

  function check({ asked = false } = {}) {
    if (running) return running;
    clearTimeout(timer);
    const from = channel();
    running = (async () => {
      let again = false;
      try {
        const url = manifestUrl(source, from);
        const latest = readManifest(await fetchText(url, { signal: abort.signal }), url);
        failure = null;
        // Turned off, or another channel, while the answer was on its way.
        if (channel() !== from) again = true;
        else if (enabled()) {
          save({ latest, checkedAt: now(), ...(asked ? { asked: latest.version } : {}) });
          if (ready && ready !== latest.version) { ready = null; await serially(() => clear()); }
        }
      } catch (e) {
        failure = { code: e.code || 'desktopUpdate.unreachable', params: { detail: e.message } };
      }
      running = null;
      if (abort.signal.aborted) return undefined;
      if (again) return check({ asked });
      plan(spread(failure ? retry : every));
      tell();
      const found = offer();
      if (found && automatic().download && saved().skipped !== found.version && !byHand(found) && !(broken && broken.version === found.version)) fetchPackage();
      return undefined;
    })();
    return running;
  }

  // Not awaited by anybody who answers a request: the state says how far it is.
  function fetchPackage() {
    const latest = offer();
    if (fetching || !latest || byHand(latest) || ready === latest.version) return;
    const stop = new AbortController();
    const mine = fetching = { version: latest.version, got: 0, total: latest.packages[target].size, stop };
    broken = null;
    serially(async () => {
      try {
        if (stop.signal.aborted) return;
        const name = packageName(latest.version);
        await fsp.mkdir(folder, { recursive: true, mode: 0o700 });
        await clear([`${name}.part`]);
        await download(latest.packages[target], P.join(folder, name), {
          version: latest.version, keys: publisher.keys, signal: AbortSignal.any([stop.signal, abort.signal]),
          onProgress(got, total) { Object.assign(mine, { got, total }); if (now() - told >= TELL_EVERY) tell(); }
        });
        if (stop.signal.aborted) { await clear(); return; }
        await writeReady(latest, name);
        ready = latest.version;
      } catch (e) {
        if (!stop.signal.aborted && !abort.signal.aborted) broken = { version: latest.version, code: e.code && String(e.code).startsWith('desktopUpdate.') ? e.code : 'desktopUpdate.write', detail: e.message };
      } finally {
        fetching = null;
        if (!abort.signal.aborted) tell();
      }
    }).catch(() => {});
    tell();
  }
  function drop() {
    if (fetching) fetching.stop.abort();
    ready = null; broken = null;
    return serially(() => clear());
  }

  const started = serially(begin).catch(() => {});
  started.then(() => { if (enabled() && !abort.signal.aborted && !running) plan(first * (1 + random())); });
  app.events.on('shutdown', () => { clearTimeout(timer); abort.abort(); });

  // ---- routes -----------------------------------------------------------------------------

  const refuse = (status, message, code) => new app.HttpError(status, message, { code, params: {} });
  const flag = (value, name) => { if (value !== undefined && typeof value !== 'boolean') throw refuse(400, `${name} must be true or false`, 'desktopUpdate.badValue'); return value; };

  app.route('GET', '/desktop/update', async () => { await started; await settle(); return state(); });

  // { enabled?, channel?, download?, onQuit?, skip?: version | null, news?: false }
  app.route('POST', '/desktop/update', async (req) => {
    const body = await app.readJson(req, 4096);
    await started;
    for (const name of ['enabled', 'download', 'onQuit']) flag(body[name], name);
    if (body.enabled && fixed) throw refuse(409, 'there is no update server to ask', 'desktopUpdate.fixed');
    if (body.channel !== undefined && !CHANNELS.includes(body.channel)) throw refuse(400, 'channel must be stable or preview', 'desktopUpdate.badValue');
    if (body.skip !== undefined && body.skip !== null && !parseVersion(body.skip)) throw refuse(400, 'skip must be a version', 'desktopUpdate.badValue');
    if (body.news === false) save({ news: null });
    if (body.download !== undefined) save({ download: body.download });
    if (body.onQuit !== undefined) {
      save({ onQuit: body.onQuit });
      if (ready && offer()) await serially(() => writeReady(offer(), packageName(ready)));
    }
    if (body.skip !== undefined) {
      save({ skipped: body.skip });
      if (body.skip) await drop();
    }
    if (body.channel !== undefined && body.channel !== channel()) {
      save({ channel: body.channel, latest: null, asked: null });
      await drop();
      failure = null;
      if (enabled()) plan(0);
    }
    if (body.enabled !== undefined) {
      failure = null;
      save({ off: !body.enabled });
      if (body.enabled) plan(0); else { clearTimeout(timer); await drop(); }
    }
    if (offer() && saved().skipped !== offer().version && (body.download || body.skip === null)) fetchPackage();
    tell();
    return state();
  });

  const needsOn = () => { if (!enabled()) throw refuse(409, fixed === 'notConfigured' ? 'there is no update server yet' : 'updates are turned off', fixed === 'notConfigured' ? 'desktopUpdate.notConfigured' : 'desktopUpdate.off'); };
  app.route('POST', '/desktop/update/check', async (req) => {
    req.resume();
    await started;
    needsOn();
    await check({ asked: true });
    return state();
  });
  // Fetch what is offered now, or once more after it failed.
  app.route('POST', '/desktop/update/download', async (req) => {
    req.resume();
    await started;
    needsOn();
    const latest = offer();
    if (!latest || byHand(latest)) throw refuse(409, 'there is nothing to fetch', 'desktopUpdate.nothing');
    if (ready === latest.version) broken = null; // the package is good; it is the installing that failed
    fetchPackage();
    return state();
  });

  return { state, check };
};
