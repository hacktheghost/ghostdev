'use strict';
// Web Push: the browser's push service wakes the installed app (or a closed tab's service
// worker) when an agent needs the user. GET /push/key, POST /push/subscribe, /push/unsubscribe,
// /push/test. See docs/push.md for what leaves the machine.
const crypto = require('crypto');
const { isBlockedAddress } = require('../lib/fetchurl');
const { logLimited, sleep } = require('../lib/util');
const { b64u, subscriptionKeys, encrypt, generateVapidKeys, validVapidKeys, vapidAuthorization, PAD_TO } = require('./push/crypto');
const { checkEndpoint, deliver } = require('./push/send');
const { createBatcher } = require('./push/batch');

const MAX_SUBSCRIPTIONS = 20; // devices; the oldest goes when one more arrives
const BODY_CAP = 8192;
const LANGS = ['en', 'es', 'pt', 'fr'];
const TTL = { attention: 4 * 3600, error: 4 * 3600, info: 3600, test: 60 }; // seconds a service keeps an undelivered push
const DEFAULT_SUBJECT = 'mailto:push@ghostdev.invalid';
const SUBJECT_RE = /^(mailto:[^\s@]+@[^\s@]+|https:\/\/\S+)$/;

// options (tests): blocked, insecure, timeout, retryDelays, windowMs, gapMs, maxKeys.
exports.register = (app, options = {}) => {
  const env = app.cfg.env;
  const enabled = (env.GHOSTDEV_PUSH || 'true') !== 'false';
  const subject = SUBJECT_RE.test(env.GHOSTDEV_PUSH_SUBJECT || '') ? env.GHOSTDEV_PUSH_SUBJECT : DEFAULT_SUBJECT;
  const blocked = options.blocked || isBlockedAddress;
  const policy = { blocked, insecure: !!options.insecure };
  const fail = (status, message, code) => new app.HttpError(status, message, { code, params: {} });
  let closed = false;

  // The server's identity towards the push services. It lives in state.json (mode 0600, in a
  // 0700 directory) and is never sent anywhere; losing it means every device subscribes again.
  function vapid() {
    let keys = app.store.get('vapid');
    if (!validVapidKeys(keys)) {
      keys = Object.assign(generateVapidKeys(), { created: Date.now() });
      app.store.set('vapid', keys);
      app.store.set('subscriptions', []); // made for another key: no service would take them
    }
    return keys;
  }
  const subscriptions = () => app.store.get('subscriptions') || [];
  const idOf = (endpoint) => crypto.createHash('sha256').update(endpoint).digest('hex').slice(0, 16);
  const drop = (id) => app.store.update('subscriptions', (list) => (list || []).filter((s) => s.id !== id));

  // What travels: which notice, of what kind, about which workspace or session, and the
  // device's language. Never the notice's title or body, which can quote the screen.
  function payloadOf(item, sub) {
    return JSON.stringify({
      v: 1, id: item.id || null, kind: item.kind, level: item.level, name: item.name || null,
      session: item.session || null, workspaceId: item.workspaceId || null, count: item.count || 1, lang: sub.lang, ts: item.ts || Date.now()
    });
  }

  async function sendTo(sub, item, { retryDelays = options.retryDelays } = {}) {
    let url, keys;
    try {
      url = checkEndpoint(sub.endpoint, policy);
      keys = subscriptionKeys(sub.keys);
    } catch (e) { return { id: sub.id, ok: false, status: 0, gone: false, error: e.code || e.message }; }
    const identity = vapid();
    const headers = {
      'Content-Type': 'application/octet-stream', 'Content-Encoding': 'aes128gcm',
      TTL: String(TTL[item.kind === 'test' ? 'test' : item.level] || TTL.info),
      Urgency: item.level === 'info' ? 'normal' : 'high'
    };
    // The service replaces an undelivered push of the same topic; the topic says nothing by itself.
    if (item.key) headers.Topic = b64u(crypto.createHmac('sha256', identity.privateKey).update(String(item.key)).digest()).slice(0, 32);
    const attempt = () => ({
      headers: Object.assign({ Authorization: vapidAuthorization(identity, { endpoint: sub.endpoint, subject }) }, headers),
      body: encrypt(payloadOf(item, sub), keys, { pad: PAD_TO })
    });
    const result = await deliver(url, attempt, { blocked, timeout: options.timeout, retryDelays, sleep, stopped: () => closed });
    if (result.gone) drop(sub.id);
    else if (!result.ok) logLimited('push', `${url.host} refused a push (${result.error})`);
    return Object.assign({ id: sub.id }, result);
  }

  const wants = (sub, item) => item.level !== 'info' || !!sub.info;
  const broadcast = (item) => Promise.all(subscriptions().filter((sub) => wants(sub, item)).map((sub) => sendTo(sub, item)));

  const batcher = createBatcher({
    send: (item) => { broadcast(item.summary ? Object.assign({ kind: 'summary' }, item) : item).catch((e) => logLimited('push', e)); },
    windowMs: options.windowMs, gapMs: options.gapMs, maxKeys: options.maxKeys
  });

  if (enabled) {
    app.events.on('notice', (notice) => {
      if (closed || !notice || !TTL[notice.level]) return;
      const list = subscriptions();
      if (!list.length || (notice.level === 'info' && !list.some((sub) => sub.info))) return;
      const ws = notice.workspaceId ? app.workspaces.get(notice.workspaceId) : null;
      batcher.add(notice.session || notice.workspaceId || 'general', {
        id: notice.id, ts: notice.ts, level: notice.level, kind: typeof notice.code === 'string' ? notice.code : 'notice',
        name: ws ? ws.name : notice.session || null, session: notice.session || null, workspaceId: notice.workspaceId || null
      });
    });
  }
  app.events.on('shutdown', () => { closed = true; batcher.close(); });

  const on = () => { if (!enabled) throw fail(403, 'push notifications are turned off on this server', 'push.disabled'); };

  app.route('GET', '/push/key', () => (enabled
    ? { enabled: true, publicKey: vapid().publicKey, subscriptions: subscriptions().length }
    : { enabled: false, publicKey: null, subscriptions: 0 }));

  // Idempotent: a device that subscribes again updates its entry.
  app.route('POST', '/push/subscribe', async (req) => {
    on();
    const body = await app.readJson(req, BODY_CAP);
    const given = body.subscription || {};
    let keys;
    try {
      checkEndpoint(given.endpoint, policy);
      keys = subscriptionKeys(given.keys);
    } catch (e) { throw fail(400, e.message, e.code || 'push.badSubscription'); }
    vapid();
    const id = idOf(given.endpoint);
    const sub = {
      id, endpoint: given.endpoint, keys: { p256dh: b64u(keys.p256dh), auth: b64u(keys.auth) },
      info: body.info === true, lang: LANGS.includes(body.lang) ? body.lang : 'en', created: Date.now()
    };
    app.store.update('subscriptions', (list) => {
      const old = (list || []).find((s) => s.id === id);
      if (old) sub.created = old.created;
      return [...(list || []).filter((s) => s.id !== id), sub].slice(-MAX_SUBSCRIPTIONS);
    });
    return { ok: true, id, info: sub.info, lang: sub.lang };
  });

  app.route('POST', '/push/unsubscribe', async (req) => {
    const { endpoint } = await app.readJson(req, BODY_CAP);
    if (typeof endpoint !== 'string' || !endpoint) throw fail(400, 'endpoint is required', 'push.badEndpoint');
    const id = idOf(endpoint);
    const removed = subscriptions().some((s) => s.id === id);
    if (removed) drop(id);
    return { ok: true, removed };
  });

  // A push to one device (`endpoint`) or to all of them, answered once the services replied.
  app.route('POST', '/push/test', async (req) => {
    on();
    const { endpoint } = await app.readJson(req, BODY_CAP);
    const list = subscriptions().filter((s) => endpoint === undefined || s.id === idOf(String(endpoint)));
    if (!list.length) throw fail(404, 'this device is not subscribed', 'push.notSubscribed');
    const item = { id: null, kind: 'test', level: 'attention', name: null, key: null };
    const results = await Promise.all(list.map((sub) => sendTo(sub, item, { retryDelays: [] })));
    return {
      ok: results.some((r) => r.ok), sent: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length,
      removed: results.filter((r) => r.gone).length, results: results.map(({ id, ok, status, error }) => ({ id, ok, status, error }))
    };
  });

  return { batcher, sendTo, subscriptions };
};
