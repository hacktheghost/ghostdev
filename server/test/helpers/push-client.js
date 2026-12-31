'use strict';
// Test support (no tests here): the browser's side of Web Push (a subscription that can read
// what was sent to it) and a local stand-in for a push service.
const crypto = require('crypto');
const http = require('http');

const hkdf = (salt, ikm, info, length) => Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, length));

// What a user agent does with a message body (RFC 8291 section 4), written apart from the sender.
function decrypt(body, { privateKey, auth }) {
  const salt = body.subarray(0, 16);
  const recordSize = body.readUInt32BE(16);
  const senderPublic = body.subarray(21, 21 + body[20]);
  const sealed = body.subarray(21 + body[20]);
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.setPrivateKey(privateKey);
  const ikm = hkdf(auth, ecdh.computeSecret(senderPublic), Buffer.concat([Buffer.from('WebPush: info\0'), ecdh.getPublicKey(), senderPublic]), 32);
  const decipher = crypto.createDecipheriv('aes-128-gcm', hkdf(salt, ikm, Buffer.from('Content-Encoding: aes128gcm\0'), 16), hkdf(salt, ikm, Buffer.from('Content-Encoding: nonce\0'), 12));
  decipher.setAuthTag(sealed.subarray(sealed.length - 16));
  const record = Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()]);
  let end = record.length;
  while (end > 0 && record[end - 1] === 0) end--;
  if (record[end - 1] !== 2) throw new Error('no last-record delimiter');
  return { text: record.subarray(0, end - 1).toString('utf8'), recordSize, padding: record.length - end, size: body.length };
}

// A device: its keys and the subscription object a browser would post.
function createDevice(endpoint) {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = crypto.randomBytes(16);
  return {
    endpoint,
    subscription: { endpoint, expirationTime: null, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: auth.toString('base64url') } },
    read: (body) => decrypt(body, { privateKey: ecdh.getPrivateKey(), auth })
  };
}

// The claims of a VAPID Authorization header, after checking its signature with the key in it.
function readVapid(header) {
  const match = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(header || '');
  if (!match) throw new Error(`not a vapid header: ${header}`);
  const [, head, claims, signature, k] = match;
  const point = Buffer.from(k, 'base64url');
  const key = crypto.createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url') } });
  const verified = crypto.verify('sha256', Buffer.from(`${head}.${claims}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url'));
  const json = (part) => JSON.parse(Buffer.from(part, 'base64url').toString());
  return { verified, header: json(head), claims: json(claims), publicKey: k, token: `${head}.${claims}.${signature}` };
}

// A push service on 127.0.0.1: keeps what it receives; `answers` are the statuses of the next
// requests (201 after those). `headers` are added to every answer.
async function createPushService() {
  const requests = [];
  const answers = [];
  const extra = {};
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      requests.push({ method: req.method, path: req.url, headers: req.headers, body: Buffer.concat(chunks) });
      res.writeHead(answers.length ? answers.shift() : 201, extra);
      res.end();
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    origin, requests, answers, headers: extra,
    to: (path) => requests.filter((r) => r.path === path),
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); })
  };
}

module.exports = { decrypt, createDevice, readVapid, createPushService };
