// The pane tree, as pure data. A layout is { root, focus, max } where a node is a tab
// group { id, kind:'group', tabs:[tabId], active } or a binary split
// { id, kind:'split', dir:'row'|'col', ratio, a, b }. 'row' puts a and b side by side.

export const MIN_WIDTH = 220;
export const MIN_HEIGHT = 120;

export const nodeId = () => 'n' + Math.random().toString(36).slice(2, 9);
export const makeGroup = (tabs = [], active = tabs[0] ?? null) => ({ id: nodeId(), kind: 'group', tabs: [...tabs], active });
export const makeSplit = (dir, a, b, ratio = 0.5) => ({ id: nodeId(), kind: 'split', dir, ratio, a, b });
export function makeLayout(tabs = [], active) {
  const root = makeGroup(tabs, active);
  return { root, focus: root.id, max: null };
}

export function groups(node, out = []) {
  if (node.kind === 'group') out.push(node);
  else { groups(node.a, out); groups(node.b, out); }
  return out;
}
export const findGroup = (root, id) => groups(root).find((g) => g.id === id) || null;
export const groupOfTab = (root, tabId) => groups(root).find((g) => g.tabs.includes(tabId)) || null;
export const tabOrder = (root) => groups(root).flatMap((g) => g.tabs);
export function findSplit(node, id) {
  if (node.kind === 'group') return null;
  return node.id === id ? node : findSplit(node.a, id) || findSplit(node.b, id);
}

function replaceNode(node, id, next) {
  if (node.id === id) return next;
  if (node.kind === 'split') {
    node.a = replaceNode(node.a, id, next);
    node.b = replaceNode(node.b, id, next);
  }
  return node;
}

// Removes a group; its sibling takes the parent's place.
function removeGroup(node, groupId) {
  if (node.kind === 'group') return node;
  if (node.a.id === groupId) return node.b;
  if (node.b.id === groupId) return node.a;
  node.a = removeGroup(node.a, groupId);
  node.b = removeGroup(node.b, groupId);
  return node;
}

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

export function addTab(group, tabId, index = group.tabs.length, activate = true) {
  if (group.tabs.includes(tabId)) {
    if (activate) group.active = tabId;
    return;
  }
  group.tabs.splice(clamp(index, 0, group.tabs.length), 0, tabId);
  if (activate || group.active === null) group.active = tabId;
}

// The right-hand neighbour becomes active, as in most editors.
function takeTab(group, tabId) {
  const i = group.tabs.indexOf(tabId);
  if (i < 0) return;
  group.tabs.splice(i, 1);
  if (group.active === tabId) group.active = group.tabs[Math.min(i, group.tabs.length - 1)] ?? null;
}

export function collapse(layout, groupId) {
  const list = groups(layout.root);
  if (list.length === 1) return;
  const at = list.findIndex((g) => g.id === groupId);
  if (at < 0) return;
  layout.root = removeGroup(layout.root, groupId);
  if (layout.focus === groupId) {
    const rest = groups(layout.root);
    layout.focus = rest[Math.min(at, rest.length - 1)].id;
  }
  if (layout.max === groupId) layout.max = null;
}

export function closeTab(layout, tabId) {
  const group = groupOfTab(layout.root, tabId);
  if (!group) return;
  takeTab(group, tabId);
  if (!group.tabs.length) collapse(layout, group.id);
}

// New group beside `groupId` on the given edge ('left' | 'right' | 'top' | 'bottom').
export function splitGroup(layout, groupId, edge, tabs = []) {
  const target = findGroup(layout.root, groupId);
  if (!target) return null;
  const fresh = makeGroup(tabs);
  const dir = edge === 'left' || edge === 'right' ? 'row' : 'col';
  const before = edge === 'left' || edge === 'top';
  layout.root = replaceNode(layout.root, groupId, makeSplit(dir, before ? fresh : target, before ? target : fresh));
  layout.focus = fresh.id;
  layout.max = null;
  return fresh;
}

