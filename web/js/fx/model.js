// Pure model for the global visual effects level ("full" | "subtle" | "off").
// Runs in both browser and Node unit tests with no DOM dependency.

export const FX_LEVELS = ['full', 'subtle', 'off'];

/**
 * Resolve the effective visual effects level from user preference and environment signals.
 *
 * - An explicit stored value ('full' | 'subtle' | 'off') wins unless reducedMotion is on
 *   and the user didn't force it? Actually, when prefers-reduced-motion is active CSS
 *   already suppresses animations, and we keep 'off' when preferred === 'off'.
 *   If preferred is unset (null / undefined / 'auto'), we default to:
 *   - 'subtle' when reducedMotion, saveData, or coarse/narrow (phone) is true
 *   - 'full' on desktop otherwise.
 */
export function resolveFxLevel(preferred, {
  reducedMotion = false,
  saveData = false,
  isPhone = false,
} = {}) {
  if (FX_LEVELS.includes(preferred)) {
    // Respect OS reduced-motion when the user picks 'full' only by letting CSS freeze motion;
    // still expose the chosen setting so UI controls reflect it honestly.
    return preferred;
  }
  if (reducedMotion || saveData || isPhone) return 'subtle';
  return 'full';
}

/**
 * Whether ambient canvas effects (starfield, shooting stars) should animate frames.
 */
export function shouldAnimateAmbient(level, { hidden = false, reducedMotion = false, typing = false } = {}) {
  if (hidden || reducedMotion || typing) return false;
  return level === 'full';
}

/**
 * Whether short celebratory/attention moments should play.
 */
export function shouldPlayMoments(level, { hidden = false, reducedMotion = false } = {}) {
  if (hidden || reducedMotion) return false;
  return level === 'full' || level === 'subtle';
}

/**
 * Map a background id (from core/background.js) to an ambient accent palette variant.
 */
export function ambientVariantForBg(bgId) {
  switch (bgId) {
    case 'carina-webb': return 'carina';
    case 'southern-ring-webb': return 'southern';
    case 'extreme-deep-field-hubble': return 'hubble';
    case 'deep-field-webb': return 'deep';
    default: return 'butter';
  }
}

export const AMBIENT_PALETTES = {
  butter: {
    star: '#fcedb1',
    starAlt: '#d8dcf0',
    nebulaA: 'rgba(252, 237, 177, 0.065)',
    nebulaB: 'rgba(116, 134, 194, 0.055)',
    shoot: '#fff4cc',
  },
  deep: {
    star: '#fff2c2',
    starAlt: '#c9d7ff',
    nebulaA: 'rgba(252, 237, 177, 0.05)',
    nebulaB: 'rgba(92, 118, 196, 0.065)',
    shoot: '#ffeab0',
  },
  carina: {
    star: '#ffe2ba',
    starAlt: '#ffd0b8',
    nebulaA: 'rgba(245, 181, 68, 0.07)',
    nebulaB: 'rgba(196, 108, 92, 0.055)',
    shoot: '#ffd8a8',
  },
  southern: {
    star: '#d4f5ee',
    starAlt: '#fcedb1',
    nebulaA: 'rgba(111, 215, 157, 0.06)',
    nebulaB: 'rgba(84, 152, 194, 0.06)',
    shoot: '#d9ffea',
  },
  hubble: {
    star: '#dce4ff',
    starAlt: '#f6dc86',
    nebulaA: 'rgba(138, 158, 224, 0.065)',
    nebulaB: 'rgba(182, 138, 212, 0.045)',
    shoot: '#e6ecff',
  },
};
