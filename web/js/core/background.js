// Space photos behind the app (NASA releases; see assets/backgrounds/CREDITS.md), and how much
// of them shows through the interface. The choice is an attribute on the root element and CSS
// maps it to a file, so nothing is downloaded until it is picked. Translucency and dimming are
// two custom properties the stylesheets compute their surfaces from.
import { createEmitter } from './emitter.js';
import { onSetting, settings } from './settings.js';

const STSCI = 'NASA, ESA, CSA, STScI';

// `size`: pixels; `shade`: how much it is darkened by itself (css/background.css); `bright`:
// the luminance text has to survive on, at or above the picture's 95th percentile (more where
// stars or galaxies stand far out of a dark field).
export const BACKGROUNDS = [
  { id: 'none', name: 'bgNone' },
  { id: 'deep-field-webb', name: 'bgDeepField', credit: STSCI, size: [1881, 1920], shade: 0.34, bright: 120 },
  { id: 'carina-webb', name: 'bgCarina', credit: STSCI, size: [1920, 1111], shade: 0.56, bright: 160 },
  { id: 'southern-ring-webb', name: 'bgSouthernRing', credit: STSCI, size: [958, 890], shade: 0.4, bright: 180 },
  { id: 'extreme-deep-field-hubble', name: 'bgHubbleDeep', credit: 'NASA, ESA, G. Illingworth, D. Magee, P. Oesch, R. Bouwens and the HUDF09 Team', size: [1920, 1675], shade: 0.28, bright: 100 },
];

export const DEFAULT_TRANSLUCENCY = 15; // today's look: see-through bars, solid terminals
const reducedTransparency = matchMedia('(prefers-reduced-transparency: reduce)');
const highContrast = matchMedia('(prefers-contrast: more), (forced-colors: active)');

export const currentBackground = () => BACKGROUNDS.find((b) => b.id === settings.background) || BACKGROUNDS[1];

// 0..100. Without a choice of the user's own, people who ask for less transparency get none.
export const translucency = () => {
  if (Number.isFinite(settings.translucency)) return Math.min(100, Math.max(0, settings.translucency));
  return reducedTransparency.matches ? 0 : DEFAULT_TRANSLUCENCY;
};
export const reducedByDefault = () => !Number.isFinite(settings.translucency) && reducedTransparency.matches;
export const dimming = () => Math.min(100, Math.max(0, Number(settings.backgroundDim) || 0));
export const contrastForced = () => highContrast.matches;

// The surface alphas css/background.css computes from --see-through; the lowest one decides how
// bright the picture may get behind text.
const alphas = (see) => ({
  chrome: 1 - see * 0.65,
  card: Math.max(0.3, 1 - see * 0.8),
  content: Math.min(1, 1.123 - see * 0.82),
});

let state = { seeThrough: false, guarded: false };
export const glassState = () => state;
const changes = createEmitter();
export const onBackground = (fn) => changes.on('change', fn);

function apply() {
  const picture = currentBackground();
  const root = document.documentElement;
  root.dataset.bg = picture.id;
  const see = translucency() / 100;
  root.style.setProperty('--see-through', String(see));
  let guarded = false;
  if (picture.shade !== undefined) {
    const chosen = picture.shade + (0.9 - picture.shade) * (dimming() / 100);
    const thinnest = Math.min(...Object.values(alphas(see)));
    // Text on the thinnest surface keeps its contrast: (1 - alpha) * (1 - shade) * bright stays low.
    const needed = thinnest < 1 ? 1 - 40 / picture.bright / (1 - thinnest) : 0;
    guarded = needed > chosen + 0.005;
    root.style.setProperty('--bg-shade-alpha', String(Math.min(0.92, Math.max(chosen, needed)).toFixed(3)));
  } else root.style.removeProperty('--bg-shade-alpha');
  const seeThrough = picture.id !== 'none' && !highContrast.matches && alphas(see).content < 0.999;
  if (seeThrough) root.dataset.glass = 'on';
  else delete root.dataset.glass;
  state = { seeThrough, guarded };
  changes.emit('change', state);
}

export function initBackground() {
  apply();
  for (const key of ['background', 'translucency', 'backgroundDim']) onSetting(key, apply);
  reducedTransparency.addEventListener('change', apply);
  highContrast.addEventListener('change', apply);
}
