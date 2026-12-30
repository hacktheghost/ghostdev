// Small sprite-free "mini ghost" used as a loading indicator and as compact agent state marks.
// Pure inline SVG moved only by CSS transforms/opacity in web/css/fx.css.

const NS = 'http://www.w3.org/2000/svg';
const MINI_STATES = new Set(['idle', 'loading', 'busy', 'done', 'perms', 'error', 'offline', 'sleeping']);
const MINI_BODY = 'M5 10.5a7 7 0 0 1 14 0V19c0 1.4-1 2.2-2.3 2.2-1.2 0-1.2-1.7-2.4-1.7s-1.2 1.7-2.3 1.7c-1.1 0-1.1-1.7-2.3-1.7S8.5 21.2 7.3 21.2C6 21.2 5 20.4 5 19Z';

function svgEl(tag, attrs = {}) {
  const node = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
}

/**
 * Create a tiny inline SVG ghost mark.
 * @param {object} [opts]
 * @param {string} [opts.state='idle']  idle | loading | busy | done | perms | error | offline | sleeping
 * @param {number} [opts.size=16]       pixel size class helper (14, 16, 20, 24, 32)
 * @param {string} [opts.label='']      optional accessible label; decorative (aria-hidden) when empty
 */
export function createMiniGhost({ state = 'idle', size = 16, label = '' } = {}) {
  const s = MINI_STATES.has(state) ? state : 'idle';
  const svg = svgEl('svg', {
    class: 'mini-ghost-svg',
    viewBox: '0 0 24 24',
    width: String(size),
    height: String(size),
    'aria-hidden': 'true',
    focusable: 'false',
  });
  const body = svgEl('path', { class: 'mg-body', d: MINI_BODY });
  const eyeL = svgEl('rect', { class: 'mg-eye mg-eye-l', x: '8.4', y: '8.6', width: '2.2', height: '3.6', rx: '1.1' });
  const eyeR = svgEl('rect', { class: 'mg-eye mg-eye-r', x: '13.4', y: '8.6', width: '2.2', height: '3.6', rx: '1.1' });
  const badge = svgEl('circle', { class: 'mg-badge', cx: '19', cy: '5.5', r: '3' });
  svg.append(body, eyeL, eyeR, badge);

  const wrap = document.createElement('span');
  wrap.className = 'mini-ghost';
  wrap.dataset.state = s;
  if (label) {
    wrap.setAttribute('role', 'img');
    wrap.setAttribute('aria-label', label);
  } else {
    wrap.setAttribute('aria-hidden', 'true');
  }
  wrap.append(svg);

  wrap.setState = (next) => {
    wrap.dataset.state = MINI_STATES.has(next) ? next : 'idle';
  };
  return wrap;
}
