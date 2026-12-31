// Shared pieces of the orchestration views: how a view becomes a tab, how a workspace and its
// state are named, empty and error states, and the icons the sprite does not have.
import { $, h, icon } from '../core/dom.js';
import * as store from '../core/store.js';
import { lang, onLang, t } from '../i18n/index.js';
import * as wb from '../workbench/index.js';
import * as panels from '../panels/host.js';
import { narrow } from '../terminal/keybar.js';
import { closeDrawer } from '../app/shell.js';
import { stateName } from '../sessions/labels.js';
import { createArt } from '../fx/art.js';
import { isShown } from '../diff/dom.js';

export { isShown };

const SYMBOLS = {
  'or-board': ['M4 5h4v14H4z', 'M10 5h4v9h-4z', 'M16 5h4v11h-4z'],
  'or-chat': ['M4 6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H9l-5 4z', 'M8 9h8M8 12h5'],
  'or-clock': ['M12 3.5a8.5 8.5 0 1 1 0 17 8.5 8.5 0 0 1 0-17z', 'M12 7.5V12l3 2'],
  'or-plug': ['M9 3v5M15 3v5', 'M6 8h12v3a6 6 0 0 1-12 0z', 'M12 17v4'],
  'or-compare': ['M4 4h6v16H4z', 'M14 4h6v16h-6z', 'M6 9h2M16 9h2M6 13h2M16 13h2'],
  'or-fanout': ['M4 12h5', 'M9 12c3 0 3-6 6-6h5', 'M9 12h11', 'M9 12c3 0 3 6 6 6h5'],
  'or-globe': ['M12 3.5a8.5 8.5 0 1 1 0 17 8.5 8.5 0 0 1 0-17z', 'M3.5 12h17', 'M12 3.5c-3 3-3 14 0 17', 'M12 3.5c3 3 3 14 0 17'],
  'or-external': ['M14 4h6v6', 'M20 4l-9 9', 'M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5'],
  'or-phone': ['M8 3h8a1 1 0 0 1 1 1v16a1 1 0 0 1-1 1H8a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z', 'M11 18h2'],
  'or-tablet': ['M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z', 'M18 11v2'],
  'or-pick': ['M4 9V5a1 1 0 0 1 1-1h4', 'M13 4h4a1 1 0 0 1 1 1v3', 'M4 13v4a1 1 0 0 1 1 1h3', 'M11 11l9 3.5-4 1.5-1.5 4z'],
  'or-moon': ['M19.5 14.5A8 8 0 0 1 9.5 4.5a8 8 0 1 0 10 10z'],
  'or-company': ['M9 4h6v4H9z', 'M3.5 16h5v4h-5z', 'M9.5 16h5v4h-5z', 'M15.5 16h5v4h-5z', 'M12 8v8M6 16v-4h12v4'],
  'or-play': ['M7 5l11 7-11 7z'],
  'or-pause': ['M8 5v14', 'M16 5v14'],
  'or-stop': ['M6 6h12v12H6z'],
  'or-crew': ['M9 5a3 3 0 1 1 0 6 3 3 0 0 1 0-6z', 'M3.5 19a5.5 5.5 0 0 1 11 0', 'M16 5.5a3 3 0 0 1 0 5.5', 'M17 14.5a5.5 5.5 0 0 1 3.5 4.5'],
};

export function registerIcons() {
  const sprite = $('i-blank')?.parentNode;
  if (!sprite) return;
  const NS = 'http://www.w3.org/2000/svg';
  for (const [name, paths] of Object.entries(SYMBOLS)) {
    if ($('i-' + name)) continue;
    const symbol = document.createElementNS(NS, 'symbol');
    symbol.id = 'i-' + name;
    symbol.setAttribute('viewBox', '0 0 24 24');
    for (const d of paths) {
      const path = document.createElementNS(NS, 'path');
      path.setAttribute('d', d);
      symbol.append(path);
    }
    sprite.append(symbol);
  }
}

// Phones: the sidebar drawer and the panel sheet cover the tab that is about to show.
function uncover() {
  closeDrawer();
  if (narrow.matches && panels.isOpen()) panels.close();
}

// How large each view's floating window starts (windows mode) and how small it gets by hand:
// the board and a comparison need width, the lists do not.
const WINDOW_SIZES = {
  board: { w: 1160, h: 720, minW: 420, minH: 320 },
  compare: { w: 1160, h: 760, minW: 420, minH: 440 },
  messages: { w: 720, h: 660, minW: 360, minH: 320 },
  automations: { w: 960, h: 640, minW: 380, minH: 300 },
  unused: { w: 860, h: 620, minW: 360, minH: 320 },
  crews: { w: 920, h: 660, minW: 360, minH: 340 },
  companies: { w: 1240, h: 800, minW: 360, minH: 400 },
  crew: { w: 860, h: 720, minW: 360, minH: 360 },
  office: { w: 1200, h: 760, minW: 360, minH: 400 },
};

/*
 * Open (or show) a tab. `build(root)` fills it and returns { destroy() }; it runs again when
 * the language changes. `where` is the workbench view to open it in. A view about one project
 * names it as `project` instead: it opens in the current view, or, when that is a workspace of
 * another project, in one of its own.
 */
