// Interactive review gallery for GHOST.dev mascot poses, mini ghost, illustrations,
// starfield variants, micro-interactions, and celebration/attention moments.
import { createMascot } from '../assistant/mascot.js';
import { STATES } from '../assistant/model.js';
import { ART_ITEMS, GHOST_AVATARS, RASTER_ART, createRasterPicture } from './art.js';
import { createMiniGhost } from './mini-ghost.js';
import { createStarfield } from './starfield.js';
import { createSuccessCheck, playCelebration, pulseAttention } from './moments.js';

const root = document.documentElement;
let level = 'full';
let reduced = false;

// Header mini ghost
document.getElementById('fxg-head-ghost').append(createMiniGhost({ state: 'idle', size: 22 }));

// 1. All mascot poses
const posesEl = document.getElementById('fxg-poses');
for (const state of STATES) {
  const mascot = createMascot({ label: state });
  mascot.setState(state);
  if (state === 'listening') mascot.setLevel(0.6);

  const slot = document.createElement('div');
  slot.className = 'fxg-mascot-slot';
  slot.append(mascot.el);

  const title = document.createElement('span');
  title.className = 'fxg-card-title';
  title.textContent = state;

  const card = document.createElement('div');
  card.className = 'fxg-card';
  card.append(slot, title);
  posesEl.append(card);
}

// 2. Mini ghost states
const minisEl = document.getElementById('fxg-minis');
for (const state of ['idle', 'loading', 'busy', 'done', 'perms', 'error', 'offline', 'sleeping']) {
  const chip = document.createElement('div');
  chip.className = 'fxg-mini-chip';
  chip.append(createMiniGhost({ state, size: 18 }), document.createTextNode(state));
  minisEl.append(chip);
}

// 3a. Generated 3D clay raster artwork (AVIF/WebP 1x/2x)
const rasterEl = document.getElementById('fxg-raster');
for (const item of RASTER_ART) {
  const frame = document.createElement('div');
  frame.className = 'fxg-raster-frame';
  frame.append(createRasterPicture(item.id));

  const title = document.createElement('span');
  title.className = 'fxg-card-title';
  title.textContent = item.label;

  const card = document.createElement('div');
  card.className = 'fxg-card is-wide';
  card.append(frame, title);
  rasterEl.append(card);
}

// 3b. Sliced 8 expression avatars
const avatarsEl = document.getElementById('fxg-avatars');
for (const name of GHOST_AVATARS) {
  const frame = document.createElement('div');
  frame.className = 'fxg-avatar-frame';
  const img = document.createElement('img');
  img.src = `img/art/avatars/ghost-${name}-1x.webp`;
  img.srcset = `img/art/avatars/ghost-${name}-1x.webp 1x, img/art/avatars/ghost-${name}-2x.webp 2x`;
  img.alt = '';
  img.setAttribute('aria-hidden', 'true');
  img.loading = 'lazy';
  img.width = 128;
  img.height = 128;
  frame.append(img);

  const title = document.createElement('span');
  title.className = 'fxg-card-title';
  title.textContent = name;

  const card = document.createElement('div');
  card.className = 'fxg-card';
  card.append(frame, title);
  avatarsEl.append(card);
}

// 3c. SVG Fallback Illustrations
const artEl = document.getElementById('fxg-art');
for (const item of ART_ITEMS) {
  const frame = document.createElement('div');
  frame.className = 'fxg-art-frame' + (item.id === 'signin-backdrop' ? '' : ' is-contain');
  const img = document.createElement('img');
  img.src = item.src;
  img.alt = '';
  img.setAttribute('aria-hidden', 'true');
  frame.append(img);

  const title = document.createElement('span');
  title.className = 'fxg-card-title';
  title.textContent = item.id;

  const card = document.createElement('div');
  card.className = 'fxg-card is-wide';
  card.append(frame, title);
  artEl.append(card);
}

// 4. Ambient starfield demo
const ambient = createStarfield(document.getElementById('fxg-ambient'), {
  level,
  variant: 'butter',
  starCount: 72,
});
for (const btn of document.querySelectorAll('[data-variant]')) {
  btn.addEventListener('click', () => ambient.setVariant(btn.dataset.variant));
}
document.getElementById('fxg-shoot').addEventListener('click', () => ambient.triggerShootingStar());

// 5. Effects level & reduced motion controls
function syncFx() {
  root.dataset.fx = level;
  root.classList.toggle('fx-reduced', reduced);
  ambient.setLevel(level);
  ambient.setReducedMotion(reduced);
  for (const btn of document.querySelectorAll('[data-fx-btn]')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.fxBtn === level));
  }
}
for (const btn of document.querySelectorAll('[data-fx-btn]')) {
  btn.addEventListener('click', () => { level = btn.dataset.fxBtn; syncFx(); });
}
document.getElementById('fxg-reduced').addEventListener('change', (e) => {
  reduced = e.target.checked;
  syncFx();
});
syncFx();

// 6. Micro-interactions & moments
document.getElementById('fxg-celebrate').addEventListener('click', () => playCelebration('Task complete'));
document.getElementById('fxg-crew').addEventListener('click', () => playCelebration('Crew finished'));
const attnBtn = document.getElementById('fxg-attention');
attnBtn.addEventListener('click', () => pulseAttention(attnBtn));

const checkHost = document.getElementById('fxg-check-host');
const replayCheck = () => {
  checkHost.replaceChildren(createSuccessCheck({ playing: true }));
};
replayCheck();
document.getElementById('fxg-check-btn').addEventListener('click', replayCheck);

const drop = document.getElementById('fxg-drop');
drop.addEventListener('pointerenter', () => drop.classList.add('is-drag-over'));
drop.addEventListener('pointerleave', () => drop.classList.remove('is-drag-over'));
