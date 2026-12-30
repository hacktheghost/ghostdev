// The service worker of the relay's page. It answers with the page itself from its cache, and
// asks for everything else (the app's files, its API, the terminals' pages) from the open page,
// which holds the encrypted connection to the computer (_relay/page.mjs). It has no keys.
//
// VERSION is a digest of the files below: server/test/relay-units.test.js says which one.
const VERSION = '0cf59d1d074b';
const SHELL = 'relay-shell-' + VERSION, APP = 'relay-app-1';
const FILES = ['/', '/manifest.webmanifest', '/_relay/page.mjs', '/_relay/page.css', '/_relay/client.mjs', '/_relay/noise.mjs', '/_relay/mux.mjs', '/_relay/shims.mjs',
  '/_relay/strings.mjs', '/_relay/frame.js', '/_relay/icon-192.png', '/_relay/icon-512.png', '/_relay/maskable-512.png', '/_relay/apple-touch-icon.png'];
const ACK_MS = 1500;

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(SHELL).then((cache) => cache.addAll(FILES.map((url) => new Request(url, { cache: 'reload' })))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys().then((names) => Promise.all(names.filter((n) => n !== SHELL && n !== APP).map((n) => caches.delete(n)))).then(() => self.clients.claim()));
});

const shell = (path) => caches.open(SHELL).then((cache) => cache.match(path)).then((hit) => hit || fetch(path));
const unavailable = () => new Response('{"error":"not connected","code":"relay.closed","params":{}}', { status: 503, headers: { 'content-type': 'application/json' } });

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (request.mode === 'navigate' && request.destination === 'document') { event.respondWith(shell('/')); return; }
  if (FILES.includes(url.pathname)) { event.respondWith(shell(url.pathname)); return; }
  // Only our own pages are served from the tunnel, and a frame can only be opened, not posted to.
  if (request.mode === 'navigate' && (request.method !== 'GET' || request.destination !== 'iframe')) { event.respondWith(unavailable()); return; }
  event.respondWith(tunnel(event, url));
});

// The page that will ask the computer: the one the request comes from, or any open one.
async function ask(event, message) {
  const all = (await self.clients.matchAll({ type: 'window', includeUncontrolled: true })).filter((c) => c.frameType === 'top-level');
  const rank = (c) => (c.id === event.clientId ? 0 : c.focused ? 1 : c.visibilityState === 'visible' ? 2 : 3);
  for (const client of all.sort((a, b) => rank(a) - rank(b))) {
    const channel = new MessageChannel();
    const acked = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), ACK_MS); // a page the system froze
      channel.port1.onmessage = ({ data }) => { if (data.t === 'ack') { clearTimeout(timer); resolve(true); } };
      client.postMessage({ relay: 'fetch', request: message }, [channel.port2]);
    });
    if (acked) return channel.port1;
    channel.port1.postMessage({ t: 'cancel' });
  }
  return null;
}

async function tunnel(event, url) {
  const { request } = event;
  const path = url.pathname + url.search;
  const headers = [...request.headers];
  // The app's own files, kept with their ETag: after the first time they do not travel again.
  const keep = request.method === 'GET' && !/^\/(api|tty)(\/|$)/.test(url.pathname) && !request.headers.has('range');
  const cache = keep ? await caches.open(APP) : null;
  const known = cache && await cache.match(path);
  if (known && known.headers.get('etag')) headers.push(['if-none-match', known.headers.get('etag')]);
  const body = request.method === 'GET' || request.method === 'HEAD' ? null : await request.blob();
  const port = await ask(event, { method: request.method, path, headers, body });
  if (!port) return unavailable();

  let resolveHead, finish, controller, held = 0;
  const head = new Promise((resolve) => { resolveHead = resolve; });
  event.waitUntil(new Promise((resolve) => { finish = resolve; }));
  const took = () => { if (held) { port.postMessage({ t: 'took', n: held }); held = 0; } };
  const stream = new ReadableStream({
    start(c) { controller = c; },
    pull: took,
    cancel() { port.postMessage({ t: 'cancel' }); finish(); }
  }, new ByteLengthQueuingStrategy({ highWaterMark: 128 * 1024 }));
  request.signal.addEventListener('abort', () => { port.postMessage({ t: 'cancel' }); finish(); });
  port.onmessage = ({ data }) => {
    try {
      if (data.t === 'head') resolveHead(data);
      else if (data.t === 'data') { held += data.bytes.length; controller.enqueue(data.bytes); if (controller.desiredSize > 0) took(); }
      else if (data.t === 'end') { controller.close(); finish(); }
      else if (data.t === 'error') { resolveHead(null); finish(); controller.error(new Error('the connection to the computer was lost')); }
    } catch (e) { finish(); } // whoever asked is gone
  };
  const got = await head;
  if (!got) return Response.error();
  if (got.status === 304 && known) return known;
  const answer = { status: got.status, headers: got.headers };
  if ([204, 205, 304].includes(got.status)) return new Response(null, answer);
  if (request.mode === 'navigate' && /^text\/html/.test(new Headers(got.headers).get('content-type') || '')) {
    const html = await new Response(stream).text();
    const tag = '<script src="/_relay/frame.js"></script>';
    const all = new Headers(got.headers);
    all.delete('content-length');
    return new Response(/<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (m) => m + tag) : tag + html, { status: got.status, headers: all });
  }
  const response = new Response(stream, answer);
  if (cache && got.status === 200 && response.headers.has('etag')) event.waitUntil(cache.put(path, response.clone()).catch(() => {}));
  return response;
}
