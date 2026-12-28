// Mouse drag of a tab: reorder in its strip, move to another strip or group, or drop on a
// pane edge to split. Touch uses the tab menu, which offers the same moves.
import { h } from '../core/dom.js';

const EDGE = 0.25;

export function createTabDrag({ renderer, layerRoot, info, canDrop, drop, single }) {
  const inside = (box, x, y) => x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;

  function resolve(tabId, x, y) {
    for (const record of renderer.visibleGroups()) {
      const groupId = record.node.id;
      const bar = record.bar.getBoundingClientRect();
      if (inside(bar, x, y)) {
        const others = [...record.tablist.children].filter((el) => el.dataset.tab !== tabId).map((el) => el.getBoundingClientRect());
        const index = others.filter((b) => x > b.left + b.width / 2).length;
        const at = index < others.length ? others[index].left : others.length ? others[others.length - 1].right : record.tablist.getBoundingClientRect().left;
        return { type: 'strip', groupId, index, rect: { left: at - 1, top: bar.top + 4, width: 2, height: bar.height - 8 } };
      }
      const slot = record.slot.getBoundingClientRect();
      if (!inside(slot, x, y)) continue;
      if (single()) return null;
      const rx = (x - slot.left) / slot.width;
      const ry = (y - slot.top) / slot.height;
      const distances = { left: rx, right: 1 - rx, top: ry, bottom: 1 - ry };
      const [edge, d] = Object.entries(distances).sort((a, b) => a[1] - b[1])[0];
      if (d >= EDGE) return { type: 'center', groupId, rect: slot };
      const half = {
        left: { left: slot.left, top: slot.top, width: slot.width / 2, height: slot.height },
        right: { left: slot.left + slot.width / 2, top: slot.top, width: slot.width / 2, height: slot.height },
        top: { left: slot.left, top: slot.top, width: slot.width, height: slot.height / 2 },
        bottom: { left: slot.left, top: slot.top + slot.height / 2, width: slot.width, height: slot.height / 2 },
      }[edge];
      return { type: 'edge', groupId, edge, rect: half };
    }
    return null;
  }

  return function start(e, tabId) {
    if (e.button !== 0 || e.pointerType !== 'mouse' || e.target.closest('.tab-btn, input')) return;
    const from = { x: e.clientX, y: e.clientY };
    let drag = null;

    const paint = () => {
      const t = drag.target;
      drag.marker.hidden = !t;
      if (!t) return;
      const base = layerRoot.getBoundingClientRect();
      drag.marker.className = 'drop-marker at-' + t.type;
      Object.assign(drag.marker.style, { left: t.rect.left - base.left + 'px', top: t.rect.top - base.top + 'px', width: t.rect.width + 'px', height: t.rect.height + 'px' });
    };
    const begin = () => {
      const tab = info(tabId);
      const ghost = h('div', { class: 'drag-ghost', 'aria-hidden': 'true' }, h('span', { class: 'dot st-' + tab.state }), h('span', { text: tab.title }));
      const marker = h('div', { class: 'drop-marker', hidden: true, 'aria-hidden': 'true' });
      document.body.append(ghost);
      layerRoot.append(marker);
      document.body.classList.add('dragging', 'dragging-tab');
      renderer.tabElement(tabId)?.classList.add('dragged');
      return { ghost, marker, target: null };
    };
    const move = (ev) => {
      if (!drag) {
        if (Math.hypot(ev.clientX - from.x, ev.clientY - from.y) < 6) return;
        drag = begin();
      }
      drag.ghost.style.transform = `translate(${ev.clientX + 12}px, ${ev.clientY + 10}px)`;
      const target = resolve(tabId, ev.clientX, ev.clientY);
      drag.target = target && canDrop(tabId, target) ? target : null;
      paint();
    };
    const finish = (commit) => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      window.removeEventListener('keydown', key, true);
      if (!drag) return;
      const { target, ghost, marker } = drag;
      ghost.remove();
      marker.remove();
      document.body.classList.remove('dragging', 'dragging-tab');
      renderer.tabElement(tabId)?.classList.remove('dragged');
      drag = null;
      // The release also produces a click on the tab; it must not re-activate anything.
      const swallow = (ev) => { ev.preventDefault(); ev.stopImmediatePropagation(); };
      window.addEventListener('click', swallow, true);
      setTimeout(() => window.removeEventListener('click', swallow, true), 0);
      if (commit && target) drop(tabId, target);
    };
    const up = () => finish(true);
    const cancel = () => finish(false);
    const key = (ev) => {
      if (ev.key !== 'Escape' || !drag) return;
      ev.preventDefault();
      ev.stopPropagation();
      finish(false);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
    window.addEventListener('keydown', key, true);
  };
}
