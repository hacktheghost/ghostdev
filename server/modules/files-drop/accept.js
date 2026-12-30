'use strict';
// Names and kinds of dropped files: what a file may be called here, what it is (from its bytes
// before its name), and whether it is what an agent asked for.
const P = require('path');
const { safeName, WIN_DEVICE } = require('../../lib/paths');
const { sniff } = require('../pastes');
const { HIDDEN } = require('../orchestration/common');

const HEAD_BYTES = 4096;
const MAX_DEPTH = 32, MAX_REL = 1024, NAME_BYTES = 180; // room for a suffix and a temporary name

const TYPES = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp', ico: 'image/x-icon',
  avif: 'image/avif', heic: 'image/heic', heif: 'image/heif', tif: 'image/tiff', tiff: 'image/tiff', psd: 'image/vnd.adobe.photoshop',
  pdf: 'application/pdf', csv: 'text/csv', tsv: 'text/tab-separated-values', txt: 'text/plain', log: 'text/plain', md: 'text/markdown', json: 'application/json',
  jsonl: 'application/jsonl', xml: 'application/xml', yml: 'application/yaml', yaml: 'application/yaml', toml: 'application/toml', html: 'text/html', htm: 'text/html', css: 'text/css', js: 'text/javascript',
  zip: 'application/zip', gz: 'application/gzip', tgz: 'application/gzip', tar: 'application/x-tar', '7z': 'application/x-7z-compressed', rar: 'application/vnd.rar', xz: 'application/x-xz',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4', flac: 'audio/flac', mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska',
  pem: 'application/x-pem-file', crt: 'application/x-x509-ca-cert', cer: 'application/x-x509-ca-cert', der: 'application/x-x509-ca-cert', p12: 'application/x-pkcs12', pfx: 'application/x-pkcs12',
  sql: 'application/sql', sqlite: 'application/vnd.sqlite3', ttf: 'font/ttf', otf: 'font/otf', woff: 'font/woff', woff2: 'font/woff2'
};
// Kinds whose first bytes always say so: without them the name is not believed.
const SURE = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf']);

const extensionOf = (name) => P.extname(String(name)).slice(1).toLowerCase();

function textLike(head) {
  if (head.includes(0)) return false;
  // Cut inside a character at the end of the sample: up to three bytes are forgiven.
  for (let cut = 0; cut < 4 && cut <= head.length; cut++) {
    try { new TextDecoder('utf-8', { fatal: true }).decode(head.subarray(0, head.length - cut)); return true; } catch (e) { if (head.length < HEAD_BYTES) return false; }
  }
  return false;
}

// The kind of a file: its first bytes where they tell, else its extension, else text or bytes.
function typeOf(name, head) {
  const image = sniff(head);
  if (image) return image.type;
  if (head.length >= 5 && head.toString('latin1', 0, 5) === '%PDF-') return 'application/pdf';
  const named = TYPES[extensionOf(name)];
  if (named && !(SURE.has(named) && head.length)) return named;
  if (head.length >= 2 && (head.toString('latin1', 0, 2) === 'MZ' || head.toString('latin1', 0, 4) === '\x7fELF')) return 'application/x-executable';
  return textLike(head) ? 'text/plain' : 'application/octet-stream';
}

// What an agent said it wants: ".csv", "image/*", "application/pdf". -> list, [] for anything;
// null when it is not such a list.
function parseAccept(value) {
  if (value === undefined || value === null || value === '') return [];
  const parts = (Array.isArray(value) ? value : [value]).flatMap((v) => String(v).split(',')).map((v) => v.trim().toLowerCase()).filter(Boolean);
  if (parts.length > 20) return null;
  const out = [];
  for (const part of parts) {
    if (part === '*' || part === '*/*') return [];
    const token = /^[a-z0-9]{1,12}$/.test(part) ? `.${part}` : part;
    if (!/^(\.[a-z0-9][a-z0-9.+_-]{0,20}|[a-z]{1,20}\/(\*|[a-z0-9][a-z0-9.+_-]{0,90}))$/.test(token)) return null;
    out.push(token);
  }
  return [...new Set(out)];
}
const accepts = (list, { name, type }) => !list.length || list.some((token) => (token[0] === '.' ? String(name).toLowerCase().endsWith(token)
  : token.endsWith('/*') ? type.startsWith(token.slice(0, -1)) : type === token || (token === 'image/jpg' && type === 'image/jpeg')));

function clipBytes(name, max) {
  if (Buffer.byteLength(name) <= max) return name;
  const ext = P.extname(name).length <= 20 ? P.extname(name) : '';
  let base = Array.from(name.slice(0, name.length - ext.length));
  while (base.length > 1 && Buffer.byteLength(base.join('') + ext) > max) base = base.slice(0, -1);
  return base.join('') + ext;
}

// The name a dropped file or folder gets: the user's, without what could move a cursor, press
// Enter in a terminal or mean something else to this system.
function cleanSegment(name, { platform = process.platform } = {}) {
  let out = String(name).normalize('NFC').replace(HIDDEN, '_').replace(/[\t\n\r\\/]/g, '_').trim();
  if (platform === 'win32') {
    out = out.replace(/[<>:"|?*]/g, '_').replace(/[. ]+$/, '');
    if (WIN_DEVICE.test(out)) out = `_${out}`;
  }
  out = clipBytes(out, NAME_BYTES);
  if (platform === 'win32') out = out.replace(/[. ]+$/, '');
  return safeName(out || 'file', { platform });
}

// "photos/2026/a.png" -> its cleaned segments, or null: no browser sends a way up or an
// absolute path, so one that does is refused and not repaired.
function cleanPath(path, options) {
  if (typeof path !== 'string' || !path || path.length > MAX_REL) return null;
  const parts = path.split('/');
  if (parts.length > MAX_DEPTH || parts.some((p) => !p.trim() || p === '.' || p === '..' || p.includes('\0'))) return null;
  return parts.map((p) => cleanSegment(p, options));
}

module.exports = { typeOf, parseAccept, accepts, cleanSegment, cleanPath, HEAD_BYTES };
