// Web Push on this device: the switch and the test button in the settings popover, the
// subscription behind them, and opening the session of a notification that was clicked
// (the service worker, sw.js, shows them). What is sent and to whom: docs/push.md.
import { h } from '../core/dom.js';
import { get, post } from '../core/api.js';
import * as store from '../core/store.js';
import { onSetting, settings } from '../core/settings.js';
import { lang, onLang, t } from '../i18n/index.js';
import * as wb from '../workbench/index.js';

const READY_MS = 8000;
const OPEN_WAIT_MS = 20000; // how long a cold start may take to know its sessions

let box = null;      // { input, note, test }
let message = null;  // { key, vars, warn } said once after an action
let busy = false;

/** Why push cannot work here, or '' when it can. */
export function pushBlocker() {
  if (!window.isSecureContext) return 'pushNeedsHttps';
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return 'pushUnsupported';
  if (Notification.permission === 'denied') return 'pushDenied';
  return '';
}

const keyBytes = (text) => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
function sameKey(buffer, bytes) {
  if (!buffer) return true; // not every browser tells
  const have = new Uint8Array(buffer);
  return have.length === bytes.length && have.every((b, i) => b === bytes[i]);
}

// The registration comes from app/pwa.js once the page has loaded.
function registration() {
  return Promise.race([
    navigator.serviceWorker.ready,
    new Promise((resolve, reject) => setTimeout(() => reject(new Error('service worker not ready')), READY_MS)),
  ]);
}
async function current() {
  if (pushBlocker() && pushBlocker() !== 'pushDenied') return null;
  return (await registration()).pushManager.getSubscription();
}
const register = (sub) => post('push/subscribe', { subscription: sub.toJSON(), info: !!settings.notifyFinished, lang: lang() });

async function enable() {
  if (Notification.permission !== 'granted' && await Notification.requestPermission() !== 'granted') return;
  const { enabled, publicKey } = await get('push/key');
  if (!enabled) { message = { key: 'pushServerOff', warn: true }; return; }
  const key = keyBytes(publicKey);
  const manager = (await registration()).pushManager;
  let sub = await manager.getSubscription();
  // Made for another server key (the state directory was replaced): no push would arrive.
  if (sub && !sameKey(sub.options?.applicationServerKey, key)) { await sub.unsubscribe(); sub = null; }
  if (!sub) sub = await manager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  await register(sub);
}

async function disable() {
  const sub = await current();
  if (!sub) return;
  await sub.unsubscribe();
  await post('push/unsubscribe', { endpoint: sub.endpoint }).catch(() => {}); // the server drops it on the next push anyway
}

async function sendTest(again = true) {
  const sub = await current();
  if (!sub) return;
  let r;
  try { r = await post('push/test', { endpoint: sub.endpoint }, { timeout: 20000 }); }
  catch (e) {
    // The server no longer knows this device (its state was replaced): tell it, then try once more.
    if (e.status !== 404 || !again) throw e;
    await register(sub);
    return sendTest(false);
  }
  if (r.removed) {
    await sub.unsubscribe().catch(() => {});
    message = { key: 'pushExpired', warn: true };
  } else message = r.ok ? { key: 'pushTestSent' } : { key: 'pushTestFailed', vars: { error: r.results?.[0]?.error || '?' }, warn: true };
}

// Keeps the server's entry in step with this browser: language, "also when finished", and a
// subscription the server lost.
async function refresh() {
  try {
    if (pushBlocker()) return;
    const sub = await current();
    if (sub) await register(sub);
  } catch (e) { /* offline or turned off on the server: the switch says so when opened */ }
}

async function act(fn) {
  if (busy) return;
  busy = true;
  message = null;
  try { await fn(); }
  catch (e) { message = { key: 'pushFailed', vars: { error: e.message || String(e) }, warn: true }; }
  busy = false;
  await syncPush();
}

/** Brings the switch, the note and the button up to date with the browser. */
export async function syncPush() {
  if (!box) return;
  const blocker = pushBlocker();
  let sub = null;
  try { sub = await current(); } catch (e) { /* no service worker yet: shown as off */ }
  const active = !!sub && blocker !== 'pushDenied';
  box.input.checked = active;
  box.input.disabled = busy || !!blocker;
  box.test.hidden = !active;
  box.test.disabled = busy;
  const said = message || (blocker ? { key: blocker, warn: true } : active ? { key: 'pushActive' } : null);
  box.note.hidden = !said;
  box.note.className = said?.warn ? 'note' : 'field-hint';
  box.note.textContent = said ? t(said.key, said.vars) : '';
  message = null;
}

// ---- a clicked notification ----
function show({ session, workspaceId }) {
  if (session && store.session(session)) wb.openSession(session);
  else if (workspaceId && store.workspace(workspaceId)) wb.select(workspaceId);
  else return false;
  return true;
}

// Now, or as soon as the lists arrive when the app was started by the click.
function open(target) {
  if (!target || (!target.session && !target.workspaceId) || show(target)) return;
  const stop = [store.on('sessions', retry), store.on('workspaces', retry)];
  const timer = setTimeout(done, OPEN_WAIT_MS);
  function done() { clearTimeout(timer); for (const off of stop) off(); }
  function retry() {
    if (show(target) || (store.data.loaded.sessions && store.data.loaded.workspaces)) done();
  }
}

function openFromHash() {
  const match = /^#open=(.+)$/.exec(location.hash);
  if (!match) return;
  history.replaceState(null, '', location.pathname + location.search);
  let where = '';
  try { where = decodeURIComponent(match[1]); } catch (e) { return; }
  const id = where.slice(2);
  if (!/^[\w.-]{1,128}$/.test(id)) return;
  if (where.startsWith('s:')) open({ session: id });
  else if (where.startsWith('w:')) open({ workspaceId: id });
}

/** Adds the controls after `anchor` (a row of the settings popover) and starts listening. */
export function initPush(anchor) {
  const input = h('input', { type: 'checkbox', id: 'set-push' });
  const note = h('p', { class: 'field-hint', id: 'push-note', role: 'status', hidden: true });
  const test = h('button', { type: 'button', class: 'btn wide', id: 'push-test', 'data-i18n': 'pushTest', text: t('pushTest'), hidden: true });
  const row = h('label', { class: 'field check' },
    h('span', {}, h('span', { 'data-i18n': 'pushDevice', text: t('pushDevice') }), h('small', { 'data-i18n': 'pushDeviceHint', text: t('pushDeviceHint') })),
    input);
  anchor.after(row, note, test);
  box = { input, note, test };
  input.addEventListener('change', () => act(input.checked ? enable : disable));
  test.addEventListener('click', () => act(() => sendTest()));
  onLang(() => { refresh(); syncPush(); });
  onSetting('notifyFinished', refresh);

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', (e) => { if (e.data?.type === 'ghostdev-open') open(e.data); });
  }
  openFromHash();
  refresh();
}
