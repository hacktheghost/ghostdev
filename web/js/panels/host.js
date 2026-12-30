// The right panel: tabs for the registered panels, mounted on first use and updated when
// the selected workspace changes. Docked on wide screens, an overlay or sheet below.
import { $, h, icon, reconcile, setAttr, setClass, setText } from '../core/dom.js';
import * as store from '../core/store.js';
import { settings, saveSetting } from '../core/settings.js';
import { schedule } from '../core/emitter.js';
import { lang, t } from '../i18n/index.js';
import { coarsePointer, narrow } from '../terminal/keybar.js';
import * as wb from '../workbench/index.js';
import { panels, ready } from './index.js';
import { moved, ordered } from './order.js';
import { openMenu } from '../ui/menu.js';
import { createCtx, panelWorkspace } from './ctx.js';
import { machineOf } from '../machines/ids.js';
import { panelAllowed } from '../core/role.js';

const WIDE = window.matchMedia('(min-width: 1280px)');

let aside = null;
let tablist = null;
let body = null;
let opener = null; // what had the focus when the sheet opened
let sheetOpen = false; // narrow screens: not remembered
const mounted = new Map(); // id -> { el, instance }
let signature = '';
let listeners = () => {};

// The panels that work on a workspace of another machine; the rest would show this one's.
const ELSEWHERE = new Set(['changes', 'search', 'info']);
const offered = () => panels.filter((p) => p.where === 'right' && panelAllowed(p.id) && (!machineOf(wb.currentKey()) || ELSEWHERE.has(p.id)) && (p.id !== 'files' || store.data.stats?.files !== false));
const available = () => {
  const list = offered();
  return ordered(list.map((p) => p.id), settings.panelOrder).map((id) => list.find((p) => p.id === id));
};
export const panelList = available;
export const hasPanel = (id) => available().some((p) => p.id === id);

export function isOpen() {
  if (narrow.matches) return sheetOpen;
  if (settings.rightOpen !== null) return settings.rightOpen;
  return WIDE.matches && !!wb.currentWorkspace();
}
export function activeId() {
  const list = available();
  return list.find((p) => p.id === settings.rightPanel)?.id || list[0]?.id || null;
}

export function open(id) {
  if (id && hasPanel(id)) saveSetting('rightPanel', id);
  if (narrow.matches) {
    if (!sheetOpen) opener = document.activeElement;
    sheetOpen = true;
  } else saveSetting('rightOpen', true);
  render(true);
}
export function close() {
  if (narrow.matches) sheetOpen = false;
  else saveSetting('rightOpen', false);
  const hadFocus = aside.contains(document.activeElement);
  render();
  if (!hadFocus) return;
  if (!narrow.matches || !coarsePointer.matches) { wb.focusTerminal(); return; }
  // The button that opened it is out of reach until the sheet has gone (render, above).
  const back = opener;
  opener = null;
  schedule(() => {
    const usable = back?.isConnected && back.tagName !== 'IFRAME' && back !== document.body && back.offsetParent && !back.closest('[inert]');
    (usable ? back : $('more-button')).focus({ preventScroll: true });
  });
}
export function toggle(id) {
  if (isOpen() && (!id || id === activeId())) close();
  else open(id);
}
const showTerminal = () => {
  if (narrow.matches && sheetOpen) close();
};
const hostApi = { showPanel: (id) => open(id), close, showTerminal };

const titleOf = (panel) => {
  try { return panel.title(t); } catch (e) { return panel.id; }
};

function guard(panel, what, fn) {
  try {
    return fn();
  } catch (e) {
    console.error(`panel ${panel.id} ${what}:`, e);
    return null;
  }
}

function mountPanel(panel) {
  let record = mounted.get(panel.id);
  if (record) return record;
  const el = h('div', { class: 'panel-body', id: 'panel-' + panel.id, role: 'tabpanel', 'aria-labelledby': 'panel-tab-' + panel.id });
  body.append(el);
  record = { el, instance: null };
  mounted.set(panel.id, record);
  record.instance = guard(panel, 'mount', () => panel.mount(el, createCtx(panel.id, hostApi)));
  if (!record.instance) el.append(h('p', { class: 'muted pad', text: t('panelFailed') }));
  return record;
}

function unmount(id) {
  const record = mounted.get(id);
  if (!record) return;
  mounted.delete(id);
  guard({ id }, 'destroy', () => record.instance?.destroy?.());
  record.el.remove();
}

// Everything a panel could care about, minus what changes constantly.
function contextSignature() {
  const ws = panelWorkspace();
  if (!ws) return 'none ' + lang();
  const { lastActive, sessions, ...rest } = ws;
  return JSON.stringify([rest, store.project(ws.projectId), lang()]);
}

const badgeOf = (p) => (p.badge ? guard(p, 'badge', () => p.badge(createCtx(p.id, hostApi))) : null);

// Names while they all fit. If not, only the open panel keeps its name, and the "more" button
// lists every panel by name; what still does not fit is only there, never the open one.
function fitTabs() {
  if (aside.hidden) return;
  const tabs = [...tablist.children];
  const more = $('right-more');
  const fits = () => tablist.scrollWidth <= tablist.clientWidth;
  tablist.classList.remove('is-compact');
  more.hidden = true;
  for (const tab of tabs) tab.hidden = false;
  if (fits()) return;
  tablist.classList.add('is-compact');
  more.hidden = false;
  for (const tab of tabs.reverse()) {
    if (fits()) return;
    if (tab.getAttribute('aria-selected') !== 'true') tab.hidden = true;
  }
}

