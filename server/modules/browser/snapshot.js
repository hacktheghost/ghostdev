'use strict';
/*
 * A page as text for a language model: the accessibility tree the browser computes, one element
 * per line, indented by nesting, without the boxes that mean nothing.
 *
 *   - heading "Sign in" [level=1]
 *   - form "Account" [ref=e1]
 *     - textbox "Email" [ref=e2] value="ana@example.com" focused
 *     - textbox "Password" [ref=e3] value=(hidden)
 *     - button "Sign in" [ref=e4] disabled
 *   - link "Forgot it?" [ref=e5] -> /forgot
 *
 * Pure: the caller (page.js) fetches the trees and hands out the references.
 */

const CONTROLS = new Set(['button', 'link', 'textbox', 'searchbox', 'combobox', 'listbox', 'option', 'checkbox', 'radio', 'switch', 'slider',
  'spinbutton', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'treeitem', 'colorwell', 'date', 'datetime', 'inputtime', 'disclosuretriangle', 'popupbutton']);
const EDITABLE = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton', 'slider', 'date', 'datetime', 'inputtime', 'colorwell']);
// Parts of a page worth a line of their own even without a control, and a reference to ask for.
const PLACES = new Set(['main', 'navigation', 'banner', 'contentinfo', 'complementary', 'search', 'form', 'region', 'dialog', 'alertdialog', 'alert',
  'status', 'article', 'table', 'grid', 'tree', 'tablist', 'tabpanel', 'menu', 'menubar', 'toolbar', 'radiogroup', 'group', 'list', 'figure', 'iframe', 'log']);
const NEED_NAME = new Set(['region', 'group', 'list', 'figure', 'article', 'form', 'banner', 'contentinfo', 'complementary', 'toolbar', 'status', 'log', 'tabpanel', 'radiogroup']);
const LINES = new Set(['heading', 'listitem', 'row', 'cell', 'gridcell', 'columnheader', 'rowheader', 'image', 'img', 'progressbar', 'meter', 'blockquote', 'code', 'caption', 'term', 'definition', 'math', 'video', 'audio', 'canvas']);
const SKIP = new Set(['inlinetextbox', 'listmarker', 'linebreak']);
const CELLS = new Set(['cell', 'gridcell', 'columnheader', 'rowheader']);

const TEXT = 400, NAME = 160, VALUE = 200, URL_LEN = 140;
const HIDDEN = '(hidden)';

