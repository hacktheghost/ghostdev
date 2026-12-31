// Floating windows, as pure data, and the conversion to and from the pane tree. State is
// { list, z, touched, auto? }: `list` in the order the windows were opened (the taskbar
// order), `z` their ids bottom to top, `touched` whether the user has arranged them since
// the last conversion, `auto` the desktop size a first layout was made for. A window is { id, tabs, active, x, y, w, h, snap, max, min }, where x..h is
// its floating geometry in desktop pixels; a snapped or maximised window keeps it, so
// restoring brings it back.
import { groups, makeGroup, makeSplit, nodeId, findGroup, collapse } from './tree.js';

export const MIN_W = 320;
export const MIN_H = 180;
export const ZONES = ['left', 'right', 'top', 'bottom', 'tl', 'tr', 'bl', 'br'];
const GAP = 6;

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
const newId = () => 'w' + nodeId().slice(1);

export const makeWindows = () => ({ list: [], z: [], touched: false });
export const byId = (state, id) => state.list.find((w) => w.id === id) || null;
export const byTab = (state, tabId) => state.list.find((w) => w.tabs.includes(tabId)) || null;
export const rank = (state, id) => state.z.indexOf(id);
export const tabOrder = (state) => state.list.flatMap((w) => w.tabs);

// The focused window: the highest one that is not minimised.
export function top(state) {
  for (let i = state.z.length - 1; i >= 0; i -= 1) {
    const win = byId(state, state.z[i]);
    if (win && !win.min) return win;
  }
  return null;
}

export function raise(state, id) {
  if (state.z[state.z.length - 1] === id) return false;
  const i = state.z.indexOf(id);
  if (i < 0) return false;
  state.z.splice(i, 1);
  state.z.push(id);
  return true;
}

export function lower(state, id) {
  const i = state.z.indexOf(id);
  if (i < 0) return;
  state.z.splice(i, 1);
  state.z.unshift(id);
}

// ---- geometry ----
export function zoneRect(zone, desk) {
  const half = Math.round(desk.w / 2);
  const mid = Math.round(desk.h / 2);
  const x = zone === 'right' || zone === 'tr' || zone === 'br' ? half : 0;
  const y = zone === 'bottom' || zone === 'bl' || zone === 'br' ? mid : 0;
  const w = zone === 'top' || zone === 'bottom' ? desk.w : x ? desk.w - half : half;
  const h = zone === 'left' || zone === 'right' ? desk.h : y ? desk.h - mid : mid;
  return { x, y, w, h };
}

// Keeps a window wholly on the desktop, at least at its minimum size.
export function clampRect(r, desk) {
  const w = clamp(Math.round(r.w), Math.min(MIN_W, desk.w), desk.w);
  const h = clamp(Math.round(r.h), Math.min(MIN_H, desk.h), desk.h);
  return { x: clamp(Math.round(r.x), 0, desk.w - w), y: clamp(Math.round(r.y), 0, desk.h - h), w, h };
}

// Where a window is drawn. Stored geometry is never changed by a small screen.
export function rectOf(win, desk) {
  if (win.max) return { x: 0, y: 0, w: desk.w, h: desk.h };
  if (win.snap) return zoneRect(win.snap, desk);
  return clampRect(win, desk);
}

const overlapArea = (a, b) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x))
  * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));

export function centeredRect(desk) {
  const w = clamp(Math.round(desk.w * 0.72), Math.min(MIN_W, desk.w), Math.min(desk.w, 1280));
  const h = clamp(Math.round(desk.h * 0.76), Math.min(MIN_H, desk.h), Math.min(desk.h, 860));
  return { x: Math.round((desk.w - w) / 2), y: Math.round((desk.h - h) / 2), w, h };
}

