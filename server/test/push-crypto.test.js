'use strict';
// Web Push without a network: the encryption against the worked example of RFC 8291, the VAPID
// token, where a push may be sent, and how notices are grouped.
const test = require('node:test');
const assert = require('node:assert');
const { subscriptionKeys, encrypt, generateVapidKeys, validVapidKeys, vapidAuthorization, PAD_TO } = require('../modules/push/crypto');
const { checkEndpoint, deliver } = require('../modules/push/send');
const { createBatcher } = require('../modules/push/batch');
const { isBlockedAddress } = require('../lib/fetchurl');
const { decrypt, createDevice, readVapid } = require('./helpers/push-client');

const b = (text) => Buffer.from(text, 'base64url');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// RFC 8291, section 5 and appendix A.
const RFC = {
  plaintext: 'When I grow up, I want to be a watermelon',
  senderPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  senderPublic: 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
  receiverPrivate: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94',
  receiverPublic: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  body: 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN'
};

test('the RFC 8291 example encrypts to the exact bytes of the RFC', () => {
  const keys = subscriptionKeys({ p256dh: RFC.receiverPublic, auth: RFC.auth });
  const body = encrypt(RFC.plaintext, keys, { salt: b(RFC.salt), privateKey: b(RFC.senderPrivate) });
  assert.equal(body.toString('base64url'), RFC.body);
  // The header names the sender's public key of the example.
  assert.equal(body.subarray(21, 86).toString('base64url'), RFC.senderPublic);
});

test('the receiver of the RFC example reads the message back', () => {
  const read = decrypt(b(RFC.body), { privateKey: b(RFC.receiverPrivate), auth: b(RFC.auth) });
  assert.deepEqual(read, { text: RFC.plaintext, recordSize: 4096, padding: 0, size: b(RFC.body).length });
});

test('every message has its own salt and key, and padding hides its length', () => {
  const device = createDevice('https://push.example/abc');
  const keys = subscriptionKeys(device.subscription.keys);
  const one = encrypt('{"kind":"test"}', keys, { pad: PAD_TO });
  const two = encrypt('{"kind":"test"}', keys, { pad: PAD_TO });
  assert.notDeepEqual(one, two);
  assert.notDeepEqual(one.subarray(0, 16), two.subarray(0, 16));
  assert.equal(device.read(one).text, '{"kind":"test"}');
  const longer = encrypt(JSON.stringify({ kind: 'test', name: 'a workspace with a long name' }), keys, { pad: PAD_TO });
  assert.equal(longer.length, one.length);
  assert.equal(device.read(longer).text, JSON.stringify({ kind: 'test', name: 'a workspace with a long name' }));
  assert.equal(device.read(encrypt('ñ → ✓', keys)).text, 'ñ → ✓');
  assert.throws(() => encrypt('x'.repeat(3001), keys), /too large/);
});

test('a tampered message is not readable', () => {
  const device = createDevice('https://push.example/abc');
  const body = encrypt('hello', subscriptionKeys(device.subscription.keys));
  body[body.length - 1] ^= 1;
  assert.throws(() => device.read(body));
  const other = createDevice('https://push.example/other');
  assert.throws(() => other.read(encrypt('hello', subscriptionKeys(device.subscription.keys))));
});

test('subscription keys that are not a P-256 point and 16 bytes are refused', () => {
  const good = createDevice('https://push.example/abc').subscription.keys;
  assert.ok(subscriptionKeys(good));
  const offCurve = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]).toString('base64url');
  for (const keys of [null, {}, { p256dh: good.p256dh }, { p256dh: good.p256dh, auth: 'AAAA' }, { p256dh: 'AAAA', auth: good.auth },
    { p256dh: offCurve, auth: good.auth }, { p256dh: good.p256dh + '!', auth: good.auth }, { p256dh: 5, auth: [] }]) {
    assert.throws(() => subscriptionKeys(keys), /invalid subscription keys/);
  }
});

