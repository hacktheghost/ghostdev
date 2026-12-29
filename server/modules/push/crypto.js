'use strict';
// Web Push cryptography with node:crypto only: message encryption (RFC 8291, the aes128gcm
// content coding of RFC 8188) and the server's identity (VAPID, RFC 8292: a JWT signed ES256).
const crypto = require('crypto');

const RECORD_SIZE = 4096;  // one record: what every push service accepts
const MAX_PLAINTEXT = 3000;
const JWT_SECONDS = 12 * 3600; // RFC 8292 allows at most 24 h
const PAD_TO = 128;

const b64u = (data) => Buffer.from(data).toString('base64url');
const fromB64u = (text) => (typeof text === 'string' && /^[A-Za-z0-9_-]+$/.test(text) ? Buffer.from(text, 'base64url') : Buffer.alloc(0));
const hkdf = (salt, ikm, info, length) => Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, length));

// The browser's half of a subscription: `p256dh` (an uncompressed P-256 point) and `auth`
// (16 bytes), both base64url. Returns them as buffers or throws.
function subscriptionKeys(keys) {
  const p256dh = fromB64u(keys && keys.p256dh);
  const auth = fromB64u(keys && keys.auth);
  if (p256dh.length !== 65 || p256dh[0] !== 4 || auth.length !== 16) throw new Error('invalid subscription keys');
  // A point that is not on the curve is refused here, not on the first notice.
  try { const probe = crypto.createECDH('prime256v1'); probe.generateKeys(); probe.computeSecret(p256dh); }
  catch (e) { throw new Error('invalid subscription keys'); }
  return { p256dh, auth };
}

// The body of a push message for one subscription. `salt` and `privateKey` (the sender's one-off
// ECDH key) are random; tests pass the ones of the RFC's example. `pad` hides the exact length.
function encrypt(plaintext, { p256dh, auth }, { salt = crypto.randomBytes(16), privateKey = null, pad = 0 } = {}) {
  const text = Buffer.from(plaintext);
  if (text.length > MAX_PLAINTEXT) throw new Error('push payload too large');
  const ecdh = crypto.createECDH('prime256v1');
  if (privateKey) ecdh.setPrivateKey(privateKey); else ecdh.generateKeys();
  const senderPublic = ecdh.getPublicKey();
  const secret = ecdh.computeSecret(p256dh);
  // RFC 8291 section 3.4: the shared secret is mixed with the authentication secret and both keys.
  const ikm = hkdf(auth, secret, Buffer.concat([Buffer.from('WebPush: info\0'), p256dh, senderPublic]), 32);
  const key = hkdf(salt, ikm, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdf(salt, ikm, Buffer.from('Content-Encoding: nonce\0'), 12);
  const padding = pad > 0 ? (pad - ((text.length + 1) % pad)) % pad : 0;
  // One record: text, the delimiter, padding and the tag have to fit in it (RFC 8188, section 2).
  if (text.length + 1 + padding + 16 > RECORD_SIZE) throw new Error('push payload too large');
  const cipher = crypto.createCipheriv('aes-128-gcm', key, nonce);
  // 0x02 ends the last (here the only) record; zeros after it are padding.
  const sealed = Buffer.concat([cipher.update(text), cipher.update(Buffer.from([2])), cipher.update(Buffer.alloc(padding)), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header[20] = senderPublic.length;
  return Buffer.concat([header, senderPublic, sealed]);
}

// A new server identity: { publicKey, privateKey }, base64url of the raw point and scalar.
function generateVapidKeys() {
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const jwk = privateKey.export({ format: 'jwk' });
  return { publicKey: b64u(Buffer.concat([Buffer.from([4]), fromB64u(jwk.x), fromB64u(jwk.y)])), privateKey: jwk.d };
}

function validVapidKeys(keys) {
  return !!keys && fromB64u(keys.publicKey).length === 65 && fromB64u(keys.publicKey)[0] === 4 && fromB64u(keys.privateKey).length === 32;
}

function signingKey({ publicKey, privateKey }) {
  const point = fromB64u(publicKey);
  return crypto.createPrivateKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', d: privateKey, x: b64u(point.subarray(1, 33)), y: b64u(point.subarray(33)) } });
}

// The Authorization header for one push service: `aud` is the origin of the endpoint and nothing
// else about the message is in the token.
function vapidAuthorization(keys, { endpoint, subject, now = Date.now() }) {
  const head = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const claims = { aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + JWT_SECONDS };
  if (subject) claims.sub = subject;
  const unsigned = `${head}.${b64u(JSON.stringify(claims))}`;
  const signature = crypto.sign('sha256', Buffer.from(unsigned), { key: signingKey(keys), dsaEncoding: 'ieee-p1363' });
  return `vapid t=${unsigned}.${b64u(signature)}, k=${keys.publicKey}`;
}

module.exports = { b64u, fromB64u, subscriptionKeys, encrypt, generateVapidKeys, validVapidKeys, vapidAuthorization, PAD_TO, MAX_PLAINTEXT };
