// Machine stats: the meters in the top bar and the node details popover.
import { $, h, setAttr, setText } from '../core/dom.js';
import * as store from '../core/store.js';
import { bytes, duration } from '../core/format.js';
import { t } from '../i18n/index.js';

const percent = (o) => (o && o.total ? Math.round((o.used / o.total) * 100) : 0);
const level = (pct) => (pct >= 85 ? 'high' : pct >= 65 ? 'mid' : '');
const metrics = (node) => [['cpu', node.cpu], ['mem', percent(node.mem)], ['disk', percent(node.disk)]];

function meter([key, pct]) {
  const fill = h('span');
  // Set through CSSOM: a style attribute would need 'unsafe-inline' in the CSP.
  fill.style.width = Math.min(100, pct || 0) + '%';
  return h('span', { class: ('meter ' + level(pct)).trim() },
    h('span', { class: 'meter-label', text: t(key) }),
    h('span', { class: 'meter-value', text: (pct ?? 0) + '%' }),
    h('span', { class: 'meter-bar' }, fill));
}

function meters(container, node, title) {
  container.replaceChildren(...(title ? [h('span', { class: 'meter-group', text: title })] : []), ...metrics(node).map(meter));
}

export function renderStats() {
  const s = store.data.stats;
  if (!s) return;
  setText($('node-label'), s.label || '');
  meters($('meters-node'), s.ct);
  const host = s.host && !s.host.error ? s.host : null;
  $('meters-host').hidden = !host;
  if (host) meters($('meters-host'), host, t('host'));
  const worst = Math.max(...[s.ct, host].filter(Boolean).flatMap((n) => metrics(n).map(([, pct]) => pct || 0)));
  setAttr($('stats'), 'data-level', level(worst) || 'ok');
  setAttr($('stats'), 'aria-label', t('nodeStatus') + ': ' + metrics(s.ct).map(([k, v]) => t(k) + ' ' + v + '%').join(', '));
  if ($('status-pop').matches(':popover-open')) renderDetails();
}

export function renderDetails() {
  const s = store.data.stats;
  const body = $('status-body');
  if (!s) {
    body.replaceChildren(h('p', { class: 'muted', text: t(store.data.online ? 'loading' : 'offline') }));
    return;
  }
  const amount = (o) => bytes(o.used) + ' / ' + bytes(o.total) + ' (' + percent(o) + '%)';
  const block = (title, rows) => h('section', {},
    title ? h('h3', { text: title }) : null,
    h('dl', {}, rows.filter((r) => r[1]).flatMap(([k, v]) => [h('dt', { text: k }), h('dd', { text: v })])));
  const usage = (n) => [[t('cpu'), n.cpu + '%'], [t('mem'), amount(n.mem)], [t('disk'), amount(n.disk)]];
  const ips = s.ips || {};
  const blocks = [block(s.label || t('thisNode'), [
    ...usage(s.ct),
    [t('load'), s.ct.load && s.ct.load.map((n) => n.toFixed(2)).join('  ')],
    [t('uptime'), s.ct.uptime && duration(s.ct.uptime * 1000)],
    [t('nodeIp'), ips.ct],
    [t('publicIp'), ips.public],
  ])];
  if (s.host) {
    blocks.push(s.host.error
      ? h('p', { class: 'muted', text: t('hostUnavailable') })
      : block(t('host') + (s.host.node ? ' · ' + s.host.node : ''), [...usage(s.host), [t('hostIp'), ips.host]]));
  }
  blocks.push(block('', [[t('appVersion'), s.version], [t('claudeVersion'), s.claudeVersion], [t('antigravityVersion'), s.antigravityVersion], ['tmux', s.tmuxSocket]]));
  body.replaceChildren(...blocks);
}
