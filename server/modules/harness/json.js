'use strict';
// A strict JSON reader that keeps the position of everything, and edits that splice new text into
// the original, so unknown keys, their order and the formatting stay as the user wrote them.

class JsonError extends Error {
  // Never quotes the document: it may hold secrets.
  constructor(message, text, offset) {
    super(message);
    const before = text.slice(0, offset);
    this.line = before.split('\n').length;
    this.column = offset - before.lastIndexOf('\n');
  }
}

const STRING = /"[^"\\\x00-\x1f]*(?:\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4})[^"\\\x00-\x1f]*)*"/y;
const SCALAR = /true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

// Nodes: { type, start, end, members? }; a member is { key?, start, end, value: node }.
function parse(text) {
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const fail = (message) => { throw new JsonError(message, text, i); };
  const skip = () => {
    while (i < text.length && ' \t\r\n'.includes(text[i])) i++;
    if (text[i] === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) fail('comments are not allowed in JSON');
  };
  const take = (pattern) => {
    pattern.lastIndex = i;
    const match = pattern.exec(text);
    if (match) i += match[0].length;
    return match && match[0];
  };

  function container(depth, start, close, object) {
    const node = { type: object ? 'object' : 'array', start, end: 0, members: [] };
    i++;
    skip();
    while (text[i] !== close) {
      const member = { start: i };
      if (object) {
        const key = take(STRING);
        if (key === null) fail('expected a property name in double quotes');
        member.key = JSON.parse(key);
        skip();
        if (text[i] !== ':') fail("expected ':'");
        i++;
      }
      member.value = value(depth + 1);
      member.end = member.value.end;
      node.members.push(member);
      skip();
      if (text[i] === ',') {
        i++;
        skip();
        if (text[i] === close) fail('a comma before the closing bracket is not allowed');
      } else if (text[i] !== close) fail(`expected ',' or '${close}'`);
    }
    node.end = ++i;
    return node;
  }

  function value(depth) {
    if (depth > 100) fail('nested too deeply');
    skip();
    const start = i;
    if (text[i] === '{') return container(depth, start, '}', true);
    if (text[i] === '[') return container(depth, start, ']', false);
    if (text[i] === '"') {
      if (take(STRING) === null) fail('unterminated or invalid string');
      return { type: 'string', start, end: i };
    }
    if (take(SCALAR) === null) fail(i >= text.length ? 'unexpected end of file' : 'unexpected character');
    return { type: 'scalar', start, end: i };
  }

  const root = value(0);
  skip();
  if (i < text.length) fail('unexpected text after the JSON value');
  return root;
}

const valueOf = (text, node) => JSON.parse(text.slice(node.start, node.end));

// The member `key` of an object (the last one, as JSON.parse takes it) or item `key` of an array.
function memberOf(node, key) {
  if (node.type === 'array') return node.members[key] || null;
  if (node.type !== 'object') return null;
  for (let i = node.members.length - 1; i >= 0; i--) if (node.members[i].key === key) return node.members[i];
  return null;
}

function find(text, path) {
  let node = parse(text);
  for (const key of path) {
    const member = memberOf(node, key);
    if (!member) return null;
    node = member.value;
  }
  return node;
}

function get(text, path) {
  const node = find(text, path);
  return node ? valueOf(text, node) : undefined;
}

function styleOf(text) {
  const indented = /\n([ \t]+)\S/.exec(text);
  return { unit: indented ? indented[1] : '  ', newline: text.includes('\r\n') ? '\r\n' : '\n' };
}

const indentAt = (text, pos) => /^[ \t]*/.exec(text.slice(text.lastIndexOf('\n', pos - 1) + 1, pos))[0];
const splice = (text, from, to, insert) => text.slice(0, from) + insert + text.slice(to);

function render(value, style, indent, inline) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  const list = Array.isArray(value);
  const entries = list ? value.map((v) => ['', v]) : Object.entries(value).map(([k, v]) => [`${JSON.stringify(k)}: `, v]);
  const [open, close] = list ? ['[', ']'] : ['{', '}'];
  if (!entries.length) return open + close;
  if (inline) {
    const body = entries.map(([k, v]) => k + render(v, style, indent, true)).join(', ');
    return list ? `[${body}]` : `{ ${body} }`;
  }
  const inner = indent + style.unit;
  const body = entries.map(([k, v]) => inner + k + render(v, style, inner, false)).join(`,${style.newline}`);
  return `${open}${style.newline}${body}${style.newline}${indent}${close}`;
}

// Appends a property (or, to an array, an item) in the style of what is already there.
function append(text, node, key, value) {
  const style = styleOf(text);
  const prefix = node.type === 'object' ? `${JSON.stringify(key)}: ` : '';
  const outer = indentAt(text, node.start);
  const last = node.members[node.members.length - 1];
  if (!last) {
    // An empty [] or {} with more after it on its line sits in something written on one line.
    const rest = text.slice(node.end).split('\n', 1)[0];
    if (!/^[ \t]*,?[ \t\r]*$/.test(rest)) return splice(text, node.start, node.end, render(node.type === 'object' ? { [key]: value } : [value], style, outer, true));
    const [open, close] = node.type === 'object' ? ['{', '}'] : ['[', ']'];
    const inner = outer + style.unit;
    return splice(text, node.start, node.end,
      `${open}${style.newline}${inner}${prefix}${render(value, style, inner, false)}${style.newline}${outer}${close}`);
  }
  if (!text.slice(node.start, node.end).includes('\n')) return splice(text, last.end, last.end, `, ${prefix}${render(value, style, outer, true)}`);
  const inner = indentAt(text, last.start);
  return splice(text, last.end, last.end, `,${style.newline}${inner}${prefix}${render(value, style, inner, false)}`);
}

const nest = (keys, value) => keys.reduceRight((inner, key) => ({ [key]: inner }), value);

// Sets the value at `path`, creating the objects on the way. Returns the new text.
function set(text, path, value) {
  let node = parse(text);
  for (let depth = 0; depth < path.length; depth++) {
    const member = memberOf(node, path[depth]);
    if (!member) return append(text, node, path[depth], nest(path.slice(depth + 1), value));
    node = member.value;
    // Something that cannot hold the rest of the path is replaced as a whole.
    if (depth < path.length - 1 && node.type !== 'object' && node.type !== 'array') {
      value = nest(path.slice(depth + 1), value);
      break;
    }
  }
  const inline = !text.slice(node.start, node.end).includes('\n') && !(node.members && !node.members.length);
  return splice(text, node.start, node.end, render(value, styleOf(text), indentAt(text, node.start), inline));
}

// Appends to the array at `path`, creating it when missing.
function push(text, path, value) {
  const node = find(text, path);
  return node && node.type === 'array' ? append(text, node, null, value) : set(text, path, [value]);
}

function remove(text, path) {
  const parent = find(text, path.slice(0, -1));
  const member = parent && memberOf(parent, path[path.length - 1]);
  if (!member) return text;
  const { members } = parent;
  const at = members.indexOf(member);
  let from = parent.start + 1, to = parent.end - 1;
  if (at < members.length - 1) [from, to] = [member.start, members[at + 1].start];
  else if (at > 0) [from, to] = [members[at - 1].end, member.end];
  const out = splice(text, from, to, '');
  // A duplicated property would otherwise take its place.
  return parent.type === 'object' ? remove(out, path) : out;
}

module.exports = { JsonError, parse, valueOf, memberOf, find, get, set, push, remove };
