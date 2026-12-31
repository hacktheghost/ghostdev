'use strict';
/*
 * Signatures of the update packages, in the form Tauri's updater uses: minisign's, each file as
 * one line of base64 (`cargo tauri signer`). The server checks a download as soon as it is
 * there, so that nothing is offered as ready that cannot be installed. It is not what protects
 * the user: the application checks the same signature again, against the keys compiled into it,
 * before it runs anything (desktop/shell/supervisor/src/update.rs).
 */
const crypto = require('crypto');
const fs = require('fs');

const SPKI = Buffer.from('302a300506032b6570032100', 'hex'); // an Ed25519 public key, in DER
const MAX = 4096;

const bytes = (text, length) => {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return null;
  const b = Buffer.from(text, 'base64');
  return length === undefined || b.length === length ? b : null;
};
const lines = (text) => {
  const b = typeof text === 'string' && text.length <= MAX ? bytes(text.trim()) : null;
  return b ? b.toString('utf8').split(/\r?\n/) : [];
};

// The line `cargo tauri signer generate` calls the public key -> { id, key }, or null.
function readKey(text) {
  const raw = bytes(lines(text)[1] || '', 42);
  if (!raw || raw.toString('latin1', 0, 2) !== 'Ed') return null;
  return { id: raw.toString('hex', 2, 10), key: crypto.createPublicKey({ key: Buffer.concat([SPKI, raw.subarray(10)]), format: 'der', type: 'spki' }) };
}

// The content of a .sig file -> { id, signature, comment, global, version }, or null.
function readSignature(text) {
  const [, first, trusted, last] = lines(text);
  const raw = bytes(first || '', 74), global = bytes(last || '', 64);
  // 'ED': made over the file's BLAKE2b hash, the only kind Tauri makes.
  if (!raw || !global || raw.toString('latin1', 0, 2) !== 'ED' || !String(trusted).startsWith('trusted comment: ')) return null;
  const comment = trusted.slice('trusted comment: '.length);
  const version = comment.split('\t').find((field) => field.startsWith('version:'));
  return { id: raw.toString('hex', 2, 10), signature: raw.subarray(10), comment, global, version: version ? version.slice(8) : null };
}

const hashFile = (file) => new Promise((resolve, reject) => {
  const hash = crypto.createHash('blake2b512');
  fs.createReadStream(file).on('error', reject).on('data', (d) => hash.update(d)).on('end', () => resolve(hash.digest()));
});

// Which of `keys` (public key lines) signed `file` as `version`: its index. -1: none of them.
async function verifyFile(file, signature, keys, version) {
  const sig = readSignature(signature);
  if (!sig || sig.version !== version) return -1;
  const at = keys.findIndex((k) => { const key = readKey(k); return key && key.id === sig.id; });
  if (at < 0) return -1;
  const { key } = readKey(keys[at]);
  const signedComment = Buffer.concat([sig.signature, Buffer.from(sig.comment)]);
  if (!crypto.verify(null, signedComment, key, sig.global)) return -1;
  return crypto.verify(null, await hashFile(file), key, sig.signature) ? at : -1;
}

module.exports = { readKey, readSignature, verifyFile };
