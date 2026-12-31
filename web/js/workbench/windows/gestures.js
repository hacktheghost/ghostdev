// Moving, resizing, snapping, merging and tearing off windows with the pointer, and the
// arrow-key move and resize modes. While the pointer is down a shield covers the page
// (frames would swallow it), movement is drawn with transforms once per animation frame,
// and the geometry is committed when the gesture ends.
import { h } from '../../core/dom.js';
import { t } from '../../i18n/index.js';
import * as W from '../../layout/windows.js';

const THRESHOLD = 5;
const EDGE = 12;
const TOP_EDGE = 8;
const CORNER = 96;
const FIT_EVERY = 150; // how often a terminal refits while being resized
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

// The snap zone under a pointer, in desktop coordinates.
export function zoneAt(x, y, desk) {
  const near = (v, edge) => v <= edge;
  if (near(y, TOP_EDGE)) return x <= CORNER ? 'tl' : x >= desk.w - CORNER ? 'tr' : 'max';
  if (near(desk.h - y, EDGE)) return x <= CORNER ? 'bl' : x >= desk.w - CORNER ? 'br' : null;
  if (near(x, EDGE)) return y <= CORNER ? 'tl' : y >= desk.h - CORNER ? 'bl' : 'left';
  if (near(desk.w - x, EDGE)) return y <= CORNER ? 'tr' : y >= desk.h - CORNER ? 'br' : 'right';
  return null;
}

