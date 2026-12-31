// Calm, confetti-free moments: soft glow + mini ghost cheer when an agent or crew finishes,
// subtle attention pulse when an agent needs approval, and an inline SVG checkmark helper.
import { createMiniGhost } from './mini-ghost.js';
import { shouldPlayMoments } from './model.js';

let activeMoment = null;

function currentLevel() {
  return document.documentElement.dataset.fx || 'full';
}
function isReduced() {
  return document.documentElement.classList.contains('fx-reduced') || matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * Show a brief confetti-free celebration glow + mini ghost cheer near the top center.
 * @param {string} label - Localized text to show (e.g., "Task complete" / "Crew finished")
 */
export function playCelebration(label = 'Task complete', { host = document.body } = {}) {
  if (!shouldPlayMoments(currentLevel(), { hidden: document.hidden, reducedMotion: isReduced() })) return null;
  if (activeMoment) { activeMoment.remove(); activeMoment = null; }

  const wrap = document.createElement('div');
  wrap.className = 'fx-celebration';
  wrap.setAttribute('role', 'status');
  wrap.setAttribute('aria-live', 'polite');

  const glow = document.createElement('span');
  glow.className = 'fx-celebration-glow';
  glow.setAttribute('aria-hidden', 'true');

  const ghost = createMiniGhost({ state: 'done', size: 24 });
  const text = document.createElement('span');
  text.className = 'fx-celebration-text';
  text.textContent = label;

  wrap.append(glow, ghost, text);
  host.append(wrap);
  activeMoment = wrap;

  const timer = setTimeout(() => {
    wrap.classList.add('is-leaving');
    setTimeout(() => {
      wrap.remove();
      if (activeMoment === wrap) activeMoment = null;
    }, 260);
  }, 2000);

  return () => {
    clearTimeout(timer);
    wrap.remove();
    if (activeMoment === wrap) activeMoment = null;
  };
}

/**
 * Pulse an element briefly to draw calm attention when an agent needs approval.
 */
export function pulseAttention(el) {
  if (!el) return;
  if (!shouldPlayMoments(currentLevel(), { hidden: document.hidden, reducedMotion: isReduced() })) return;
  el.classList.remove('fx-attention-pulse');
  // Force reflow so rapid consecutive approvals restart the subtle pulse.
  void el.offsetWidth;
  el.classList.add('fx-attention-pulse');
  const clear = () => el.classList.remove('fx-attention-pulse');
  el.addEventListener('animationend', clear, { once: true });
}

/**
 * Create a small SVG checkmark that draws itself in when `.is-playing` is added.
 */
export function createSuccessCheck({ playing = false } = {}) {
  const NS = 'http://www.w3.org/2000/svg';
  const wrap = document.createElement('span');
  wrap.className = 'fx-check' + (playing ? ' is-playing' : '');
  wrap.setAttribute('aria-hidden', 'true');
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  const circle = document.createElementNS(NS, 'circle');
  circle.setAttribute('class', 'fx-check-circle');
  circle.setAttribute('cx', '12');
  circle.setAttribute('cy', '12');
  circle.setAttribute('r', '9.5');
  const path = document.createElementNS(NS, 'path');
  path.setAttribute('class', 'fx-check-path');
  path.setAttribute('d', 'M7.5 12.5l3 3 6-6.5');
  svg.append(circle, path);
  wrap.append(svg);
  return wrap;
}
