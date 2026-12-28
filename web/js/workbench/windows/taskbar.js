// The taskbar of windows mode: a button per window (minimised ones live only here) with its
// session state and a mark when it needs you, a new-terminal button and show desktop. It is
// a toolbar: arrows move between buttons, Delete closes a window.
import { h, icon, iconButton, reconcile, setAttr, setClass, setText } from '../../core/dom.js';
import { keyLabel } from '../../core/platform.js';
import { t } from '../../i18n/index.js';
import { contextTrigger } from '../../ui/longpress.js';
import { stateName } from '../../sessions/labels.js';
import * as W from '../../layout/windows.js';

// A window is marked for what needs you, else for a failure; finished and idle stay quiet.
const URGENT = ['perms', 'error'];

export function createTaskbar({ root, api }) {
  const add = iconButton('plus', t('newTerminal'), () => api.newTerminal(add), 'task-new');
  const list = h('div', { class: 'tasks' });
  const desktop = iconButton('desktop', t('win_showDesktop'), () => api.showDesktop(), 'task-desk');
  add.tabIndex = -1;
  desktop.tabIndex = -1;
  root.append(add, list, desktop);
  let current = '';

  const buttons = () => [...root.querySelectorAll('button')];
  const rove = (to) => { for (const b of buttons()) b.tabIndex = b === to ? 0 : -1; };
  root.addEventListener('focusin', (e) => { if (e.target.tagName === 'BUTTON') rove(e.target); });
  root.addEventListener('keydown', (e) => {
    const all = buttons();
    const i = all.indexOf(document.activeElement);
    if (i < 0) return;
    let next = null;
    if (e.key === 'ArrowRight') next = all[(i + 1) % all.length];
    else if (e.key === 'ArrowLeft') next = all[(i - 1 + all.length) % all.length];
    else if (e.key === 'Home') next = all[0];
    else if (e.key === 'End') next = all[all.length - 1];
    else if (e.key === 'Delete' && all[i].dataset.win) api.close(all[i].dataset.win);
    else return;
    e.preventDefault();
    next?.focus();
  });
  list.addEventListener('wheel', (e) => {
    if (list.scrollWidth <= list.clientWidth || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
    list.scrollLeft += e.deltaY;
    e.preventDefault();
  }, { passive: false });

  function create(id) {
    const lead = h('span', { class: 'task-lead' });
    const name = h('span', { class: 'task-name' });
    const count = h('span', { class: 'task-count' });
    const el = h('button', { type: 'button', class: 'task', tabindex: '-1', dataset: { win: id } }, lead, name, count);
    el.addEventListener('click', () => api.toggle(id));
    el.addEventListener('auxclick', (e) => { if (e.button === 1) { e.preventDefault(); api.close(id); } });
    el.addEventListener('mousedown', (e) => { if (e.button === 1) e.preventDefault(); });
    contextTrigger(el, (x, y) => api.menu(id, x, y));
    return { el, lead, name, count, kind: null };
  }

  function update(node, win, focused) {
    const info = api.info(win.active);
    if (!info) return;
    const states = win.tabs.map((id) => api.info(id)?.state);
    const urgent = URGENT.find((s) => states.includes(s));
    const dirty = win.tabs.some((id) => api.info(id)?.dirty);
    setClass(node.el, 'task' + (urgent ? ' st-' + urgent : '') + (focused ? ' focused' : '') + (win.min ? ' min' : '') + (dirty ? ' dirty' : ''));
    const kind = info.kind === 'panel' ? 'panel:' + info.icon : 'dot';
    if (node.kind !== kind) {
      node.kind = kind;
      node.lead.replaceChildren(info.kind === 'panel' ? icon(info.icon || 'file') : h('span', { class: 'dot' }));
    }
    if (info.kind !== 'panel') setClass(node.lead.firstChild, 'dot st-' + info.state);
    setText(node.name, info.title);
    setText(node.count, win.tabs.length > 1 ? String(win.tabs.length) : '');
    const spoken = [
      info.title,
      info.kind === 'panel' ? '' : stateName(info.state),
      urgent && urgent !== info.state ? stateName(urgent) : '',
      win.min ? t('win_minimized') : '',
      dirty ? t('unsaved') : '',
      win.tabs.length > 1 ? t('win_tabCount', { n: win.tabs.length }) : '',
    ].filter(Boolean).join(', ');
    setAttr(node.el, 'aria-label', spoken);
    setAttr(node.el, 'title', info.tooltip);
    setAttr(node.el, 'aria-current', focused ? 'true' : null);
  }

  function render(layout, { workspace }) {
    const state = layout.win;
    const focused = W.top(state);
    const nodes = reconcile(list, state.list.map((w) => w.id), (id) => id, create, (node, id) => update(node, W.byId(state, id), id === focused?.id));
    if (current !== focused?.id) {
      current = focused?.id;
      nodes.get(current)?.el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
    const label = (button, text, keys) => {
      setAttr(button, 'aria-label', text);
      setAttr(button, 'title', keys ? `${text} (${keyLabel(keys)})` : text);
    };
    label(add, t('newTerminal'), 'Alt+N');
    setAttr(add, 'aria-haspopup', workspace ? 'menu' : null);
    label(desktop, t(state.list.some((w) => !w.min) ? 'win_showDesktop' : 'win_restoreAll'), 'Alt+Shift+D');
    desktop.disabled = !state.list.length;
    if (!buttons().some((b) => b.tabIndex === 0 && !b.disabled)) rove(nodes.get(current)?.el || add);
    root.setAttribute('aria-label', t('win_taskbar'));
  }

  return { render, addButton: add };
}