// A place for one more window: free space if there is any, else a cascade step from the
// focused window. `size` is what the view asks for (a board needs width, a list does not).
export function placeRect(state, desk, size) {
  const shown = state.list.filter((w) => !w.min).map((w) => rectOf(w, desk));
  const wanted = size && { w: Math.min(size.w, desk.w - 2 * GAP), h: Math.min(size.h, desk.h - 2 * GAP) };
  const centred = () => (wanted ? { x: Math.round((desk.w - wanted.w) / 2), y: Math.round((desk.h - wanted.h) / 2), ...wanted } : centeredRect(desk));
  if (!shown.length) return clampRect(centred(), desk);
  const w = wanted ? wanted.w : clamp(Math.round(desk.w * 0.5), Math.min(MIN_W, desk.w), Math.min(desk.w, 960));
  const h = wanted ? wanted.h : clamp(Math.round(desk.h * 0.6), Math.min(MIN_H, desk.h), Math.min(desk.h, 700));
  const xs = [GAP, ...shown.map((r) => r.x + r.w + GAP)].sort((a, b) => a - b);
  const ys = [GAP, ...shown.map((r) => r.y + r.h + GAP)].sort((a, b) => a - b);
  for (const y of ys) {
    for (const x of xs) {
      if (x + w > desk.w - GAP || y + h > desk.h - GAP) continue;
      const rect = { x, y, w, h };
      if (shown.every((r) => !overlapArea(r, rect))) return rect;
    }
  }
  // A wide view cascaded off the corner would hang over the edge: centre it instead.
  if (wanted && (w > desk.w * 0.6 || h > desk.h * 0.8)) return clampRect(centred(), desk);
  const step = 32;
  const current = top(state);
  const from = current && !current.max && !current.snap ? rectOf(current, desk) : { x: 0, y: 0 };
  let x = from.x + step;
  let y = from.y + step;
  for (let i = 0; i < state.list.length + 1; i += 1) {
    if (x + w > desk.w || y + h > desk.h) { x = step / 2 + (i % 4) * step; y = step / 2; }
    if (shown.every((r) => Math.abs(r.x - x) > 8 || Math.abs(r.y - y) > 8)) break;
    x += step;
    y += step;
  }
  return clampRect({ x, y, w, h }, desk);
}

// Equal cells filling `box`, row by row; the last row stretches over the empty places.
export function gridRects(n, box, gap = 0) {
  if (!n) return [];
  const most = Math.max(1, Math.floor(box.w / MIN_W));
  const cols = Math.min(Math.ceil(Math.sqrt(n)), most);
  const rows = Math.ceil(n / cols);
  const out = [];
  for (let i = 0; i < n; i += 1) {
    const row = Math.floor(i / cols);
    const inRow = row === rows - 1 ? n - cols * (rows - 1) : cols;
    const col = i - row * cols;
    const left = box.x + Math.round((col * box.w) / inRow);
    const right = box.x + Math.round(((col + 1) * box.w) / inRow);
    const above = box.y + Math.round((row * box.h) / rows);
    const below = box.y + Math.round(((row + 1) * box.h) / rows);
    out.push({ x: left + gap, y: above + gap, w: right - left - 2 * gap, h: below - above - 2 * gap });
  }
  return out;
}

// ---- windows and their tabs ----
// `under` adds below the focused window, for windows the user did not ask for.
export function addWindow(state, tabs, rect, { under = false, active } = {}) {
  const win = { id: newId(), tabs: [...tabs], active: active && tabs.includes(active) ? active : tabs[0], x: rect.x, y: rect.y, w: rect.w, h: rect.h, snap: null, max: false, min: false };
  state.list.push(win);
  const current = under ? top(state) : null;
  if (current) state.z.splice(state.z.indexOf(current.id), 0, win.id);
  else state.z.push(win.id);
  return win;
}

export function removeWindow(state, id) {
  state.list = state.list.filter((w) => w.id !== id);
  state.z = state.z.filter((x) => x !== id);
}

export function addTab(win, tabId, index = win.tabs.length, activate = true) {
  if (!win.tabs.includes(tabId)) win.tabs.splice(clamp(index, 0, win.tabs.length), 0, tabId);
  if (activate) win.active = tabId;
}

// The right-hand neighbour becomes active; a window left empty goes away.
export function removeTab(state, tabId) {
  const win = byTab(state, tabId);
  if (!win) return null;
  const i = win.tabs.indexOf(tabId);
  win.tabs.splice(i, 1);
  if (!win.tabs.length) removeWindow(state, win.id);
  else if (win.active === tabId) win.active = win.tabs[Math.min(i, win.tabs.length - 1)];
  return win;
}

