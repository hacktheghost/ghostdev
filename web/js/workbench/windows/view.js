// Draws the floating windows: each frame with its title bar (the tabs are in it), buttons
// and resize grips, the snap preview, and where each window's content goes. Contents stay
// in the shared layer and are only moved and stacked, never reparented, so raising, moving
// or minimising a window cannot reload a terminal.
import { h, icon, iconButton, setAttr, setClass } from '../../core/dom.js';
import { keyLabel } from '../../core/platform.js';
import { t } from '../../i18n/index.js';
import { contextTrigger } from '../../ui/longpress.js';
import * as W from '../../layout/windows.js';
import { renderTabs, wireTablist } from '../tabs.js';
import { onBackground } from '../../core/background.js';
import { createWall, placeWall, shiftWall } from './wall.js';

const BASE_Z = 10; // each window takes three levels: frame, contents, grips
const DIRS = ['n', 's', 'e', 'w', 'nw', 'ne', 'sw', 'se'];
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const appear = (el) => {
  if (el && !reducedMotion.matches) el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 110, easing: 'ease-out' });
};

export function createWindowView({ desktop, layerRoot, layer, api }) {
  const records = new Map();
  let layout = null; // null while tiles are shown
  const preview = h('div', { class: 'win-preview', hidden: true, 'aria-hidden': 'true' });
  const marker = h('div', { class: 'win-marker', hidden: true, 'aria-hidden': 'true' });
  layerRoot.append(preview, marker);
  new ResizeObserver(() => { if (layout) api.resized(); }).observe(desktop);
  onBackground(() => { if (layout) api.resized(); });

  // The desktop in layer coordinates.
  function desk() {
    const base = layerRoot.getBoundingClientRect();
    const box = desktop.getBoundingClientRect();
    return { x: Math.round(box.left - base.left), y: Math.round(box.top - base.top), w: Math.round(box.width), h: Math.round(box.height), layer: base };
  }

  const state = () => layout?.win;
  const winOf = (id) => (layout ? W.byId(state(), id) : null);
  const contents = (id) => (winOf(id)?.tabs || []).map((tabId) => layer.get(tabId)?.el).filter(Boolean);
  const barHeight = (record) => record.bar.offsetHeight || 32;

  const tabApi = {
    info: (id) => api.info(id),
    activate: (id) => api.activate(id),
    close: (id) => api.closeTab(id),
    rename: (id) => api.rename(id),
    dblclick: (id) => api.toggleMaxTab(id),
    menu: (id, ...at) => api.tabMenu(id, ...at),
    drag: (e, id) => api.dragTab(e, id),
  };

  function create(id) {
    const tablist = h('div', { class: 'tablist', role: 'tablist' });
    wireTablist(tablist, tabApi);
    const menu = iconButton('dots', t('win_menu'), () => api.windowMenu(id, menu), 'win-btn win-menu');
    menu.setAttribute('aria-haspopup', 'menu');
    const min = iconButton('win-min', t('win_minimize'), () => api.minimize(id), 'win-btn win-minimize');
    const max = iconButton('win-max', t('win_maximize'), () => api.toggleMax(id), 'win-btn win-maximize');
    const close = iconButton('x', t('win_close'), () => api.closeWindow(id), 'win-btn win-close');
    const bar = h('div', { class: 'win-bar' }, tablist, h('span', { class: 'spacer' }), h('div', { class: 'win-buttons' }, menu, min, max, close));
    const wall = createWall();
    const frame = h('section', { class: 'win', role: 'region', dataset: { win: id } }, wall, bar);
    const grips = h('div', { class: 'win-grips', 'aria-hidden': 'true', dataset: { win: id } }, DIRS.map((dir) => h('div', { class: 'grip g-' + dir, dataset: { dir } })));
    const onBar = (e) => !e.target.closest('button, input, .tab');
    frame.addEventListener('pointerdown', () => api.raise(id), true);
    bar.addEventListener('pointerdown', (e) => {
      if (!onBar(e) || e.button !== 0) return;
      e.preventDefault(); // the terminal keeps the keyboard while its window is moved
      api.move(e, id);
    });
    bar.addEventListener('click', (e) => { if (onBar(e)) api.focusContent(); });
    bar.addEventListener('dblclick', (e) => { if (onBar(e)) api.toggleMax(id); });
    contextTrigger(bar, (x, y, e) => { if (!e?.target?.closest?.('.tab')) api.windowMenu(id, x, y); });
    grips.addEventListener('pointerdown', (e) => {
      const dir = e.target.dataset.dir;
      if (!dir || e.button !== 0) return;
      e.preventDefault();
      api.raise(id);
      api.resize(e, id, dir);
    });
    layerRoot.append(frame, grips);
    appear(frame);
    return { frame, grips, wall, bar, tablist, menu, min, max, close, rect: null, level: BASE_Z, busy: false, hidden: false };
  }

  function frameAt(record, d, rect) {
    for (const el of [record.frame, record.grips]) {
      const s = el.style;
      s.left = d.x + rect.x + 'px';
      s.top = d.y + rect.y + 'px';
      s.width = rect.w + 'px';
      s.height = rect.h + 'px';
    }
    const edge = record.frame.classList.contains('max') ? 0 : 1;
    placeWall(record.wall, d.layer.left + d.x + rect.x + edge, d.layer.top + d.y + rect.y + edge);
  }

  function label(record, win) {
    const title = api.info(win.active)?.title || '';
    setAttr(record.frame, 'aria-label', title);
    const set = (button, text, keys) => {
      setAttr(button, 'aria-label', text);
      setAttr(button, 'title', keys ? `${text} (${keyLabel(keys)})` : text);
    };
    set(record.menu, t('win_menuNamed', { name: title }), 'Alt+Shift+M');
    set(record.min, t('win_minimize'));
    set(record.max, t(win.max ? 'win_restore' : 'win_maximize'), 'Alt+Z');
    set(record.close, t('win_close'), 'Alt+Shift+X');
    const glyph = win.max ? 'win-restore' : 'win-max';
    if (record.glyph !== glyph) {
      record.glyph = glyph;
      record.max.replaceChildren(icon(glyph));
    }
  }

  function render(next) {
    layout = next;
    const d = desk();
    const focused = W.top(state());
    const used = new Set();
    for (const win of state().list) {
      used.add(win.id);
      let record = records.get(win.id);
      if (!record) {
        record = create(win.id);
        records.set(win.id, record);
      }
      record.level = BASE_Z + W.rank(state(), win.id) * 3;
      setClass(record.frame, ['win', win === focused && 'focused', win.max && 'max', win.tabs.length === 1 && 'single', win.min && 'min', record.faded && 'faded'].filter(Boolean).join(' '));
      setClass(record.grips, 'win-grips' + (win.max || win.min ? ' off' : ''));
      if (!record.busy && !win.min) {
        record.rect = W.rectOf(win, d);
        frameAt(record, d, record.rect);
      }
      record.frame.style.zIndex = String(record.level);
      record.grips.style.zIndex = String(record.level + 2);
      if (record.hidden && !win.min) {
        appear(record.frame);
        appear(layer.get(win.active)?.el);
      }
      record.hidden = win.min;
      renderTabs(record.tablist, win.tabs, win.active, tabApi);
      record.tablist.setAttribute('aria-label', t('tabs'));
      label(record, win);
    }
    for (const [id, record] of records) {
      if (used.has(id)) continue;
      record.frame.remove();
      record.grips.remove();
      records.delete(id);
    }
  }

  // Below the title bar and inside the 1px border (none when maximised).
  function body(win, rect, d, bar) {
    const edge = win.max ? 0 : 1;
    return { left: d.x + rect.x + edge, top: d.y + rect.y + edge + bar, width: Math.max(0, rect.w - 2 * edge), height: Math.max(0, rect.h - 2 * edge - bar) };
  }

  function place() {
    if (!layout) return;
    const d = desk();
    for (const win of state().list) {
      const record = records.get(win.id);
      if (!record) continue;
      for (const tabId of win.tabs) layer.stack(tabId, record.level + 1);
      // A minimised window keeps its size, so its terminal is not refitted meanwhile.
      if (win.min || record.busy) continue;
      const box = body(win, record.rect, d, barHeight(record));
      for (const tabId of win.tabs) layer.place(tabId, box);
    }
  }

  // What has to be shown: the active tab of every window that is not minimised.
  function visible() {
    if (!layout) return [];
    const d = desk();
    return state().list.filter((win) => !win.min && records.has(win.id)).map((win) => {
      const record = records.get(win.id);
      return { tabId: win.active, box: () => body(win, record.rect, d, barHeight(record)) };
    });
  }

  function hide() {
    if (!layout) return;
    for (const win of state().list) for (const tabId of win.tabs) layer.stack(tabId, null);
    layout = null;
    for (const record of records.values()) {
      record.frame.remove();
      record.grips.remove();
    }
    records.clear();
    preview.hidden = true;
    marker.hidden = true;
  }

  // ---- used by gestures ----
  function busy(id, on) {
    const record = records.get(id);
    if (record) record.busy = on;
  }

  function shift(id, dx, dy) {
    const record = records.get(id);
    if (!record) return;
    const value = dx || dy ? `translate(${dx}px, ${dy}px)` : '';
    for (const el of [record.frame, record.grips, ...contents(id)]) el.style.transform = value;
    shiftWall(record.wall, dx, dy);
  }

  // While resizing, the content keeps its size (no refit) and is clipped to the window;
  // `fitted` is the size it was last given.
  function reshape(id, rect, fitted) {
    const record = records.get(id);
    const win = winOf(id);
    if (!record || !win) return fitted;
    const d = desk();
    frameAt(record, d, rect);
    record.rect = rect;
    const box = body({ max: false }, rect, d, barHeight(record));
    const size = fitted || { width: box.width, height: box.height };
    const over = Math.max(0, size.width - box.width);
    const under = Math.max(0, size.height - box.height);
    for (const tabId of win.tabs) {
      layer.place(tabId, { left: box.left, top: box.top, width: size.width, height: size.height });
      const el = layer.get(tabId)?.el;
      if (el) el.style.clipPath = over || under ? `inset(0 ${over}px ${under}px 0)` : '';
    }
    return size;
  }

  const bodySize = (id, rect) => {
    const record = records.get(id);
    const box = body({ max: false }, rect, desk(), record ? barHeight(record) : 32);
    return { width: box.width, height: box.height };
  };

  const unclip = (id) => contents(id).forEach((el) => { el.style.clipPath = ''; });

  function fade(id, on) {
    const record = records.get(id);
    if (!record) return;
    record.faded = on;
    record.frame.classList.toggle('faded', on);
    contents(id).forEach((el) => el.classList.toggle('faded', on));
  }

  function showZone(zone, below) {
    if (!zone) {
      preview.hidden = true;
      return;
    }
    const d = desk();
    const r = zone === 'max' ? { x: 0, y: 0, w: d.w, h: d.h } : W.zoneRect(zone, d);
    Object.assign(preview.style, { left: d.x + r.x + 'px', top: d.y + r.y + 'px', width: r.w + 'px', height: r.h + 'px', zIndex: String((records.get(below)?.level || BASE_Z) - 1) });
    preview.hidden = false;
  }

  // Client boxes of a window's tab strip, to find where a dragged tab would land.
  const tabBoxes = (id) => [...(records.get(id)?.tablist.children || [])].map((el) => ({ id: el.dataset.tab, box: el.getBoundingClientRect() }));
  const barBox = (id) => records.get(id)?.bar.getBoundingClientRect() || null;

  function showMarker(target, skip) {
    if (!target) {
      marker.hidden = true;
      return;
    }
    const tabs = tabBoxes(target.id).filter((x) => x.id !== skip);
    const bar = barBox(target.id);
    if (!bar) return;
    const base = layerRoot.getBoundingClientRect();
    const at = target.index < tabs.length ? tabs[target.index].box.left : tabs.length ? tabs[tabs.length - 1].box.right : bar.left + 4;
    Object.assign(marker.style, { left: at - base.left - 1 + 'px', top: bar.top - base.top + 4 + 'px', width: '2px', height: bar.height - 8 + 'px' });
    marker.hidden = false;
  }

  return {
    render, place, visible, hide, desk,
    layerBox: () => layerRoot.getBoundingClientRect(),
    tabElement: (tabId) => [...records.values()].map((r) => r.tablist.querySelector(`[data-tab="${tabId}"]`)).find(Boolean) || null,
    menuButton: (id) => records.get(id)?.menu || null,
    barHeight: (id) => (records.get(id) ? barHeight(records.get(id)) : 32),
    busy, shift, reshape, bodySize, unclip, fade, showZone, showMarker, tabBoxes, barBox,
    shown: () => !!layout,
  };
}
