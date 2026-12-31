'use strict';
// Text on its way to a browser: bounded, without what looks like a secret (shared/redact.js) and
// without the control characters that could rewrite what the reader sees.
const { redact, summaryLine } = require('../shared/redact');

const PIECE = 3500; // redact() looks at 4000 characters at most
// Everything below a space except tab and newline, C1, zero-width and bidi controls.
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]+/g;
const SECRET_KEY = /password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential|authorization|cookie/i;

const str = (value) => (typeof value === 'string' ? value : '');
const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const obj = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});

// Redacts text of any length, in pieces cut at line ends where there is one.
function redactLong(text) {
  const s = String(text === undefined || text === null ? '' : text);
  if (s.length <= PIECE) return redact(s);
  const out = [];
  for (let at = 0; at < s.length;) {
    let end = Math.min(at + PIECE, s.length);
    if (end < s.length) {
      const nl = s.lastIndexOf('\n', end);
      if (nl > at + PIECE / 2) end = nl + 1;
    }
    out.push(redact(s.slice(at, end)));
    at = end;
  }
  return out.join('');
}

// { text, chars, truncated }: at most `max` characters of `value`, keeping its line breaks.
// Redaction runs before the cut, so half a secret is not left at the end.
function clip(value, max) {
  const s = str(value);
  const safe = redactLong(s.length > max + 400 ? s.slice(0, max + 400) : s).replace(CONTROL, ' ');
  const truncated = s.length > max;
  return { text: truncated ? safe.slice(0, max) : safe, chars: s.length, truncated };
}

const line = (value, max) => summaryLine(str(value), max);

// A copy of a JSON value for display: strings clipped to `max`, values under a key that names
// a secret replaced, size bounded. `state.truncated` says whether anything was cut.
function scrub(value, max, state = { truncated: false, budget: 2000 }, depth = 0, key = '') {
  if (typeof value === 'string') {
    if (key && SECRET_KEY.test(key) && value) return '***';
    const c = clip(value, max);
    if (c.truncated) state.truncated = true;
    return c.text;
  }
  if (value === null || typeof value !== 'object') return value === undefined ? null : value;
  if (depth >= 6 || state.budget <= 0) { state.truncated = true; return Array.isArray(value) ? '[…]' : '{…}'; }
  if (Array.isArray(value)) {
    if (value.length > 200) state.truncated = true;
    return value.slice(0, 200).map((v) => { state.budget--; return scrub(v, max, state, depth + 1, key); });
  }
  const out = {};
  for (const k of Object.keys(value)) {
    if (state.budget-- <= 0) { state.truncated = true; break; }
    out[line(k, 80)] = scrub(value[k], max, state, depth + 1, k);
  }
  return out;
}

// The top level of a tool input as short one-line values: enough for a row in a list.
function brief(input, { keys = 12, max = 200 } = {}) {
  const out = {};
  for (const k of Object.keys(obj(input)).slice(0, keys)) {
    const v = input[k];
    if (typeof v === 'string') out[line(k, 60)] = SECRET_KEY.test(k) && v ? '***' : line(v, max);
    else if (v === null || typeof v !== 'object') out[line(k, 60)] = v;
    else out[line(k, 60)] = Array.isArray(v) ? `[${v.length} items]` : '{…}';
  }
  return out;
}

module.exports = { redactLong, clip, line, scrub, brief, str, num, obj };