function panelMenu(anchor) {
  const current = activeId();
  openMenu(available().map((p) => ({ id: 'panel-menu-' + p.id, label: titleOf(p), checked: p.id === current, hint: String(badgeOf(p) || ''), info: true, action: () => open(p.id) })), anchor);
}

function orderMenu(id, event) {
  const ids = available().map((p) => p.id);
  const move = (by) => { saveSetting('panelOrder', moved(ids, id, by)); render(); };
  openMenu([
    ids[0] !== id && { label: t('moveLeft'), icon: 'left', action: () => move(-1) },
    ids[ids.length - 1] !== id && { label: t('moveRight'), icon: 'right', action: () => move(1) },
    settings.panelOrder && '-',
    settings.panelOrder && { label: t('panelsReset'), icon: 'restore', action: () => { saveSetting('panelOrder', null); render(); } },
  ], event);
}

function renderTabs() {
  const list = available();
  const current = activeId();
  reconcile(tablist, list, (p) => p.id, (p) => {
    const label = h('span', { class: 'panel-tab-name' });
    const badge = h('span', { class: 'tab-badge', hidden: true });
    const el = h('button', { type: 'button', role: 'tab', class: 'panel-tab-button', id: 'panel-tab-' + p.id, 'aria-controls': 'panel-' + p.id, onclick: () => open(p.id), oncontextmenu: (e) => orderMenu(p.id, e) }, icon(p.icon), label, badge);
    return { el, label, badge };
  }, (node, p) => {
    setText(node.label, titleOf(p));
    setAttr(node.el, 'title', titleOf(p));
    const selected = p.id === current;
    setAttr(node.el, 'aria-selected', selected ? 'true' : 'false');
    setAttr(node.el, 'tabindex', selected ? '0' : '-1');
    setClass(node.el, 'panel-tab-button' + (selected ? ' active' : ''));
    const count = badgeOf(p);
    node.badge.hidden = !count;
    setText(node.badge, count > 99 ? '99+' : count || '');
  });
  fitTabs();
}

function renderNow(focusPanel) {
  const visible = isOpen();
  const wasHidden = aside.hidden;
  aside.hidden = !visible;
  document.body.classList.toggle('right-open', visible);
  setSheet(narrow.matches && visible);
  const next = contextSignature();
  if (next !== signature) {
    signature = next;
    for (const [id, record] of mounted) {
      const panel = panels.find((p) => p.id === id);
      if (panel && record.instance?.update) guard(panel, 'update', () => record.instance.update(createCtx(id, hostApi)));
    }
  }
  renderTabs();
  if (visible) {
    const id = activeId();
    const panel = available().find((p) => p.id === id);
    if (panel) {
      const fresh = !mounted.has(id);
      const record = mountPanel(panel);
      const switched = record.el.hidden;
      for (const [other, entry] of mounted) entry.el.hidden = other !== id;
      if (!fresh && (switched || wasHidden)) guard(panel, 'shown', () => record.instance?.shown?.());
      if (focusPanel && narrow.matches && !aside.contains(document.activeElement)) {
        // Not a field on a touch screen: that would open the keyboard over the sheet.
        const first = coarsePointer.matches ? tablist.querySelector('[aria-selected="true"]') : record.el.querySelector('input, button, [tabindex]');
        (first || $('right-close')).focus({ preventScroll: true });
      }
    }
  }
  for (const id of [...mounted.keys()]) if (!available().some((p) => p.id === id)) unmount(id);
  listeners();
}

// On phones the panel is a full-screen sheet: what it covers is out of reach.
function setSheet(on) {
  document.body.classList.toggle('sheet-open', on);
  $('topbar').inert = on;
  $('keybar').inert = on;
  $('center').inert = on || document.body.classList.contains('drawer-open');
}

let pendingFocus = false;
function paint() {
  const focus = pendingFocus;
  pendingFocus = false;
  renderNow(focus);
}
export function render(focusPanel = false) {
  pendingFocus = pendingFocus || focusPanel;
  schedule(paint);
}

// Language changes remount, so every label is rebuilt.
export function relabel() {
  for (const id of [...mounted.keys()]) unmount(id);
  signature = '';
  render();
}

export function init({ onChange }) {
  aside = $('right');
  tablist = $('right-tabs');
  body = $('right-body');
  listeners = onChange || listeners;
  tablist.addEventListener('keydown', (e) => {
    const tabs = [...tablist.querySelectorAll('[role="tab"]')];
    const i = tabs.indexOf(document.activeElement);
    if (i < 0) return;
    const next = e.key === 'ArrowRight' ? tabs[(i + 1) % tabs.length] : e.key === 'ArrowLeft' ? tabs[(i - 1 + tabs.length) % tabs.length] : e.key === 'Home' ? tabs[0] : e.key === 'End' ? tabs[tabs.length - 1] : null;
    if (!next) return;
    e.preventDefault();
    next.click();
    schedule(() => next.focus({ preventScroll: true })); // once it is back from the menu
  });
  aside.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !e.defaultPrevented && !e.target.closest('textarea, input, dialog')) { e.preventDefault(); close(); }
  });
  $('right-close').addEventListener('click', close);
  $('right-more').addEventListener('click', (e) => panelMenu(e.currentTarget));
  new ResizeObserver(() => schedule(fitTabs)).observe(aside);
  wb.onWorkbench('select', () => render());
  store.on('workspaces', () => render());
  store.on('projects', () => render());
  store.on('stats', () => render());
  narrow.addEventListener('change', () => { sheetOpen = false; render(); });
  WIDE.addEventListener('change', () => render());
  ready.then((panel) => { if (panel) render(); });
  render();
}