test('the VAPID token verifies with the public key and names only the push service', () => {
  const keys = generateVapidKeys();
  assert.ok(validVapidKeys(keys));
  assert.equal(b(keys.publicKey).length, 65);
  assert.equal(b(keys.privateKey).length, 32);
  const now = Date.UTC(2026, 0, 1);
  const header = vapidAuthorization(keys, { endpoint: 'https://push.example:8443/send/abc?x=1', subject: 'mailto:ops@example.com', now });
  const read = readVapid(header);
  assert.equal(read.verified, true);
  assert.deepEqual(read.header, { typ: 'JWT', alg: 'ES256' });
  assert.deepEqual(read.claims, { aud: 'https://push.example:8443', exp: now / 1000 + 12 * 3600, sub: 'mailto:ops@example.com' });
  assert.equal(read.publicKey, keys.publicKey);
  assert.equal(Buffer.from(read.token.split('.')[2], 'base64url').length, 64); // r || s, not DER

  // Signed by another key, or altered, it does not verify.
  const forged = vapidAuthorization(generateVapidKeys(), { endpoint: 'https://push.example/x', subject: 'mailto:ops@example.com', now })
    .replace(/k=.*/, `k=${keys.publicKey}`);
  assert.equal(readVapid(forged).verified, false);
  const [head, claims, signature] = read.token.split('.');
  const altered = Buffer.from(JSON.stringify(Object.assign({}, read.claims, { aud: 'https://evil.example' }))).toString('base64url');
  assert.equal(readVapid(`vapid t=${head}.${altered}.${signature}, k=${keys.publicKey}`).verified, false);
  assert.notEqual(claims, altered);

  assert.equal(validVapidKeys(null), false);
  assert.equal(validVapidKeys({ publicKey: keys.publicKey, privateKey: 'AAAA' }), false);
});

test('an endpoint must be https and must not point at this machine', () => {
  const policy = { blocked: isBlockedAddress };
  assert.equal(checkEndpoint('https://fcm.googleapis.com/fcm/send/abc', policy).host, 'fcm.googleapis.com');
  const refused = (endpoint, code) => assert.throws(() => checkEndpoint(endpoint, policy), (e) => e.code === code, endpoint);
  for (const endpoint of ['http://push.example/abc', 'ftp://push.example/abc', 'file:///etc/passwd', 'not a url', '', null, 7,
    'https://user:pw@push.example/abc', `https://push.example/${'a'.repeat(2100)}`]) refused(endpoint, 'push.badEndpoint');
  for (const endpoint of ['https://127.0.0.1/abc', 'https://[::1]:9090/abc', 'https://169.254.169.254/latest', 'https://0.0.0.0/abc',
    'https://[::ffff:127.0.0.1]/abc']) refused(endpoint, 'push.notAllowed');
  // Only tests may use http.
  assert.equal(checkEndpoint('http://push.example/abc', { blocked: isBlockedAddress, insecure: true }).protocol, 'http:');
  refused('http://127.0.0.1/abc', 'push.badEndpoint');
});

test('a name that resolves to this machine is refused when the push is sent, without retries', async () => {
  let built = 0;
  const result = await deliver(new URL('http://localhost:9/push'), () => { built++; return { headers: {}, body: Buffer.from('x') }; },
    { blocked: isBlockedAddress, retryDelays: [1, 1], sleep });
  assert.deepEqual(result, { ok: false, status: 0, gone: false, error: 'push.notAllowed' });
  assert.equal(built, 1);
});

test('notices of one key are merged, and the most urgent one speaks', async () => {
  const sent = [];
  const batcher = createBatcher({ send: (item) => sent.push(item), windowMs: 20, gapMs: 150 });
  batcher.add('gw-a', { level: 'info', id: 1 });
  batcher.add('gw-a', { level: 'attention', id: 2 });
  batcher.add('gw-a', { level: 'error', id: 3 });
  batcher.add('gw-b', { level: 'error', id: 4 });
  assert.equal(sent.length, 0);
  await sleep(60);
  assert.deepEqual(sent, [{ level: 'attention', id: 2, count: 3, key: 'gw-a' }, { level: 'error', id: 4, count: 1, key: 'gw-b' }]);

  // Within the gap the same key waits, another key does not; afterwards the latest is sent.
  batcher.add('gw-a', { level: 'attention', id: 5 });
  batcher.add('gw-a', { level: 'attention', id: 6 });
  batcher.add('gw-c', { level: 'error', id: 7 });
  await sleep(60);
  assert.deepEqual(sent.slice(2), [{ level: 'error', id: 7, count: 1, key: 'gw-c' }]);
  await sleep(160);
  assert.deepEqual(sent.slice(3), [{ level: 'attention', id: 6, count: 2, key: 'gw-a' }]);
  assert.equal(batcher.size(), 0);
  batcher.close();
});

test('many keys at once become one summary, and a closed batcher sends nothing', async () => {
  const sent = [];
  const batcher = createBatcher({ send: (item) => sent.push(item), windowMs: 10, gapMs: 100, maxKeys: 3 });
  for (let i = 0; i < 5; i++) batcher.add(`gw-${i}`, { level: i === 3 ? 'attention' : 'info', id: i });
  batcher.add('gw-0', { level: 'info', id: 9 });
  await sleep(50);
  assert.deepEqual(sent, [{ summary: true, level: 'attention', count: 6, key: 'summary' }]);
  batcher.add('gw-x', { level: 'error', id: 10 });
  batcher.close();
  await sleep(40);
  assert.equal(sent.length, 1);
});
