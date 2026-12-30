// Modal dialogs on the native <dialog> element: focus trap and Escape come with it.
import { h, iconButton } from '../core/dom.js';
import { t } from '../i18n/index.js';
import { closeMenu, closePopovers, focusTerminalBack, releaseFrame } from './menu.js';

export const anyDialogOpen = () => !!document.querySelector('dialog[open]');

// Whether the dialog with this id is showing. A closed one is only removed when its close
// event fires, a frame later: drop it now, so it can be opened again at once (a creation the
// server refuses quickly reopens its dialog that fast).
export function dialogShowing(id) {
  const dialog = document.getElementById(id);
  if (dialog && !dialog.open) dialog.remove();
  return !!dialog?.open;
}

const openers = new WeakMap();

export function openDialog(dialog) {
  if (dialog.open) return;
  const opener = releaseFrame();
  closeMenu();
  closePopovers();
  openers.set(dialog, opener);
  dialog.showModal();
}

export function wireDialog(dialog) {
  dialog.addEventListener('close', () => {
    if (anyDialogOpen()) return;
    const opener = openers.get(dialog);
    openers.delete(dialog);
    // Return focus to the button or row that opened it; terminals get it back otherwise.
    if (opener && opener.isConnected && opener !== document.body && opener.tagName !== 'IFRAME' && opener.offsetParent !== null) {
      opener.focus({ preventScroll: true });
      if (document.activeElement === opener) return;
    }
    focusTerminalBack();
  });
  // A click on the backdrop targets the dialog element itself.
  dialog.addEventListener('pointerdown', (e) => {
    if (e.target === dialog && !dialog.dataset.sticky) dialog.close();
  });
}

// Run `fn` once the dialog has closed and focus has gone back where it came from, so that
// whatever `fn` focuses keeps it.
export function closeThen(dialog, fn) {
  dialog.addEventListener('close', () => fn(), { once: true });
  dialog.close();
}

// A dialog built on demand and removed on close.
export function createDialog(cls, ...children) {
  const dialog = h('dialog', { class: cls }, ...children);
  document.body.append(dialog);
  wireDialog(dialog);
  dialog.addEventListener('close', () => dialog.remove());
  return dialog;
}

export const dialogHead = (title, dialog, id) => h('div', { class: 'dialog-head' },
  h('h2', { id, text: title }),
  iconButton('x', t('close'), () => dialog.close()));

/*
 * Ask for confirmation, or for text when `field` is given (one line, or a box that keeps
 * its whitespace with `multiline`; Ctrl/Cmd+Enter submits that one).
 * `command`: shown as the command it is, under the body.
 * Resolves null when cancelled, otherwise the text or true. With `checkbox`
 * ({label, checked, onChange}) the result is {value, checked}.
 */
export function askDialog({ title, body, command, field, multiline, okLabel, danger, checkbox }) {
  return new Promise((resolve) => {
    const attrs = { 'aria-label': title, spellcheck: 'false', autocapitalize: 'off' };
    const input = field === undefined ? null
      : multiline ? h('textarea', { rows: '6', ...attrs }) : h('input', { type: 'text', ...attrs });
    if (input) input.value = field;
    const box = checkbox ? h('input', { type: 'checkbox' }) : null;
    if (box) box.checked = !!checkbox.checked;
    let result = null;
    const ok = h('button', { type: 'submit', class: 'btn ' + (danger ? 'danger' : 'primary'), text: okLabel || t('ok') });
    if (box && checkbox.onChange) box.addEventListener('change', () => checkbox.onChange(box.checked, ok));
    const form = h('form', { class: 'ask', method: 'dialog' },
      h('h2', { text: title }),
      body ? h('p', { text: body }) : null,
      command ? h('pre', { class: 'ask-command', text: command }) : null,
      input,
      box ? h('label', { class: 'check-row' }, box, h('span', { text: checkbox.label })) : null,
      h('div', { class: 'ask-actions' },
        h('button', { type: 'button', class: 'btn', text: t('cancel'), onclick: () => dialog.close() }),
        ok));
    if (multiline) {
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) form.requestSubmit();
      });
    }
    form.addEventListener('submit', () => {
      const value = !input ? true : multiline ? input.value : input.value.trim();
      result = box ? { value, checked: box.checked } : value;
    });
    const dialog = createDialog('modal small', form);
    dialog.addEventListener('close', () => resolve(result));
    openDialog(dialog);
    if (box && checkbox.onChange) checkbox.onChange(box.checked, ok);
    if (input) input.select();
    else form.querySelector(danger ? '.btn:not(.danger)' : '.btn.primary').focus();
  });
}
