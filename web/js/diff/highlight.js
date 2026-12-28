// Deliberately small syntax colouring: comments, strings, numbers, keywords and a few
// language-specific tokens. Each line is scanned on its own; the only state carried between
// lines is "inside a block comment", which only starts at an unambiguous opener. Anything the
// scanner is unsure about stays uncoloured. Pure; unit-tested.

const words = (s) => new Set(s.split(' '));

const JS_KEYWORDS = words('as async await break case catch class const continue debugger default delete do else enum export extends finally for from function get if implements import in instanceof interface let new of private protected public readonly return set static super switch this throw try type typeof var void while with yield declare namespace abstract satisfies keyof infer');
const LITERALS = words('true false null undefined NaN Infinity None True False nil');

const C_LIKE = { line: ['//'], block: ['/*', '*/'], strings: ['"', "'"] };

const LANGS = {
  js: { ...C_LIKE, strings: ['"', "'", '`'], keywords: JS_KEYWORDS },
  json: { strings: ['"'], keys: true, line: ['//'] },
  py: { line: ['#'], strings: ['"', "'"], keywords: words('and as assert async await break class continue def del elif else except finally for from global if import in is lambda match case nonlocal not or pass raise return try while with yield self') },
  go: { ...C_LIKE, strings: ['"', "'", '`'], keywords: words('break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var') },
  rust: { ...C_LIKE, strings: ['"'], keywords: words('as async await break const continue crate dyn else enum extern fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait type unsafe use where while') },
  java: { ...C_LIKE, keywords: words('abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for goto if implements import instanceof int interface long native new package private protected public return short static strictfp super switch synchronized this throw throws transient try var void volatile while val fun object override data sealed companion') },
  c: { ...C_LIKE, keywords: words('auto break case char const continue default do double else enum extern float for goto if inline int long register return short signed sizeof static struct switch typedef union unsigned void volatile while class namespace template typename public private protected virtual new delete using nullptr bool') },
  sh: { line: ['#'], strings: ['"', "'"], hashNeedsSpace: true, keywords: words('if then else elif fi for while until do done case esac in function return local export readonly set unset shift exit trap source') },
  css: { block: ['/*', '*/'], strings: ['"', "'"], at: true },
  html: { block: ['<!--', '-->'], markup: true },
  yaml: { line: ['#'], strings: ['"', "'"], hashNeedsSpace: true, yaml: true },
  toml: { line: ['#'], strings: ['"', "'"], hashNeedsSpace: true, yaml: true },
  sql: { line: ['--'], block: ['/*', '*/'], strings: ["'"], keywords: words('select from where insert into update delete create table index on join left right inner outer group by order having limit offset values set and or not null primary key references unique alter drop add column as distinct count sum min max avg begin commit rollback SELECT FROM WHERE INSERT INTO UPDATE DELETE CREATE TABLE INDEX ON JOIN LEFT RIGHT INNER OUTER GROUP BY ORDER HAVING LIMIT OFFSET VALUES SET AND OR NOT NULL PRIMARY KEY REFERENCES UNIQUE ALTER DROP ADD COLUMN AS DISTINCT COUNT SUM MIN MAX AVG BEGIN COMMIT ROLLBACK') },
  md: { markdown: true },
};

const EXTENSIONS = {
  js: 'js', mjs: 'js', cjs: 'js', jsx: 'js', ts: 'js', tsx: 'js', mts: 'js', cts: 'js',
  json: 'json', jsonc: 'json',
  py: 'py', pyi: 'py',
  go: 'go', rs: 'rust',
  java: 'java', kt: 'java', kts: 'java',
  c: 'c', h: 'c', cc: 'c', cpp: 'c', hpp: 'c', cxx: 'c', cs: 'c',
  sh: 'sh', bash: 'sh', zsh: 'sh',
  css: 'css', scss: 'css', less: 'css',
  html: 'html', htm: 'html', xml: 'html', svg: 'html', vue: 'html', svelte: 'html',
  yml: 'yaml', yaml: 'yaml', toml: 'toml',
  sql: 'sql',
  md: 'md', markdown: 'md',
};

export function langOf(path) {
  const name = String(path).slice(String(path).lastIndexOf('/') + 1).toLowerCase();
  if (name === 'dockerfile' || name === 'makefile' || name.startsWith('.env') || name === '.gitignore') return 'sh';
  const dot = name.lastIndexOf('.');
  return dot > 0 ? EXTENSIONS[name.slice(dot + 1)] || null : null;
}

const IDENT_START = /[A-Za-z_$]/;
const IDENT = /[A-Za-z0-9_$]/;
const NUMBER = /^(?:0[xXbBoO][0-9a-fA-F_]+|\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?\d+)?)[a-zA-Z%]*/;

export const MAX_LINE = 1_000;