export function moveWithin(win, tabId, index) {
  const i = win.tabs.indexOf(tabId);
  if (i < 0) return false;
  const at = clamp(index, 0, win.tabs.length - 1);
  win.tabs.splice(i, 1);
  win.tabs.splice(at, 0, tabId);
  win.active = tabId;
  return true;
}

export function mergeTab(state, tabId, toId, index) {
  const to = byId(state, toId);
  if (!to) return false;
  if (byTab(state, tabId) === to) return moveWithin(to, tabId, index ?? to.tabs.length);
  removeTab(state, tabId);
  addTab(to, tabId, index ?? to.tabs.length);
  to.min = false;
  raise(state, to.id);
  return true;
}

export function detachTab(state, tabId, rect) {
  const from = byTab(state, tabId);
  if (!from || from.tabs.length < 2) return from;
  removeTab(state, tabId);
  return addWindow(state, [tabId], rect);
}

// Brings the windows in step with the open tabs: gone tabs leave, new ones get windows.
export function sync(state, tabIds, desk) {
  const known = new Set(tabIds);
  let changed = false;
  for (const win of [...state.list]) {
    for (const id of [...win.tabs]) if (!known.has(id)) { removeTab(state, id); changed = true; }
  }
  const missing = tabIds.filter((id) => !byTab(state, id));
  if (!missing.length) return changed;
  if (!state.list.length) {
    autoRects(missing.length, desk).forEach((rect, i) => addWindow(state, [missing[i]], rect));
    state.auto = { w: desk.w, h: desk.h };
  } else {
    for (const id of missing) addWindow(state, [id], placeRect(state, desk), { under: true });
  }
  return true;
}

// A first layout: one window in the middle, several in a grid.
const autoRects = (n, desk) => (n === 1 ? [centeredRect(desk)] : gridRects(n, { x: 0, y: 0, ...desk }, GAP / 2));

// Until the user arranges something, that first layout follows the desktop's size (the
// right panel opening beside a workspace, for one).
export function reflow(state, desk) {
  if (!state.auto || state.touched || (state.auto.w === desk.w && state.auto.h === desk.h)) return false;
  if (desk.w <= 0 || desk.h <= 0) return false;
  state.auto = { w: desk.w, h: desk.h };
  autoRects(state.list.length, desk).forEach((rect, i) => Object.assign(state.list[i], rect));
  return true;
}

// ---- arranging ----
export function cascade(state, desk) {
  const shown = state.z.map((id) => byId(state, id)).filter((w) => w && !w.min);
  const w = clamp(Math.round(desk.w * 0.6), Math.min(MIN_W, desk.w), Math.min(desk.w, 1100));
  const h = clamp(Math.round(desk.h * 0.65), Math.min(MIN_H, desk.h), Math.min(desk.h, 800));
  const step = 32;
  const steps = Math.max(1, Math.floor(Math.min(desk.w - w, desk.h - h) / step));
  shown.forEach((win, i) => {
    const k = i % steps;
    const column = Math.floor(i / steps);
    Object.assign(win, clampRect({ x: 16 + k * step + column * 2 * step, y: 16 + k * step, w, h }, desk), { snap: null, max: false });
  });
  state.touched = true;
}

export function tileAll(state, desk) {
  let shown = state.list.filter((w) => !w.min);
  if (!shown.length) shown = [...state.list];
  const rects = gridRects(shown.length, { x: 0, y: 0, ...desk });
  shown.forEach((win, i) => Object.assign(win, rects[i], { snap: null, max: false, min: false }));
  state.touched = true;
}

