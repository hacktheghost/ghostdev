// Tell the user when something needs them: title count, favicon dot, app badge, sound and
// browser notifications. Only a question, a dialog or a failure interrupts (finished work too,
// if asked for), and never a session you are looking at.
import { $, h, setText } from '../core/dom.js';
import * as store from '../core/store.js';
import { onSetting, settings } from '../core/settings.js';
import { alerts, failed, needsYou } from '../core/status.js';
import * as wb from '../workbench/index.js';
import { looseName, sessionLabel } from '../sessions/labels.js';
import { setUnread } from '../workspaces/actions.js';
import { whereOf } from '../workspaces/scope.js';
import { noticeTexts } from '../topbar/inbox.js';
import * as watching from './watching.js';

const BASE_TITLE = document.title; // the product's name

export const notificationsSupported = () => 'Notification' in window && window.isSecureContext;

// Loose sessions count while open as tabs; every live workspace counts.
function notifiable(s) {
  if (!s.workspaceId) return wb.isOpen(s.name);
  const ws = store.workspace(s.workspaceId);
  return !!ws && ws.status !== 'archived';
}

// ---- sound ----
let audio = null;
export function audioContext() {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!audio && Ctx) audio = new Ctx();
  if (audio && audio.state === 'suspended') audio.resume();
  return audio;
}
export function beep() {
  const ctx = audioContext();
  if (!ctx || ctx.state !== 'running') return;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.frequency.value = 880;
  gain.gain.setValueAtTime(0.08, ctx.currentTime);
  gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.18);
  osc.connect(gain).connect(ctx.destination);
  osc.start();
  osc.stop(ctx.currentTime + 0.2);
}
// Browsers keep audio suspended until a gesture, including after a reload.
export function unlockSound() {
  if (settings.sound) audioContext();
}

// ---- notifications ----
let soundedAt = 0;
function open(notice) {
  if (notice.session && store.session(notice.session)) wb.openSession(notice.session);
  else if (notice.workspaceId && store.workspace(notice.workspaceId)) wb.select(notice.workspaceId);
}

// The server's notices decide what is news; here only whether this browser speaks up.
function announce(notice) {
  if (!alerts(notice, settings.notifyFinished)) return;
  if (notice.session) {
    if (watching.onScreen().includes(notice.session)) return;
    // Loose sessions count while open as tabs.
    if (!notice.workspaceId && !wb.isOpen(notice.session)) return;
  }
  if (notice.workspaceId && store.workspace(notice.workspaceId)?.status === 'archived') return;
  if (settings.sound && Date.now() - soundedAt > 1000) { beep(); soundedAt = Date.now(); }
  if (!settings.notifications || !notificationsSupported() || Notification.permission !== 'granted') return;
  try {
    const info = notice.session ? store.session(notice.session) : null;
    const text = noticeTexts.reduce((found, say) => found || say(notice), null) || notice;
    const own = info && /^session\./.test(notice.code || '');
    const title = own ? (info.workspaceId ? sessionLabel(notice.session, info) : looseName(notice.session)) : text.title;
    const ws = notice.workspaceId && store.workspace(notice.workspaceId);
    const note = new Notification(title, { body: [text.body, ws && whereOf(ws)].filter(Boolean).join('\n'), icon: 'ghost-mark.png', tag: 'ghostdev-' + (notice.session || notice.id) });
    note.onclick = () => { window.focus(); open(notice); note.close(); };
  } catch (e) { /* Android only allows notifications from a service worker */ }
}

// ---- favicon, title, badge ----
const mark = new Image();
mark.src = 'ghost-mark.png';
let faviconKey = '';
// The colours of the page (web/app.css), so the tab icon follows the brand tokens.
const FAVICON = { perms: '--warn', error: '--danger', done: '--ok' };
const token = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
function drawFavicon(state) {
  const link = $('favicon');
  if (!state || !mark.complete || !mark.naturalWidth) { link.href = 'ghost-mark.png'; return; }
  const canvas = h('canvas', { width: 64, height: 64 });
  const g = canvas.getContext('2d');
  g.drawImage(mark, 0, 0, 64, 64);
  g.beginPath();
  g.arc(46, 46, 17, 0, Math.PI * 2);
  g.fillStyle = token(FAVICON[state]);
  g.fill();
  g.lineWidth = 5;
  g.strokeStyle = token('--chrome');
  g.stroke();
  link.href = canvas.toDataURL('image/png');
}

let badgeCount = -1;
// Finished turns already looked at; they count again only after the next one.
const acknowledged = new Set();
function counts(s, onScreen) {
  const finished = s.attention === 'finished';
  if (!finished) acknowledged.delete(s.name);
  if (onScreen.includes(s.name)) {
    if (finished) acknowledged.add(s.name);
    return false;
  }
  if (!notifiable(s)) return false;
  if (needsYou(s) || failed(s)) return true;
  return finished && !!settings.notifyFinished && !s.quietFinish && !acknowledged.has(s.name);
}

function update() {
  const onScreen = watching.onScreen();
  const waiting = store.allSessions().filter((s) => counts(s, onScreen));
  const ws = wb.currentWorkspace();
  const base = ws ? `${ws.name} · ${BASE_TITLE}` : BASE_TITLE;
  const title = (waiting.length ? '(' + waiting.length + ') ' : '') + base;
  if (document.title !== title) document.title = title;
  const worst = (list) => (list.some(needsYou) ? 'perms' : list.some(failed) ? 'error' : list.length ? 'done' : '');
  const key = worst(waiting);
  if (key !== faviconKey) { faviconKey = key; drawFavicon(key); }
  if (waiting.length !== badgeCount && 'setAppBadge' in navigator) {
    badgeCount = waiting.length;
    (waiting.length ? navigator.setAppBadge(waiting.length) : navigator.clearAppBadge()).catch(() => {});
  }
  // The sidebar is a drawer on small screens, so its button says when something waits there.
  const elsewhere = waiting.filter((s) => (s.workspaceId || wb.SESSIONS) !== wb.currentKey());
  const badge = $('nav-badge');
  badge.hidden = !elsewhere.length;
  setText(badge, elsewhere.length);
  badge.classList.toggle('perms', worst(elsewhere) === 'perms');
  badge.classList.toggle('error', worst(elsewhere) === 'error');
}

// Looking at a workspace reads it.
function markRead() {
  const ws = wb.currentWorkspace();
  if (ws?.unread && !document.hidden) setUnread(ws.id, false);
}

export function init() {
  store.on('sessions', update);
  store.on('notice', announce);
  store.on('workspaces', () => { markRead(); update(); });
  wb.onWorkbench('select', () => { markRead(); update(); });
  wb.onWorkbench('focus', update);
  document.addEventListener('visibilitychange', () => { markRead(); update(); });
  document.addEventListener('pointerdown', unlockSound, true);
  onSetting('notifyFinished', update);
  mark.addEventListener('load', () => { faviconKey = null; update(); });
  watching.init(update);
  update();
}
