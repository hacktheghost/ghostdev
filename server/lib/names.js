'use strict';
// Names typed by people -> branch names and directory names.
const { HttpError } = require('./http');

const MAX_NAME = 120;
const SLUG_CHARS = 48;

function cleanName(value, fallback) {
  const name = (typeof value === 'string' ? value : '').replace(/\s+/g, ' ').trim() || fallback || '';
  if (!name) throw new HttpError(400, 'name is required', { code: 'name.required', params: {} });
  if (Array.from(name).length > MAX_NAME) throw new HttpError(400, `name is too long (${MAX_NAME} characters at most)`, { code: 'name.tooLong', params: { max: MAX_NAME } });
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(name)) throw new HttpError(400, 'name may not contain control characters', { code: 'name.control', params: {} });
  return name;
}

// Lowercase, accents removed, letters and digits of any script kept; safe as a git ref
// component and as a file name. Empty when nothing usable remains.
function slug(text) {
  const base = String(text).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').normalize('NFC').toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}_.]+/gu, '-').replace(/\.{2,}/g, '.').replace(/-{2,}/g, '-');
  let out = Array.from(base).slice(0, SLUG_CHARS).join('');
  while (Buffer.byteLength(out) > 120) out = Array.from(out).slice(0, -1).join(''); // long UTF-8 names
  return out.replace(/^[-._]+/, '').replace(/(\.lock)+$/, '').replace(/[-.]+$/, '');
}

// First of name, name-2, name-3 ... that `taken` (async) does not claim.
async function firstFree(name, taken) {
  for (let i = 1; i < 1000; i++) {
    const candidate = i === 1 ? name : `${name}-${i}`;
    if (!await taken(candidate)) return candidate;
  }
  throw new HttpError(409, `too many names like "${name}"`, { code: 'name.tooMany', params: { name } });
}

module.exports = { cleanName, slug, firstFree, MAX_NAME };
