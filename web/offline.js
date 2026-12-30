'use strict';
// Texts of the offline page, in the language chosen in the app.
(() => {
  const T = {
    en: ['The server cannot be reached', 'Check the network or the VPN. Your agents keep running on the server.', 'Try again'],
    es: ['No se puede llegar al servidor', 'Revisa la red o la VPN. Tus agentes siguen trabajando en el servidor.', 'Reintentar'],
    pt: ['Não foi possível acessar o servidor', 'Verifique a rede ou a VPN. Seus agentes continuam rodando no servidor.', 'Tentar de novo'],
    fr: ['Impossible de joindre le serveur', 'Vérifiez le réseau ou le VPN. Vos agents continuent de travailler sur le serveur.', 'Réessayer'],
  };
  let lang = null;
  try { lang = localStorage.getItem('ghost.dev.lang'); } catch (e) { /* storage blocked */ }
  if (!T[lang]) lang = (navigator.language || 'en').slice(0, 2).toLowerCase();
  if (!T[lang]) lang = 'en';
  const [title, body, retry] = T[lang];
  document.documentElement.lang = lang;
  document.getElementById('title').textContent = title;
  document.getElementById('body').textContent = body;
  document.getElementById('retry').textContent = retry;
  document.getElementById('retry').addEventListener('click', (e) => {
    e.preventDefault();
    location.reload();
  });
  // Upgrade to the 3D-clay raster when allowed; offline.svg stays precached as fallback.
  const img = document.getElementById('offline-art');
  if (img && !(navigator.connection && navigator.connection.saveData)) {
    const pic = document.createElement('picture');
    const avif = document.createElement('source');
    avif.type = 'image/avif';
    avif.srcset = 'img/art/offline-1x.avif 1x, img/art/offline-2x.avif 2x';
    const webp = document.createElement('source');
    webp.type = 'image/webp';
    webp.srcset = 'img/art/offline-1x.webp 1x, img/art/offline-2x.webp 2x';
    const next = document.createElement('img');
    next.src = 'img/art/offline-1x.webp';
    next.alt = '';
    next.setAttribute('aria-hidden', 'true');
    next.width = 220;
    next.height = 140;
    next.addEventListener('error', () => { pic.replaceWith(img); }, { once: true });
    pic.append(avif, webp, next);
    img.replaceWith(pic);
  }
})();
