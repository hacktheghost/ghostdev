// Two jobs: show a plain offline page when the server cannot be reached, and keep a chosen
// background image once it has been downloaded. The API and the terminals are never
// intercepted.
const CACHE = 'ghostdev-offline-1';
const IMAGES = 'ghostdev-backgrounds-1';
const PAGE = 'offline.html';
const ASSETS = [PAGE, 'offline.js', 'css/offline.css', 'ghost-mark.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE)
    .then((cache) => cache.addAll(ASSETS.map((url) => new Request(url, { cache: 'reload' }))))
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k !== CACHE && k !== IMAGES).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const scope = new URL(self.registration.scope);
  const url = new URL(request.url);
  if (url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname)) return;
  const path = url.pathname.slice(scope.pathname.length);
  if (path.startsWith('api/') || path === 'tty' || path.startsWith('tty/')) return;
  if (path.startsWith('assets/backgrounds/')) {
    // Fetched only when picked; after that the picture does not travel again.
    event.respondWith(caches.open(IMAGES).then(async (cache) => {
      const hit = await cache.match(request);
      if (hit) return hit;
      const response = await fetch(request);
      if (response.ok) cache.put(request, response.clone());
      return response;
    }));
  } else if (request.mode === 'navigate') {
    event.respondWith(fetch(request).catch(() => caches.match(PAGE, { ignoreSearch: true })));
  } else if (ASSETS.includes(path)) {
    event.respondWith(fetch(request).catch(() => caches.match(path)));
  }
});
