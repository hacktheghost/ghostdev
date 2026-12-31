// Inbox: what agents reported. "Needs you" keeps only questions and dialogs still open; info
// notices (a finished turn) land quietly and are not counted.
import { $, h, reconcile, setAttr, setClass, setText } from '../core/dom.js';
import * as store from '../core/store.js';
import { onSetting, readStore, settings, writeStore } from '../core/settings.js';
import { alerts, sessionStatus, stillOpen } from '../core/status.js';
import { ago, clock } from '../core/format.js';
import { t } from '../i18n/index.js';
import * as wb from '../workbench/index.js';
import { sessionLabel, terminalLabel } from '../sessions/labels.js';
import { withMachine } from '../machines/index.js';
import { whereOf } from '../workspaces/scope.js';
import { agentMark, setMark } from '../agents/index.js';
import { createArt } from '../fx/art.js';

const SEEN = 'ghost.dev.inboxSeen';
let seen = Number(readStore(SEEN, 0)) || 0;
let filter = 'all';
let openedSeen = 0; // what was unread when the popover opened stays marked while it is open

const unread = () => store.data.notices.filter((n) => n.ts > seen && alerts(n, settings.notifyFinished));
export const unreadCount = () => unread().length;

// Optional modules say what the server wrote itself in the user's language:
// (notice) -> { title, body }, or null to show it as it came.
export const noticeTexts = [];
// Or take the user somewhere better than its terminal: (notice) -> true when they did.
export const noticeOpeners = [];

// The latest question or dialog of each session that is still waiting for its answer.
function waiting() {
  const latest = new Set();
  const out = [];
  for (const n of store.data.notices) {
    if (!n.session || latest.has(n.session) || !stillOpen(n, store.session(n.session))) continue;
    latest.add(n.session);
    out.push(n);
  }
  return out;
}

export function renderBadge() {
  const news = unread();
  const badge = $('inbox-badge');
  const shown = news.length;
  const needs = waiting().length > 0;
  badge.hidden = !shown;
  setText(badge, shown > 99 ? '99+' : shown);
  setClass(badge, 'badge' + (needs ? ' perms' : news.some((n) => n.level === 'error') ? ' error' : ''));
  setAttr($('inbox-button'), 'aria-label', shown ? t('inboxUnread', { n: shown }) : t('inbox'));
}

function open(notice) {
  $('inbox-pop').hidePopover();
  if (noticeOpeners.some((fn) => fn(notice))) return;
  if (notice.session && store.session(notice.session)) wb.openSession(notice.session);
  else if (notice.workspaceId && store.workspace(notice.workspaceId)) wb.select(notice.workspaceId);
}

function createItem(notice) {
  const dot = h('span', { class: 'dot' });
  const title = h('span', { class: 'notice-title' });
  const time = h('span', { class: 'notice-time' });
  const body = h('span', { class: 'notice-body' });
  const mark = agentMark(null, 'small');
  const whereText = h('span', {});
  const where = h('span', { class: 'notice-where' }, mark, whereText);
  const button = h('button', { type: 'button', class: 'notice-main' }, dot,
    h('span', { class: 'notice-text' }, h('span', { class: 'notice-head' }, title, time), body, where));
  const el = h('li', { class: 'notice' }, button);
  const node = { el, dot, title, time, body, where, whereText, mark, notice };
  button.addEventListener('click', () => open(node.notice));
  return node;
}

function updateItem(node, n) {
  node.notice = n;
  const info = n.session ? store.session(n.session) : null;
  setClass(node.el, 'notice level-' + n.level + (n.ts > openedSeen ? ' unread' : ''));
  // The dot says what the notice is about; only an open question follows its session.
  setClass(node.dot, 'dot st-' + (n.level === 'error' ? 'error' : n.level === 'info' ? 'done' : info ? sessionStatus(info) : 'unknown'));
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
  // The whole of it in the tooltip: a narrow list cuts it.
  const place = withMachine([where, ws && whereOf(ws)].filter(Boolean).join(' · '), n.id);
  setText(node.whereText, place);
  setAttr(node.whereText, 'title', place);
  const agent = info?.agent && info.agent !== 'shell' ? info.agent : null;
  node.mark.hidden = !agent;
  if (agent) setMark(node.mark, agent);
  node.where.hidden = !node.whereText.textContent;
}

export function renderInbox() {
  if (!$('inbox-pop').matches(':popover-open')) return;
  const list = filter === 'needs' ? waiting() : store.data.notices.slice(0, 80);
  for (const button of $('inbox-pop').querySelectorAll('[data-filter]')) button.setAttribute('aria-pressed', String(button.dataset.filter === filter));
  reconcile($('inbox-list'), list, (n) => n.id, createItem, updateItem);
  const empty = $('inbox-empty');
  const emptyArt = $('inbox-empty-art');
  empty.hidden = list.length > 0;
  if (emptyArt) {
    emptyArt.hidden = list.length > 0;
    if (!list.length && !emptyArt.childElementCount) {
      const art = createArt('inbox-zero', 'fx-art is-compact is-alive');
      if (art) emptyArt.append(art);
    }
  }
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
  onSetting('notifyFinished', renderBadge);
  renderBadge();
}
