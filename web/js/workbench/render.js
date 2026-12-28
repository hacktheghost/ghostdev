// Draws the pane tree. Group and split elements are reused by node id; the content of each
// tab is not inside them but in the content layer, positioned over the group's slot.
import { h, forget, iconButton, setAttr, setClass } from '../core/dom.js';
import { clampRatio, equalize } from '../layout/tree.js';
import { t } from '../i18n/index.js';
import { resizer } from '../ui/resizer.js';
import { renderTabs, wireTablist } from './tabs.js';

export function createRenderer({ viewRoot, layerRoot, topSlot, layer, api }) {
  const banner = h('div', { class: 'view-banner', hidden: true });
  const tree = h('div', { class: 'view-tree' });
  const state = h('div', { class: 'view-state', hidden: true });
  viewRoot.append(banner, tree, state);
  const ring = h('div', { class: 'pane-ring', hidden: true, 'aria-hidden': 'true' });
  layerRoot.append(ring);

  const records = new Map();
  let shown = [];      // group records of the current paint
  let current = null;  // { layout, single }
  let hidden = false;
  const observer = new ResizeObserver(() => place());

  function groupRecord(node) {
    const tablist = h('div', { class: 'tablist', role: 'tablist' });
    wireTablist(tablist, api);
    const add = iconButton('plus', t('newTab'), () => api.newTab(record.node.id, add), 'group-add');
    add.setAttribute('aria-haspopup', 'menu');
    const max = iconButton('minimize', t('restorePane'), () => api.toggleMaximize(record.node.id), 'group-max');
    const menu = iconButton('dots', t('paneOptions'), () => api.groupMenu(record.node.id, menu), 'group-menu');
    menu.setAttribute('aria-haspopup', 'menu');
    const bar = h('div', { class: 'group-bar' }, tablist, add, h('span', { class: 'spacer' }), max, menu);
    const slot = h('div', { class: 'group-slot' });
    const el = h('div', { class: 'group', dataset: { group: node.id } }, bar, slot);
    bar.addEventListener('dblclick', (e) => { if (e.target === bar || e.target.classList.contains('spacer')) api.toggleMaximize(record.node.id); });
    bar.addEventListener('pointerdown', (e) => { if (!e.target.closest('button')) api.focusGroup(record.node.id, { terminal: true }); });
    observer.observe(slot);
    const record = { kind: 'group', el, bar, tablist, add, max, menu, slot, node };
    return record;
  }

  function splitRecord() {
    const a = h('div', { class: 'cell' });
    const b = h('div', { class: 'cell' });
    const divider = h('div', { class: 'divider', role: 'separator', tabindex: '0', 'aria-valuemin': '0', 'aria-valuemax': '100' });
    const el = h('div', { class: 'split' }, a, divider, b);
    const record = { kind: 'split', el, cellA: a, cellB: b, divider, node: null };
    const size = () => {
      const box = el.getBoundingClientRect();
      return record.node.dir === 'row' ? { start: box.left, length: box.width } : { start: box.top, length: box.height };
    };
    const set = (ratio) => {
      record.node.ratio = clampRatio(record.node, ratio, size().length);
      apply(record);
      place();
    };
    record.wire = () => {
      // The axis depends on the split direction, so keyboard and pointer are read here.
      resizer(divider, {
        axis: record.node.dir === 'row' ? 'x' : 'y',
        onMove: (e) => {
          const { start, length } = size();
          set(((record.node.dir === 'row' ? e.clientX : e.clientY) - start) / length);
        },
        onEnd: () => api.layoutChanged(),
        onStep: (steps) => set(record.node.ratio + steps * 0.02),
        onReset: () => {
          equalize(current.layout.root, record.node.id);
          api.layoutChanged();
          paintCurrent();
        },
      });
    };
    return record;
  }

  function apply(record) {
    const ratio = record.node.ratio;
    record.cellA.style.flexGrow = String(ratio);
    record.cellB.style.flexGrow = String(1 - ratio);
    setAttr(record.divider, 'aria-valuenow', String(Math.round(ratio * 100)));
  }

  function build(node, used) {
    let record = records.get(node.id);
    if (!record || record.kind !== node.kind) {
      record = node.kind === 'group' ? groupRecord(node) : splitRecord();
      records.set(node.id, record);
      record.node = node;
      record.wire?.();
    }
    record.node = node;
    used.add(node.id);
    if (node.kind === 'group') {
      shown.push(record);
    } else {
      // Prefixed so the direction never picks up styles meant for another "row".
      setClass(record.el, 'split dir-' + node.dir);
      const a = build(node.a, used).el;
      const b = build(node.b, used).el;
      if (record.cellA.firstChild !== a) record.cellA.replaceChildren(a);
      if (record.cellB.firstChild !== b) record.cellB.replaceChildren(b);
      setAttr(record.divider, 'aria-orientation', node.dir === 'row' ? 'vertical' : 'horizontal');
      setAttr(record.divider, 'aria-label', t('resizePanes'));
      apply(record);
    }
    return record;
  }

  // While windows are shown the pane tree is out of sight and places nothing.
  function hide() {
    if (hidden) return;
    hidden = true;
    ring.hidden = true;
    topSlot.replaceChildren();
    // Its tabs carry the ids the windows' tabs use; they are rebuilt on the next paint.
    for (const record of records.values()) {
      if (!record.tablist) continue;
      forget(record.tablist);
      delete record.tablist.dataset.active;
    }
  }

  // `root` is the node to draw: the layout tree, or one virtual group on narrow screens.
  function render({ layout, root, single }) {
    hidden = false;
    current = { layout, root, single };
    const used = new Set();
    shown = [];
    const top = build(root, used);
    if (tree.firstChild !== top.el || tree.childElementCount !== 1) tree.replaceChildren(top.el);
    for (const [id, record] of records) {
      if (used.has(id)) continue;
      if (record.slot) observer.unobserve(record.slot);
      if (record.bar && record.bar.parentElement === topSlot) record.bar.remove();
      records.delete(id);
    }
    const max = !single && shown.length > 1 ? layout.max : null;
    setClass(tree, 'view-tree' + (max ? ' has-max' : ''));
    const focusId = single ? root.id : layout.focus;
    for (const record of shown) {
      const node = record.node;
      setClass(record.el, 'group' + (node.id === focusId ? ' focused' : '') + (node.id === max ? ' max' : ''));
      renderTabs(record.tablist, node.tabs, node.active, api);
      record.tablist.setAttribute('aria-label', t('tabs'));
      record.max.hidden = node.id !== max;
      record.menu.hidden = single;
      record.add.setAttribute('aria-label', t('newTab'));
      record.add.title = t('newTab');
      record.menu.title = t('paneOptions');
      record.menu.setAttribute('aria-label', t('paneOptions'));
      // On narrow screens the single strip lives in the top bar.
      if (single && record.bar.parentElement !== topSlot) topSlot.replaceChildren(record.bar);
      if (!single && record.bar.parentElement !== record.el) record.el.prepend(record.bar);
    }
  }

  function paintCurrent() {
    if (!current) return;
    render(current);
    place();
  }

  // Position every tab of each painted group over that group's slot.
  function place() {
    if (!current || hidden) return;
    const base = layerRoot.getBoundingClientRect();
    const max = tree.classList.contains('has-max') ? current.layout.max : null;
    let ringRect = null;
    for (const record of shown) {
      if (max && record.node.id !== max) continue;
      const box = record.slot.getBoundingClientRect();
      const rect = { left: Math.round(box.left - base.left), top: Math.round(box.top - base.top), width: Math.round(box.width), height: Math.round(box.height) };
      for (const id of record.node.tabs) layer.place(id, rect);
      if (!current.single && record.node.id === current.layout.focus) {
        const whole = record.el.getBoundingClientRect();
        ringRect = { left: whole.left - base.left, top: whole.top - base.top, width: whole.width, height: whole.height };
      }
    }
    const show = !!ringRect && shown.length > 1 && !max;
    ring.hidden = !show;
    if (show) Object.assign(ring.style, { left: ringRect.left + 'px', top: ringRect.top + 'px', width: ringRect.width + 'px', height: ringRect.height + 'px' });
  }

  window.addEventListener('resize', () => place());

  return {
    render, place, hide, banner, state,
    groups: () => shown,
    record: (id) => records.get(id),
    tabElement: (tabId) => shown.map((r) => r.tablist.querySelector(`[data-tab="${tabId}"]`)).find(Boolean) || null,
    visibleGroups: () => (tree.classList.contains('has-max') ? shown.filter((r) => r.node.id === current.layout.max) : shown),
  };
}
