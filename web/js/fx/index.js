// Global FX controller: resolves and applies html[data-fx="full|subtle|off"],
// wires the ambient starfield (pausing while the user types in a terminal), and
// triggers subtle celebration/attention moments on store events.
import { onSetting, settings } from '../core/settings.js';
import { onBackground } from '../core/background.js';
import * as store from '../core/store.js';
import { t } from '../i18n/index.js';
import { ambientVariantForBg, FX_LEVELS, resolveFxLevel } from './model.js';
import { createStarfield } from './starfield.js';
import { playCelebration, pulseAttention } from './moments.js';

const reducedQuery = matchMedia('(prefers-reduced-motion: reduce)');
const phoneQuery = matchMedia('(pointer: coarse), (max-width: 799px)');

let starfield = null;
let typingTimer = 0;

export function effectiveFxLevel() {
  const saveData = !!navigator.connection?.saveData;
  return resolveFxLevel(settings.fxLevel, {
    reducedMotion: reducedQuery.matches,
    saveData,
    isPhone: phoneQuery.matches,
  });
}

export function applyFxLevel() {
  const level = effectiveFxLevel();
  document.documentElement.dataset.fx = FX_LEVELS.includes(level) ? level : 'subtle';
  if (starfield) {
    starfield.setLevel(level);
    starfield.setVariant(ambientVariantForBg(settings.background));
    starfield.setReducedMotion(reducedQuery.matches);
  }
  return level;
}

function pauseWhileTyping() {
  if (!starfield) return;
  starfield.setTyping(true);
  clearTimeout(typingTimer);
  typingTimer = setTimeout(() => {
    if (starfield) starfield.setTyping(false);
  }, 1500);
}

export function initFx() {
  applyFxLevel();
  onSetting('fxLevel', applyFxLevel);
  onBackground(() => {
    if (starfield) starfield.setVariant(ambientVariantForBg(settings.background));
  });
  reducedQuery.addEventListener('change', applyFxLevel);
  phoneQuery.addEventListener('change', applyFxLevel);

  // Lightweight ambient starfield sitting behind the center / app shell.
  if (!starfield) {
    starfield = createStarfield(document.body, {
      level: effectiveFxLevel(),
      variant: ambientVariantForBg(settings.background),
      starCount: 64,
    });
  }

  // Pause continuous ambient animation while the user types (terminal or inputs).
  document.addEventListener('keydown', pauseWhileTyping, { passive: true, capture: true });

  // Calm moments on live store notices: approval pulse & task finished glow.
  store.on('notice', (notice) => {
    if (!notice) return;
    if (notice.level === 'perms' || notice.level === 'warn') {
      pulseAttention(document.getElementById('inbox-button'));
      pulseAttention(document.getElementById('nav-badge'));
    } else if (notice.level === 'info' && /finish|done|complete/i.test(notice.code || '')) {
      playCelebration(t('fxCelebrationDone'));
    }
  });
}

export { createMiniGhost } from './mini-ghost.js';
export { createArt } from './art.js';
export { playCelebration, pulseAttention, createSuccessCheck } from './moments.js';
