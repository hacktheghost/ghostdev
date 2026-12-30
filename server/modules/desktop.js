'use strict';
/*
 * The desktop application's update notice: once a day it reads a small public file that names
 * the newest version, and says so in the interface. It downloads and installs nothing, and it
 * sends nothing about the user or the machine. GET /desktop/update, POST /desktop/update,
 * POST /desktop/update/check. Only a server the application started has it
 * (GHOSTDEV_DESKTOP_VERSION); anywhere else the state is { desktop: false }.
 */
const { DEFAULT_URL, parseVersion, compareVersions, sourceUrl, readManifest, fetchText } = require('./desktop/manifest');

const EVERY = 24 * 3600 * 1000;
const RETRY = 3600 * 1000; // after a failed check: the machine may have been offline
const FIRST = 20 * 1000; // the start has better things to do

// options (tests): first, every, retry (ms), now.
exports.register = (app, options = {}) => {
  const { env } = app.cfg;
  const { first = FIRST, every = EVERY, retry = RETRY, now = Date.now } = options;
  const current = parseVersion(env.GHOSTDEV_DESKTOP_VERSION) ? env.GHOSTDEV_DESKTOP_VERSION : null;
  const configured = String(env.GHOSTDEV_UPDATE_URL || '').trim();
  const source = configured === 'off' ? null : sourceUrl(configured || DEFAULT_URL);
  // Turned off where the application is started; the switch in the settings cannot turn it on.
  const fixed = !source;
  if (current && fixed && configured !== 'off') console.error('[desktop] GHOSTDEV_UPDATE_URL is not an https address: no update checks');

  const abort = new AbortController();
  let timer = null, running = null, failure = null;

  const saved = () => app.store.get('update') || {}; // { off, hidden, checkedAt, latest }
  const save = (patch) => app.store.set('update', Object.assign({}, saved(), patch));
  const enabled = () => !!current && !fixed && !saved().off;

  function state() {
    if (!current) return { desktop: false };
    const { latest, checkedAt = null, hidden = null } = saved();
    const newer = enabled() && latest && compareVersions(latest.version, current) > 0 ? latest : null;
    return {
      desktop: true, current, enabled: enabled(), fixed, checking: !!running, checkedAt, error: failure,
      update: newer && {
        version: newer.version, notes: newer.notes, page: newer.page,
        download: newer.downloads[env.GHOSTDEV_DESKTOP_PACKAGE] || null, hidden: hidden === newer.version
      }
    };
  }
  const tell = () => app.events.emit('desktop-update', state());

  function plan(ms) {
    clearTimeout(timer);
    if (!enabled() || abort.signal.aborted) return;
    timer = setTimeout(check, ms);
    timer.unref();
  }

  function check() {
    if (running) return running;
    clearTimeout(timer);
    running = (async () => {
      try {
        const latest = readManifest(await fetchText(source, { signal: abort.signal }));
        failure = null;
        // Turned off while the answer was on its way.
        if (enabled()) save({ latest, checkedAt: now() });
      } catch (e) {
        failure = { code: e.code || 'desktopUpdate.unreachable', params: { detail: e.message } };
      }
      running = null;
      if (abort.signal.aborted) return;
      plan(failure ? retry : every);
      tell();
    })();
    return running;
  }

  if (enabled()) plan(Math.max(first, Math.min(every, (saved().checkedAt || 0) + every - now())));
  app.events.on('shutdown', () => { clearTimeout(timer); abort.abort(); });

  const refuse = (status, message, code) => new app.HttpError(status, message, { code, params: {} });
  const needsApp = () => { if (!current) throw refuse(409, 'only the desktop application has updates', 'desktopUpdate.notDesktop'); };

  app.route('GET', '/desktop/update', async () => state());

  // { enabled?: boolean, hide?: version }: the switch, and the notice of one version put away.
  app.route('POST', '/desktop/update', async (req) => {
    const body = await app.readJson(req, 4096);
    needsApp();
    if (body.enabled !== undefined) {
      if (typeof body.enabled !== 'boolean') throw refuse(400, 'enabled must be true or false', 'desktopUpdate.badValue');
      if (body.enabled && fixed) throw refuse(409, 'update checks are turned off by GHOSTDEV_UPDATE_URL', 'desktopUpdate.fixed');
      failure = null;
      save({ off: !body.enabled });
      if (body.enabled) plan(0); else clearTimeout(timer);
    }
    if (body.hide !== undefined) {
      if (!parseVersion(body.hide)) throw refuse(400, 'hide must be a version', 'desktopUpdate.badValue');
      save({ hidden: body.hide });
    }
    tell();
    return state();
  });

  app.route('POST', '/desktop/update/check', async (req) => {
    req.resume();
    needsApp();
    if (!enabled()) throw refuse(409, 'update checks are turned off', 'desktopUpdate.off');
    await check();
    return state();
  });

  return { state, check };
};
