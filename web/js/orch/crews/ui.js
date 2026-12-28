// Pieces shared by the crew views.
import { h, setText } from '../../core/dom.js';
import { lang, t, has } from '../../i18n/index.js';
import * as store from '../../core/store.js';
import { codeText } from '../codes.js';
import { listText, whenFull } from '../ui.js';
import { span } from '../../core/format.js';
import { tasks } from '../data.js';
import { portraitPath, stateView } from './model.js';
import { roleOf } from './data.js';

const tools = { t, has, list: listText, date: whenFull, span };
export const words = {
  t, has,
  codeText: (code, params) => codeText(code, params, tools),
  taskTitle: (id) => tasks.get(id)?.title || null,
};

export const localized = (value) => value?.[lang()] || value?.en || '';
export const roleName = (id) => localized(roleOf(id)?.name) || String(id || '');

/*
 * A member's portrait in a circle; its initial when there is no picture. Decorative unless a
 * label is given.
 */
export function portrait(avatar, name, { size = '', label = null } = {}) {
  const el = h('span', { class: 'cr-face' + (size ? ' is-' + size : ''), 'data-initial': (name || '?').trim().charAt(0).toUpperCase() });
  if (label) { el.setAttribute('role', 'img'); el.setAttribute('aria-label', label); el.title = label; } else el.setAttribute('aria-hidden', 'true');
  setPortrait(el, avatar);
  return el;
}
export function setPortrait(el, avatar) {
  const src = portraitPath(avatar);
  if ((el.dataset.src || '') === (src || '')) return;
  el.dataset.src = src || '';
  el.replaceChildren();
  if (!src) return;
  const img = h('img', { src, alt: '', loading: 'lazy', decoding: 'async', draggable: 'false' });
  img.addEventListener('error', () => img.remove());
  el.append(img);
}

export const rowView = (row) => stateView(row, row?.session ? store.sessionStatus(store.session(row.session)) : null);

export function stateText(row) {
  const view = rowView(row);
  return t(view.key) + (view.weak ? ` (${t('or_cw_' + view.weak)})` : '');
}

export function ago(at) {
  const seconds = Math.round((at - Date.now()) / 1000);
  const rtf = new Intl.RelativeTimeFormat(lang(), { numeric: 'auto', style: 'short' });
  if (seconds > -60) return rtf.format(Math.min(0, seconds), 'second');
  if (seconds > -3600) return rtf.format(Math.round(seconds / 60), 'minute');
  if (seconds > -86400) return rtf.format(Math.round(seconds / 3600), 'hour');
  return rtf.format(Math.round(seconds / 86400), 'day');
}

export const projectName = (id) => store.project(id)?.name || t('or_crProjectGone');
export const missionStatus = (s) => h('span', { class: 'cr-status is-' + s, text: t('or_ms_' + s) });

/** Sets text only when it changes, hiding the element when there is none. */
export function show(el, text) {
  el.hidden = !text;
  setText(el, text || '');
}
