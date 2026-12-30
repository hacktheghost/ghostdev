'use strict';
/*
 * The Noise protocol framework (https://noiseprotocol.org, revision 34), the responder and
 * initiator of two patterns with one suite, on node:crypto:
 *
 *   Noise_IK_25519_AESGCM_SHA256       a paired device connects
 *   Noise_IKpsk1_25519_AESGCM_SHA256   a device pairs, with the one-time secret of the QR code
 *
 * There is no negotiation: another suite would be another protocol version. The browser's side
 * is relay/shell/_relay/noise.mjs, written separately on WebCrypto; both are tested against
 * the published vectors and against each other.
 */
const crypto = require('crypto');

const DH = 32, TAG = 16, HASH = 32;
const EMPTY = Buffer.alloc(0);
// A key never encrypts more than this many messages: the connection is replaced long before.
const MAX_MESSAGES = 2 ** 32;
const PKCS8 = Buffer.from('302e020100300506032b656e04220420', 'hex');
const SPKI = Buffer.from('302a300506032b656e032100', 'hex');

const sha256 = (...parts) => { const h = crypto.createHash('sha256'); for (const p of parts) h.update(p); return h.digest(); };
const hkdf = (ck, ikm, outputs) => {
  const okm = Buffer.from(crypto.hkdfSync('sha256', ikm, ck, EMPTY, HASH * outputs));
  return Array.from({ length: outputs }, (_, i) => okm.subarray(i * HASH, (i + 1) * HASH));
};

const publicKey = (raw) => crypto.createPublicKey({ key: Buffer.concat([SPKI, raw]), format: 'der', type: 'spki' });
// { priv: raw 32 bytes, pub: raw 32 bytes, key: KeyObject }
function keyPair(priv = crypto.randomBytes(32)) {
  const key = crypto.createPrivateKey({ key: Buffer.concat([PKCS8, priv]), format: 'der', type: 'pkcs8' });
  const pub = crypto.createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(SPKI.length);
  return { priv: Buffer.from(priv), pub: Buffer.from(pub), key };
}
// Refuses the points for which the result is all zeros (OpenSSL throws; checked here as well).
function dh(pair, pub) {
  const shared = crypto.diffieHellman({ privateKey: pair.key, publicKey: publicKey(pub) });
  if (!shared.some((b) => b)) throw new Error('bad public key');
  return shared;
}

class Cipher {
  constructor(key) { this.key = Buffer.from(key); this.n = 0; }
  nonce() {
    if (this.n >= MAX_MESSAGES) throw new Error('key used up');
    const iv = Buffer.alloc(12);
    iv.writeUInt32BE(Math.floor(this.n / 2 ** 32), 4);
    iv.writeUInt32BE(this.n >>> 0, 8);
    return iv;
  }
  encrypt(plain, ad = EMPTY) {
    const c = crypto.createCipheriv('aes-256-gcm', this.key, this.nonce());
    c.setAAD(ad);
    const out = Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
    this.n++;
    return out;
  }
  // The counter is not sent: a message that was repeated, left out or moved does not decrypt.
  decrypt(data, ad = EMPTY) {
    if (data.length < TAG) throw new Error('short message');
    const d = crypto.createDecipheriv('aes-256-gcm', this.key, this.nonce(), { authTagLength: TAG });
    d.setAAD(ad);
    d.setAuthTag(data.subarray(data.length - TAG));
    const out = Buffer.concat([d.update(data.subarray(0, data.length - TAG)), d.final()]);
    this.n++;
    return out;
  }
}

class Symmetric {
  constructor(name, prologue) {
    const bytes = Buffer.from(name);
    this.h = bytes.length <= HASH ? Buffer.concat([bytes, Buffer.alloc(HASH - bytes.length)]) : sha256(bytes);
    this.ck = this.h;
    this.cipher = null;
    this.mixHash(prologue);
  }
  mixHash(data) { this.h = sha256(this.h, data); }
  mixKey(ikm) { const [ck, k] = hkdf(this.ck, ikm, 2); this.ck = ck; this.cipher = new Cipher(k); }
  mixKeyAndHash(ikm) { const [ck, h, k] = hkdf(this.ck, ikm, 3); this.ck = ck; this.mixHash(h); this.cipher = new Cipher(k); }
  seal(plain) { const out = this.cipher ? this.cipher.encrypt(plain, this.h) : plain; this.mixHash(out); return out; }
  open(data) { const out = this.cipher ? this.cipher.decrypt(data, this.h) : data; this.mixHash(data); return out; }
  split() { return hkdf(this.ck, EMPTY, 2).map((k) => new Cipher(k)); }
}

const nameOf = (psk) => `Noise_IK${psk ? 'psk1' : ''}_25519_AESGCM_SHA256`;

// The phone's side. Only tests use it here. ephemeral: for the vectors.
function initiator({ prologue, psk = null, s, rs, ephemeral = keyPair() }) {
  const ss = new Symmetric(nameOf(psk), prologue);
  ss.mixHash(rs);
  return {
    write(payload = EMPTY) {
      ss.mixHash(ephemeral.pub);
      if (psk) ss.mixKey(ephemeral.pub);
      ss.mixKey(dh(ephemeral, rs));
      const sealed = ss.seal(s.pub);
      ss.mixKey(dh(s, rs));
      if (psk) ss.mixKeyAndHash(psk);
      return Buffer.concat([ephemeral.pub, sealed, ss.seal(payload)]);
    },
    read(message) {
      const re = message.subarray(0, DH);
      ss.mixHash(re);
      if (psk) ss.mixKey(re);
      ss.mixKey(dh(ephemeral, re));
      ss.mixKey(dh(s, re));
      const payload = ss.open(message.subarray(DH));
      const [send, receive] = ss.split();
      return { payload, send, receive, hash: ss.h };
    }
  };
}

/**
 * The computer's side. read(message 1) -> { payload, rs }: who is calling (their static key),
 * or an exception. It proves that the message was made with that key for this computer, not
 * that it is new: act on nothing before the first message under the final keys decrypts.
 * write(payload) -> { message, send, receive, hash }.
 */
function responder({ prologue, psk = null, s, ephemeral = keyPair() }) {
  const ss = new Symmetric(nameOf(psk), prologue);
  ss.mixHash(s.pub);
  let re, rs;
  return {
    read(message) {
      if (message.length < DH + DH + TAG + TAG) throw new Error('short message');
      re = Buffer.from(message.subarray(0, DH));
      ss.mixHash(re);
      if (psk) ss.mixKey(re);
      ss.mixKey(dh(s, re));
      rs = ss.open(message.subarray(DH, DH + DH + TAG));
      ss.mixKey(dh(s, rs));
      if (psk) ss.mixKeyAndHash(psk);
      return { payload: ss.open(message.subarray(DH + DH + TAG)), rs };
    },
    write(payload = EMPTY) {
      ss.mixHash(ephemeral.pub);
      if (psk) ss.mixKey(ephemeral.pub);
      ss.mixKey(dh(ephemeral, re));
      ss.mixKey(dh(ephemeral, rs));
      const message = Buffer.concat([ephemeral.pub, ss.seal(payload)]);
      const [receive, send] = ss.split();
      return { message, send, receive, hash: ss.h };
    }
  };
}

module.exports = { keyPair, initiator, responder, Cipher, TAG };
