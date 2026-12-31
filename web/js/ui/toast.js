import { $, h, iconButton } from '../core/dom.js';
import { t } from '../i18n/index.js';

// A manual popover lives in the top layer, so notices stay visible above open dialogs.
export function toast(message, type = 'info', { action, onAction } = {}) {
  const host = $('toasts');
  const note = h('div', { class: 'toast is-' + type, role: type === 'error' ? 'alert' : 'status' },
    h('span', { class: 'toast-text', text: message }),
    action ? h('button', { type: 'button', class: 'btn', text: action, onclick: () => { dismiss(); onAction(); } }) : null,
    iconButton('x', t('dismiss'), () => dismiss()));
  let timer = null;
  const dismiss = () => {
    clearTimeout(timer);
    note.remove();
    if (!host.childElementCount && host.matches(':popover-open')) host.hidePopover();
  };
  host.append(note);
  while (host.childElementCount > 3) host.firstElementChild.remove();
  // Re-showing puts the stack above any dialog opened since.
  if (host.matches(':popover-open')) host.hidePopover();
  host.showPopover();
  const arm = () => { timer = setTimeout(dismiss, action ? 8000 : type === 'error' ? 7000 : 3200); };
  note.addEventListener('pointerenter', () => clearTimeout(timer));
  note.addEventListener('pointerleave', arm);
  arm();
  return dismiss;
}

// Feature modules may say a coded server error in the user's language: (err) => text or null.
export const failTexts = [];
export const sayError = (err) => failTexts.reduce((found, say) => found || say(err), null) || err?.error || err?.message || String(err);
export const fail = (err) => toast(sayError(err), 'error');
