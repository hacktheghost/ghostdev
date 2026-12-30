// The colours a plugin of kind "theme" brings (docs/plugins.md), chosen per device. They are kept
// with the settings, so the app starts in them without waiting for the server. Colours are
// checked again here: nothing but #rrggbb may reach a style.
import { createEmitter } from './emitter.js';
import { onSetting, saveSetting, settings } from './settings.js';

export const TOKENS = ['bg', 'chrome', 'surface', 'surface-2', 'line', 'line-strong', 'text', 'text-2', 'text-3', 'accent', 'accent-hover', 'accent-ink', 'accent-text', 'ok', 'warn', 'danger', 'add', 'del'];
const COLOUR = /^#[0-9a-f]{6}$/i;
// The surfaces css/background.css makes see-through, which needs their three numbers.
const TRIPLETS = { '--chrome-rgb': 'chrome', '--card-rgb': 'bg', '--content-rgb': 'bg', '--focus-rgb': 'surface-2' };

export const triplet = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(' ');
const clean = (map, known) => Object.fromEntries(Object.entries(map && typeof map === 'object' ? map : {}).filter(([key, value]) => (!known || known.includes(key)) && COLOUR.test(value)));

/** What `theme` sets on the root element: { property: value or null (the app's own) }. */
export function propertiesOf(theme) {
  const colors = clean(theme?.colors, TOKENS);
  const out = {};
  for (const token of TOKENS) out['--' + token] = colors[token] || null;
  for (const [name, token] of Object.entries(TRIPLETS)) out[name] = colors[token] ? triplet(colors[token]) : null;
  return out;
}

const changes = createEmitter();
export const onTheme = (fn) => changes.on('change', fn);
export const currentTheme = () => (settings.theme && typeof settings.theme === 'object' ? settings.theme : null);

let terminal = null;
/** The terminal colours of the theme (xterm's ITheme keys), or null. */
export const terminalColours = () => terminal;

/** The colours in use, for a panel that wants to look like the app: { token: '#rrggbb' }. */
export function coloursInUse() {
  const style = getComputedStyle(document.documentElement);
  return Object.fromEntries(TOKENS.map((token) => [token, style.getPropertyValue('--' + token).trim()]));
}

function apply() {
  const theme = currentTheme();
  for (const [name, value] of Object.entries(propertiesOf(theme))) {
    if (value) document.documentElement.style.setProperty(name, value);
    else document.documentElement.style.removeProperty(name);
  }
  const own = clean(theme?.terminal);
  terminal = Object.keys(own).length ? own : null;
  changes.emit('change', theme);
}

/** theme: { plugin, digest, name, colors, terminal }, or null for the app's own colours. */
export const chooseTheme = (theme) => saveSetting('theme', theme);

export function initTheme() {
  apply();
  onSetting('theme', apply);
}
