// Context menu and popover housekeeping.
import { h, icon } from '../core/dom.js';
import { atLeast } from '../core/role.js';

let menu = null;

// Terminals live in frames; only the workbench can hand one the keyboard back.
let terminalFocus = () => {};
export const setTerminalFocus = (fn) => { terminalFocus = fn; };
export const focusTerminalBack = () => terminalFocus();

// Menus, dialogs and popovers give the keyboard back to what had it. For a frame that memory
// is wrong: Chrome can still name a terminal the user has since left. So the frame is let go
// before anything opens, and the workbench picks the terminal afterwards.
export function releaseFrame() {
  const at = document.activeElement;
  if (at?.tagName === 'IFRAME') at.blur();
  return at;
}

export function closeMenu(restoreFocus) {
  if (!menu) return;
  const { el, opener, onClose } = menu;
  menu = null;
  el.remove();
  if (restoreFocus && opener && opener.isConnected) {
    if (opener.tagName === 'IFRAME') terminalFocus();
    else opener.focus();
  }
  if (onClose) onClose();
}
export const menuOpen = () => !!menu;

export function closePopovers() {
  for (const el of document.querySelectorAll('.pop:popover-open')) el.hidePopover();
}

// Accepts openMenu(items, x, y), openMenu(items, {x, y}), openMenu(items, anchorElement)
// and openMenu(items, mouseEvent), so panel authors can use whichever is natural.
function position(args) {
  const [a, b] = args;
  if (typeof a === 'number') return { x: a, y: b };
  if (a instanceof Event) {
    a.preventDefault();
    if (a.clientX || a.clientY) return { x: a.clientX, y: a.clientY };
    return position([a.currentTarget instanceof Element ? a.currentTarget : a.target]);
  }
  if (a instanceof Element) {
    const box = a.getBoundingClientRect();
    return { x: box.left, y: box.bottom + 2, anchor: box };
  }
  if (a && typeof a.x === 'number') return { x: a.x, y: a.y };
  return { x: window.innerWidth / 2 - 100, y: window.innerHeight / 3 };
}

/*
 * Items: {id?, label, icon? | lead? (an element), action, hint?, info? (the hint is no key), danger?, disabled?, checked?,
 * needs?: 'editor' | 'owner' (left out for anybody below)} or '-'.
 * `onSelect` and `onClick` are accepted as aliases of `action`.
 */
export function openMenu(items, ...at) {
  closeMenu();
  closePopovers();
  const list = items.filter((item) => item && atLeast(item.needs));
  const el = h('div', { class: 'menu', role: 'menu', popover: 'manual' });
  let separator = false;
  for (const item of list) {
    if (item === '-' || item.separator) { separator = el.childElementCount > 0; continue; }
    if (separator) el.append(h('hr'));
    separator = false;
    if (item.header) { el.append(h('div', { class: 'menu-label', text: item.header })); continue; }
    const run = item.action || item.onSelect || item.onClick;
    const checkable = item.checked !== undefined;
    el.append(h('button', {
      type: 'button',
      id: item.id,
      role: checkable ? 'menuitemradio' : 'menuitem',
      'aria-checked': checkable ? String(!!item.checked) : null,
      class: item.danger ? 'danger' : '',
      disabled: item.disabled,
      onclick: () => { closeMenu(true); run?.(); },
    },
    checkable ? icon('check', item.checked ? '' : 'invisible') : item.lead || icon(item.icon || 'blank'),
    h('span', { class: 'menu-text', text: item.label }),
    item.hint ? h('kbd', { text: item.hint, class: item.info ? null : 'keys-hint' }) : null));
  }
  el.addEventListener('keydown', (e) => {
    const buttons = [...el.querySelectorAll('button:not(:disabled)')];
    const i = buttons.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') buttons[(i + 1) % buttons.length]?.focus();
    else if (e.key === 'ArrowUp') buttons[(i - 1 + buttons.length) % buttons.length]?.focus();
    else if (e.key === 'Home') buttons[0]?.focus();
    else if (e.key === 'End') buttons[buttons.length - 1]?.focus();
    else if (e.key === 'Escape' || e.key === 'Tab') closeMenu(true);
    else return;
    e.preventDefault();
    e.stopPropagation();
  });
  menu = { el, opener: releaseFrame() };
  // Inside a modal dialog the menu must be its descendant to stay interactive.
  const modal = [...document.querySelectorAll('dialog[open]')].pop();
  (modal || document.body).append(el);
  el.showPopover();
  const { x, y, anchor } = position(at);
  el.style.left = '0'; // measured with the whole width at its disposal
  const box = { width: el.offsetWidth, height: el.offsetHeight }; // not the rectangle: the opening animation scales it
  let top = y;
  if (anchor && y + box.height > window.innerHeight - 4) top = anchor.top - box.height - 2;
  el.style.left = Math.max(4, Math.min(x, window.innerWidth - box.width - 4)) + 'px';
  el.style.top = Math.max(4, Math.min(top, window.innerHeight - box.height - 4)) + 'px';
  el.querySelector('button:not(:disabled)')?.focus({ preventScroll: true });
}

export function initMenus(onDismiss) {
  document.addEventListener('pointerdown', (e) => { if (menu && !menu.el.contains(e.target)) closeMenu(); }, true);
  window.addEventListener('resize', () => closeMenu());
  // Clicks inside a terminal never reach this document; losing window focus is the only signal.
  window.addEventListener('blur', () => { closeMenu(); closePopovers(); onDismiss?.(); });
}
