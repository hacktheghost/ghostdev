// Installability and the offline page. The service worker caches nothing but that page,
// so the app, the API and the terminals always come from the server.
export function registerServiceWorker() {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
  const register = () => navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' })
    .catch((e) => console.warn('Service worker not registered:', e.message));
  if (document.readyState === 'complete') register();
  else window.addEventListener('load', register, { once: true });
}
