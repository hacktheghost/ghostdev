'use strict';
// The part of YAML that harness frontmatter uses: top-level `key: value` with plain, quoted and
// block scalars, flow and block lists. Anything else (nested maps) is kept as written and not
// interpreted, and rewriting one field leaves every other byte alone.

// A "key: value" line -> [line, key, value or undefined], or null. Written out by hand: as one
// regular expression its lazy parts take quadratic time on a long run of blanks.
const QUOTED_KEY = /^(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*')/;
const PLAIN_KEY = /^(?:[^\s:#'"\[\]{}&*!|>%@`?,-]|-[^\s:])/;
const blank = (c) => c === ' ' || c === '\t';
function trimBlanks(text) {
  let from = 0, to = text.length;
  while (from < to && blank(text[from])) from++;
  while (to > from && blank(text[to - 1])) to--;
  return text.slice(from, to);
}
function keyLine(line) {
  const quotedKey = QUOTED_KEY.exec(line);
  let key, colon;
  if (quotedKey) {
    key = quotedKey[0];
    colon = key.length;
    while (blank(line[colon])) colon++;
    if (line[colon] !== ':') return null;
  } else {
    if (!PLAIN_KEY.test(line)) return null;
    colon = line.indexOf(':');
    if (colon < 0) return null;
    key = line.slice(0, colon);
    while (key.length > 1 && blank(key[key.length - 1])) key = key.slice(0, -1);
  }
  const rest = line.slice(colon + 1);
  if (trimBlanks(rest) === '') return [line, key, rest === '' ? undefined : ''];
  if (!blank(rest[0]) || /[\n\r\u2028\u2029]/.test(rest)) return null;
  return [line, key, trimBlanks(rest)];
}
const ESCAPES = { n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\', '/': '/', 0: '\0' };

const problem = (severity, code, message, line, params) => Object.assign({ severity, code, message, line }, params && { params });

// Reads a quoted scalar starting at `text[0]`; returns { value, rest } or null when unterminated.
function quoted(text) {
  const quote = text[0];
  let value = '';
  for (let i = 1; i < text.length; i++) {
    const c = text[i];
    if (quote === '"' && c === '\\') {
      const code = text[i + 1];
      const hex = code === 'x' ? 2 : code === 'u' ? 4 : code === 'U' ? 8 : 0;
      if (hex) {
        value += String.fromCodePoint(parseInt(text.slice(i + 2, i + 2 + hex), 16) || 0);
        i += hex + 1;
      } else {
        value += ESCAPES[code] !== undefined ? ESCAPES[code] : `\\${code}`;
        i++;
      }
    } else if (c === quote) {
      if (quote === "'" && text[i + 1] === "'") { value += "'"; i++; continue; }
      return { value, rest: text.slice(i + 1) };
    } else value += c;
  }
  return null;
}

const trailing = (rest) => rest.trim() === '' || /^\s+#/.test(rest);

// A plain scalar: what it means, and what YAML would make of it that the author may not expect.
function plain(raw, line, problems) {
  let text = raw;
  const comment = /(^|[ \t])#/.exec(text);
  if (comment) {
    problems.push(problem('warning', 'yaml-comment', 'YAML reads the text after " #" as a comment; quote the value to keep it', line));
    text = text.slice(0, comment.index);
  }
  text = text.trim();
  if (/:([ \t]|$)/.test(text)) {
    // Claude Code retries with quotes when this fails to parse; strict YAML readers do not.
    problems.push(problem('warning', 'yaml-colon', 'standard YAML rejects ": " in an unquoted value; quote it', line));
  }
  if (text === '' || text === '~' || /^null$/i.test(text)) return null;
  if (/^(true|false)$/i.test(text)) return text.toLowerCase() === 'true';
  if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text);
  return text;
}

// One scalar that fits on a line (a list item, or the value after "key:").
function scalar(raw, line, problems) {
  if (raw[0] === '"' || raw[0] === "'") {
    const read = quoted(raw);
    if (!read) {
      problems.push(problem('error', 'yaml-quote', 'a quoted value is not closed', line));
      return undefined;
    }
    if (!trailing(read.rest)) problems.push(problem('error', 'yaml-trailing', 'unexpected text after the closing quote', line));
    return read.value;
  }
  if (/^[&*]/.test(raw)) {
    problems.push(problem('error', 'yaml-alias', 'a value starting with & or * is a YAML anchor; quote it', line));
    return undefined;
  }
  if (/^[@`%!|>]/.test(raw) || /^[-?](\s|$)/.test(raw)) {
    problems.push(problem('error', 'yaml-reserved', 'a value cannot start with this character; quote it', line));
    return undefined;
  }
  return plain(raw, line, problems);
}

// "[a, 'b, c', d]" (the closing bracket included).
function flowList(text, line, problems) {
  const items = [];
  let rest = text.slice(1).trimStart();
  for (;;) {
    if (rest[0] === ']') break;
    let value;
    if (rest[0] === '"' || rest[0] === "'") {
      const read = quoted(rest);
      if (!read) break;
      ({ value } = read);
      rest = read.rest.trimStart();
    } else {
      const end = rest.search(/[,\]]/);
      if (end < 0) break;
      value = plain(rest.slice(0, end), line, problems);
      rest = rest.slice(end);
    }
    items.push(value);
    if (rest[0] === ',') rest = rest.slice(1).trimStart();
    else if (rest[0] !== ']') break;
  }
  if (rest[0] !== ']' || !trailing(rest.slice(1))) {
    problems.push(problem('error', 'yaml-list', 'a [list] is not closed properly', line));
    return undefined;
  }
  return items;
}

function blockScalar(style, lines) {
  const indent = Math.min(...lines.filter((l) => l.trim()).map((l) => l.length - l.trimStart().length), 1000);
  const body = lines.map((l) => l.slice(indent));
  while (body.length && !body[body.length - 1].trim()) body.pop();
  if (style[0] === '|') return body.join('\n');
  return body.reduce((out, l, i) => (i === 0 ? l : out + (l === '' || body[i - 1] === '' ? '\n' : ' ') + l), '').replace(/\n\n/g, '\n');
}

// The value of one entry: `inline` after the colon, `below` the lines that belong to it.
function entryValue(inline, below, line, problems) {
  const content = below.filter((l) => l.trim() && !l.trim().startsWith('#'));
  if (/^[|>][+-]?\d?$/.test(inline)) return blockScalar(inline, below);
  if (inline === '' || inline.startsWith('#')) {
    if (!content.length) return null;
    const first = content[0].length - content[0].trimStart().length;
    const items = content.filter((l) => l.length - l.trimStart().length === first);
    // A list of plain or quoted items; lists of maps and nested maps are left uninterpreted.
    if (items.every((l) => /^-(\s|$)/.test(l.trim())) && items.length === content.length &&
        !content.some((l) => /^-\s+[^'"\s][^:]*:(\s|$)/.test(l.trim()))) {
      return items.map((l, i) => scalar(l.trim().slice(1).trim(), line + i + 1, problems));
    }
    return undefined;
  }
  if (inline.startsWith('[')) return flowList([inline, ...content.map((l) => l.trim())].join(' '), line, problems);
  if (inline.startsWith('{')) return undefined;
  if (inline[0] === '"' || inline[0] === "'") return scalar([inline, ...content.map((l) => l.trim())].join(' '), line, problems);
  // A plain scalar may continue on indented lines.
  return scalar([inline, ...content.map((l) => l.trim())].join(' '), line, problems);
}

// { present, fields, keys, entries, body, problems, start, end } for a markdown file. `entries`
// say which lines each key owns; `fields` holds the values that could be read.
function parse(source) {
  const text = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
  const lines = text.split('\n').map((l) => l.replace(/\r$/, ''));
  const problems = [];
  const none = { present: false, fields: {}, entries: [], body: text, problems };
  if (lines[0].trimEnd() !== '---') {
    if (/^\s+---[ \t]*\r?\n/.test(text)) {
      problems.push(problem('error', 'frontmatter-not-first', 'the opening --- must be the first line', 1));
    }
    return none;
  }
  const end = lines.findIndex((l, i) => i > 0 && /^(---|\.\.\.)[ \t]*$/.test(l));
  if (end < 0) {
    problems.push(problem('error', 'frontmatter-unclosed', 'the frontmatter has no closing ---', 1));
    return none;
  }

  const entries = [];
  for (let i = 1; i < end; i++) {
    const l = lines[i];
    const last = entries[entries.length - 1];
    if (!l.trim() || l.startsWith('#')) continue;
    if (/^[ \t]/.test(l) || /^-(\s|$)/.test(l)) {
      if (/^ *\t/.test(l)) problems.push(problem('error', 'yaml-tab', 'YAML does not allow tabs for indentation', i + 1));
      if (last) last.to = i + 1;
      else problems.push(problem('error', 'yaml-line', 'expected "key: value"', i + 1));
      continue;
    }
    const match = keyLine(l);
    if (!match) {
      problems.push(problem('error', 'yaml-line', 'expected "key: value"', i + 1));
      continue;
    }
    const key = /^["']/.test(match[1]) ? quoted(match[1]).value : match[1];
    if (entries.some((e) => e.key === key)) problems.push(problem('error', 'yaml-duplicate', `"${key}" is set twice`, i + 1, { key }));
    entries.push({ key, inline: match[2] || '', from: i, to: i + 1 });
  }

  const fields = Object.create(null);
  for (const e of entries) {
    const value = entryValue(e.inline, lines.slice(e.from + 1, e.to), e.from + 1, problems);
    if (value !== undefined) fields[e.key] = value;
  }
  return { present: true, fields, entries, body: lines.slice(end + 1).join('\n'), problems, end };
}

const PLAIN_SAFE = /^[A-Za-z(][^:#\n\r\t]*[^\s:#]$/;
const emit = (value) => (typeof value !== 'string' ? JSON.stringify(value)
  : PLAIN_SAFE.test(value) && !/^(true|false|null|yes|no|on|off)$/i.test(value) ? value : JSON.stringify(value));

// Rewrites (or adds) one field; every other line stays byte for byte.
function setField(source, key, value) {
  const doc = parse(source);
  if (!doc.present) return `---\n${key}: ${emit(value)}\n---\n\n${source}`;
  const newline = source.includes('\r\n') ? '\r' : '';
  const lines = source.split('\n');
  const entry = doc.entries.find((e) => e.key === key);
  const line = `${key}: ${emit(value)}${newline}`;
  if (entry) lines.splice(entry.from, entry.to - entry.from, line);
  else lines.splice(doc.end, 0, line);
  return lines.join('\n');
}

module.exports = { parse, setField, keyLine };
