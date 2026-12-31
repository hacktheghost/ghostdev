import { h } from '../core/dom.js';
import { t } from '../i18n/index.js';
import { toast } from './toast.js';

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (e) {
    // The Clipboard API is missing on plain-http LAN installs.
    const area = h('textarea', { class: 'offscreen', readonly: true });
    area.value = text;
    const focused = document.activeElement;
    (document.querySelector('dialog[open]') || document.body).append(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    focused?.focus?.({ preventScroll: true });
    return ok;
  }
}

export async function copyWithToast(text, done = t('copied')) {
  if (await copyText(text)) toast(done);
  else toast(t('copyFailed', { path: text }), 'error');
}
