// Shared pieces of the Activity, Checks, Checkpoints and overview views: how a view becomes a
// tab or window, formatting, states, coded errors and the icons the sprite does not have.
import { $, h, icon } from '../core/dom.js';
import { get } from '../core/api.js';
import * as store from '../core/store.js';
import { has, lang, onLang, t } from '../i18n/index.js';
import * as wb from '../workbench/index.js';
import * as panels from '../panels/host.js';
import { narrow } from '../terminal/keybar.js';
import { closeDrawer } from '../app/shell.js';
import { toast } from '../ui/toast.js';
import { splitDuration } from './model.js';

const SYMBOLS = {
  'in-activity': ['M3 12h4l3 7 4-14 3 7h4'],
  'in-history': ['M4.5 9a8 8 0 1 1-.5 4', 'M4 4v5h5', 'M12 8v4.5l3 2'],
  'in-overview': ['M4 5h16v14H4z', 'M4 10h16M4 14.5h16M10 10v9'],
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

// ---- tabs ----

const SIZES = {
  activity: { w: 760, h: 680, minW: 340, minH: 300 },
  checks: { w: 820, h: 660, minW: 340, minH: 320 },
  checkpoints: { w: 1040, h: 700, minW: 340, minH: 340 },
  overview: { w: 1080, h: 560, minW: 340, minH: 260 },
};

// Phones: the sidebar drawer and the panel sheet cover the tab that is about to show.
function uncover() {
  closeDrawer();
  if (narrow.matches && panels.isOpen()) panels.close();
}

/*
 * Open (or show) a tab. `build(root, tab)` fills it and returns { destroy() }; it runs again
 * when the language changes. `where` is the workbench view to open it in; a view about one
 * project names it as `project` instead, and stays out of the workspaces of the others.
 */
export function openView({ key, title, icon: name, build, where, project }) {
  uncover();
  const place = where || (project ? wb.placeOf(project, 'insight:' + key) : undefined);
  let handle = null;
  handle = wb.openPanelTab({
    type: 'insight',
    id: key,
    title: title(),
    icon: 'i-' + name,
    size: SIZES[key.split(':')[0]],
    mount(container) {
      const root = h('div', { class: 'in-view' });
      container.append(root);
      let view = build(root, () => handle);
      const off = onLang(() => {
        const at = root.contains(document.activeElement);
        view?.destroy?.();
        root.replaceChildren();
        view = build(root, () => handle);
        handle?.setTitle(title());
        if (at) root.querySelector('button, input, select, [tabindex="0"]')?.focus({ preventScroll: true });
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

// ---- following what changes ----

export const isShown = (el) => el.isConnected && !document.hidden && el.getClientRects().length > 0;

export const streaming = () => document.documentElement.dataset.live === 'events';

// Runs `fn` every `ms()` while `el` is on screen. Returns the function that stops it.
export function whileShown(el, ms, fn) {
  let timer = null;
  let stopped = false;
  const arm = () => {
    if (stopped) return;
    timer = setTimeout(async () => {
      try { if (isShown(el)) await fn(); } catch (e) { console.warn('insight refresh:', e.message); }
      arm();
    }, typeof ms === 'function' ? ms() : ms);
  };
  arm();
  return () => { stopped = true; clearTimeout(timer); };
}

export function debounce(fn, ms) {
  let timer = null;
  const run = () => {
    clearTimeout(timer);
    timer = setTimeout(fn, ms);
  };
  run.cancel = () => clearTimeout(timer);
  return run;
}

// ---- formatting ----

const nf = (value, options) => new Intl.NumberFormat(lang(), options).format(value);
const unit = (value, name) => nf(value, { style: 'unit', unit: name, unitDisplay: 'narrow' });

export const count = (n) => nf(n);

export function took(ms) {
  const d = splitDuration(ms);
  if (d.h !== undefined) return d.m ? unit(d.h, 'hour') + ' ' + unit(d.m, 'minute') : unit(d.h, 'hour');
  if (d.m !== undefined) return d.s ? unit(d.m, 'minute') + ' ' + unit(d.s, 'second') : unit(d.m, 'minute');
  if (!d.s && ms > 0) return '<' + unit(1, 'second');
  return unit(d.s, 'second');
}

export const money = (usd) => nf(usd, { style: 'currency', currency: 'USD', currencyDisplay: 'narrowSymbol', minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const percent = (n) => nf(n / 100, { style: 'percent', maximumFractionDigits: 0 });

export function when(ms) {
  if (!ms) return '';
  const date = new Date(ms);
  const sameDay = date.toDateString() === new Date().toDateString();
  return new Intl.DateTimeFormat(lang(), sameDay ? { hour: '2-digit', minute: '2-digit' }
    : { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(date);
}
export const whenFull = (ms) => new Intl.DateTimeFormat(lang(), { dateStyle: 'medium', timeStyle: 'medium' }).format(new Date(ms));

export function timeEl(ms, cls = 'in-time') {
  return h('time', { class: cls, datetime: new Date(ms).toISOString(), title: whenFull(ms), text: when(ms) });
}

// ---- states and errors ----

export function button(label, onclick, { kind = '', icon: name, title, disabled, needs = null } = {}) {
  return h('button', { type: 'button', 'data-needs': needs, class: ('btn ' + kind).trim(), onclick, title, disabled }, name ? icon(name) : null, h('span', { text: label }));
}

export function stateBlock(text, { kind = 'empty', actions = [], detail = '' } = {}) {
  return h('div', { class: 'in-state' + (kind === 'error' ? ' is-error' : ''), role: kind === 'error' ? 'alert' : 'status' },
    h('p', { text }), detail ? h('p', { class: 'muted', text: detail }) : null,
    actions.length ? h('div', { class: 'in-state-actions' }, actions) : null);
}

// The codes of the three modules (translations of the server's own messages live in
// i18n/core-codes.js as or_c_*; the ones this view words itself are in_c_*).
export function errorText(e) {
  const code = typeof e?.code === 'string' ? e.code : '';
  if (code) {
    const tail = code.replace(/\./g, '_');
    for (const key of ['in_c_' + tail, 'or_c_' + tail]) {
      if (has(key)) return t(key, { ...(e.params || {}) });
    }
  }
  return e?.message || String(e);
}
export const failToast = (e) => toast(errorText(e), 'error');

// A server without these modules answers 404 with no code of its own.
export const unsupported = (e) => e?.status === 404 && (!e.code || e.code === 'request.notFound');

// ---- workspaces ----

export const wsName = (id) => store.workspace(id)?.name || t('in_wsGone');
export const isLive = (session) => !!store.session(session);
// Restoring under a working agent, or one at a dialog, needs a second word (as the server says).
export const agentBusy = (wsId) => store.sessionsOf(wsId).some((s) => store.sessionStatus(s) === 'busy' || store.needsYou(s));

// The workspaces of a project that can run things, newest first as the sidebar has them.
export const readyWorkspaces = (projectId) => store.workspaces()
  .filter((w) => w.projectId === projectId && !store.isTemp(w.id) && (w.status === 'ready' || w.status === 'error'));

export const getJson = (path, query) => get(path, query, { timeout: 20000 });
