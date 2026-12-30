'use strict';
// What a theme may change: the colour tokens of web/app.css and the palette of the terminals.
// Only #rrggbb, so that nothing but a colour ever reaches a style, and only combinations that
// can be read: a theme must not be able to hide what a confirmation says.
const DEFAULTS = {
  bg: '#0f1117', chrome: '#0b0c0f', surface: '#16181d', 'surface-2': '#1f2228', line: '#2a2d34', 'line-strong': '#41454e',
  text: '#e6e7ea', 'text-2': '#b4b7be', 'text-3': '#8d919a', accent: '#fcedb1', 'accent-hover': '#fff6d8', 'accent-ink': '#1d1b12',
  'accent-text': '#f6dc86', ok: '#6fd79d', warn: '#f5b544', danger: '#ff7a84', add: '#6fd79d', del: '#ff949d'
};
const TERMINAL = ['background', 'foreground', 'cursor', 'cursorAccent', 'selectionBackground', 'selectionForeground', 'black', 'red', 'green', 'yellow',
  'blue', 'magenta', 'cyan', 'white', 'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite'];
const COLOUR = /^#[0-9a-f]{6}$/i;
// The interface is dark: fixed shades, shadows and the photos behind it count on that.
const DARKEST_LIGHT = 0.1;
const SURFACES = ['bg', 'chrome', 'surface', 'surface-2'];
const READABLE = [['text', 7], ['text-2', 4.5], ['text-3', 3], ['accent-text', 4.5], ['warn', 4.5], ['danger', 4.5]];

function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a, b) {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

// The first thing wrong with the colours, or null.
function unreadable(colors, terminal) {
  const all = Object.assign({}, DEFAULTS, colors);
  const light = SURFACES.find((s) => luminance(all[s]) > DARKEST_LIGHT);
  if (light) return `"${light}" is too light: themes are dark`;
  for (const [ink, least] of READABLE) {
    for (const surface of SURFACES) if (contrast(all[ink], all[surface]) < least) return `"${ink}" cannot be read on "${surface}" (contrast under ${least})`;
  }
  if (contrast(all['accent-ink'], all.accent) < 4.5) return '"accent-ink" cannot be read on "accent" (contrast under 4.5)';
  if (terminal.background && luminance(terminal.background) > DARKEST_LIGHT) return 'the terminal "background" is too light: themes are dark';
  if (contrast(terminal.foreground || '#e6e9f0', terminal.background || '#0f1117') < 4.5) return 'the terminal "foreground" cannot be read on its "background"';
  return null;
}

module.exports = { DEFAULTS, TERMINAL, COLOUR, unreadable, contrast };
