// Helper to mount GHOST.dev illustrations: serves optimised 3D-clay raster AVIF/WebP (1x/2x)
// when visual effects are "full" (and not save-data), and falls back to the lightweight SVG
// illustrations for "subtle", "off", or reduced-data mode.

export const ART_ITEMS = [
  { id: 'no-workspaces', src: 'img/art/no-workspaces.svg', width: 220, height: 140, raster: { width: 440, height: 248 } },
  { id: 'no-sessions', src: 'img/art/no-sessions.svg', width: 220, height: 140, raster: { width: 440, height: 248 } },
  { id: 'inbox-zero', src: 'img/art/inbox-zero.svg', width: 220, height: 140, raster: { width: 440, height: 248 } },
  { id: 'nothing-preview', src: 'img/art/nothing-preview.svg', width: 220, height: 140, raster: { width: 440, height: 293 } },
  { id: 'offline', src: 'img/art/offline.svg', width: 220, height: 140, raster: { width: 440, height: 248 } },
  { id: 'signin-backdrop', src: 'img/art/signin-backdrop.svg', width: 1440, height: 900, raster: null },
  { id: 'create-failed', src: 'img/art/create-failed.svg', width: 220, height: 140, raster: null },
  { id: 'archived', src: 'img/art/archived.svg', width: 220, height: 140, raster: null },
  { id: 'no-terminals', src: 'img/art/no-terminals.svg', width: 220, height: 140, raster: null },
  { id: 'chat-empty', src: 'img/art/chat-empty.svg', width: 220, height: 140, raster: { width: 440, height: 248 } },
  { id: 'browser-empty', src: 'img/art/browser-empty.svg', width: 220, height: 140, raster: null },
  { id: 'agents-empty', src: 'img/art/agents-empty.svg', width: 220, height: 140, raster: { width: 440, height: 248 } },
  { id: 'changes-empty', src: 'img/art/changes-empty.svg', width: 220, height: 140, raster: { width: 440, height: 248 } },
  { id: 'first-run', src: 'img/art/first-run.svg', width: 220, height: 140, raster: { width: 440, height: 248 } },
  { id: 'search-empty', src: 'img/art/search-empty.svg', width: 220, height: 140, raster: { width: 440, height: 248 } },
  { id: 'crews-empty', src: 'img/art/crews-empty.svg', width: 220, height: 140, raster: { width: 440, height: 248 } },
];

export const RASTER_ART = [
  { id: 'hero-signin', label: 'Hero — Sign-in & First Run', width: 640, height: 360, kind: 'wide' },
  { id: 'no-workspaces', label: 'No Workspaces (3D Clay)', width: 440, height: 248, kind: 'card' },
  { id: 'inbox-zero', label: 'Inbox Zero (3D Clay)', width: 440, height: 248, kind: 'card' },
  { id: 'nothing-preview', label: 'Nothing to Preview (3D Clay)', width: 440, height: 293, kind: 'card' },
  { id: 'offline', label: 'Offline (3D Clay)', width: 440, height: 248, kind: 'card' },
  { id: 'chat-empty', label: 'Chat Empty (3D Clay)', width: 440, height: 248, kind: 'card' },
  { id: 'changes-empty', label: 'No Changes (3D Clay)', width: 440, height: 248, kind: 'card' },
  { id: 'agents-empty', label: 'No Agents (3D Clay)', width: 440, height: 248, kind: 'card' },
  { id: 'first-run', label: 'First Run (3D Clay)', width: 440, height: 248, kind: 'card' },
  { id: 'no-sessions', label: 'No Sessions (3D Clay)', width: 440, height: 248, kind: 'card' },
  { id: 'crews-empty', label: 'No Crews (3D Clay)', width: 440, height: 248, kind: 'card' },
  { id: 'search-empty', label: 'Empty Search (3D Clay)', width: 440, height: 248, kind: 'card' },
  { id: 'ambient-bg', label: 'Ambient Background Plate (2560px)', width: 1280, height: 720, kind: 'wide' },
  { id: 'ghost-expressions', label: 'Ghost Character Sheet (8 Expressions)', width: 800, height: 450, kind: 'wide' },
  { id: 'celebration-glow', label: 'Celebration Glow Texture', width: 640, height: 360, kind: 'wide' },
];

export const GHOST_AVATARS = [
  'idle', 'celebrating', 'thinking', 'working', 'needs-you', 'confused', 'sleeping', 'waving',
];

function shouldUseRaster() {
  if (typeof document === 'undefined') return false;
  if (navigator?.connection?.saveData) return false;
  return (document.documentElement.dataset.fx || 'full') === 'full';
}

/**
 * Create a decorative <picture> (AVIF/WebP 1x/2x + SVG fallback) or <img> for an empty-state illustration.
 */
export function createArt(id, className = 'fx-art') {
  const item = ART_ITEMS.find((a) => a.id === id);
  if (!item) return null;

  if (!item.raster || !shouldUseRaster()) {
    const img = document.createElement('img');
    img.className = className;
    img.src = item.src;
    img.alt = '';
    img.setAttribute('aria-hidden', 'true');
    img.decoding = 'async';
    img.loading = 'lazy';
    img.width = item.width;
    img.height = item.height;
    return img;
  }

  const pic = document.createElement('picture');
  pic.className = className + ' is-raster';
  pic.setAttribute('aria-hidden', 'true');

  const avif = document.createElement('source');
  avif.type = 'image/avif';
  avif.srcset = `img/art/${id}-1x.avif 1x, img/art/${id}-2x.avif 2x`;

  const webp = document.createElement('source');
  webp.type = 'image/webp';
  webp.srcset = `img/art/${id}-1x.webp 1x, img/art/${id}-2x.webp 2x`;

  const img = document.createElement('img');
  img.src = `img/art/${id}-1x.webp`;
  img.alt = '';
  img.setAttribute('aria-hidden', 'true');
  img.decoding = 'async';
  img.loading = 'lazy';
  img.width = item.raster.width;
  img.height = item.raster.height;

  pic.append(avif, webp, img);
  return pic;
}

/**
 * Create a <picture> for any named raster asset in RASTER_ART.
 */
export function createRasterPicture(id, { className = '', eager = false } = {}) {
  const item = RASTER_ART.find((a) => a.id === id);
  if (!item) return null;
  const pic = document.createElement('picture');
  if (className) pic.className = className;
  pic.setAttribute('aria-hidden', 'true');

  const avif = document.createElement('source');
  avif.type = 'image/avif';
  avif.srcset = `img/art/${id}-1x.avif 1x, img/art/${id}-2x.avif 2x`;

  const webp = document.createElement('source');
  webp.type = 'image/webp';
  webp.srcset = `img/art/${id}-1x.webp 1x, img/art/${id}-2x.webp 2x`;

  const img = document.createElement('img');
  img.src = `img/art/${id}-1x.webp`;
  img.alt = '';
  img.setAttribute('aria-hidden', 'true');
  img.decoding = 'async';
  img.loading = eager ? 'eager' : 'lazy';
  img.width = item.width;
  img.height = item.height;

  pic.append(avif, webp, img);
  return pic;
}
