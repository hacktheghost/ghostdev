'use strict';
/*
 * Markdown to HTML for the pages of artifacts. What an agent wrote is never markup here: every
 * character of it is escaped, raw HTML included, and the only tags are the ones this file writes.
 * Links go to http, https, mailto or a heading of the same page; pictures only from data: URLs
 * (the page's policy loads nothing from elsewhere). The common subset: headings, paragraphs,
 * emphasis, code, lists (nested, with check boxes), quotes, tables, rules, links.
 */
const MAX_DEPTH = 12;       // of quotes and lists inside each other
const INLINE_DEPTH = 8;     // of emphasis inside emphasis

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escape = (text) => String(text).replace(/[&<>"']/g, (c) => ESCAPES[c]);

const slug = (text) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').slice(0, 80);

const EXTERNAL = /^(https?:\/\/|mailto:)[^\s<>"\\]+$/i;
const PICTURE = /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/;

function link(url, inner) {
  if (EXTERNAL.test(url)) return `<a href="${escape(url)}" target="_blank" rel="noopener noreferrer">${inner}</a>`;
  if (/^#[^\s<>"\\]+$/.test(url)) return `<a href="${escape(url)}">${inner}</a>`;
  return inner; // a path of the workspace, javascript:, anything else: the text alone
}

// The "]" of every "[", in one pass.
function brackets(text) {
  const pairs = new Map(), open = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === '[') open.push(i);
    else if (text[i] === ']' && open.length) pairs.set(open.pop(), i);
  }
  return pairs;
}

// "`` `a` ``" keeps its backticks apart with a space that is not part of the code.
const unpad = (code) => (code.length > 2 && code[0] === ' ' && code[code.length - 1] === ' ' && code.trim() ? code.slice(1, -1) : code);

// Linear in the text: what was looked for once and not found is not looked for again.
function inline(text, depth = 0) {
  if (depth >= INLINE_DEPTH) return escape(text);
  const pairs = text.includes('[') ? brackets(text) : null;
  const missing = new Set();
  const find = (mark, from) => {
    if (missing.has(mark)) return -1;
    const at = text.indexOf(mark, from);
    if (at < 0) missing.add(mark);
    return at;
  };
  let out = '', plain = 0, i = 0;
  const flush = (to) => { out += escape(text.slice(plain, to)); };
  const put = (html, next) => { flush(i); out += html; i = next; plain = next; };
  while (i < text.length) {
    const c = text[i];
    if (c === '\\' && i + 1 < text.length) {
      if (text[i + 1] === '\n') put('<br>\n', i + 2);
      else if (/[!-/:-@[-`{-~]/.test(text[i + 1])) put(escape(text[i + 1]), i + 2);
      else i++;
    } else if (c === '`') {
      let run = 1;
      while (text[i + run] === '`') run++;
      const mark = '`'.repeat(run);
      let end = find(mark, i + run);
      // A longer run is another mark.
      while (end >= 0 && (text[end + run] === '`' || text[end - 1] === '`')) {
        let next = end;
        while (text[next] === '`') next++;
        end = find(mark, next);
      }
      if (end < 0) i += run;
      else put(`<code>${escape(unpad(text.slice(i + run, end).replace(/\n/g, ' ')))}</code>`, end + run);
    } else if (c === '[' || (c === '!' && text[i + 1] === '[')) {
      const at = c === '!' ? i + 1 : i;
      const close = pairs.get(at);
      const paren = close !== undefined && text[close + 1] === '(' ? find(')', close + 2) : -1;
      if (paren < 0) { i++; continue; }
      const label = text.slice(at + 1, close);
      const url = text.slice(close + 2, paren).trim().split(/\s/)[0].replace(/^<|>$/g, '');
      if (c === '!') put(PICTURE.test(url) ? `<img src="${url}" alt="${escape(label)}">` : escape(label ? `[${label}]` : ''), paren + 1);
      else put(link(url, inline(label, depth + 1)), paren + 1);
    } else if (c === '*' || c === '_' || c === '~') {
      const double = text[i + 1] === c;
      const mark = double ? c + c : c;
      const after = text[i + mark.length];
      // "a * b", snake_case and a lone "~" are not emphasis.
      const opens = after && !/\s/.test(after) && !(c === '_' && /[\p{L}\p{N}]/u.test(text[i - 1] || '')) && (c !== '~' || double);
      let end = opens ? find(mark, i + mark.length + 1) : -1;
      if (double) { if (end >= 0 && text[end + 2] === c && text[i + 2] === c) end++; } // ***both***
      else while (end >= 0 && text[end + 1] === c) end = text[end + 2] === c ? end + 2 : find(mark, end + 2); // *one **two** one*
      if (end < 0 || /\s/.test(text[end - 1])) { i += mark.length; continue; }
      const tag = c === '~' ? 'del' : double ? 'strong' : 'em';
      put(`<${tag}>${inline(text.slice(i + mark.length, end), depth + 1)}</${tag}>`, end + mark.length);
    } else if (c === 'h' && /^https?:\/\/[^\s]/.test(text.slice(i, i + 9)) && !/[\p{L}\p{N}]/u.test(text[i - 1] || '')) {
      let end = i;
      while (end < text.length && !/[\s<>"'`\\]/.test(text[end])) end++;
      while (/[.,;:!?)\]*_]/.test(text[end - 1])) end--;
      const url = text.slice(i, end);
      put(link(url, escape(url)), end);
    } else if (c === ' ' && text[i + 1] === ' ' && text[i - 1] !== ' ') {
      let end = i;
      while (text[end] === ' ') end++;
      if (text[end] === '\n') put('<br>\n', end + 1); else i = end;
    } else i++;
  }
  flush(text.length);
  return out;
}

// Written so that no line, however long, makes one of them go back and forth.
const FENCE = /^ {0,3}(`{3,}|~{3,})[^`]*$/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/;
const RULE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
const ITEM = /^( {0,3})([-*+]|\d{1,9}[.)])( {1,4}(?=\S)| *$|(?= {5}))/;
const QUOTE = /^ {0,3}> ?/;
const blank = (line) => /^\s*$/.test(line);
const startsBlock = (line) => FENCE.test(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line) || ITEM.test(line);

function cells(line) {
  const out = [];
  let cell = '', code = false;
  const text = line.trim().replace(/^\|/, '');
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\' && text[i + 1] === '|') { cell += '|'; i++; continue; }
    if (text[i] === '`') code = !code;
    if (text[i] === '|' && !code) { out.push(cell.trim()); cell = ''; } else cell += text[i];
  }
  if (cell.trim()) out.push(cell.trim());
  return out;
}

const delimits = (line) => /^[ |:-]+$/.test(line) && line.includes('-') && cells(line).every((c) => /^:?-+:?$/.test(c));

function table(lines, at) {
  const head = cells(lines[at]);
  const align = cells(lines[at + 1]).map((c) => (/^:.*:$/.test(c) ? 'center' : /:$/.test(c) ? 'right' : ''));
  const row = (list, tag) => `<tr>${head.map((x, n) => `<${tag}${align[n] ? ` class="${align[n]}"` : ''}>${inline(list[n] || '')}</${tag}>`).join('')}</tr>`;
  let end = at + 2;
  const body = [];
  while (end < lines.length && !blank(lines[end]) && lines[end].includes('|')) body.push(row(cells(lines[end++]), 'td'));
  return { html: `<div class="table"><table><thead>${row(head, 'th')}</thead><tbody>${body.join('\n')}</tbody></table></div>`, end };
}

function list(lines, at, depth, ids) {
  const first = ITEM.exec(lines[at]);
  const ordered = /\d/.test(first[2]);
  const kind = first[2].slice(-1);
  const items = [];
  let loose = false, i = at;
  while (i < lines.length) {
    const m = ITEM.exec(lines[i]);
    if (!m || m[2].slice(-1) !== kind || RULE.test(lines[i])) break;
    const width = m[0].length + (m[3] ? 0 : 1);
    const own = [lines[i].slice(width)];
    i++;
    let gap = false;
    while (i < lines.length) {
      const line = lines[i];
      if (blank(line)) { gap = true; own.push(''); i++; continue; }
      const indent = /^ */.exec(line)[0].length;
      if (indent >= Math.min(width, 2) && indent > m[1].length) { own.push(line.slice(Math.min(indent, width))); if (gap) loose = true; gap = false; i++; continue; }
      if (gap || startsBlock(line)) break;
      own.push(line); // the paragraph goes on without its indent
      i++;
    }
    while (own.length && blank(own[own.length - 1])) own.pop();
    if (gap && i < lines.length && ITEM.test(lines[i]) && ITEM.exec(lines[i])[2].slice(-1) === kind) loose = true;
    items.push(own);
  }
  const html = items.map((own) => {
    const task = /^\[([ xX])\] +/.exec(own[0] || '');
    if (task) own[0] = own[0].slice(task[0].length);
    let inner = blocks(own, depth + 1, ids);
    if (!loose) inner = inner.replace(/^<p>([^]*?)<\/p>/, '$1');
    return `<li${task ? ' class="task"' : ''}>${task ? `<input type="checkbox" disabled${task[1] === ' ' ? '' : ' checked'}> ` : ''}${inner}</li>`;
  }).join('\n');
  const start = ordered ? Number.parseInt(first[2], 10) : 1;
  return { html: ordered ? `<ol${start !== 1 ? ` start="${start}"` : ''}>${html}</ol>` : `<ul>${html}</ul>`, end: i };
}

function blocks(lines, depth, ids) {
  if (depth > MAX_DEPTH) return `<p>${escape(lines.join('\n'))}</p>`;
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (blank(line)) { i++; continue; }
    const fence = FENCE.exec(line);
    if (fence) {
      const body = [];
      const closes = (l) => { const t = l.trim(); return t.length >= fence[1].length && t === fence[1][0].repeat(t.length); };
      for (i++; i < lines.length && !closes(lines[i]); i++) body.push(lines[i]);
      i++;
      out.push(`<pre><code>${escape(body.join('\n'))}</code></pre>`);
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      const text = (heading[2] || '').trim().replace(/[ \t]#+$/, '').trim();
      const base = slug(text) || 'section', n = ids.get(base) || 0;
      ids.set(base, n + 1);
      out.push(`<h${heading[1].length} id="${escape(n ? `${base}-${n}` : base)}">${inline(text)}</h${heading[1].length}>`);
      i++;
      continue;
    }
    if (RULE.test(line)) { out.push('<hr>'); i++; continue; }
    if (QUOTE.test(line)) {
      const own = [];
      while (i < lines.length && !blank(lines[i]) && (QUOTE.test(lines[i]) || !startsBlock(lines[i]))) own.push(lines[i++].replace(QUOTE, ''));
      out.push(`<blockquote>${blocks(own, depth + 1, ids)}</blockquote>`);
      continue;
    }
    if (ITEM.test(line)) { const made = list(lines, i, depth, ids); out.push(made.html); i = made.end; continue; }
    if (/^ {4}/.test(line)) {
      const own = [];
      while (i < lines.length && (/^ {4}/.test(lines[i]) || blank(lines[i]))) own.push(lines[i++].slice(4));
      out.push(`<pre><code>${escape(own.join('\n').trimEnd())}</code></pre>`);
      continue;
    }
    if (line.includes('|') && i + 1 < lines.length && delimits(lines[i + 1]) && cells(line).length === cells(lines[i + 1]).length) {
      const made = table(lines, i);
      out.push(made.html);
      i = made.end;
      continue;
    }
    const own = [line.trimStart()];
    for (i++; i < lines.length && !blank(lines[i]) && !startsBlock(lines[i]); i++) own.push(lines[i].trimStart());
    out.push(`<p>${inline(own.join('\n').trimEnd())}</p>`);
  }
  return out.join('\n');
}

const render = (text) => blocks(String(text).replace(/^\ufeff/, '').replace(/\r\n?/g, '\n').replace(/\t/g, '    ').replace(/\0/g, '\ufffd').split('\n'), 0, new Map());

module.exports = { render, escape };
