// The page the relay serves. It pairs this phone, holds the encrypted connection to the
// computer, and then becomes the app: the app's own page, read through the tunnel, is written
// into this window, which keeps the connection while the document changes.
import { createClient, parseLink, readAll } from './client.mjs';
import { generateKeys } from './noise.mjs';
import { createShims, serve } from './shims.mjs';
import { language, t } from './strings.mjs';

const NOTE = 'ghostdev.relay.note', SID = 'ghostdev.relay.sid';
const session = (fn) => { try { return fn(sessionStorage); } catch (e) { return null; } };
let client = null, booted = false;

// ---- what is kept: one computer, and this phone's key for it, which scripts cannot read out ----
function db(mode, fn) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('ghostdev-relay', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('kv');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction('kv', mode);
      const request = fn(tx.objectStore('kv'));
      tx.oncomplete = () => { open.result.close(); resolve(request.result); };
      tx.onerror = tx.onabort = () => { open.result.close(); reject(tx.error); };
    };
  });
}
const saved = () => db('readonly', (s) => s.get('computer'));
const save = (record) => db('readwrite', (s) => s.put(record, 'computer'));
async function forget() {
  await db('readwrite', (s) => s.delete('computer'));
  await clean();
}
// Nothing of one computer is left for the next.
async function clean() {
  const lang = language();
  try { localStorage.clear(); localStorage.setItem('ghost.dev.lang', lang); } catch (e) { /* storage blocked */ }
  await caches.delete('relay-app-1').catch(() => {});
}

// ---- screens ----
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (key === 'text') node.textContent = value;
    else if (value !== false && value !== null) node.setAttribute(key, value === true ? '' : value);
  }
  node.append(...children.filter(Boolean));
  return node;
}
function screen(name, title, ...children) {
  document.documentElement.lang = language();
  document.documentElement.dataset.relay = name;
  document.getElementById('card').replaceChildren(
    el('img', { class: 'mark', src: '/_relay/icon-192.png', alt: '', width: 64, height: 64 }), el('h1', { text: title }), ...children.filter(Boolean));
}
const problem = (text) => text && el('p', { class: 'problem', role: 'alert', text });

const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const ios = () => /iP(hone|ad|od)/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
function defaultName() {
  const ua = navigator.userAgent;
  return /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) || ios() ? 'iPad' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /Mac/.test(ua) ? 'Mac' : 'Linux';
}

function start(note = '') {
  const input = el('input', { id: 'link', type: 'text', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', inputmode: 'url', required: true });
  screen('start', t('startTitle'), problem(note), el('p', { text: t('startBody') }),
    el('form', { onsubmit(e) {
      e.preventDefault();
      const text = input.value.trim(), link = parseLink(text, location.origin);
      if (link) offer(link, text); else start(t('badLink'));
    } }, el('label', { for: 'link' }, t('link'), input), el('button', { class: 'primary', text: t('next') })));
}

async function offer(link, text) {
  const before = await saved().catch(() => null);
  const input = el('input', { id: 'name', type: 'text', maxlength: 40, value: defaultName(), autocomplete: 'off' });
  const copy = el('button', { type: 'button', text: t('copyLink'), onclick() { navigator.clipboard.writeText(text).then(() => { copy.textContent = t('copied'); }, () => {}); } });
  screen('offer', t('pairTitle'), el('p', { text: t('pairBody', { relay: new URL(link.relay).host }) }),
    before && before.machine !== link.machine && el('p', { class: 'problem', text: t('pairReplaces') }),
    ios() && !standalone() && el('p', { text: t('iosHint') }), ios() && !standalone() && copy,
    el('form', { onsubmit(e) { e.preventDefault(); pair(link, input.value, before); } },
      el('label', { for: 'name' }, t('name'), input), el('button', { class: 'primary', id: 'pair', text: t('pair') })),
    before && el('button', { type: 'button', text: t('cancel'), onclick: () => run(before) }));
}

async function pair(link, name, before) {
  const { secret, ...computer } = link;
  // Pairing again with the same computer keeps the key, and so the same entry there.
  const keys = before && before.machine === link.machine ? before.keys : await generateKeys();
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  connect({ ...computer, keys, name }, secret, async (welcome, record) => {
    if (before && before.machine !== link.machine) await clean();
    await save({ ...record, label: welcome.label });
  });
}
const run = (record) => connect(record, null, null);

function connect(record, secret, paired) {
  const wait = el('p', { role: 'status' });
  const cancel = el('button', { type: 'button', id: 'forget', text: t('forget'), async onclick() {
    if (!confirm(t('forgetSure'))) return;
    client.stop();
    await forget();
    location.replace('/');
  } });
  const waiting = () => screen('connecting', t('connecting', { computer: record.label || t('yourComputer') }), el('div', { class: 'wait' }), wait, !secret && cancel);
  waiting();
  let kept = Promise.resolve();
  client = createClient({
    ...record, secret, drop: session((s) => s.getItem(SID)),
    onWelcome(welcome) {
      session((s) => s.setItem(SID, welcome.sid));
      if (paired) { kept = paired(welcome, record); paired = null; }
    },
    onState(state, detail) {
      if (state === 'refused') { refused(detail, secret); return; }
      if (booted) { pill(state); return; }
      wait.textContent = state === 'waiting' ? t('w_' + (['relay', 'computer', 'busy', 'handshake'].includes(detail) ? detail : 'lost')) : wait.textContent;
      if (state === 'online') kept.then(() => boot(wait), () => screen('stopped', t('startTitle'), problem(t('unsupported'))));
    }
  });
}

async function refused(why, secret) {
  if (why === 'unpaired') await forget().catch(() => {}); // said under the computer's key
  const text = t('r_' + why);
  if (booted) { session((s) => s.setItem(NOTE, why)); location.replace('/'); return; }
  if (why === 'unpaired' || secret) start(text);
  else screen('stopped', t('connecting', { computer: t('yourComputer') }), problem(text), el('button', { type: 'button', text: t('forget'), async onclick() { await forget(); location.replace('/'); } }));
}

// ---- the app ----
let booting = false;
async function boot(wait) {
  if (booting || booted) return;
  booting = true;
  try {
    wait.textContent = t('loading');
    const answer = await client.request({ path: '/', headers: [['accept', 'text/html']] }).answer;
    const html = new TextDecoder().decode(await readAll(answer));
    if (answer.status !== 200 || !/<html/i.test(html)) throw new Error(`status ${answer.status}`);
    await controlled();
    become(html);
  } catch (e) {
    console.warn('ghostdev relay:', e.message);
    wait.textContent = t('w_server');
    setTimeout(() => boot(wait), 3000);
  }
  booting = false;
}

// Files can only be answered from the tunnel once the service worker looks after this page.
async function controlled() {
  if (navigator.serviceWorker.controller) return;
  await new Promise((resolve, reject) => {
    navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true });
    setTimeout(() => { if (navigator.serviceWorker.controller) resolve(); else reject(new Error('no service worker')); }, 5000);
  });
}