// Win+arrow, as on Windows: returns 'min' when the window should be minimised.
export function snapStep(win, dir) {
  const from = win.max ? 'max' : win.snap;
  const table = {
    left: { max: 'left', right: null, tr: 'tl', br: 'bl', top: 'tl', bottom: 'bl', tl: 'tl', bl: 'bl', left: 'left', null: 'left' },
    right: { max: 'right', left: null, tl: 'tr', bl: 'br', top: 'tr', bottom: 'br', tr: 'tr', br: 'br', right: 'right', null: 'right' },
    up: { max: 'max', left: 'tl', right: 'tr', bl: 'left', br: 'right', bottom: null, tl: 'max', tr: 'max', top: 'max', null: 'max' },
    down: { max: null, tl: 'left', tr: 'right', left: 'bl', right: 'br', top: null, bl: 'min', br: 'min', bottom: 'min', null: 'min' },
  }[dir];
  const to = table[String(from)];
  if (to === 'min') return 'min';
  win.max = to === 'max';
  win.snap = to === 'max' || to === undefined ? null : to;
  return to;
}

// The nearest window whose centre lies in a direction from another one.
export function neighbour(state, desk, fromId, dir) {
  const from = byId(state, fromId);
  if (!from) return null;
  const a = rectOf(from, desk);
  const centre = (r) => [r.x + r.w / 2, r.y + r.h / 2];
  const [ax, ay] = centre(a);
  let best = null;
  for (const win of state.list) {
    if (win === from || win.min) continue;
    const [bx, by] = centre(rectOf(win, desk));
    const along = dir === 'left' ? ax - bx : dir === 'right' ? bx - ax : dir === 'up' ? ay - by : by - ay;
    const across = dir === 'left' || dir === 'right' ? Math.abs(ay - by) : Math.abs(ax - bx);
    if (along < 16) continue;
    const score = along + across * 2;
    if (!best || score < best.score) best = { win, score };
  }
  return best?.win || null;
}

// ---- conversion ----
export function paneRects(node, box, out = new Map()) {
  if (node.kind === 'group') {
    out.set(node.id, box);
  } else if (node.dir === 'row') {
    const w = Math.round(box.w * node.ratio);
    paneRects(node.a, { x: box.x, y: box.y, w, h: box.h }, out);
    paneRects(node.b, { x: box.x + w, y: box.y, w: box.w - w, h: box.h }, out);
  } else {
    const h = Math.round(box.h * node.ratio);
    paneRects(node.a, { x: box.x, y: box.y, w: box.w, h }, out);
    paneRects(node.b, { x: box.x, y: box.y + h, w: box.w, h: box.h - h }, out);
  }
  return out;
}

// One window per tab where its pane is: a grid inside the pane, or a cascade if it is small.
function cellsFor(n, box, desk) {
  const inner = { x: box.x + GAP / 2, y: box.y + GAP / 2, w: box.w - GAP, h: box.h - GAP };
  const cells = gridRects(n, inner, GAP / 2);
  if (cells.every((c) => c.w >= MIN_W && c.h >= MIN_H)) return cells;
  const step = 28;
  const w = Math.max(Math.min(MIN_W, desk.w), inner.w - step * (n - 1));
  const h = Math.max(Math.min(MIN_H, desk.h), inner.h - step * (n - 1));
  return Array.from({ length: n }, (_, i) => clampRect({ x: inner.x + step * i, y: inner.y + step * i, w, h }, desk));
}

// Tiles to windows. Windows whose tabs still share a pane stay where they were; other tabs
// get a window each, where their pane is.
export function fromTree(state, tree, tabIds, desk) {
  const open = new Set(tabIds);
  const list = groups(tree.root);
  const paneOf = new Map(list.flatMap((g) => g.tabs.map((id) => [id, g])));
  for (const win of [...state.list]) {
    for (const id of [...win.tabs]) if (!open.has(id)) removeTab(state, id);
    if (!win.tabs.length) continue;
    const home = paneOf.get(win.active);
    win.tabs = win.tabs.filter((id) => paneOf.get(id) === home);
    if (!win.tabs.includes(win.active)) win.active = win.tabs[0];
  }
  const rects = paneRects(tree.root, { x: 0, y: 0, w: desk.w, h: desk.h });
  const first = !state.list.length;
  for (const group of list) {
    const missing = group.tabs.filter((id) => open.has(id) && !byTab(state, id));
    if (!missing.length) continue;
    const alone = first && list.length === 1 && missing.length === 1;
    const cells = alone ? [centeredRect(desk)] : cellsFor(missing.length, rects.get(group.id), desk);
    missing.forEach((id, i) => addWindow(state, [id], cells[i]));
  }
  // Tabs the tree does not know yet (opened while windows were shown) keep theirs.
  sync(state, tabIds, desk);
  for (const group of list) {
    const win = group.active && byTab(state, group.active);
    if (!win) continue;
    win.active = group.active;
    raise(state, win.id);
  }
  const focused = findGroup(tree.root, tree.focus);
  const current = focused?.active && byTab(state, focused.active);
  if (current) {
    current.min = false;
    raise(state, current.id);
  }
  if (tree.max) {
    const group = findGroup(tree.root, tree.max);
    const win = group?.active && byTab(state, group.active);
    if (win) win.max = true;
  }
  delete state.auto; // these mirror the panes
}