// `index` counts positions in the destination without the moved tab.
export function moveTab(layout, tabId, toGroupId, index) {
  const from = groupOfTab(layout.root, tabId);
  const to = findGroup(layout.root, toGroupId);
  if (!from || !to) return false;
  if (from === to) {
    const i = from.tabs.indexOf(tabId);
    const at = clamp(index ?? i, 0, from.tabs.length - 1);
    from.tabs.splice(i, 1);
    from.tabs.splice(at, 0, tabId);
    from.active = tabId;
    layout.focus = from.id;
    return true;
  }
  takeTab(from, tabId);
  addTab(to, tabId, index ?? to.tabs.length);
  layout.focus = to.id;
  if (layout.max && layout.max !== to.id) layout.max = null;
  if (!from.tabs.length) collapse(layout, from.id);
  return true;
}

export function moveToEdge(layout, tabId, groupId, edge) {
  const from = groupOfTab(layout.root, tabId);
  if (!from || (from.id === groupId && from.tabs.length === 1)) return false;
  takeTab(from, tabId);
  const fresh = splitGroup(layout, groupId, edge, [tabId]);
  if (!fresh) return false;
  if (!from.tabs.length) collapse(layout, from.id);
  layout.focus = fresh.id;
  return true;
}

// Move one step left or right across the whole view, crossing group borders.
export function moveBy(layout, tabId, delta) {
  const list = groups(layout.root);
  const gi = list.findIndex((g) => g.tabs.includes(tabId));
  if (gi < 0) return false;
  const group = list[gi];
  const i = group.tabs.indexOf(tabId);
  const next = i + delta;
  if (next >= 0 && next < group.tabs.length) return moveTab(layout, tabId, group.id, next);
  const other = list[gi + delta];
  if (!other) return false;
  return moveTab(layout, tabId, other.id, delta > 0 ? 0 : other.tabs.length);
}

// Give every column (or row) of a split chain the same share.
const weight = (node, dir) => (node.kind === 'split' && node.dir === dir ? weight(node.a, dir) + weight(node.b, dir) : 1);
export function equalize(node, splitId) {
  const split = findSplit(node, splitId);
  if (!split) return;
  const apply = (n) => {
    if (n.kind !== 'split' || n.dir !== split.dir) return;
    const a = weight(n.a, n.dir);
    n.ratio = a / (a + weight(n.b, n.dir));
    apply(n.a);
    apply(n.b);
  };
  apply(split);
}

export function minSize(node, axis) {
  if (node.kind === 'group') return axis === 'x' ? MIN_WIDTH : MIN_HEIGHT;
  const along = (node.dir === 'row') === (axis === 'x');
  const a = minSize(node.a, axis);
  const b = minSize(node.b, axis);
  return along ? a + b : Math.max(a, b);
}

export function clampRatio(split, ratio, size) {
  const axis = split.dir === 'row' ? 'x' : 'y';
  const lo = minSize(split.a, axis) / size;
  const hi = 1 - minSize(split.b, axis) / size;
  if (!(size > 0) || lo >= hi) return 0.5;
  return clamp(ratio, lo, hi);
}

// Repair a stored layout: drop unknown and duplicate tabs, empty groups and bad values.
export function sanitize(layout, known) {
  const seen = new Set();
  const clean = (node) => {
    if (!node || typeof node !== 'object') return null;
    if (node.kind === 'group') {
      const tabs = (Array.isArray(node.tabs) ? node.tabs : []).filter((id) => known.has(id) && !seen.has(id) && seen.add(id));
      if (!tabs.length) return null;
      return { id: node.id || nodeId(), kind: 'group', tabs, active: tabs.includes(node.active) ? node.active : tabs[0] };
    }
    const a = clean(node.a);
    const b = clean(node.b);
    if (!a || !b) return a || b;
    const ratio = Number(node.ratio);
    return { id: node.id || nodeId(), kind: 'split', dir: node.dir === 'col' ? 'col' : 'row', ratio: ratio > 0.05 && ratio < 0.95 ? ratio : 0.5, a, b };
  };
  const root = clean(layout?.root) || makeGroup();
  const list = groups(root);
  const focus = list.some((g) => g.id === layout?.focus) ? layout.focus : list[0].id;
  return { root, focus, max: list.some((g) => g.id === layout?.max) ? layout.max : null };
}