function become(html) {
  const shims = createShims(client, location.origin);
  window.EventSource = shims.EventSource;
  window.WebSocket = shims.socketFor(window);
  Object.defineProperty(window, '__ghostRelay', { value: shims });
  // Push subscriptions belong to the page's address, and nothing would show them here yet.
  delete window.PushManager;
  // Browsers do not ask a service worker for a download: fetch it, then save it.
  window.ghostdevShell = {
    async download(url, name) {
      const blob = await (await fetch(url)).blob();
      const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: name || decodeURIComponent(new URL(url).pathname.split('/').pop()) });
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    }
  };
  booted = true;
  document.open();
  document.write(html);
  document.close();
  // document.open() took every listener of this window and document with it.
  window.addEventListener('online', () => client.wake());
  window.addEventListener('pageshow', () => client.wake());
  document.addEventListener('visibilitychange', () => { if (!document.hidden) client.wake(); });
}

// Over the app: said only when a cut lasts, because most are over before anybody looks.
let pillNode = null, pillTimer = null;
function pill(state) {
  clearTimeout(pillTimer);
  if (state === 'online') { pillNode?.remove(); pillNode = null; return; }
  if (pillNode?.isConnected) return;
  pillTimer = setTimeout(() => {
    pillNode = el('div', { id: 'relay-state', role: 'status', text: t('reconnecting') });
    Object.assign(pillNode.style, { position: 'fixed', zIndex: '2147483647', left: '50%', top: 'calc(env(safe-area-inset-top) + 8px)', transform: 'translateX(-50%)', padding: '6px 14px',
      borderRadius: '16px', background: '#fcedb1', color: '#1d1b12', font: '600 13px system-ui, sans-serif', pointerEvents: 'none' });
    document.body.append(pillNode);
  }, 1500);
}

// ---- start ----
async function main() {
  const text = location.href, link = parseLink(text, location.origin);
  // The secret does not stay in the address bar, the history or a screenshot.
  if (/[#&]pair=/.test(location.hash)) history.replaceState(null, '', '/');
  if (!window.isSecureContext) { screen('stopped', 'ghostdev', problem(t('insecure'))); return; }
  try {
    if (!navigator.serviceWorker || !window.indexedDB) throw new Error('missing');
    await generateKeys();
    await navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' });
  } catch (e) { screen('stopped', 'ghostdev', problem(t('unsupported'))); return; }
  navigator.serviceWorker.addEventListener('message', ({ data, ports }) => {
    if (data && data.relay === 'fetch' && client && booted) serve(client, { port: ports[0], request: data.request });
  });
  navigator.serviceWorker.startMessages();
  const wake = () => client?.wake();
  window.addEventListener('online', wake);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) wake(); });
  const note = session((s) => { const n = s.getItem(NOTE); s.removeItem(NOTE); return n; });
  const record = await saved().catch(() => null);
  if (link) offer(link, text);
  else if (/[#&]pair=/.test(text)) start(t('badLink'));
  else if (record) run(record);
  else start(note && t('r_' + note));
}
main();
