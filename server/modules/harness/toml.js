'use strict';
// Tables of a TOML file somebody else keeps (Codex's config.toml): found, added at the end and
// taken out again, with everything else left byte for byte. The file is walked, not understood:
// enough to know where a table begins without being misled by comments and strings of several
// lines. Written here are only flat tables of strings, lists of strings and inline tables of
// strings, and only those are read back.

class TomlError extends Error {}

// The keys of "a.b" or "a.'b c'" starting at `i`: { keys, end }.
function keysAt(text, i) {
  const keys = [];
  for (;;) {
    while (text[i] === ' ' || text[i] === '\t') i++;
    const quote = text[i];
    if (quote === '"' || quote === "'") {
      let end = i + 1;
      while (end < text.length && text[end] !== quote && text[end] !== '\n') end += quote === '"' && text[end] === '\\' ? 2 : 1;
      if (text[end] !== quote) throw new TomlError('a name is not closed');
      const raw = text.slice(i + 1, end);
      if (quote === '"' && raw.includes('\\')) throw new TomlError('a name with escapes');
      keys.push(raw);
      i = end + 1;
    } else {
      const bare = /^[A-Za-z0-9_-]+/.exec(text.slice(i, i + 200));
      if (!bare) throw new TomlError('expected a name');
      keys.push(bare[0]);
      i += bare[0].length;
    }
    while (text[i] === ' ' || text[i] === '\t') i++;
    if (text[i] !== '.') return { keys, end: i };
    i++;
  }
}

// Past the string that starts at `i`.
function stringEnd(text, i) {
  const quote = text[i];
  const long = text.startsWith(quote.repeat(3), i);
  const close = long ? quote.repeat(3) : quote;
  for (let at = i + close.length; at < text.length;) {
    if (quote === '"' && text[at] === '\\') { at += 2; continue; }
    if (text.startsWith(close, at)) {
      at += close.length;
      while (long && text[at] === quote) at++; // up to two more belong to the text
      return at;
    }
    if (!long && text[at] === '\n') break;
    at++;
  }
  throw new TomlError('a string is not closed');
}

const lineEnd = (text, i) => { const at = text.indexOf('\n', i); return at < 0 ? text.length : at; };

/**
 * [{ keys, table, start, end }]: every table header (`table: true`) with where its lines go to,
 * the next header, and every top-level name given a value before the first header or inside a
 * table (keys then start with those of the table).
 */
function walk(text) {
  const found = [];
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0, current = null;
  while (i < text.length) {
    if (/\s/.test(text[i])) { i++; continue; }
    if (text[i] === '#') { i = lineEnd(text, i); continue; }
    if (text[i] === '[') {
      const double = text[i + 1] === '[';
      const { keys, end } = keysAt(text, i + (double ? 2 : 1));
      if (!text.startsWith(double ? ']]' : ']', end)) throw new TomlError('a table name is not closed');
      if (current) current.end = i;
      current = { keys, table: true, list: double, start: i, end: text.length };
      found.push(current);
      i = lineEnd(text, end);
      continue;
    }
    const start = i, name = keysAt(text, i);
    if (text[name.end] !== '=') throw new TomlError('expected =');
    i = name.end + 1;
    // The value: up to the end of its line, outside strings and brackets.
    for (let depth = 0; i < text.length; i++) {
      const c = text[i];
      if (c === '"' || c === "'") { i = stringEnd(text, i) - 1; continue; }
      if (c === '#') { i = lineEnd(text, i) - 1; continue; }
      if (c === '[' || c === '{') depth++;
      else if (c === ']' || c === '}') { if (--depth < 0) throw new TomlError('brackets do not match'); }
      else if (c === '\n' && !depth) break;
      if (i === text.length - 1 && depth) throw new TomlError('a bracket is not closed');
    }
    found.push({ keys: [...(current ? current.keys : []), ...name.keys], table: false, start, end: i });
  }
  return found;
}

// JSON's escapes are TOML's too, but for DEL, which TOML wants escaped.
const quoted = (text) => JSON.stringify(text).replace(/\x7f/g, '\\u007F');
const key = (name) => (/^[A-Za-z0-9_-]+$/.test(name) ? name : quoted(name));
const valueText = (value) => (Array.isArray(value) ? `[${value.map(quoted).join(', ')}]`
  : typeof value === 'string' ? quoted(value)
    : `{ ${Object.entries(value).map(([k, v]) => `${key(k)} = ${quoted(v)}`).join(', ')} }`);

/** `table`: { name: text | [texts] | { name: text } } as the lines of [keys…]. */
const render = (keys, table) => `[${keys.map(key).join('.')}]\n${Object.entries(table).map(([k, v]) => `${key(k)} = ${valueText(v)}\n`).join('')}`;

// The values of a block render() wrote; null when it is anything else.
function readBlock(keys, block) {
  const out = {};
  for (const line of block.replace(/\r\n/g, '\n').trimEnd().split('\n').slice(1)) {
    const m = /^([A-Za-z0-9_-]+) = (.+)$/.exec(line);
    if (!m) return null;
    const json = m[2].startsWith('{') ? m[2].replace(/(^\{ |, )(?:([A-Za-z0-9_-]+)|("(?:[^"\\]|\\.)*")) = ("(?:[^"\\]|\\.)*")/g, (all, before, bare, own, value) => `${before}${own || JSON.stringify(bare)}: ${value}`) : m[2];
    try { out[m[1]] = JSON.parse(json); } catch (e) { return null; }
  }
  return render(keys, out) === `${block.replace(/\r\n/g, '\n').trimEnd()}\n` ? out : null;
}

/**
 * Tables directly below `parent` (a list of keys): Map name -> { table, start, end }; `table` is
 * null for one that is not as render() writes it, or is spread over several places.
 */
function tablesOf(text, parent) {
  const out = new Map();
  for (const item of walk(text)) {
    if (!parent.every((k, i) => item.keys[i] === k)) continue;
    // `mcp_servers = { … }`, or one written as something else than a table.
    if (item.keys.length === parent.length) { if (!item.table || item.list) throw new TomlError(`${parent.join('.')} is not written as tables`); continue; }
    const name = item.keys[parent.length];
    const own = item.table && !item.list && item.keys.length === parent.length + 1;
    const known = out.get(name);
    if (own && !known) out.set(name, { table: readBlock(item.keys, text.slice(item.start, item.end)), start: item.start, end: item.end });
    // Its own lines are inside its block; anything elsewhere, or below it, makes it somebody's.
    else if (!known || item.table || item.start >= known.end) out.set(name, Object.assign({ start: item.start, end: item.end }, known, { table: null }));
  }
  return out;
}

function append(text, keys, table) {
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  const gap = !text ? '' : text.endsWith('\n') ? newline : newline + newline;
  return text + gap + render(keys, table).replace(/\n/g, newline);
}
// With the empty line append() put before it.
function cut(text, { start, end }) {
  const before = text.slice(0, start), after = text.slice(end);
  return after ? before + after : before.replace(/(\r?\n)\r?\n$/, '$1');
}

module.exports = { TomlError, walk, tablesOf, render, append, cut };