function union(a, b) {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
}

// Windows that mostly cover each other are one pane (bottom to top).
function stacks(shown, desk) {
  let items = shown.map((win) => ({ rect: win.max ? clampRect(win, desk) : rectOf(win, desk), wins: [win] }));
  for (let merged = true; merged;) {
    merged = false;
    for (let i = 0; i < items.length && !merged; i += 1) {
      for (let j = i + 1; j < items.length && !merged; j += 1) {
        const a = items[i].rect;
        const b = items[j].rect;
        if (overlapArea(a, b) < 0.5 * Math.min(a.w * a.h, b.w * b.h)) continue;
        items[i] = { rect: union(a, b), wins: [...items[i].wins, ...items[j].wins] };
        items.splice(j, 1);
        merged = true;
      }
    }
  }
  return items;
}

// Guillotine cuts: a clean gap between windows (small overlaps allowed), preferring balanced
// halves. Where none exists, they are split in two along the axis that spreads them most.
function cut(items, box) {
  if (items.length === 1) {
    const wins = items[0].wins;
    const tabs = wins.flatMap((w) => w.tabs);
    return { ...makeGroup(tabs, wins[wins.length - 1].active), wins };
  }
  let best = null;
  for (const axis of ['x', 'y']) {
    const size = axis === 'x' ? 'w' : 'h';
    const sorted = [...items].sort((a, b) => a.rect[axis] - b.rect[axis]);
    const tolerance = box[size] * 0.1;
    let edge = -Infinity;
    for (let k = 1; k < sorted.length; k += 1) {
      edge = Math.max(edge, sorted[k - 1].rect[axis] + sorted[k - 1].rect[size]);
      const gap = sorted[k].rect[axis] - edge;
      if (gap < -tolerance) continue;
      const balance = Math.abs(k - sorted.length / 2);
      const score = Math.min(gap, 24) - balance * 60;
      if (!best || score > best.score) best = { axis, k, sorted, at: (edge + sorted[k].rect[axis]) / 2, score };
    }
  }
  if (!best) {
    const centre = (r, axis) => r[axis] + r[axis === 'x' ? 'w' : 'h'] / 2;
    const spread = (axis) => {
      const values = items.map((i) => centre(i.rect, axis));
      return (Math.max(...values) - Math.min(...values)) / box[axis === 'x' ? 'w' : 'h'];
    };
    const axis = spread('x') >= spread('y') ? 'x' : 'y';
    const sorted = [...items].sort((a, b) => centre(a.rect, axis) - centre(b.rect, axis));
    const k = Math.ceil(sorted.length / 2);
    best = { axis, k, sorted, at: (centre(sorted[k - 1].rect, axis) + centre(sorted[k].rect, axis)) / 2 };
  }
  const { axis, k, sorted } = best;
  const size = axis === 'x' ? 'w' : 'h';
  const ratio = clamp((best.at - box[axis]) / box[size], 0.15, 0.85);
  const at = box[axis] + box[size] * ratio;
  const first = { ...box, [size]: at - box[axis] };
  const second = { ...box, [axis]: at, [size]: box[axis] + box[size] - at };
  return makeSplit(axis === 'x' ? 'row' : 'col', cut(sorted.slice(0, k), first), cut(sorted.slice(k), second), ratio);
}

