// The phone's side of the Noise handshake, on WebCrypto. Patterns and suite as in
// server/modules/relay/noise.js, which is the computer's side.
const subtle = globalThis.crypto.subtle;
const DH = 32, TAG = 16, HASH = 32;
const EMPTY = new Uint8Array(0);
const MAX_MESSAGES = 2 ** 32;
const encoder = new TextEncoder();

export function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

const sha256 = async (...parts) => new Uint8Array(await subtle.digest('SHA-256', concat(...parts)));
async function hkdf(ck, ikm, outputs) {
  const key = await subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  const okm = new Uint8Array(await subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: ck, info: EMPTY }, key, HASH * 8 * outputs));
  return Array.from({ length: outputs }, (_, i) => okm.slice(i * HASH, (i + 1) * HASH));
}

// A key pair whose private half scripts cannot read: { privateKey: CryptoKey, pub: bytes }.
export async function generateKeys(extractable = false) {
  const pair = await subtle.generateKey({ name: 'X25519' }, extractable, ['deriveBits']);
  return { privateKey: pair.privateKey, pub: new Uint8Array(await subtle.exportKey('raw', pair.publicKey)) };
}
async function dh(pair, pub) {
  const publicKey = await subtle.importKey('raw', pub, { name: 'X25519' }, false, []);
  const shared = new Uint8Array(await subtle.deriveBits({ name: 'X25519', public: publicKey }, pair.privateKey, 256));
  if (!shared.some((b) => b)) throw new Error('bad public key');
  return shared;
}

export class Cipher {
  static async from(raw) {
    const c = new Cipher();
    c.key = await subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
    c.n = 0;
    return c;
  }
  params(ad) {
    if (this.n >= MAX_MESSAGES) throw new Error('key used up');
    const iv = new Uint8Array(12);
    const view = new DataView(iv.buffer);
    view.setUint32(4, Math.floor(this.n / 2 ** 32));
    view.setUint32(8, this.n >>> 0);
    this.n++; // taken before anything is awaited: no nonce is ever used twice
    return { name: 'AES-GCM', iv, additionalData: ad, tagLength: TAG * 8 };
  }
  async encrypt(plain, ad = EMPTY) { return new Uint8Array(await subtle.encrypt(this.params(ad), this.key, plain)); }
  async decrypt(data, ad = EMPTY) { return new Uint8Array(await subtle.decrypt(this.params(ad), this.key, data)); }
}

/**
 * initiator({ prologue, psk, s, rs }) -> { write(payload), read(message) }.
 * s: { privateKey, pub } of this device. rs: the computer's public key, from the QR code.
 * psk: the one-time pairing secret, or null for a device that is paired.
 */
export async function initiator({ prologue, psk = null, s, rs, ephemeral = null }) {
  const e = ephemeral || await generateKeys();
  const name = encoder.encode(`Noise_IK${psk ? 'psk1' : ''}_25519_AESGCM_SHA256`);
  let h = name.length <= HASH ? concat(name, new Uint8Array(HASH - name.length)) : await sha256(name);
  let ck = h, cipher = null;
  const mixHash = async (data) => { h = await sha256(h, data); };
  const mixKey = async (ikm) => { const [next, k] = await hkdf(ck, ikm, 2); ck = next; cipher = await Cipher.from(k); };
  const mixKeyAndHash = async (ikm) => { const [next, t, k] = await hkdf(ck, ikm, 3); ck = next; await mixHash(t); cipher = await Cipher.from(k); };
  const seal = async (plain) => { const out = await cipher.encrypt(plain, h); await mixHash(out); return out; };
  await mixHash(prologue);
  await mixHash(rs);
  return {
    async write(payload = EMPTY) {
      await mixHash(e.pub);
      if (psk) await mixKey(e.pub);
      await mixKey(await dh(e, rs));
      const sealed = await seal(s.pub);
      await mixKey(await dh(s, rs));
      if (psk) await mixKeyAndHash(psk);
      return concat(e.pub, sealed, await seal(payload));
    },
    async read(message) {
      if (message.length < DH + TAG) throw new Error('short message');
      const re = message.slice(0, DH);
      await mixHash(re);
      if (psk) await mixKey(re);
      await mixKey(await dh(e, re));
      await mixKey(await dh(s, re));
      const data = message.slice(DH);
      const payload = await cipher.decrypt(data, h);
      await mixHash(data);
      const [k1, k2] = await hkdf(ck, EMPTY, 2);
      return { payload, send: await Cipher.from(k1), receive: await Cipher.from(k2), hash: h };
    },
  };
}