// Returns { spans: [[from, to, class]], block: boolean }. Classes: c comment, s string,
// k keyword, n number or literal, p property / tag name.
export function highlight(text, lang, inBlock = false) {
  const def = LANGS[lang];
  const spans = [];
  if (!def || text.length > MAX_LINE) return { spans, block: false };
  if (def.markdown) return { spans: markdown(text), block: false };
  let i = 0;
  let block = inBlock;
  if (block) {
    const end = text.indexOf(def.block[1]);
    if (end < 0) return { spans: text ? [[0, text.length, 'c']] : spans, block: true };
    i = end + def.block[1].length;
    spans.push([0, i, 'c']);
    block = false;
  } else if (def.block && def.block[0] === '/*' && def.line && def.line[0] === '//' && /^\s*\*(?:\s|\/|$)/.test(text) && !/[;{}]\s*$/.test(text)) {
    // A continuation line of a block comment that opened above the visible lines. Not for CSS,
    // where a leading * is a selector, and not for lines that end like a statement.
    const end = text.indexOf('*/');
    const stop = end < 0 ? text.length : end + 2;
    spans.push([text.indexOf('*'), stop, 'c']);
    if (end < 0) return { spans, block: true };
    i = stop;
  }
  if (def.yaml) {
    const key = /^(\s*(?:- )?)([^\s#'"][^:#]*?)(?=\s*:(?:\s|$))/.exec(text.slice(i));
    if (key) { spans.push([i + key[1].length, i + key[0].length, 'p']); i += key[0].length; }
  }
  while (i < text.length) {
    const ch = text[i];
    if (def.block && text.startsWith(def.block[0], i)) {
      const end = text.indexOf(def.block[1], i + def.block[0].length);
      if (end < 0) { spans.push([i, text.length, 'c']); return { spans, block: true }; }
      spans.push([i, end + def.block[1].length, 'c']);
      i = end + def.block[1].length;
      continue;
    }
    if (def.line && def.line.some((mark) => text.startsWith(mark, i)) && (!def.hashNeedsSpace || i === 0 || /\s/.test(text[i - 1]))) {
      spans.push([i, text.length, 'c']);
      break;
    }
    if (def.markup && ch === '<' && /[A-Za-z/!?]/.test(text[i + 1] || '')) {
      i = tag(text, i, spans);
      continue;
    }
    if (def.strings && def.strings.includes(ch)) {
      // An apostrophe inside a word (Rust lifetimes, prose in comments) is not a string.
      if (ch === "'" && i > 0 && IDENT.test(text[i - 1])) { i += 1; continue; }
      let j = i + 1;
      while (j < text.length && text[j] !== ch) j += text[j] === '\\' ? 2 : 1;
      if (j >= text.length && ch !== '`') { i += 1; continue; } // unterminated: leave it alone
      const end = Math.min(text.length, j + 1);
      const key = def.keys && /^\s*:/.test(text.slice(end));
      spans.push([i, end, key ? 'p' : 's']);
      i = end;
      continue;
    }
    if (def.at && ch === '#') {
      const m = /^#[0-9a-fA-F]{3,8}(?![\w-])/.exec(text.slice(i));
      if (m) { spans.push([i, i + m[0].length, 'n']); i += m[0].length; continue; }
    }
    if (def.at && ch === '@') {
      const m = /^@[a-z-]+/.exec(text.slice(i));
      if (m) { spans.push([i, i + m[0].length, 'k']); i += m[0].length; continue; }
    }
    if (ch >= '0' && ch <= '9' && (i === 0 || !IDENT.test(text[i - 1]))) {
      const m = NUMBER.exec(text.slice(i));
      spans.push([i, i + m[0].length, 'n']);
      i += m[0].length;
      continue;
    }
    if (IDENT_START.test(ch)) {
      let j = i + 1;
      while (j < text.length && IDENT.test(text[j])) j += 1;
      const word = text.slice(i, j);
      // `obj.default` or `{ type: ... }` are property names, not keywords.
      const property = text[i - 1] === '.' || (lang === 'js' && /^\s*:(?!:)/.test(text.slice(j)) && word !== 'default');
      if (def.keywords && def.keywords.has(word) && !property) spans.push([i, j, 'k']);
      else if (LITERALS.has(word) && text[i - 1] !== '.') spans.push([i, j, 'n']);
      i = j;
      continue;
    }
    i += 1;
  }
  return { spans, block };
}

function tag(text, from, spans) {
  const open = /^<\/?!?[A-Za-z][\w:.-]*/.exec(text.slice(from));
  if (!open) return from + 1;
  let i = from + open[0].length;
  spans.push([from, i, 'p']);
  while (i < text.length && text[i] !== '>') {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      const end = text.indexOf(ch, i + 1);
      const stop = end < 0 ? text.length : end + 1;
      spans.push([i, stop, 's']);
      i = stop;
    } else if (IDENT_START.test(ch)) {
      const m = /^[\w:.@-]+/.exec(text.slice(i));
      spans.push([i, i + m[0].length, 'k']);
      i += m[0].length;
    } else i += 1;
  }
  if (text[i] === '>') { spans.push([i, i + 1, 'p']); i += 1; }
  return i;
}

function markdown(text) {
  const heading = /^\s{0,3}#{1,6}\s.*$/.exec(text);
  if (heading) return [[0, text.length, 'p']];
  const spans = [];
  if (/^\s{0,3}(```|~~~)/.test(text)) return [[0, text.length, 'c']];
  const code = /`[^`]+`/g;
  for (let m = code.exec(text); m; m = code.exec(text)) spans.push([m.index, m.index + m[0].length, 's']);
  const bullet = /^\s*(?:[-*+]|\d+\.)\s/.exec(text);
  if (bullet) spans.unshift([0, bullet[0].length, 'k']);
  return spans.sort((a, b) => a[0] - b[0]);
}
