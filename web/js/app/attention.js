// Tell the user when something needs them: title count, favicon dot, app badge, sound and
// browser notifications. A session you are looking at never interrupts.
import { $, h, setText } from '../core/dom.js';
import * as store from '../core/store.js';
import { settings } from '../core/settings.js';
import { t } from '../i18n/index.js';
import * as wb from '../workbench/index.js';
import { looseName, sessionLabel } from '../sessions/labels.js';
import { setUnread } from '../workspaces/actions.js';

const BASE_TITLE = 'GHOST.dev — terminal';
const BODY = { perms: 'notifPerms', input: 'notifInput', done: 'notifDone', error: 'notifError' };

export const notificationsSupported = () => 'Notification' in window && window.isSecureContext;

// Loose sessions count while open as tabs; every live workspace counts.
function notifiable(s) {
  if (!s.workspaceId) return wb.isOpen(s.name);
  const ws = store.workspace(s.workspaceId);
  return !!ws && ws.status !== 'archived';
}
const watched = (name) => !document.hidden && wb.visibleSessions().includes(name);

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
function notify(previous) {
  let sounded = false;
  for (const s of store.allSessions()) {
    const before = previous.get(s.name)?.state;
    if (!store.needsYou(s.state) || before === s.state || !notifiable(s) || watched(s.name)) continue;
    if (settings.sound && !sounded) { beep(); sounded = true; }
    if (settings.notifications && notificationsSupported() && Notification.permission === 'granted') {
      try {
        const title = s.workspaceId ? sessionLabel(s.name, s) : looseName(s.name);
        const note = new Notification(title, { body: t(BODY[s.state]) + (s.detail && s.state === 'perms' ? '\n' + s.detail : ''), icon: 'ghost-mark.png', tag: 'ghostdev-' + s.name });
        note.onclick = () => { window.focus(); wb.openSession(s.name); note.close(); };
      } catch (e) { /* Android only allows notifications from a service worker */ }
    }
  }
}

// ---- favicon, title, badge ----
const mark = new Image();
mark.src = 'ghost-mark.png';
let faviconKey = '';
function drawFavicon(state) {
  const link = $('favicon');
  if (!state || !mark.complete || !mark.naturalWidth) { link.href = 'ghost-mark.png'; return; }
  const canvas = h('canvas', { width: 64, height: 64 });
  const g = canvas.getContext('2d');
  g.drawImage(mark, 0, 0, 64, 64);
  g.beginPath();
  g.arc(46, 46, 17, 0, Math.PI * 2);
  g.fillStyle = state === 'perms' ? '#f5b544' : '#3de3a0';
  g.fill();
  g.lineWidth = 5;
  g.strokeStyle = '#0b0c0f';
  g.stroke();
  link.href = canvas.toDataURL('image/png');
}

let badgeCount = -1;
function update() {
  const waiting = store.allSessions().filter((s) => store.needsYou(s.state) && notifiable(s) && !watched(s.name));
  const ws = wb.currentWorkspace();
  const base = ws ? ws.name + ' · GHOST.dev' : BASE_TITLE;
  const title = (waiting.length ? '(' + waiting.length + ') ' : '') + base;
  if (document.title !== title) document.title = title;
  const key = waiting.length ? (waiting.some((s) => s.state === 'perms') ? 'perms' : 'input') : '';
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
  badge.classList.toggle('perms', elsewhere.some((s) => s.state === 'perms'));
}

// Looking at a workspace reads it.
function markRead() {
  const ws = wb.currentWorkspace();
  if (ws?.unread && !document.hidden) setUnread(ws.id, false);
}

export function init() {
  store.on('sessions', ({ previous, first }) => {
    if (!first) notify(previous);
    update();
  });
  store.on('workspaces', () => { markRead(); update(); });
  wb.onWorkbench('select', () => { markRead(); update(); });
  wb.onWorkbench('focus', update);
  document.addEventListener('visibilitychange', () => { markRead(); update(); });
  document.addEventListener('pointerdown', unlockSound, true);
  mark.addEventListener('load', () => { faviconKey = null; update(); });
  update();
}
