// Inbox: what agents reported. "Needs you" keeps only notices whose session still waits.
import { $, h, reconcile, setAttr, setClass, setText } from '../core/dom.js';
import * as store from '../core/store.js';
import { readStore, writeStore } from '../core/settings.js';
import { ago, clock } from '../core/format.js';
import { t } from '../i18n/index.js';
import * as wb from '../workbench/index.js';
import { sessionLabel, terminalLabel } from '../sessions/labels.js';

const SEEN = 'ghost.dev.inboxSeen';
let seen = Number(readStore(SEEN, 0)) || 0;
let filter = 'all';
let openedSeen = 0; // what was unread when the popover opened stays marked while it is open

export const unreadCount = () => store.data.notices.filter((n) => n.ts > seen).length;

// Optional modules say what the server wrote itself in the user's language:
// (notice) -> { title, body }, or null to show it as it came.
export const noticeTexts = [];

// A notice still "needs you" while its session waits and it is the latest one for it.
function waiting() {
  const latest = new Set();
  const out = [];
  for (const n of store.data.notices) {
    if (n.level === 'info' && n.state !== 'done') continue;
    const key = n.session || n.workspaceId || n.id;
    if (latest.has(key)) continue;
    latest.add(key);
    const info = n.session ? store.session(n.session) : null;
    if (info && store.needsYou(info.state)) out.push(n);
  }
  return out;
}

export function renderBadge() {
  const count = unreadCount();
  const needs = waiting();
  const badge = $('inbox-badge');
  const shown = count || 0;
  badge.hidden = !shown;
  setText(badge, shown > 99 ? '99+' : shown);
  setClass(badge, 'badge' + (needs.some((n) => store.session(n.session)?.state === 'perms') ? ' perms' : ''));
  setAttr($('inbox-button'), 'aria-label', shown ? t('inboxUnread', { n: shown }) : t('inbox'));
}

function open(notice) {
  $('inbox-pop').hidePopover();
  if (notice.session && store.session(notice.session)) wb.openSession(notice.session);
  else if (notice.workspaceId && store.workspace(notice.workspaceId)) wb.select(notice.workspaceId);
}

function createItem(notice) {
  const dot = h('span', { class: 'dot' });
  const title = h('span', { class: 'notice-title' });
  const time = h('span', { class: 'notice-time' });
  const body = h('span', { class: 'notice-body' });
  const where = h('span', { class: 'notice-where' });
  const button = h('button', { type: 'button', class: 'notice-main' }, dot,
    h('span', { class: 'notice-text' }, h('span', { class: 'notice-head' }, title, time), body, where));
  const el = h('li', { class: 'notice' }, button);
  const node = { el, dot, title, time, body, where, notice };
  button.addEventListener('click', () => open(node.notice));
  return node;
}

function updateItem(node, n) {
  node.notice = n;
  const info = n.session ? store.session(n.session) : null;
  setClass(node.el, 'notice level-' + n.level + (n.ts > openedSeen ? ' unread' : ''));
  setClass(node.dot, 'dot st-' + (info?.state || (n.level === 'error' ? 'error' : 'unknown')));
  const text = noticeTexts.reduce((found, say) => found || say(n), null) || n;
  setText(node.title, text.title);
  setText(node.time, ago(n.ts));
  setAttr(node.time, 'title', clock(n.ts));
  setText(node.body, text.body || '');
  node.body.hidden = !text.body;
  const ws = n.workspaceId && store.workspace(n.workspaceId);
  // The title usually is the workspace's name already; then only the terminal needs saying.
  const named = ws && n.title === ws.name;
  const where = n.session ? (named ? terminalLabel(n.session, info) : sessionLabel(n.session)) : named ? '' : ws?.name || '';
  setText(node.where, where);
  node.where.hidden = !where;
}

export function renderInbox() {
  if (!$('inbox-pop').matches(':popover-open')) return;
  const list = filter === 'needs' ? waiting() : store.data.notices.slice(0, 80);
  for (const button of $('inbox-pop').querySelectorAll('[data-filter]')) button.setAttribute('aria-pressed', String(button.dataset.filter === filter));
  reconcile($('inbox-list'), list, (n) => n.id, createItem, updateItem);
  const empty = $('inbox-empty');
  empty.hidden = list.length > 0;
  setText(empty, t(filter === 'needs' && store.data.notices.length ? 'nothingWaiting' : 'inboxEmpty'));
}

function markSeen() {
  const latest = store.latestNoticeTs();
  if (latest <= seen) return;
  seen = latest;
  writeStore(SEEN, seen);
  renderBadge();
}

export function init() {
  const pop = $('inbox-pop');
  pop.addEventListener('beforetoggle', (e) => {
    if (e.newState === 'open') openedSeen = seen;
  });
  pop.addEventListener('toggle', (e) => {
    if (e.newState === 'open') {
      renderInbox();
      markSeen();
    } else openedSeen = seen;
  });
  pop.addEventListener('click', (e) => {
    const button = e.target.closest('[data-filter]');
    if (!button) return;
    filter = button.dataset.filter;
    renderInbox();
  });
  store.on('notices', () => {
    renderBadge();
    renderInbox();
    if (pop.matches(':popover-open')) markSeen();
  });
  store.on('sessions', () => { renderBadge(); renderInbox(); });
  renderBadge();
}
