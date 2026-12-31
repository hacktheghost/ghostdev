'use strict';
// The YAML people and agents write a crew in: maps, lists, plain and quoted values, blocks of text
// (| and >), [lists] and {maps} on one line. No anchors, tags, or several documents: those are refused
// with the line they are on, never guessed. Also JSON, which is what most agents write.
// Lines may end in CRLF and the text may begin with a byte order mark.

class YamlError extends Error {
  constructor(message, line) { super(`line ${line}: ${message}`); this.line = line; }
}
const MAX_DEPTH = 12, MAX_LINES = 5000;
const ESCAPES = { n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\', '/': '/', 0: '\0' };
const KEY = /^(?:"((?:[^"\\]|\\.)*)"|'((?:[^']|'')*)'|([^\s#'"[\]{}&*!|>%@`,-][^#:]*|-[^\s:][^#:]*))\s*:(?=\s|$)/;
const set = (map, key, value, line) => {
  if (Object.prototype.hasOwnProperty.call(map, key)) throw new YamlError(`"${key}" is there twice`, line);
  Object.defineProperty(map, key, { value, enumerable: true, writable: true, configurable: true }); // also for "__proto__"
};

// A value on one line, read from `text` at `at`: { value, at }. `flow`: inside [ ] or { }.
function value(text, at, line, flow, depth) {
  if (depth > MAX_DEPTH) throw new YamlError('nested too deep', line);
  const skip = () => { while (text[at] === ' ' || text[at] === '\t' || (flow && text[at] === '\n')) at++; };
  skip();
  const c = text[at];
  if (c === '"' || c === "'") {
    let out = '';
    for (let i = at + 1; i < text.length; i++) {
      const ch = text[i];
      if (c === '"' && ch === '\\') {
        const code = text[++i], hex = { x: 2, u: 4 }[code];
        if (hex) { out += String.fromCharCode(parseInt(text.slice(i + 1, i + 1 + hex), 16) || 0); i += hex; }
        else if (code in ESCAPES) out += ESCAPES[code];
        else throw new YamlError(`"\\${code}" means nothing between double quotes: use single quotes for a Windows path`, line);
      } else if (ch === c) {
        if (c === "'" && text[i + 1] === "'") { out += "'"; i++; continue; }
        return { value: out, at: i + 1 };
      } else out += ch;
    }
    throw new YamlError('a quoted value is not closed', line);
  }
  if (c === '[' || c === '{') {
    const list = c === '[', out = list ? [] : {}, end = list ? ']' : '}';
    at++;
    for (;;) {
      while (/[\s]/.test(text[at] || '')) at++;
      if (text[at] === end) return { value: out, at: at + 1 };
      if (at >= text.length) throw new YamlError(`a ${c} is not closed`, line);
      if (list) { const read = value(text, at, line, true, depth + 1); out.push(read.value); at = read.at; } else {
        const m = KEY.exec(text.slice(at)) || /^("(?:[^"\\]|\\.)*")\s*:/.exec(text.slice(at));
        if (!m) throw new YamlError('expected "key: value" between { and }', line);
        const key = m[1] !== undefined ? m[1].replace(/^"|"$/g, '') : m[2] !== undefined ? m[2] : m[3].trim();
        const read = value(text, at + m[0].length, line, true, depth + 1);
        set(out, key, read.value, line);
        at = read.at;
      }
      while (/[\s]/.test(text[at] || '')) at++;
      if (text[at] === ',') at++;
      else if (text[at] !== end) throw new YamlError(`expected "," or "${end}"`, line);
    }
  }
  if (c === '&' || c === '*' || c === '!') throw new YamlError(`"${c}" (anchors and tags) is not supported: put the value between quotes`, line);
  if (c === '@' || c === '`' || c === '%') throw new YamlError(`a value cannot start with "${c}": put it between quotes`, line);
  let end = at;
  while (end < text.length && !(flow && /[,\]}\n]/.test(text[end])) && !(text[end] === '#' && (end === at || /\s/.test(text[end - 1])))) end++;
  const plain = text.slice(at, end).trim();
  if (plain === '' || plain === '~' || plain === 'null') return { value: null, at: end };
  if (plain === 'true' || plain === 'false') return { value: plain === 'true', at: end };
  return { value: /^-?\d{1,15}(\.\d+)?$/.test(plain) ? Number(plain) : plain, at: end };
}

