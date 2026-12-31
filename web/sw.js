// Three jobs: show a plain offline page when the server cannot be reached, keep a chosen
// background image once it has been downloaded, and show the notifications the server pushes
// (docs/push.md). The API and the terminals are never intercepted.
const CACHE = 'ghostdev-offline-3';
const IMAGES = 'ghostdev-backgrounds-1';
const PAGE = 'offline.html';
const ASSETS = [PAGE, 'offline.js', 'css/offline.css', 'ghost-mark.png', 'img/art/offline.svg'];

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

// ---- push ----
// A push says which kind of notice it is, never its text: the words are here, [en, es, pt, fr].
const PUSH_LANGS = ['en', 'es', 'pt', 'fr'];
const PUSH_TEXT = {
  'session.approval': ['Needs your approval', 'Necesita tu aprobación', 'Precisa da sua aprovação', 'Attend votre approbation'],
  'session.notice': ['Shows a notice and waits for you', 'Muestra un aviso y te espera', 'Mostra um aviso e espera por você', 'Affiche un avis et vous attend'],
  'session.question': ['Has a question', 'Tiene una pregunta', 'Tem uma pergunta', 'A une question'],
  'session.error': ['Stopped with an error', 'Se detuvo con un error', 'Parou com um erro', 'S’est arrêté sur une erreur'],
  'session.finished': ['Finished', 'Terminó', 'Terminou', 'A terminé'],
  'mission.done': ['Mission done', 'Misión terminada', 'Missão concluída', 'Mission terminée'],
  'files.request': ['Asks you for files', 'Te pide archivos', 'Pede arquivos a você', 'Vous demande des fichiers'],
  'files.offer': ['Has files for you', 'Tiene archivos para ti', 'Tem arquivos para você', 'A des fichiers pour vous'],
  'artifact.published': ['Published a page for you', 'Publicó una página para ti', 'Publicou uma página para você', 'A publié une page pour vous'],
  'provider.capNear': ['Near its spending cap', 'Cerca de su tope de gasto', 'Perto do teto de gastos', 'Proche de son plafond de dépense'],
  'provider.capReached': ['Reached its spending cap', 'Alcanzó su tope de gasto', 'Atingiu o teto de gastos', 'A atteint son plafond de dépense'],
  'provider.lowBalance': ['The balance is low', 'Queda poco saldo', 'O saldo está baixo', 'Le solde est faible'],
  attention: ['Needs you', 'Te necesita', 'Precisa de você', 'A besoin de vous'],
  error: ['Something failed', 'Algo falló', 'Algo falhou', 'Quelque chose a échoué'],
  info: ['Has news', 'Tiene novedades', 'Tem novidades', 'A du nouveau'],
  summary: ['{n} notices are waiting for you', 'Te esperan {n} avisos', '{n} avisos esperam por você', '{n} notifications vous attendent'],
  test: ['Push notifications work on this device', 'Las notificaciones push funcionan en este dispositivo',
    'As notificações push funcionam neste dispositivo', 'Les notifications push fonctionnent sur cet appareil']
};

function pushText(data) {
  const row = PUSH_TEXT[data.kind] || PUSH_TEXT[data.level] || PUSH_TEXT.attention;
  const count = Number(data.count) > 1 ? Number(data.count) : 0;
  const text = row[Math.max(0, PUSH_LANGS.indexOf(data.lang))].replace('{n}', String(count || 1));
  return count && data.kind !== 'summary' ? `${text} (${count})` : text;
}

self.addEventListener('push', (event) => {
  let data = {};
  try { data = (event.data && event.data.json()) || {}; } catch (e) { /* shown as a plain notice */ }
  // Browsers require a notification for every push, so there is always one.
  const title = typeof data.name === 'string' && data.name ? data.name.slice(0, 80) : 'ghostdev';
  event.waitUntil(self.registration.showNotification(title, {
    body: pushText(data),
    icon: 'icons/icon-192.png',
    // The same tag the open page uses, so one notice is one notification.
    tag: 'ghostdev-' + (data.session || data.id || data.kind || 'notice'),
    renotify: true,
    data: { session: data.session || null, workspaceId: data.workspaceId || null }
  }));
});

// Bring the app forward on that session; the page does the opening (js/settings/push.js).
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = event.notification.data || {};
  event.waitUntil((async () => {
    const scope = new URL(self.registration.scope);
    const pages = (await self.clients.matchAll({ type: 'window', includeUncontrolled: true })).filter((client) => {
      const url = new URL(client.url);
      const path = url.pathname.slice(scope.pathname.length);
      return url.origin === scope.origin && url.pathname.startsWith(scope.pathname) && (path === '' || path === 'index.html') &&
        (!client.frameType || client.frameType === 'top-level');
    });
    const page = pages.find((client) => client.focused) || pages.find((client) => client.visibilityState === 'visible') || pages[0];
    if (page) {
      await page.focus().catch(() => {});
      page.postMessage({ type: 'ghostdev-open', session: target.session, workspaceId: target.workspaceId });
      return;
    }
    const where = target.session ? 's:' + target.session : target.workspaceId ? 'w:' + target.workspaceId : '';
    await self.clients.openWindow(scope.href + (where ? '#open=' + encodeURIComponent(where) : ''));
  })());
});
