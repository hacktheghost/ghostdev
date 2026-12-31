'use strict';
// Web Push delivery details found in review: a response cut short, Retry-After as a date, and a
// padded record that would not fit.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { post, retryAfter } = require('../modules/push/send');
const { encrypt, generateVapidKeys, validVapidKeys } = require('../modules/push/crypto');
const crypto = require('crypto');

test('a response cut after its headers rejects instead of hanging', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(201, { 'Content-Length': 100 });
    res.write('x');
    setTimeout(() => res.socket.destroy(), 20);
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const url = new URL(`http://127.0.0.1:${server.address().port}/`);
  try {
    await assert.rejects(post(url, { headers: {}, body: Buffer.from('b'), blocked: () => false, timeout: 2000 }), { code: 'push.network' });
  } finally { server.close(); }
});

test('Retry-After is read as seconds or as a date, and capped', () => {
  const now = Date.parse('2026-12-28T00:00:00Z');
  assert.strictEqual(retryAfter('7', now), 7000);
  assert.strictEqual(retryAfter('Mon, 28 Dec 2026 00:00:30 GMT', now), 30000);
  assert.strictEqual(retryAfter('Sun, 27 Dec 2026 00:00:00 GMT', now), 0);
  assert.strictEqual(retryAfter('999999', now), 3600000);
  assert.strictEqual(retryAfter('soon', now), 0);
  assert.strictEqual(retryAfter(undefined, now), 0);
});

test('padding that would overflow the record is refused, and padded VAPID keys are not valid', () => {
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
  const sub = { p256dh: ecdh.getPublicKey(), auth: crypto.randomBytes(16) };
  assert.ok(encrypt('x'.repeat(3000), sub, { pad: 128 }).length <= 4096 + 86);
  assert.throws(() => encrypt('x'.repeat(3000), sub, { pad: 8192 }), /too large/);
  const keys = generateVapidKeys();
  assert.ok(validVapidKeys(keys));
  assert.ok(!validVapidKeys({ publicKey: `${keys.publicKey}=`, privateKey: keys.privateKey }));
});