function parseYaml(source) {
  const lines = source.split('\n');
  if (lines.length > MAX_LINES) throw new YamlError(`more than ${MAX_LINES} lines`, MAX_LINES);
  const indentOf = (l) => l.length - l.trimStart().length;
  const empty = (l) => !l.trim() || l.trimStart().startsWith('#');
  let i = 0;
  const next = () => { while (i < lines.length && empty(lines[i])) i++; return i < lines.length; };
  const rest = (text, at) => { const after = text.slice(at).trim(); if (after && !after.startsWith('#')) throw new YamlError(`"${after.slice(0, 40)}" was not expected here`, i + 1); };

  function block(style, parent) { // | or >
    const own = [];
    i++;
    while (i < lines.length && (!lines[i].trim() || indentOf(lines[i]) > parent)) own.push(lines[i++]);
    while (own.length && !own[own.length - 1].trim()) own.pop();
    const base = Math.min(...own.filter((l) => l.trim()).map(indentOf), 1000);
    const text = own.map((l) => l.slice(base));
    return style === '|' ? text.join('\n') : text.join('\n').replace(/([^\n])\n(?=[^\n ])/g, '$1 ').replace(/\n\n/g, '\n');
  }

  // What follows "key:" or "- " on line i; its line is consumed.
  function after(text, indent, depth) {
    const t = text.trim();
    const style = /^([|>])[+-]?\d?\s*(#.*)?$/.exec(t);
    if (style) return block(style[1], indent);
    if (!t || t.startsWith('#')) {
      i++;
      if (!next()) return null;
      const deeper = indentOf(lines[i]);
      // A list may stand at the indentation of its key.
      if (deeper > indent || (deeper === indent && /^-(\s|$)/.test(lines[i].trim()) && !/^\s*-(\s|$)/.test(text))) return node(deeper, depth + 1);
      return null;
    }
    let whole = t;
    if (t[0] === '[' || t[0] === '{') { // may go on over several lines
      for (;;) {
        try { const read = value(whole, 0, i + 1, false, depth); rest(whole, read.at); i++; return read.value; }
        catch (e) { if (!/is not closed|expected "[,k]/.test(e.message) || i + 1 >= lines.length || whole.length > 100000) throw e; whole += `\n${lines[++i].replace(/(^|\s)#.*$/, '')}`; }
      }
    }
    if (t[0] === '"' || t[0] === "'") { const read = value(t, 0, i + 1, false, depth); rest(t, read.at); i++; return read.value; }
    const one = value(t, 0, i + 1, false, depth).value;
    i++;
    // A plain value may go on, further in.
    const more = [];
    while (i < lines.length && lines[i].trim() && indentOf(lines[i]) > indent && typeof one === 'string') {
      if (KEY.test(lines[i].trim())) throw new YamlError('this line is indented more than the ones it belongs to', i + 1);
      more.push(lines[i++].trim());
    }
    return more.length ? [one, ...more].join(' ') : one;
  }

  function node(indent, depth) {
    if (depth > MAX_DEPTH) throw new YamlError('nested too deep', i + 1);
    const list = /^-(\s|$)/.test(lines[i].trim());
    const out = list ? [] : {};
    while (next()) {
      const l = lines[i], at = indentOf(l);
      if (/^\s*\t/.test(l)) throw new YamlError('indent with spaces, not tabs', i + 1);
      if (at < indent) break;
      if (at > indent) throw new YamlError('this line is indented more than the ones it belongs to', i + 1);
      const text = l.slice(at);
      const item = /^-(\s+|$)/.exec(text);
      if (list) {
        if (!item) break;
        const own = text.slice(item[0].length);
        if (KEY.test(own)) { // a map that begins on the line of its dash
          lines[i] = ' '.repeat(at + item[0].length) + own;
          out.push(node(at + item[0].length, depth + 1));
        } else out.push(after(own, at, depth));
        continue;
      }
      if (item) break;
      const m = KEY.exec(text);
      if (!m) throw new YamlError('expected "key: value"', i + 1);
      const line = i + 1;
      const key = m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2].replace(/''/g, "'") : m[3].trim();
      set(out, key, after(text.slice(m[0].length), at, depth), line);
    }
    return out;
  }

  if (!next()) return null;
  if (/^---(\s|$)/.test(lines[i])) { lines[i] = lines[i].slice(3); next(); }
  if (i >= lines.length) return null;
  if (/^\s*[[{]/.test(lines[i])) { const v = after(lines[i], -1, 0); if (next() && !/^(---|\.\.\.)/.test(lines[i])) throw new YamlError('something follows the value', i + 1); return v; }
  const out = node(indentOf(lines[i]), 0);
  if (next() && !/^\.\.\.\s*$/.test(lines[i])) throw new YamlError(/^---/.test(lines[i]) ? 'one document at a time' : 'expected "key: value"', i + 1);
  return out;
}

// JSON when it is JSON, else YAML.
function parse(source) {
  const text = String(source).replace(/^\ufeff/, '').replace(/\r\n?/g, '\n');
  if (/^\s*[[{]/.test(text)) { try { return JSON.parse(text); } catch (e) { if (/^\s*[[{]\s*"/.test(text)) { try { return parseYaml(text); } catch (x) { throw new YamlError(e.message, 1); } } } }
  return parseYaml(text);
}

// ---- the TOML of an agent file: top-level keys with strings, numbers, booleans and lists of them ----

function parseToml(source) {
  const text = String(source).replace(/^\ufeff/, '').replace(/\r\n?/g, '\n');
  const out = {};
  let at = 0, table = '';
  const lineOf = () => text.slice(0, at).split('\n').length;
  while (at < text.length) {
    const ws = /^[\s]*(#[^\n]*)?/.exec(text.slice(at));
    if (ws[0]) { at += ws[0].length; continue; }
    const head = /^\[\[?([^\]\n]+)\]\]?[^\n]*/.exec(text.slice(at));
    if (head) { table = `${head[1].trim()}.`; at += head[0].length; continue; }
    const key = /^([A-Za-z0-9_.-]+|"[^"\n]*"|'[^'\n]*')[ \t]*=[ \t]*/.exec(text.slice(at));
    if (!key) throw new YamlError('expected "key = value"', lineOf());
    at += key[0].length;
    const name = table + key[1].replace(/^["']|["']$/g, '');
    const long = /^("""|''')/.exec(text.slice(at));
    let read;
    if (long) {
      let end = at + 3;
      while (end < text.length && !text.startsWith(long[1], end)) end += long[1] === '"""' && text[end] === '\\' ? 2 : 1;
      if (end >= text.length) throw new YamlError('a text of several lines is not closed', lineOf());
      while (text[end + 3] === long[1][0]) end++; // quotes that belong to the text
      let body = text.slice(at + 3, end).replace(/^\n/, '');
      if (long[1] === '"""') body = body.replace(/\\\n\s*/g, '').replace(/\\(u[0-9a-fA-F]{4}|.)/g, (m, c) => (c.length > 1 ? String.fromCharCode(parseInt(c.slice(1), 16)) : c in ESCAPES ? ESCAPES[c] : m));
      read = { value: body, at: end + 3 };
    } else if (text[at] === "'") {
      const end = text.indexOf("'", at + 1);
      if (end < 0) throw new YamlError('a quoted value is not closed', lineOf());
      read = { value: text.slice(at + 1, end), at: end + 1 };
    } else if (text[at] === '"' || text[at] === '[' || text[at] === '{') {
      if (text[at] === '{') { read = { value: null, at: (text.indexOf('\n', at) + 1 || text.length + 1) - 1 }; } // of no use here
      else read = value(text, at, lineOf(), false, 0);
    } else {
      const end = (text.indexOf('\n', at) + 1 || text.length + 1) - 1;
      read = { value: value(text.slice(at, end), 0, lineOf(), false, 0).value, at: end };
    }
    if (!(name in out)) Object.defineProperty(out, name, { value: read.value, enumerable: true, writable: true, configurable: true });
    at = read.at;
  }
  return out;
}

module.exports = { parse, parseYaml, parseToml, YamlError };
