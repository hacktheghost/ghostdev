// A safe subset of markdown. parse() turns text into a small tree and is pure (it runs under
// node, test/markdown.test.js); render() builds DOM nodes from it. No markup is ever parsed
// from the text: raw HTML in a reply stays text, images are not loaded, and only http(s) links
// become links.

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([\w+#.-]*)\s*$/;
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^ {0,3}([-*_])(\s*\1){2,}\s*$/;
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const QUOTE = /^ {0,3}>\s?(.*)$/;
const ROW = /^\s*\|.*\|\s*$/;
const DIVIDER = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/;

export const safeUrl = (url) => (/^https?:\/\/[^\s<>"]+$/i.test(url) ? url : null);

/** Inline text as nodes: { t: 'text' | 'code' | 'bold' | 'em' | 'link', ... }. */
export function parseInline(text) {
  const out = [];
  const push = (value) => {
    if (!value) return;
    const last = out[out.length - 1];
    if (last?.t === 'text') last.text += value;
    else out.push({ t: 'text', text: value });
  };
  let i = 0;
  while (i < text.length) {
    const rest = text.slice(i);
    let m;
    if ((m = /^(`+)([^]*?[^`])\1(?!`)/.exec(rest))) {
      out.push({ t: 'code', text: m[2].replace(/^ (.*) $/, '$1') });
    } else if ((m = /^!?\[([^\]\n]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/.exec(rest))) {
      const url = safeUrl(m[2]);
      if (url) out.push({ t: 'link', url, children: parseInline(m[1] || url) });
      else push(m[0]);
    } else if ((m = /^https?:\/\/[^\s<>"')\]]+/i.exec(rest)) && safeUrl(m[0])) {
      out.push({ t: 'link', url: m[0], children: [{ t: 'text', text: m[0] }] });
    } else if ((m = /^(\*\*|__)(?=\S)([^]*?\S)\1/.exec(rest))) {
      out.push({ t: 'bold', children: parseInline(m[2]) });
    } else if ((m = /^\*(?=\S)([^*\n]*?\S)\*(?!\*)/.exec(rest))
      // snake_case_names are not emphasis: an underscore opens only after a non-word character.
      || (!/[A-Za-z0-9]$/.test(text.slice(0, i)) && (m = /^_(?=\S)([^_\n]*?\S)_(?![A-Za-z0-9])/.exec(rest)))) {
      out.push({ t: 'em', children: parseInline(m[1]) });
    } else {
      // Up to the next character that can open something.
      m = /^[^]?[^`*_!\[h]*/.exec(rest);
      push(m[0]);
    }
    i += m[0].length;
  }
  return out;
}

const cells = (line) => line.trim().replace(/^\||\|$/g, '').split('|').map((c) => parseInline(c.trim()));

/** Blocks: p, heading, code, list, quote, rule, table. */
export function parse(source) {
  const lines = String(source || '').replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    let m;
    if (!line.trim()) { i++; continue; }
    if ((m = FENCE.exec(line))) {
      const body = [];
      const close = new RegExp('^ {0,3}' + m[1][0] + '{' + m[1].length + ',}\\s*$');
      i++;
      while (i < lines.length && !close.test(lines[i])) body.push(lines[i++]);
      i++; // the closing fence, or the end of a reply cut short
      blocks.push({ t: 'code', lang: m[2] || '', text: body.join('\n') });
      continue;
    }
    if ((m = HEADING.exec(line))) { blocks.push({ t: 'heading', level: m[1].length, children: parseInline(m[2]) }); i++; continue; }
    if (RULE.test(line)) { blocks.push({ t: 'rule' }); i++; continue; }
    if (ROW.test(line) && i + 1 < lines.length && DIVIDER.test(lines[i + 1]) && lines[i + 1].includes('-')) {
      const head = cells(line);
      const rows = [];
      i += 2;
      while (i < lines.length && ROW.test(lines[i])) rows.push(cells(lines[i++]));
      blocks.push({ t: 'table', head, rows });
      continue;
    }
    if (QUOTE.test(line)) {
      const body = [];
      while (i < lines.length && (m = QUOTE.exec(lines[i]))) { body.push(m[1]); i++; }
      blocks.push({ t: 'quote', children: parse(body.join('\n')) });
      continue;
    }
    if ((m = ITEM.exec(line))) {
      const ordered = /\d/.test(m[2]);
      const base = m[1].length;
      const items = [];
      while (i < lines.length && (m = ITEM.exec(lines[i])) && /\d/.test(m[2]) === ordered && m[1].length <= base + 1) {
        const item = { children: parseInline(m[3]), sub: null };
        i++;
        // Deeper items form one nested list (two levels); other indented lines continue the item.
        const nested = [];
        while (i < lines.length && lines[i].trim() && /^\s{2,}/.test(lines[i]) && (ITEM.exec(lines[i])?.[1].length ?? 0) > base + 1) nested.push(lines[i++].replace(/^\s+/, ''));
        if (nested.length) item.sub = parse(nested.join('\n')).find((b) => b.t === 'list') || null;
        while (i < lines.length && lines[i].trim() && /^\s{2,}/.test(lines[i]) && !ITEM.test(lines[i])) item.children.push(...parseInline(' ' + lines[i++].trim()));
        items.push(item);
      }
      blocks.push({ t: 'list', ordered, start: ordered ? parseInt(ITEM.exec(line)[2], 10) : null, items });
      continue;
    }
    const para = [];
    while (i < lines.length && lines[i].trim() && !FENCE.test(lines[i]) && !HEADING.test(lines[i]) && !RULE.test(lines[i]) && !QUOTE.test(lines[i])
      && !(ITEM.test(lines[i]) && para.length === 0)) para.push(lines[i++]);
    if (!para.length) para.push(lines[i++]);
    // A list right after a paragraph line, with no blank line between, still starts a list.
    const cut = para.findIndex((l, n) => n > 0 && ITEM.test(l));
    if (cut > 0) { i -= para.length - cut; para.length = cut; }
    blocks.push({ t: 'p', lines: para.map((l) => parseInline(l.trim())) });
  }
  return blocks;
}

// ---- DOM ----

function inline(nodes, { openLink }) {
  return nodes.map((n) => {
    if (n.t === 'text') return document.createTextNode(n.text);
    if (n.t === 'code') { const el = document.createElement('code'); el.textContent = n.text; return el; }
    if (n.t === 'link') {
      const el = document.createElement('a');
      el.href = n.url;
      el.rel = 'noopener noreferrer';
      el.target = '_blank';
      try { el.title = new URL(n.url).host; } catch (e) { /* not a URL after all */ }
      if (openLink) el.addEventListener('click', (e) => { e.preventDefault(); openLink(n.url); });
      el.append(...inline(n.children, { openLink }));
      return el;
    }
    const el = document.createElement(n.t === 'bold' ? 'strong' : 'em');
    el.append(...inline(n.children, { openLink }));
    return el;
  });
}

function block(b, opts) {
  const make = (tag, cls) => { const el = document.createElement(tag); if (cls) el.className = cls; return el; };
  if (b.t === 'p') {
    const el = make('p');
    b.lines.forEach((line, n) => { if (n) el.append(document.createElement('br')); el.append(...inline(line, opts)); });
    return el;
  }
  if (b.t === 'heading') { const el = make('p', 'cv-h'); el.setAttribute('role', 'heading'); el.setAttribute('aria-level', String(Math.min(6, b.level + 2))); el.append(...inline(b.children, opts)); return el; }
  if (b.t === 'rule') return make('hr');
  if (b.t === 'code') return opts.codeBlock ? opts.codeBlock(b.text, b.lang) : Object.assign(make('pre', 'cv-code'), { textContent: b.text });
  if (b.t === 'quote') { const el = make('blockquote'); el.append(...b.children.map((c) => block(c, opts))); return el; }
  if (b.t === 'list') {
    const el = make(b.ordered ? 'ol' : 'ul');
    if (b.ordered && b.start > 1) el.start = b.start;
    for (const item of b.items) {
      const li = make('li');
      li.append(...inline(item.children, opts));
      if (item.sub) li.append(block(item.sub, opts));
      el.append(li);
    }
    return el;
  }
  if (b.t === 'table') {
    const wrap = make('div', 'cv-table');
    const table = make('table');
    const row = (list, tag) => { const tr = make('tr'); for (const c of list) { const cell = make(tag); cell.append(...inline(c, opts)); tr.append(cell); } return tr; };
    const thead = make('thead');
    thead.append(row(b.head, 'th'));
    const tbody = make('tbody');
    for (const r of b.rows) tbody.append(row(r, 'td'));
    table.append(thead, tbody);
    wrap.append(table);
    wrap.tabIndex = 0;
    return wrap;
  }
  return document.createTextNode('');
}

/** DOM nodes for a reply. opts: openLink(url), codeBlock(text, lang) -> element. */
export const render = (source, opts = {}) => parse(source).map((b) => block(b, opts));
