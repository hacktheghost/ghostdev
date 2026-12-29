'use strict';
// Web Push over HTTP: a real server whose push module is allowed to post to a stand-in push
// service on 127.0.0.1, and the stock server, which is not.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const { createHarness, waitFor } = require('./helpers/server-harness');
const { createDevice, readVapid, createPushService } = require('./helpers/push-client');

const box = createHarness('gdpush-');
const dir = P.join(box.tmp, 'modules');
fs.mkdirSync(dir);
// The module as shipped, with the test's delivery policy and timings, plus a way to raise notices.
fs.writeFileSync(P.join(dir, 'push.js'), `
const push = require(${JSON.stringify(P.join(__dirname, '..', 'modules', 'push.js'))});
exports.register = (app) => {
  app.route('POST', '/probe/notify', async (req) => {
    const body = await app.readJson(req);
    return Array.isArray(body.batch) ? body.batch.map((n) => app.notify(n)) : app.notify(body);
  });
  return push.register(app, { blocked: () => false, insecure: true, timeout: 400, retryDelays: [20, 20], windowMs: 40, gapMs: 400, maxKeys: 3 });
};
`);

let app, service;
test.before(async () => {
  service = await createPushService();
  app = await box.boot({}, { modulesDir: dir });
});
test.after(async () => {
  await service.close();
  await box.cleanup();
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const state = () => JSON.parse(fs.readFileSync(P.join(box.tmp, 'state', 'state.json'), 'utf8')).data;
const stored = () => waitFor(() => { try { return state()['mod:push:vapid'] && state(); } catch (e) { return null; } }, { what: 'state.json' });
let devices = 0;
const device = () => createDevice(`${service.origin}/send/dev${++devices}`);
const pathOf = (dev) => new URL(dev.endpoint).pathname;
const arrived = (dev, n = 1) => waitFor(() => service.to(pathOf(dev)).length >= n && service.to(pathOf(dev)), { what: `push ${n} to ${dev.endpoint}`, timeout: 5000 });
const subscribe = async (dev, extra = {}) => {
  const r = await app.post('/push/subscribe', Object.assign({ subscription: dev.subscription }, extra));
  assert.equal(r.status, 200, r.text);
  return r.json;
};
const unsubscribe = (dev) => app.post('/push/unsubscribe', { endpoint: dev.endpoint });
const notify = (notice) => app.post('/probe/notify', notice);

test('the public key is a P-256 point, stays the same, and its private half is in a 0600 state file', async () => {
  const key = await app.get('/push/key');
  assert.equal(key.enabled, true);
  assert.equal(Buffer.from(key.publicKey, 'base64url').length, 65);
  assert.deepEqual(await app.get('/push/key'), key);
  const data = await stored();
  assert.equal(data['mod:push:vapid'].publicKey, key.publicKey);
  assert.equal(Buffer.from(data['mod:push:vapid'].privateKey, 'base64url').length, 32);
  assert.equal(fs.statSync(P.join(box.tmp, 'state', 'state.json')).mode & 0o777, 0o600);
  assert.equal(fs.statSync(P.join(box.tmp, 'state')).mode & 0o777, 0o700);
  assert.ok(!JSON.stringify(key).includes(data['mod:push:vapid'].privateKey));
});

test('a test push reaches the subscribed device, encrypted and signed', async () => {
  const dev = device();
  const sub = await subscribe(dev, { lang: 'es' });
  assert.deepEqual(sub, { ok: true, id: sub.id, info: false, lang: 'es' });
  assert.ok(!JSON.stringify(sub).includes(dev.subscription.keys.auth));
  // Subscribing again is the same device.
  assert.equal((await subscribe(dev, { lang: 'es' })).id, sub.id);
  const before = (await app.get('/push/key')).subscriptions;

  const r = await app.post('/push/test', { endpoint: dev.endpoint });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.json, { ok: true, sent: 1, failed: 0, removed: 0, results: [{ id: sub.id, ok: true, status: 201, error: null }] });
  assert.equal((await app.get('/push/key')).subscriptions, before);

  const [got] = service.to(pathOf(dev));
  assert.equal(got.method, 'POST');
  assert.equal(got.headers['content-encoding'], 'aes128gcm');
  assert.equal(got.headers['content-type'], 'application/octet-stream');
  assert.equal(got.headers.ttl, '60');
  assert.equal(got.headers.urgency, 'high');
  assert.equal(Number(got.headers['content-length']), got.body.length);

  const vapid = readVapid(got.headers.authorization);
  assert.equal(vapid.verified, true);
  assert.equal(vapid.publicKey, (await app.get('/push/key')).publicKey);
  assert.equal(vapid.claims.aud, service.origin);
  assert.ok(vapid.claims.exp > Date.now() / 1000 && vapid.claims.exp <= Date.now() / 1000 + 24 * 3600);
  assert.match(vapid.claims.sub, /^mailto:/);

  const read = dev.read(got.body);
  const payload = JSON.parse(read.text);
  assert.deepEqual(Object.keys(payload).sort(), ['count', 'id', 'kind', 'lang', 'level', 'name', 'session', 'ts', 'v', 'workspaceId']);
  assert.deepEqual(Object.assign({}, payload, { ts: 0 }),
    { v: 1, id: null, kind: 'test', level: 'attention', name: null, session: null, workspaceId: null, count: 1, lang: 'es', ts: 0 });
  // The plaintext is nowhere in what the service saw.
  assert.ok(!got.body.includes('test') && !got.body.toString('latin1').includes('attention'));
  await unsubscribe(dev);
});

test('a notice becomes one push that names its kind and not its text', async () => {
  const dev = device();
  await subscribe(dev);
  const r = await notify({ level: 'attention', title: 'TOP-SECRET-TITLE', body: 'screen says: password hunter2', code: 'task.blocked', params: { detail: 'hunter2' } });
  const notice = r.json;
  const [got] = await arrived(dev);
  const payload = JSON.parse(dev.read(got.body).text);
  assert.deepEqual(payload, { v: 1, id: notice.id, kind: 'task.blocked', level: 'attention', name: null, session: null, workspaceId: null, count: 1, lang: 'en', ts: notice.ts });
  assert.equal(got.headers.ttl, String(4 * 3600));
  assert.match(got.headers.topic, /^[\w-]{32}$/);
  await sleep(150);
  assert.equal(service.to(pathOf(dev)).length, 1);
  await unsubscribe(dev);
});

test('a burst is one push with a count, and the next one waits for the gap', async (t) => {
  const dev = device();
  await subscribe(dev);
  t.after(() => unsubscribe(dev));
  await sleep(450); // the gap of the notice before
  // Deliver the burst in one request so all four notices enter the same 40 ms window even under CPU load.
  await notify({ batch: [0, 1, 2, 3].map((i) => ({ level: i === 1 ? 'attention' : 'error', title: `n${i}` })) });
  const [first] = await arrived(dev);
  const one = JSON.parse(dev.read(first.body).text);
  assert.equal(one.count, 4);
  assert.equal(one.level, 'attention');
  assert.equal(one.kind, 'notice');
  const at = Date.now();
  await notify({ level: 'error', title: 'later' });
  await sleep(120);
  assert.equal(service.to(pathOf(dev)).length, 1, 'held while the gap lasts');
  const [, second] = await arrived(dev, 2);
  assert.ok(Date.now() - at >= 200);
  assert.equal(JSON.parse(dev.read(second.body).text).level, 'error');
  assert.equal(second.headers.topic, first.headers.topic);
});

test('finished work is pushed only to devices that asked for it', async () => {
  const quiet = device();
  const chatty = device();
  await subscribe(quiet);
  assert.equal((await subscribe(chatty, { info: true, lang: 'fr' })).info, true);
  await sleep(450);
  await notify({ level: 'info', title: 'done', code: 'mission.done' });
  const [got] = await arrived(chatty);
  const payload = JSON.parse(chatty.read(got.body).text);
  assert.equal(payload.kind, 'mission.done');
  assert.equal(payload.lang, 'fr');
  assert.equal(got.headers.urgency, 'normal');
  assert.equal(got.headers.ttl, '3600');
  await sleep(150);
  assert.equal(service.to(pathOf(quiet)).length, 0);
  await unsubscribe(quiet);
  await unsubscribe(chatty);
});

test('a subscription the service calls gone (404, 410) is deleted', async () => {
  for (const status of [410, 404]) {
    const dev = device();
    const { id } = await subscribe(dev);
    const before = (await app.get('/push/key')).subscriptions;
    service.answers.push(status);
    const r = await app.post('/push/test', { endpoint: dev.endpoint });
    assert.deepEqual(r.json, { ok: false, sent: 0, failed: 1, removed: 1, results: [{ id, ok: false, status, error: `http ${status}` }] });
    assert.equal((await app.get('/push/key')).subscriptions, before - 1);
    assert.equal((await app.post('/push/test', { endpoint: dev.endpoint })).status, 404);
    assert.equal(service.to(pathOf(dev)).length, 1);
  }
});

test('a busy service is retried a bounded number of times, a refusal is not', async () => {
  const dev = device();
  await subscribe(dev);
  await sleep(450);
  service.answers.push(503, 429);
  await notify({ level: 'error', title: 'x' });
  const three = await arrived(dev, 3);
  assert.equal(JSON.parse(dev.read(three[2].body).text).level, 'error');
  // Each attempt is encrypted anew.
  assert.notDeepEqual(three[0].body, three[2].body);

  await sleep(450);
  service.answers.push(500, 500, 500, 500);
  await notify({ level: 'error', title: 'y' });
  await arrived(dev, 6);
  await sleep(200);
  assert.equal(service.to(pathOf(dev)).length, 6, 'three attempts, then it gives up');
  assert.equal((await app.get('/push/key')).subscriptions, 1, 'a failing service does not lose the subscription');
  service.answers.length = 0;

  await sleep(450);
  service.answers.push(403);
  await notify({ level: 'error', title: 'z' });
  await arrived(dev, 7);
  await sleep(200);
  assert.equal(service.to(pathOf(dev)).length, 7);

  // The test button does not retry: the user is waiting for its answer.
  service.answers.push(503);
  const r = await app.post('/push/test', { endpoint: dev.endpoint });
  assert.equal(r.json.results[0].status, 503);
  assert.equal(service.to(pathOf(dev)).length, 8);
  await unsubscribe(dev);
});

test('unsubscribing stops the pushes; bad requests are refused', async () => {
  const dev = device();
  await subscribe(dev);
  assert.deepEqual((await unsubscribe(dev)).json, { ok: true, removed: true });
  assert.deepEqual((await unsubscribe(dev)).json, { ok: true, removed: false });
  assert.equal((await app.get('/push/key')).subscriptions, 0);
  await sleep(450);
  await notify({ level: 'attention', title: 'nobody' });
  await sleep(200);
  assert.equal(service.to(pathOf(dev)).length, 0);

  const bad = async (body, code) => {
    const r = await app.post('/push/subscribe', body);
    assert.equal(r.status, 400, r.text);
    assert.equal(r.json.code, code);
  };
  await bad({}, 'push.badEndpoint');
  await bad({ subscription: { endpoint: 'ftp://x/y', keys: dev.subscription.keys } }, 'push.badEndpoint');
  await bad({ subscription: { endpoint: dev.endpoint, keys: { p256dh: 'AAAA', auth: 'AAAA' } } }, 'push.badSubscription');
  await bad({ subscription: { endpoint: dev.endpoint } }, 'push.badSubscription');
  assert.equal((await app.post('/push/unsubscribe', {})).status, 400);
  assert.equal((await app.post('/push/test', { endpoint: dev.endpoint })).status, 404);
  assert.equal((await app.post('/push/subscribe', { subscription: dev.subscription, pad: 'x'.repeat(9000) })).status, 413);
  // State-changing requests need the app's header, like every other route.
  const plain = await app.api('POST', '/push/subscribe', { body: { subscription: dev.subscription }, headers: { 'X-Ghostdev': '' } });
  assert.ok(plain.status >= 400 && plain.status < 500, String(plain.status));
  assert.equal((await app.get('/push/key')).subscriptions, 0);
});

test('only the newest devices are kept', async () => {
  const all = [];
  for (let i = 0; i < 22; i++) { all.push(device()); await subscribe(all[i]); }
  assert.equal((await app.get('/push/key')).subscriptions, 20);
  assert.equal((await app.post('/push/test', { endpoint: all[0].endpoint })).status, 404);
  assert.equal((await app.post('/push/test', { endpoint: all[21].endpoint })).status, 200);
  for (const dev of all) await unsubscribe(dev);
});

test('the stock server loads the module and refuses endpoints that are not https or point inwards', async () => {
  const stock = await box.boot({ GHOSTDEV_STATE_DIR: P.join(box.tmp, 'state-stock') });
  try {
    assert.equal((await stock.get('/push/key')).enabled, true);
    const dev = createDevice(`${service.origin}/send/stock`);
    const refuse = async (endpoint, code) => {
      const r = await stock.post('/push/subscribe', { subscription: { endpoint, keys: dev.subscription.keys } });
      assert.equal(r.status, 400, r.text);
      assert.equal(r.json.code, code);
    };
    await refuse(dev.endpoint, 'push.badEndpoint'); // http
    await refuse('https://127.0.0.1:8443/send/x', 'push.notAllowed');
    await refuse('https://[::1]/send/x', 'push.notAllowed');
    await refuse('https://169.254.169.254/send/x', 'push.notAllowed');
    // A name passes here and is checked when it resolves: nothing reaches the local service.
    const local = await stock.post('/push/subscribe', { subscription: { endpoint: 'https://localhost:1/send/x', keys: dev.subscription.keys } });
    assert.equal(local.status, 200, local.text);
    const r = await stock.post('/push/test', { endpoint: 'https://localhost:1/send/x' });
    assert.deepEqual(r.json.results.map((x) => [x.ok, x.error]), [[false, 'push.notAllowed']]);
    assert.equal(service.to('/send/stock').length, 0);
  } finally { await stock.close(); }
});

test('GHOSTDEV_PUSH=false turns it off', async () => {
  const off = await box.boot({ GHOSTDEV_PUSH: 'false', GHOSTDEV_STATE_DIR: P.join(box.tmp, 'state-off') }, { modulesDir: dir });
  try {
    assert.deepEqual(await off.get('/push/key'), { enabled: false, publicKey: null, subscriptions: 0 });
    const r = await off.post('/push/subscribe', { subscription: device().subscription });
    assert.equal(r.status, 403);
    assert.equal(r.json.code, 'push.disabled');
    assert.equal((await off.post('/push/test', {})).status, 403);
  } finally { await off.close(); }
});

test('the key and the subscriptions survive a restart', async () => {
  const dev = device();
  await subscribe(dev);
  const key = (await app.get('/push/key')).publicKey;
  await app.close();
  app = await box.boot({}, { modulesDir: dir });
  assert.deepEqual(await app.get('/push/key'), { enabled: true, publicKey: key, subscriptions: 1 });
  assert.equal((await app.post('/push/test', { endpoint: dev.endpoint })).json.sent, 1);
  assert.equal(readVapid(service.to(pathOf(dev))[0].headers.authorization).publicKey, key);
});
