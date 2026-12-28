// DOM helpers for the changes panel and the diff viewer. No innerHTML anywhere: every node is
// created and filled with textContent, and dynamic styles go through CSSOM.

export function h(tag, props, ...children) {
  const el = document.createElement(tag);
  if (props) {
    for (const [key, value] of Object.entries(props)) {
      if (value === undefined || value === null || value === false) continue;
      if (key === 'class') el.className = value;
      else if (key === 'text') el.textContent = value;
      else if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
      else el.setAttribute(key, value === true ? '' : value);
    }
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

// Whether the element is actually on screen: a shell may hide tabs without removing their boxes.
export function isShown(el) {
  if (!el.isConnected) return false;
  if (el.checkVisibility) return el.checkVisibility({ visibilityProperty: true, checkVisibilityCSS: true });
  return el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
}

const SVG = 'http://www.w3.org/2000/svg';
// Same drawing style as the app's sprite (24 px box, 1.8 stroke, no fill).
const ICONS = {
  branch: ['M6 4v10', 'c:6,18,2.5', 'c:18,6,2.5', 'M18 8.5c0 5-6 4.5-11.5 7'],
  plus: ['M12 5v14M5 12h14'],
  minus: ['M5 12h14'],
  undo: ['M9 14L4 9l5-5', 'M4 9h10.5a5.5 5.5 0 0 1 0 11H11'],
  trash: ['M4 7h16M9 7V4h6v3M7 7l1 13h8l1-13'],
  check: ['M5 12.5l4.5 4.5L19 7.5'],
  edit: ['M4 20h4L19 9l-4-4L4 16z', 'M13.5 6.5l4 4'],
  dots: ['w:M5 12h.01M12 12h.01M19 12h.01'],
  refresh: ['M20 12a8 8 0 1 1-2.3-5.6L20 8.7', 'M20 4v4.7h-4.7'],
  down: ['M6 9l6 6 6-6'],
  right: ['M9 6l6 6-6 6'],
  left: ['M15 6l-6 6 6 6'],
  up: ['M6 15l6-6 6 6'],
  tree: ['M4 5h7', 'M9 12h11', 'M9 19h11', 'M5 5v14h4', 'M5 12h4'],
  list: ['M9 6h11M9 12h11M9 18h11', 'w:M4.5 6h.01M4.5 12h.01M4.5 18h.01'],
  collapse: ['M7 4l5 5 5-5', 'M7 20l5-5 5 5'],
  copy: ['r:9,9,11,11,2', 'M5 15V6a2 2 0 0 1 2-2h8'],
  external: ['M14 5h5v5', 'M19 5l-8 8', 'M17 14v4a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1h4'],
  x: ['M6 6l12 12M18 6L6 18'],
  arrowUp: ['M12 19V5M6 11l6-6 6 6'],
  arrowDown: ['M12 5v14M6 13l6 6 6-6'],
};

export function icon(name, extra = '') {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('class', ('icon ' + extra).trim());
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  for (const spec of ICONS[name] || []) {
    let node;
    if (spec.startsWith('c:')) {
      const [cx, cy, r] = spec.slice(2).split(',');
      node = document.createElementNS(SVG, 'circle');
      node.setAttribute('cx', cx);
      node.setAttribute('cy', cy);
      node.setAttribute('r', r);
    } else if (spec.startsWith('r:')) {
      const [x, y, w, height, rx] = spec.slice(2).split(',');
      node = document.createElementNS(SVG, 'rect');
      node.setAttribute('x', x);
      node.setAttribute('y', y);
      node.setAttribute('width', w);
      node.setAttribute('height', height);
      node.setAttribute('rx', rx);
    } else {
      node = document.createElementNS(SVG, 'path');
      const heavy = spec.startsWith('w:');
      node.setAttribute('d', heavy ? spec.slice(2) : spec);
      if (heavy) node.setAttribute('stroke-width', '3');
    }
    svg.append(node);
  }
  return svg;
}

export function iconButton(name, label, onclick, extra = '') {
  return h('button', { type: 'button', class: ('iconbtn ' + extra).trim(), 'aria-label': label, title: label, onclick }, icon(name));
}

export function setLabel(el, label) {
  el.setAttribute('aria-label', label);
  el.title = label;
}

export function debounce(fn, ms) {
  let timer = null;
  const run = (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
  run.cancel = () => clearTimeout(timer);
  return run;
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (e) {
    // The clipboard API is missing on plain-http LAN installs.
    const area = h('textarea', { class: 'ch-offscreen', readonly: true, 'aria-hidden': 'true' });
    area.value = text;
    (document.querySelector('dialog[open]') || document.body).append(area);
    const focused = document.activeElement;
    area.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (err) { ok = false; }
    area.remove();
    focused?.focus?.({ preventScroll: true });
    return ok;
  }
}

export function relativeTime(ts, lang) {
  if (!ts) return '';
  const ms = ts < 1e12 ? ts * 1000 : ts;
  const s = Math.round((ms - Date.now()) / 1000);
  const abs = Math.abs(s);
  const [n, unit] = abs < 60 ? [s, 'second'] : abs < 3600 ? [s / 60, 'minute'] : abs < 86400 ? [s / 3600, 'hour'] : abs < 2592000 ? [s / 86400, 'day'] : abs < 31536000 ? [s / 2592000, 'month'] : [s / 31536000, 'year'];
  return new Intl.RelativeTimeFormat(lang || undefined, { numeric: 'auto', style: 'narrow' }).format(Math.round(n), unit);
}

export function formatBytes(n) {
  if (n === null || n === undefined) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i += 1; }
  // One decimal, so a file that grew a little does not read as unchanged.
  const digits = i && n < 100 ? 1 : 0;
  return n.toLocaleString(document.documentElement.lang || undefined, { maximumFractionDigits: digits }) + ' ' + units[i];
}

// Modal built like the app's own dialogs; `build(close)` returns the form content.
export function openModal(title, build, { small = false, className = '' } = {}) {
  const dialog = h('dialog', { class: ('modal ' + (small ? 'small ' : '') + 'ch-dialog ' + className).trim(), 'aria-label': title });
  const opener = document.activeElement;
  let result;
  const close = (value) => { result = value; dialog.close(); };
  const done = new Promise((resolve) => {
    dialog.addEventListener('close', () => {
      dialog.remove();
      if (opener?.isConnected) opener.focus({ preventScroll: true });
      resolve(result);
    });
  });
  dialog.addEventListener('pointerdown', (e) => { if (e.target === dialog) close(); });
  // Keys typed in the dialog must not reach the panel's own shortcuts.
  dialog.addEventListener('keydown', (e) => e.stopPropagation());
  append(dialog, [build(close)]);
  document.body.append(dialog);
  dialog.showModal();
  return { dialog, close, done };
}
