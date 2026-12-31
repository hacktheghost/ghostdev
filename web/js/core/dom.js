// DOM building blocks. Nothing here parses HTML: text always goes through textContent.

export const $ = (id) => document.getElementById(id);

export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key === 'text') el.textContent = value;
    else if (key === 'dataset') Object.assign(el.dataset, value);
    else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
    else el.setAttribute(key, value === true ? '' : value);
  }
  append(el, children);
  return el;
}

export function append(el, children) {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (Array.isArray(child)) append(el, child);
    else el.append(child);
  }
  return el;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
export function icon(name, extra = '') {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', ('icon ' + extra).trim());
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', '#i-' + String(name).replace(/^i-/, ''));
  svg.append(use);
  return svg;
}

export function iconButton(name, label, onclick, extra = '') {
  return h('button', { type: 'button', class: ('iconbtn ' + extra).trim(), 'aria-label': label, title: label, onclick }, icon(name));
}

// Write only what changed, so live updates never disturb selection, hover or screen readers.
export function setText(el, value) {
  const next = value === null || value === undefined ? '' : String(value);
  if (el.textContent !== next) el.textContent = next;
}
export function setAttr(el, name, value) {
  if (value === null || value === undefined || value === false) {
    if (el.hasAttribute(name)) el.removeAttribute(name);
    return;
  }
  const next = value === true ? '' : String(value);
  if (el.getAttribute(name) !== next) el.setAttribute(name, next);
}
export function setClass(el, value) {
  if (el.className !== value) el.className = value;
}

// Keyed list: reuses the node of every item that is still present and moves only what
// has to move. `create(item)` returns { el, ... }; `update(node, item)` refreshes it.
const lists = new WeakMap();
export function reconcile(parent, items, keyOf, create, update) {
  const previous = lists.get(parent) || new Map();
  const next = new Map();
  const keys = items.map(keyOf);
  const wanted = new Set(keys);
  const focused = parent.contains(document.activeElement) ? document.activeElement : null;
  for (const [key, node] of previous) if (!wanted.has(key)) node.el.remove();
  let cursor = parent.firstChild;
  items.forEach((item, i) => {
    const key = keys[i];
    let node = previous.get(key);
    if (!node) node = create(item);
    if (update) update(node, item);
    next.set(key, node);
    if (node.el === cursor) cursor = cursor.nextSibling;
    else parent.insertBefore(node.el, cursor);
  });
  lists.set(parent, next);
  if (focused && focused.isConnected && document.activeElement !== focused) focused.focus({ preventScroll: true });
  return next;
}
export function forget(parent) {
  const previous = lists.get(parent);
  if (previous) for (const node of previous.values()) node.el.remove();
  lists.delete(parent);
}

export const isEditable = (el) => !!el && (el.isContentEditable || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT'
  || (el.tagName === 'INPUT' && !['button', 'checkbox', 'radio', 'submit', 'range'].includes(el.type)));