export function openView({ key, title, icon: name, build, where, project }) {
  uncover();
  const place = where || (project ? wb.placeOf(project, 'orch:' + key) : undefined);
  let handle = null;
  handle = wb.openPanelTab({
    type: 'orch',
    id: key,
    title: title(),
    icon: 'i-' + name,
    size: WINDOW_SIZES[key.split(':')[0]],
    mount(container) {
      const root = h('div', { class: 'or-view' });
      container.append(root);
      let view = build(root);
      const off = onLang(() => {
        const at = root.contains(document.activeElement);
        view?.destroy?.();
        root.replaceChildren();
        view = build(root);
        handle?.setTitle(title());
        if (at) root.querySelector('button, input, [tabindex="0"]')?.focus({ preventScroll: true });
      });
      return {
        destroy() {
          off();
          view?.destroy?.();
          root.remove();
        },
      };
    },
  }, place);
  return handle;
}

// ---- workspaces ----

export function wsState(ws) {
  return ws ? store.workspaceState(ws) : 'archived';
}

export function wsStateText(ws) {
  if (!ws) return t('or_wsGone');
  const sessions = store.sessionsOf(ws.id);
  const state = store.workspaceState(ws, sessions);
  if (state === 'idle') return t('noTerminalsShort');
  if (state === 'creating' || state === 'error' || state === 'archived') return t('ws_' + state);
  return stateName(state, sessions.find((s) => store.sessionStatus(s) === state));
}

export const wsName = (id) => (id === 'human' ? t('or_you') : id === 'all' ? t('or_everyone') : store.workspace(id)?.name || t('or_wsGone'));

// The terminal that speaks for a workspace: its own agent's first one, never a shell.
export function agentSessionOf(ws) {
  const list = store.sessionsOf(ws.id).filter((s) => s.agent && s.agent !== 'shell');
  return list.find((s) => s.agent === ws.agent) || list[0] || null;
}

export const dot = (state) => h('span', { class: 'dot st-' + state, 'aria-hidden': 'true' });

// ---- formatting ----

const pad = (n) => String(n).padStart(2, '0');
// Time of day in the user's language, for cron descriptions.
export const timeOfDay = (hour, minute) => new Intl.DateTimeFormat(lang(), { hour: '2-digit', minute: '2-digit', timeZone: 'UTC' })
  .format(new Date(Date.UTC(2023, 0, 1, hour, minute)));
export const weekdayName = (day, style = 'long') => new Intl.DateTimeFormat(lang(), { weekday: style, timeZone: 'UTC' })
  .format(new Date(Date.UTC(2023, 0, 1 + day))); // 1 January 2023 was a Sunday
export const listText = (items) => new Intl.ListFormat(lang(), { style: 'long', type: 'conjunction' }).format(items);
export const minuteText = (m) => ':' + pad(m);

export function when(ms) {
  if (!ms) return '';
  const date = new Date(ms);
  const sameDay = date.toDateString() === new Date().toDateString();
  return new Intl.DateTimeFormat(lang(), sameDay ? { hour: '2-digit', minute: '2-digit' }
    : { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(date);
}
export const whenFull = (ms, timeZone) => new Intl.DateTimeFormat(lang(), { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', ...(timeZone ? { timeZone } : {}) }).format(new Date(ms));

export function durationText(ms) {
  const total = Math.floor(ms / 1000);
  const unit = (n, name) => new Intl.NumberFormat(lang(), { style: 'unit', unit: name, unitDisplay: 'narrow' }).format(n);
  if (total < 60) return unit(total, 'second');
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return unit(minutes, 'minute') + ' ' + unit(total % 60, 'second');
  const hours = Math.floor(minutes / 60);
  return unit(hours, 'hour') + ' ' + unit(minutes % 60, 'minute');
}

// Whole minutes, or hours and minutes: "12m", "2h 5m". Rounded up, so that what is left is never "0m".
export function minutesText(ms) {
  const total = Math.max(1, Math.ceil(ms / 60000));
  const unit = (n, name) => new Intl.NumberFormat(lang(), { style: 'unit', unit: name, unitDisplay: 'narrow' }).format(n);
  if (total < 60) return unit(total, 'minute');
  return unit(Math.floor(total / 60), 'hour') + (total % 60 ? ' ' + unit(total % 60, 'minute') : '');
}

// ---- states ----

// Loading, empty, error: one sentence and at most two ways forward. `art` names an illustration.
export function stateBlock(text, { actions = [], kind = 'empty', detail = '', art = null } = {}) {
  const illustration = art ? createArt(art, 'fx-art is-compact is-alive') : null;
  return h('div', { class: 'or-state is-' + kind, role: kind === 'error' ? 'alert' : 'status' },
    illustration,
    h('p', { text }),
    detail ? h('p', { class: 'muted', text: detail }) : null,
    actions.length ? h('div', { class: 'or-state-actions' }, actions) : null);
}

export const button = (label, onclick, { kind = '', icon: name = null, title = null, needs = null } = {}) =>
  h('button', { type: 'button', 'data-needs': needs, class: ('btn ' + kind).trim(), title, onclick }, name ? icon(name) : null, h('span', { text: label }));

export const field = (label, control, hint = null) => h('label', { class: 'field-block' }, h('span', { class: 'field-label', text: label }), control, hint);

export function option(value, label, selected) {
  const el = h('option', { value, text: label });
  el.selected = !!selected;
  return el;
}

// Ctrl or Cmd with Enter submits, as in the new-workspace dialog.
export const isSubmitKey = (e) => e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.isComposing;