function treeFromWindows(state, desk) {
  const shown = state.z.map((id) => byId(state, id)).filter((w) => w && !w.min);
  const hidden = state.list.filter((w) => w.min);
  if (!shown.length) {
    const tabs = hidden.flatMap((w) => w.tabs);
    const root = makeGroup(tabs);
    return { root, focus: root.id, max: null };
  }
  const items = stacks(shown, desk);
  const room = Math.max(1, Math.floor(desk.w / 300)) * Math.max(1, Math.floor(desk.h / 200));
  while (items.length > room) {
    const [a, b] = items.splice(0, 2);
    items.unshift({ rect: union(a.rect, b.rect), wins: [...a.wins, ...b.wins] });
  }
  const root = cut(items, { x: 0, y: 0, w: desk.w, h: desk.h });
  const panes = groups(root);
  const current = top(state);
  const focused = panes.find((g) => g.wins.includes(current)) || panes[0];
  focused.tabs.push(...hidden.flatMap((w) => w.tabs));
  for (const g of panes) delete g.wins;
  return { root, focus: focused.id, max: current.max && panes.length > 1 ? focused.id : null };
}

// Windows to tiles. An arrangement the user did not touch gives back the tree it came from;
// otherwise the panes follow where the windows are.
export function toTree(state, tree, tabIds, desk) {
  const open = new Set(tabIds);
  const usable = !state.touched && groups(tree.root).some((g) => g.tabs.some((id) => open.has(id)));
  let next;
  if (usable) {
    next = { root: tree.root, focus: tree.focus, max: tree.max };
    for (const group of groups(next.root)) {
      group.tabs = group.tabs.filter((id) => open.has(id));
      if (!group.tabs.includes(group.active)) group.active = group.tabs[0] ?? null;
    }
    for (const group of groups(next.root)) if (!group.tabs.length) collapse(next, group.id);
    // New tabs join their window's other tabs, or else the focused pane.
    const placed = new Set(groups(next.root).flatMap((g) => g.tabs));
    for (const id of tabIds) {
      if (placed.has(id)) continue;
      const mate = byTab(state, id)?.tabs.find((x) => placed.has(x));
      const group = (mate && groups(next.root).find((g) => g.tabs.includes(mate))) || findGroup(next.root, next.focus) || groups(next.root)[0];
      group.tabs.push(id);
      if (!group.active) group.active = id;
      placed.add(id);
    }
  } else {
    next = treeFromWindows(state, desk);
    const placed = new Set(groups(next.root).flatMap((g) => g.tabs));
    const rest = tabIds.filter((id) => !placed.has(id));
    if (rest.length) {
      const group = findGroup(next.root, next.focus) || groups(next.root)[0];
      group.tabs.push(...rest);
      if (!group.active) group.active = group.tabs[0];
    }
  }
  // Each pane shows what was on top of it.
  for (const id of state.z) {
    const win = byId(state, id);
    if (!win || win.min) continue;
    const group = groups(next.root).find((g) => g.tabs.includes(win.active));
    if (group) {
      group.active = win.active;
      next.focus = group.id;
    }
  }
  Object.assign(tree, next);
}

// ---- stored state ----
const num = (v, fallback) => (Number.isFinite(v) ? Math.round(v) : fallback);

export function sanitize(raw, known) {
  const seen = new Set();
  const list = [];
  for (const w of Array.isArray(raw?.list) ? raw.list : []) {
    const tabs = (Array.isArray(w?.tabs) ? w.tabs : []).filter((id) => known.has(id) && !seen.has(id) && seen.add(id));
    if (!tabs.length) continue;
    list.push({
      id: typeof w.id === 'string' ? w.id : newId(), tabs, active: tabs.includes(w.active) ? w.active : tabs[0],
      x: num(w.x, 24), y: num(w.y, 24), w: num(w.w, 640), h: num(w.h, 420),
      snap: ZONES.includes(w.snap) ? w.snap : null, max: !!w.max, min: !!w.min,
    });
  }
  const ids = new Set(list.map((w) => w.id));
  const z = [...new Set((Array.isArray(raw?.z) ? raw.z : []).filter((id) => ids.has(id)))];
  for (const w of list) if (!z.includes(w.id)) z.push(w.id);
  return { list, z, touched: !!raw?.touched };
}
