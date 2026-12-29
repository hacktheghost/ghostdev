// The ghost of the brand (web/brand/ghost.svg) as a mascot: one inline SVG whose parts are
// moved by the rules of web/css/assistant.css, by pose (data-state). Nothing here animates:
// CSS does, with transforms and opacity only, and holds still under prefers-reduced-motion.
// The page's policy allows no inline styles, so every look is a class or an attribute.
import { STATES } from './model.js';

const NS = 'http://www.w3.org/2000/svg';
// The body of the mark, brought from its 512 box into the 120 box of this drawing (x' = 0.365x - 33.4,
// y' = 0.365y - 36.4). Written out, not a transform: the parts are moved by CSS around their own boxes.
const BODY = 'M29.02 49.37a31.02 31.02 0 0 1 62.05 0v36.5C91.06 92.08 86.69 95.73 80.84 95.73C75.59 95.73 75.59 88.06 70.37 88.06C65.15 88.06 65.15 95.73 60.04 95.73C54.93 95.73 54.93 88.06 49.71 88.06C44.49 88.06 44.49 95.73 39.24 95.73C33.4 95.73 29.02 92.08 29.02 85.88Z';
let made = 0;

function el(tag, attrs = {}, ...children) {
  const node = document.createElementNS(NS, tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  node.append(...children);
  return node;
}
const stop = (offset, color, opacity) => el('stop', Object.assign({ offset, 'stop-color': color }, opacity === undefined ? {} : { 'stop-opacity': opacity }));

/** -> { el, setState(state), setLevel(0..1) }. `el` is a span holding the drawing. */
export function createMascot({ label = '' } = {}) {
  const id = 'gm' + (++made);
  const svg = el('svg', { class: 'gm-svg', viewBox: '0 0 120 120', 'aria-hidden': 'true', focusable: 'false' },
    el('defs', {},
      el('linearGradient', { id: id + 'b', x1: '0', y1: '0', x2: '1', y2: '1' }, stop('0', '#FFF4CC'), stop('1', '#F6DC86')),
      el('linearGradient', { id: id + 'd', x1: '0', y1: '0', x2: '1', y2: '1' }, stop('0', '#A9ADB6'), stop('1', '#7C808A')),
      el('radialGradient', { id: id + 'g' }, stop('0', '#FCEDB1', '0.55'), stop('0.6', '#FCEDB1', '0.14'), stop('1', '#FCEDB1', '0')),
      el('radialGradient', { id: id + 'w' }, stop('0', '#F5B544', '0.6'), stop('0.6', '#F5B544', '0.16'), stop('1', '#F5B544', '0'))),
    el('circle', { class: 'gm-glow', cx: '60', cy: '58', r: '56', fill: `url(#${id}g)` }),
    el('circle', { class: 'gm-glow gm-glow-warn', cx: '60', cy: '58', r: '56', fill: `url(#${id}w)` }),
    el('g', { class: 'gm-ripples' },
      el('circle', { class: 'gm-level', cx: '60', cy: '58', r: '40' }),
      el('circle', { class: 'gm-ripple gm-r1', cx: '60', cy: '58', r: '40' }),
      el('circle', { class: 'gm-ripple gm-r2', cx: '60', cy: '58', r: '40' }),
      el('circle', { class: 'gm-ripple gm-r3', cx: '60', cy: '58', r: '40' })),
    el('ellipse', { class: 'gm-shadow', cx: '60', cy: '106', rx: '19', ry: '3.2' }),
    el('g', { class: 'gm-float' },
      el('g', { class: 'gm-lean' },
        el('g', { class: 'gm-bob' },
          el('path', { class: 'gm-body', d: BODY, fill: `url(#${id}b)` }),
          el('path', { class: 'gm-body gm-body-dim', d: BODY, fill: `url(#${id}d)` }),
          el('g', { class: 'gm-face' },
            el('g', { class: 'gm-eyes' },
              el('rect', { class: 'gm-eye gm-eye-l', x: '53.8', y: '42.1', width: '8', height: '13.9', rx: '4' }),
              el('rect', { class: 'gm-eye gm-eye-r', x: '72.8', y: '42.1', width: '8', height: '13.9', rx: '4' })),
            el('g', { class: 'gm-crosses' },
              el('path', { d: 'M54.3 45.5l7 7m0-7l-7 7' }),
              el('path', { d: 'M73.3 45.5l7 7m0-7l-7 7' })),
            el('ellipse', { class: 'gm-mouth', cx: '67.3', cy: '65.4', rx: '3.4', ry: '2.9' }))),
        el('g', { class: 'gm-dots' },
          el('circle', { class: 'gm-dot gm-d1', cx: '84', cy: '21', r: '2.6' }),
          el('circle', { class: 'gm-dot gm-d2', cx: '93', cy: '15', r: '3.4' }),
          el('circle', { class: 'gm-dot gm-d3', cx: '104', cy: '8.5', r: '4.3' })),
        el('g', { class: 'gm-mark' },
          el('circle', { cx: '93', cy: '21', r: '11' }),
          el('rect', { x: '91.2', y: '13.6', width: '3.6', height: '9.6', rx: '1.8' }),
          el('circle', { class: 'gm-mark-dot', cx: '93', cy: '27.4', r: '2' })),
        el('g', { class: 'gm-slash' },
          el('circle', { cx: '93', cy: '21', r: '10' }),
          el('path', { d: 'M86.5 27.5l13-13' })))));

  const wrap = document.createElement('span');
  wrap.className = 'gm';
  wrap.dataset.state = 'idle';
  if (label) { wrap.setAttribute('role', 'img'); wrap.setAttribute('aria-label', label); }
  wrap.append(svg);

  return {
    el: wrap,
    setState(state) {
      const next = STATES.includes(state) ? state : 'idle';
      if (wrap.dataset.state !== next) wrap.dataset.state = next;
    },
    // The ripple of "listening" follows the microphone: a custom property, read by the CSS.
    setLevel(level) {
      const value = Math.max(0, Math.min(1, Number(level) || 0)).toFixed(2);
      if (wrap.dataset.level !== value) { wrap.dataset.level = value; wrap.style.setProperty('--gm-level', value); }
    },
    setLabel(text) { if (text) { wrap.setAttribute('role', 'img'); wrap.setAttribute('aria-label', text); } },
  };
}
