'use strict';
// Matching for project search and replace: the pattern, the matches of a text and the text with
// them replaced. Pure, so the search, its preview and the replacement always agree; it runs in a
// worker (search-worker.js) because a pattern can take arbitrarily long.

const MAX_QUERY = 1000;
const MAX_REPLACEMENT = 10000;
const PREVIEW_BEFORE = 60; // characters of the line shown before a match
const PREVIEW = 240; // and in all

const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// { query, regex, matchCase, word } as the routes take it. Throws an Error with `invalid` set
// when the query cannot be used.
function compile(spec) {
  const { query } = spec;
  const refuse = (message) => Object.assign(new Error(message), { invalid: true });
  if (typeof query !== 'string' || !query) throw refuse('a search text is required');
  if (query.length > MAX_QUERY) throw refuse(`the search text is too long (${MAX_QUERY} characters at most)`);
  if (/[\0\n\r]/.test(query)) throw refuse('the search text must be one line');
  let source = spec.regex ? query : escape(query);
  if (spec.word) source = `\\b(?:${source})\\b`;
  try { return new RegExp(source, spec.matchCase ? 'g' : 'gi'); }
  catch (e) { throw refuse(`invalid regular expression: ${e.message.replace(/^Invalid regular expression: /, '')}`); }
}

function checkReplacement(value) {
  if (typeof value !== 'string' || value.length > MAX_REPLACEMENT || /[\0\n\r]/.test(value)) {
    throw Object.assign(new Error('the replacement must be one line of text'), { invalid: true });
  }
  return value;
}

// What String.prototype.replace would put in place of the match `m` of `line`.
function expand(template, m, line) {
  return template.replace(/\$(\$|&|`|'|\d{1,2}|<[^>]*>)/g, (all, key) => {
    if (key === '$') return '$';
    if (key === '&') return m[0];
    if (key === '`') return line.slice(0, m.index);
    if (key === "'") return line.slice(m.index + m[0].length);
    if (key[0] === '<') return m.groups ? m.groups[key.slice(1, -1)] ?? '' : all;
    const n = Number(key);
    if (n >= 1 && n < m.length) return m[n] ?? '';
    const first = Number(key[0]); // "$12" with one group is group 1 followed by "2"
    return key.length === 2 && first >= 1 && first < m.length ? (m[first] ?? '') + key[1] : all;
  });
}

// `replacement` is taken literally unless the search is a regular expression.
const substitute = (spec, replacement, m, line) => (spec.regex ? expand(replacement, m, line) : replacement);

// Calls fn(match) for every non-empty match in one line.
function eachMatch(re, line, fn) {
  re.lastIndex = 0;
  for (let m = re.exec(line); m; m = re.exec(line)) {
    if (m[0] === '') { re.lastIndex += 1; continue; }
    if (fn(m) === false) return;
  }
}

// Lines without their terminator; a CRLF file keeps its "\r" aside so that `$` works.
function splitLines(text) {
  return text.split('\n').map((raw) => (raw.endsWith('\r') ? { text: raw.slice(0, -1), cr: true } : { text: raw, cr: false }));
}

// The matches of `text`, in order. At most `limit` are described; `count` is all of them.
// With a `replacement`, each one says what it would become (`to`).
function scan(text, re, spec, { replacement = null, limit = Infinity } = {}) {
  const matches = [];
  let count = 0;
  splitLines(text).forEach((line, i) => {
    eachMatch(re, line.text, (m) => {
      count += 1;
      if (matches.length >= limit) return;
      const start = Math.max(0, m.index - PREVIEW_BEFORE);
      const match = {
        line: i + 1, col: m.index + 1, len: m[0].length,
        text: line.text.slice(start, start + PREVIEW), at: m.index - start
      };
      if (replacement !== null) match.to = substitute(spec, replacement, m, line.text).slice(0, PREVIEW);
      matches.push(match);
    });
  });
  return { count, matches };
}

// `text` with its matches replaced, except those whose index (in scan order) is in `except`.
function rewrite(text, re, spec, replacement, except = new Set()) {
  let index = 0, count = 0;
  const out = splitLines(text).map((line) => {
    let result = '', last = 0;
    eachMatch(re, line.text, (m) => {
      if (!except.has(index++)) {
        result += line.text.slice(last, m.index) + substitute(spec, replacement, m, line.text);
        last = m.index + m[0].length;
        count += 1;
      }
    });
    return result + line.text.slice(last) + (line.cr ? '\r' : '');
  });
  return { text: out.join('\n'), count };
}

module.exports = { compile, checkReplacement, scan, rewrite, expand, MAX_QUERY };