export function createGestures({ view, api }) {
  // Focused while a gesture runs, so Escape is not typed into a terminal.
  const shield = h('div', { class: 'win-shield', hidden: true, tabindex: '-1' });
  document.body.append(shield);
  let running = null; // cancels the gesture in progress

  // Follows one pointer from pointerdown: `start` once it moves, `move` once per frame, `end`.
  function track(e, { threshold = THRESHOLD, cursor = 'default', start, move, end }) {
    if (e.button !== 0 || running) return;
    const pointerId = e.pointerId;
    const origin = { x: e.clientX, y: e.clientY };
    let started = false;
    let frame = 0;
    let last = e;
    try { e.target.setPointerCapture(pointerId); } catch (err) { /* already gone */ }
    const paint = () => { frame = 0; move(last); };
    const onMove = (ev) => {
      if (ev.pointerId !== pointerId) return;
      last = ev;
      if (!started) {
        if (Math.hypot(ev.clientX - origin.x, ev.clientY - origin.y) < threshold) return;
        started = true;
        shield.hidden = false;
        shield.style.cursor = cursor;
        shield.focus({ preventScroll: true });
        document.body.classList.add('dragging');
        try { shield.setPointerCapture(pointerId); } catch (err) { /* already released */ }
        if (start?.(origin) === false) { finish(false); return; }
      }
      if (!frame) frame = requestAnimationFrame(paint);
    };
    const finish = (commit) => {
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', onUp, true);
      window.removeEventListener('pointercancel', onCancel, true);
      window.removeEventListener('keydown', onKey, true);
      running = null;
      if (frame) {
        cancelAnimationFrame(frame);
        frame = 0;
        if (commit) move(last);
      }
      if (!started) return;
      shield.hidden = true;
      document.body.classList.remove('dragging');
      // The release also produces a click, which must not activate anything.
      const swallow = (ev) => { ev.preventDefault(); ev.stopImmediatePropagation(); };
      window.addEventListener('click', swallow, true);
      setTimeout(() => window.removeEventListener('click', swallow, true), 0);
      end?.(commit);
      if (document.activeElement === shield || document.activeElement === document.body) api.focusContent();
    };
    const onUp = (ev) => { if (ev.pointerId === pointerId) finish(true); };
    const onCancel = (ev) => { if (ev.pointerId === pointerId) finish(false); };
    const onKey = (ev) => {
      if (ev.key !== 'Escape' || !started) return;
      ev.preventDefault();
      ev.stopPropagation();
      finish(false);
    };
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onCancel, true);
    window.addEventListener('keydown', onKey, true);
    running = () => finish(false);
  }

  const state = () => api.layout().win;
  const snapshot = (win) => ({ x: win.x, y: win.y, w: win.w, h: win.h, snap: win.snap, max: win.max });
  const origin = () => {
    const base = view.layerBox();
    const desk = view.desk();
    return { left: base.left + desk.x, top: base.top + desk.y, desk };
  };

  // The window strip under the pointer that a single dragged tab could join.
  function mergeAt(movingId, x, y, clientX) {
    const moving = W.byId(state(), movingId);
    if (!moving || moving.tabs.length !== 1) return null;
    const { desk } = origin();
    for (let i = state().z.length - 1; i >= 0; i -= 1) {
      const win = W.byId(state(), state().z[i]);
      if (!win || win === moving || win.min) continue;
      const r = W.rectOf(win, desk);
      if (x < r.x || x > r.x + r.w || y < r.y || y > r.y + r.h) continue;
      if (y > r.y + view.barHeight(win.id)) return null; // its contents cover what is below
      const index = view.tabBoxes(win.id).filter((b) => clientX > b.box.left + b.box.width / 2).length;
      return { id: win.id, index };
    }
    return null;
  }

  // ---- moving ----
  // `joins`: the drag holds a tab, so dropping it on another window's strip merges them.
  // Moving a window by the empty part of its title bar never does.
  function beginMove(id, at, { joins = false } = {}) {
    const win = W.byId(state(), id);
    if (!win) return null;
    const { left, top, desk } = origin();
    const before = snapshot(win);
    let rect = W.rectOf(win, desk);
    const px = at.x - left;
    const py = at.y - top;
    // Pulling a snapped or maximised window away gives it its own size back, under the pointer.
    if (win.max || win.snap) {
      const floating = W.clampRect(win, desk);
      const grab = clamp((px - rect.x) / rect.w, 0, 1);
      rect = W.clampRect({ x: px - grab * floating.w, y: py - clamp(py - rect.y, 0, 24), w: floating.w, h: floating.h }, desk);
      Object.assign(win, rect, { snap: null, max: false });
      api.render();
    }
    const dx = px - rect.x;
    const dy = py - rect.y;
    view.busy(id, true);
    let drop = { x: rect.x, y: rect.y, zone: null, merge: null };
    return {
      to(ev) {
        const x = ev.clientX - left;
        const y = ev.clientY - top;
        const nx = clamp(x - dx, 0, desk.w - rect.w);
        const ny = clamp(y - dy, 0, desk.h - rect.h);
        view.shift(id, Math.round(nx - rect.x), Math.round(ny - rect.y));
        const merge = joins ? mergeAt(id, x, y, ev.clientX) : null;
        const zone = merge ? null : zoneAt(x, y, desk);
        view.showZone(zone, id);
        view.showMarker(merge);
        view.fade(id, !!merge);
        drop = { x: Math.round(nx), y: Math.round(ny), zone, merge };
      },
      end(commit) {
        view.shift(id, 0, 0);
        view.busy(id, false);
        view.fade(id, false);
        view.showZone(null);
        view.showMarker(null);
        const now = W.byId(state(), id);
        if (!now) return;
        if (!commit) {
          Object.assign(now, before);
          api.render();
          return;
        }
        if (drop.merge) {
          api.merge(now.active, drop.merge.id, drop.merge.index);
        } else if (drop.zone) {
          // Restoring later brings back where the window was before the drag.
          Object.assign(now, { x: before.x, y: before.y, w: before.w, h: before.h, max: drop.zone === 'max', snap: drop.zone === 'max' ? null : drop.zone });
          api.changed();
        } else if (drop.x !== rect.x || drop.y !== rect.y) {
          Object.assign(now, { x: drop.x, y: drop.y, w: rect.w, h: rect.h });
          api.changed();
        } else {
          api.render();
        }
        api.focusContent();
      },
    };
  }

  function move(e, id, options) {
    let session = null;
    track(e, {
      start: (at) => { session = beginMove(id, at, options); return !!session; },
      move: (ev) => session.to(ev),
      end: (commit) => session?.end(commit),
    });
  }

  // ---- resizing ----
  function beginResize(id, dir) {
    const win = W.byId(state(), id);
    if (!win) return null;
    const { desk } = origin();
    const before = snapshot(win);
    const from = W.rectOf(win, desk);
    const { minW, minH } = floor(win, from, desk);
    let rect = from;
    let fitted = view.bodySize(id, from);
    let fittedAt = 0;
    let timer = 0;
    view.busy(id, true);
    const draw = () => {
      clearTimeout(timer);
      const due = performance.now() - fittedAt >= FIT_EVERY;
      if (due) {
        fittedAt = performance.now();
        fitted = view.bodySize(id, rect);
      } else {
        // One more fit once the pointer rests.
        timer = setTimeout(draw, FIT_EVERY);
      }
      view.reshape(id, rect, fitted);
    };
    return {
      to(dx, dy) {
        let { x, y, w, h: height } = from;
        if (dir.includes('e')) w = clamp(from.w + dx, minW, desk.w - from.x);
        if (dir.includes('s')) height = clamp(from.h + dy, minH, desk.h - from.y);
        if (dir.includes('w')) {
          x = clamp(from.x + dx, 0, from.x + from.w - minW);
          w = from.x + from.w - x;
        }
        if (dir.includes('n')) {
          y = clamp(from.y + dy, 0, from.y + from.h - minH);
          height = from.y + from.h - y;
        }
        rect = { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(height) };
        draw();
      },
      end(commit) {
        clearTimeout(timer);
        view.busy(id, false);
        view.unclip(id);
        const now = W.byId(state(), id);
        if (!now) return;
        if (commit && (rect.x !== from.x || rect.y !== from.y || rect.w !== from.w || rect.h !== from.h)) {
          Object.assign(now, rect, { snap: null, max: false });
          api.changed();
        } else {
          Object.assign(now, before);
          api.render();
        }
        api.focusContent();
      },
    };
  }

  function resize(e, id, dir) {
    let session = null;
    let from = null;
    const cursor = { n: 'ns-resize', s: 'ns-resize', e: 'ew-resize', w: 'ew-resize', ne: 'nesw-resize', sw: 'nesw-resize', nw: 'nwse-resize', se: 'nwse-resize' }[dir];
    track(e, {
      threshold: 1,
      cursor,
      start: (at) => { from = at; session = beginResize(id, dir); return !!session; },
      move: (ev) => session.to(ev.clientX - from.x, ev.clientY - from.y),
      end: (commit) => session?.end(commit),
    });
  }

  // ---- dragging a tab ----
  // The only tab of a window moves the window. A tab among several reorders inside its
  // strip, and becomes a window of its own when pulled out of it.
  function dragTab(e, tabId) {
    if (e.button !== 0 || e.target.closest('.tab-btn, input')) return;
    const win = W.byTab(state(), tabId);
    if (!win) return;
    if (win.tabs.length === 1) {
      move(e, win.id, { joins: true });
      return;
    }
    const home = { id: win.id, index: win.tabs.indexOf(tabId) };
    let torn = null;
    let index = home.index;
    track(e, {
      threshold: THRESHOLD + 1,
      start: () => { view.tabElement(tabId)?.classList.add('dragged'); },
      move: (ev) => {
        if (torn) {
          torn.to(ev);
          return;
        }
        const bar = view.barBox(home.id);
        if (bar && ev.clientY > bar.top - 24 && ev.clientY < bar.bottom + 24 && ev.clientX > bar.left - 48 && ev.clientX < bar.right + 48) {
          index = view.tabBoxes(home.id).filter((b) => b.id !== tabId && ev.clientX > b.box.left + b.box.width / 2).length;
          view.showMarker({ id: home.id, index }, tabId);
          return;
        }
        view.showMarker(null);
        view.tabElement(tabId)?.classList.remove('dragged');
        const source = W.byId(state(), home.id);
        const { left, top, desk } = origin();
        const size = source.max ? W.clampRect(source, desk) : W.rectOf(source, desk);
        const rect = W.clampRect({ x: ev.clientX - left - 80, y: ev.clientY - top - 16, w: size.w, h: size.h }, desk);
        const fresh = api.detach(tabId, rect);
        torn = fresh && beginMove(fresh.id, { x: ev.clientX, y: ev.clientY }, { joins: true });
        torn?.to(ev);
      },
      end: (commit) => {
        view.showMarker(null);
        view.tabElement(tabId)?.classList.remove('dragged');
        if (torn) {
          torn.end(commit);
          if (!commit) api.merge(tabId, home.id, home.index);
          return;
        }
        if (commit && index !== home.index) api.reorder(tabId, index);
      },
    });
  }

  // How small a window may be made by hand: what its views need. One that the grid or a
  // snap already made smaller does not jump back.
  function floor(win, from, desk) {
    const need = api.minSize(win);
    return { minW: Math.min(need.w, desk.w, Math.max(W.MIN_W, from.w)), minH: Math.min(need.h, desk.h, Math.max(W.MIN_H, from.h)) };
  }

  // ---- arrow keys ----
  function keys(id, kind) {
    const win = W.byId(state(), id);
    if (!win) return;
    const { desk } = origin();
    const before = snapshot(win);
    let rect = W.rectOf(win, desk);
    const { minW, minH } = floor(win, rect, desk);
    let fitted = view.bodySize(id, rect);
    let fittedAt = 0;
    let timer = 0;
    const name = api.info(win.active)?.title || '';
    const live = h('span', { class: 'offscreen', 'aria-live': 'polite' });
    const title = t(kind === 'move' ? 'win_moving' : 'win_resizing', { name });
    const panel = h('div', { class: 'win-keys', role: 'dialog', 'aria-label': title, tabindex: '-1' },
      h('strong', { text: title }), h('span', { text: t('win_keysHint') }), live);
    view.busy(id, true);
    const draw = () => {
      clearTimeout(timer);
      if (performance.now() - fittedAt >= FIT_EVERY) {
        fittedAt = performance.now();
        fitted = view.bodySize(id, rect);
      } else {
        timer = setTimeout(draw, FIT_EVERY);
      }
      view.reshape(id, rect, fitted);
    };
    let open = true;
    const done = (commit) => {
      if (!open) return;
      open = false;
      clearTimeout(timer);
      panel.remove();
      view.busy(id, false);
      view.unclip(id);
      const now = W.byId(state(), id);
      if (now) {
        if (commit) Object.assign(now, rect, { snap: null, max: false });
        else Object.assign(now, before);
        if (commit) api.changed();
        else api.render();
      }
      api.focusContent();
    };
    panel.addEventListener('keydown', (e) => {
      const step = e.shiftKey ? 64 : 16;
      const way = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
      if (way) {
        e.preventDefault();
        e.stopPropagation();
        // Right is wider and Down taller; at the far edge the window grows the other way.
        const next = kind === 'move'
          ? { ...rect, x: rect.x + way[0] * step, y: rect.y + way[1] * step }
          : { ...rect, w: Math.max(minW, rect.w + way[0] * step), h: Math.max(minH, rect.h + way[1] * step) };
        rect = W.clampRect(next, desk);
        live.textContent = kind === 'move' ? `${rect.x}, ${rect.y}` : `${rect.w} × ${rect.h}`;
        draw();
      } else if (e.key === 'Enter' || e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        done(e.key === 'Enter');
      } else if (e.key === 'Tab') {
        e.preventDefault();
      }
    });
    // Clicking elsewhere keeps the new place, as a window system does.
    panel.addEventListener('focusout', () => setTimeout(() => { if (open && !panel.contains(document.activeElement)) done(true); }, 0));
    api.host().append(panel);
    Object.assign(panel.style, { left: desk.x + Math.round(desk.w / 2) + 'px', top: desk.y + 12 + 'px' });
    panel.focus();
  }

  return { move, resize, dragTab, keys, cancel: () => running?.() };
}