const BLANK = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\s]+/g;
const squash = (s) => String(s === null || s === undefined ? '' : s).replace(BLANK, ' ').trim();
// Pieces of one line: "back" and "," belong together, "Email" and "Password" do not.
const join = (a, b) => (/\s$/.test(a) || /^[\s,.;:!?)\]}%’”]/.test(b) || /[([{“‘]$/.test(a) ? a + b : `${a} ${b}`);
function clip(s, max) {
  const chars = Array.from(s);
  return chars.length <= max ? s : `${chars.slice(0, max).join('')}… (+${chars.length - max} characters)`;
}
const quote = (s, max) => JSON.stringify(clip(squash(s), max));

// Same site: the path is enough.
function shortUrl(url, base) {
  try {
    const to = new URL(url);
    if (to.username || to.password) { to.username = ''; to.password = ''; }
    const text = base && to.origin === new URL(base).origin ? to.pathname + to.search + to.hash : to.href;
    return clip(text.replace(/\s/g, '%20'), URL_LEN);
  } catch (e) { return clip(squash(url), URL_LEN); }
}

const props = (node) => {
  const out = {};
  for (const p of node.properties || []) out[p.name] = p.value && p.value.value;
  return out;
};
const roleOf = (node) => String((node.role && node.role.value) || '').toLowerCase();

/*
 * build(tree, ctx) -> [{ text?, line?, role, control, children }]
 * tree: { nodes, url } as Accessibility.getFullAXTree gives them.
 * ctx.ref(backendId, role, name) -> 'e12'; ctx.dom(backendId) -> { type, clickable, placeholder, secret } or undefined;
 * ctx.hidden(backendId, value) -> must this value not be shown; ctx.frame(backendId) -> the tree inside an iframe element or null.
 */
function build(tree, ctx, { root = null, fullText = false } = {}) {
  const byId = new Map(tree.nodes.map((n) => [n.nodeId, n]));
  const textMax = fullText ? 20000 : TEXT;

  function kids(node, seen) {
    const out = [];
    for (const id of node.childIds || []) {
      const child = byId.get(id);
      if (child && !seen.has(id)) out.push(...visit(child, new Set(seen).add(id)));
    }
    return mergeText(out);
  }

  function mergeText(items) {
    const out = [];
    for (const item of items) {
      const last = out[out.length - 1];
      if (item.text !== undefined && last && last.text !== undefined) last.text = join(last.text, item.text);
      else out.push(item.text !== undefined ? { text: item.text } : item);
    }
    for (const item of out) if (item.text !== undefined) item.text = squash(item.text);
    // The label next to a field is already the field's name.
    return out.filter((item, i) => item.text === undefined || (item.text && ![out[i - 1], out[i + 1]].some((n) => n && n.control && n.name === item.text)));
  }

  const plainText = (items) => items.map((i) => (i.text !== undefined ? i.text : [i.name, plainText(i.children)].filter(Boolean).join(' '))).join(' ');
  const hasControl = (items) => items.some((i) => i.control || (i.children && hasControl(i.children)));

  function visit(node, seen) {
    const role = roleOf(node);
    if (SKIP.has(role)) return [];
    if (role === 'statictext') {
      const text = String((node.name && node.name.value) || '').replace(BLANK, ' ');
      return node.ignored || !text ? [] : [{ text }];
    }
    const dom = (node.backendDOMNodeId && ctx.dom(node.backendDOMNodeId)) || {};
    const p = props(node);
    const name = squash(node.name && node.name.value);
    const editable = EDITABLE.has(role) || (p.editable && p.editable !== 'inherit' && !!p.focusable);
    const control = !node.ignored && (CONTROLS.has(role) || editable || (!!p.focusable && role !== 'rootwebarea' && role !== 'iframe' && !PLACES.has(role)));

    if (role === 'iframe' || role === 'iframepresentational') {
      const inner = node.backendDOMNodeId ? ctx.frame(node.backendDOMNodeId) : null;
      const inside = inner ? build(inner.tree, inner.ctx, { fullText }) : [];
      return [{ role: 'frame', name, control: false, line: `frame${name ? ` ${quote(name, NAME)}` : ''}${inner && inner.tree.url ? ` -> ${shortUrl(inner.tree.url, tree.url)}` : ''}`, children: inside }];
    }
    // What a field holds is its value, not a paragraph inside it.
    const children = editable && role !== 'combobox' ? [] : kids(node, seen);
    if (!control) {
      const place = PLACES.has(role) && !(NEED_NAME.has(role) && !name);
      const line = LINES.has(role) && !((role === 'image' || role === 'img') && !name);
      if (node.ignored || (!place && !line)) {
        // A box with a click handler and nothing better inside it: the only way to press it.
        if (dom.clickable && children.length && !hasControl(children)) {
          const said = plainText(children);
          if (said && said.length <= 200) return [entry(node, 'clickable', said, p, dom, [], true)];
        }
        return children;
      }
    }
    return [entry(node, control && !CONTROLS.has(role) ? (editable ? 'textbox' : role === 'generic' || !role ? 'clickable' : role) : role, name, p, dom, children, control)];
  }

  function entry(node, role, name, p, dom, children, control) {
    const place = PLACES.has(role);
    const label = role === 'img' ? 'image' : role;
    const said = squash(plainText(children));
    // "button "Save"" does not need "Save" again below it.
    let below = children;
    const known = name.replace(/\s/g, '');
    if (name && !hasControl(children) && (known.includes(said.replace(/\s/g, '')) || control)) below = [];
    else if (name) below = children.filter((c) => c.text === undefined || !known.includes(c.text.replace(/\s/g, '')));
    const marks = [];
    if (p.level && role === 'heading') marks.push(`level=${p.level}`);
    if ((control || place) && node.backendDOMNodeId) marks.push(`ref=${ctx.ref(node.backendDOMNodeId, label, name)}`);
    let line = label;
    if (name) line += ` ${quote(name, NAME)}`;
    if (marks.length) line += ` [${marks.join(' ')}]`;
    const value = node.value && node.value.value;
    const secret = !!dom.secret || (value !== undefined && value !== '' && ctx.hidden(node.backendDOMNodeId, String(value)));
    if (value !== undefined && value !== '' && role !== 'link') line += secret ? ` value=${HIDDEN}` : ` value=${quote(value, VALUE)}`;
    else if (dom.placeholder && squash(dom.placeholder) !== name) line += ` placeholder=${quote(dom.placeholder, 80)}`;
    if (dom.type && EDITABLE.has(role) && !['text', 'textarea', 'search', 'password', role].includes(dom.type)) line += ` type=${dom.type}`;
    for (const key of ['checked', 'pressed']) if (p[key] !== undefined) line += p[key] === 'true' || p[key] === true ? ` ${key}` : p[key] === 'mixed' ? ` ${key}=mixed` : ` not-${key}`;
    if (p.expanded !== undefined) line += p.expanded ? ' expanded' : ' collapsed';
    for (const key of ['selected', 'disabled', 'required', 'readonly', 'focused']) if (p[key] === true) line += ` ${key}`;
    if (p.invalid && p.invalid !== 'false') line += ' invalid';
    if (role === 'link' && p.url) line += ` -> ${shortUrl(p.url, tree.url)}`;
    return { role: label, name, control, line, children: below };
  }

  let from = tree.nodes.find((n) => !n.parentId) || tree.nodes[0];
  if (root) from = tree.nodes.find((n) => n.backendDOMNodeId === root) || null;
  if (!from) return [];
  const items = mergeText(root ? visit(from, new Set([from.nodeId])) : kids(from, new Set([from.nodeId])));
  return tidy(items, textMax);
}

// Text as lines, table rows on one line, single children on their parent's line.
function tidy(items, textMax) {
  return items.map((item) => {
    if (item.text !== undefined) return { role: 'text', line: `text: ${clip(item.text, textMax)}`, value: clip(item.text, textMax), children: [] };
    const children = tidy(item.children, textMax);
    const bare = item.children.length === 0;
    if (item.role === 'row' && children.length && children.every((c) => CELLS.has(c.role) && !c.children.length && !c.control)) {
      return Object.assign({}, item, { line: `row: ${children.map((c) => c.short || c.name || '').join(' | ')}`, children: [] });
    }
    if (!item.control && children.length === 1 && children[0].role === 'text') {
      return Object.assign({}, item, { line: `${item.line}: ${children[0].value}`, short: children[0].value, children: [] });
    }
    // "listitem" around one link says nothing the link does not.
    if ((item.role === 'listitem' || CELLS.has(item.role)) && children.length === 1) return children[0];
    return Object.assign({}, item, { children, short: bare ? item.name : undefined });
  });
}

const onlyControls = (items) => items.flatMap((item) => {
  const children = onlyControls(item.children);
  return item.control || (item.role === 'heading') || ((item.role === 'dialog' || item.role === 'frame') && children.length) ? [Object.assign({}, item, { children })] : children;
});

/*
 * render(items, { maxLines, maxChars, interactive }) -> { text, lines, shown }
 */
function render(items, { maxLines = 300, maxChars = 24000, interactive = false } = {}) {
  const lines = [];
  const walk = (list, depth) => {
    for (const item of list) {
      lines.push(`${'  '.repeat(Math.min(depth, 12))}- ${item.line}`);
      walk(item.children, depth + 1);
    }
  };
  walk(interactive ? onlyControls(items) : items, 0);
  let chars = 0, shown = 0;
  while (shown < lines.length && shown < maxLines && (chars += lines[shown].length + 1) <= maxChars) shown++;
  return { text: lines.slice(0, shown).join('\n'), lines: lines.length, shown };
}

module.exports = { build, render, squash, clip, shortUrl, EDITABLE, roleOf, HIDDEN };
