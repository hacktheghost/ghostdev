// One machine: the meters in the top bar (this VM, and the node beside it) and the details
// popover with both. Where the
// bar has no room for the meters it shows only the worst that is in trouble; the rest is in the panel.
import { $, h, setAttr, setText } from '../core/dom.js';
import * as store from '../core/store.js';
import { ago, bytes, duration } from '../core/format.js';
import { t } from '../i18n/index.js';
import { isOwner } from '../core/role.js';
import { level, machineOf, metrics, percent, troubleOf, worstOf, worstTrouble } from './machine-model.js';

function meter([key, pct]) {
  const fill = h('span');
  // Set through CSSOM: a style attribute would need 'unsafe-inline' in the CSP.
  fill.style.width = Math.min(100, pct || 0) + '%';
  return h('span', { class: ('meter ' + level(pct)).trim() },
    h('span', { class: 'meter-label', text: t(key) }),
    h('span', { class: 'meter-value', text: (pct ?? 0) + '%' }),
    h('span', { class: 'meter-bar' }, fill));
}

function meters(container, node, title, stale) {
  container.classList.toggle('stale', !!stale);
  container.replaceChildren(...(title ? [h('span', { class: 'meter-group', text: title })] : []), ...metrics(node).map(meter));
}

export function renderStats() {
  const s = store.data.stats;
  if (!s) return;
  if (!isOwner()) { setText($('node-label'), s.label || ''); return; } // the machine is not theirs to watch
  const m = machineOf(s);
  setText($('node-label'), m.vm.label || s.label || '');
  meters($('meters-node'), m.vm);
  const node = m.node;
  $('meters-host').hidden = !node;
  if (node) meters($('meters-host'), node, t('host'), node.stale);
  setAttr($('stats'), 'data-level', level(worstOf(m)) || 'ok');
  setAttr($('stats'), 'aria-label', t('nodeStatus') + ': ' + metrics(m.vm).map(([k, v]) => t(k) + ' ' + v + '%').join(', '));
  renderTrouble();
  if ($('status-pop').matches(':popover-open')) renderDetails();
}

// One chip for the worst thing in trouble; every metric in trouble, and the rest, is in the
// panel. While this machine's own meters are in the bar it speaks of the host alone.
export function renderTrouble() {
  if (!isOwner()) return;
  const el = $('machine-trouble');
  const m = machineOf(store.data.stats);
  const only = $('topbar').classList.contains('fit-host') && !$('topbar').classList.contains('fit-stats') ? 'node' : undefined;
  const worst = m && worstTrouble(m, only);
  el.hidden = !worst;
  if (!worst) { el.replaceChildren(); return; }
  const { key, pct, scope } = worst;
  el.replaceChildren(h('span', { class: 'machine-chip ' + level(pct) },
    h('span', { class: 'machine-chip-label', text: (scope === 'node' ? t('host') + ' ' : '') + t(key) }), h('span', { class: 'machine-chip-value', text: pct + '%' })));
  const said = t('nodeStatus') + ': ' + troubleOf(m).map(([k, v]) => t(k) + ' ' + v + '%').join(', ');
  setAttr(el, 'aria-label', said);
  setAttr(el, 'title', said);
}

export function renderDetails() {
  const s = store.data.stats;
  const body = $('status-body');
  if (!s) {
    body.replaceChildren(h('p', { class: 'muted', text: t(store.data.online ? 'loading' : 'offline') }));
    return;
  }
  if (!isOwner()) { body.replaceChildren(h('dl', {}, h('dt', { text: t('appVersion') }), h('dd', { text: s.version }))); return; }
  const m = machineOf(s);
  const amount = (o) => (o && o.total ? bytes(o.used) + ' / ' + bytes(o.total) + ' (' + percent(o) + '%)' : null);
  const rows = (n) => [
    [t('cpu'), (n.cpu ?? 0) + '%'],
    [t('mem'), amount(n.mem)],
    [t('disk'), amount(n.disk)],
    [t('load'), n.load && n.load.map((x) => x.toFixed(2)).join('  ')],
    [t('uptime'), n.uptime ? duration(n.uptime * 1000) : null],
    [t('temp'), n.temp != null ? n.temp + '°C' : null],
  ];
  const block = (title, rows, at, stale) => h('section', { class: stale ? 'machine-stale' : '' },
    title ? h('h3', { text: title }) : null,
    h('dl', {}, rows.filter((r) => r[1]).flatMap(([k, v]) => [h('dt', { text: k }), h('dd', { text: v })])),
    at ? h('p', { class: 'muted machine-updated', text: t('machineUpdated', { ago: ago(at) }) }) : null);
  const ips = s.ips || {};
  const blocks = [];
  if (m.constraint) {
    blocks.push(h('p', { class: 'machine-constraint ' + (level(m.constraint.pct) || 'ok') },
      t('machineConstraint', { where: m.constraint.scope === 'node' ? t('host') : t('thisNode'), what: t(m.constraint.metric), pct: m.constraint.pct })));
  }
  blocks.push(block(m.vm.label || t('thisNode'), [...rows(m.vm), [t('nodeIp'), ips.ct], [t('publicIp'), ips.public]], m.at));
  if (m.node) {
    const n = m.node;
    blocks.push(block(t('host') + (n.node ? ' · ' + n.node : '') + (n.stale ? ' · ' + t('machineUnreachable') : ''),
      [...rows(n), [t('hostIp'), n.ip || ips.host]], n.at, n.stale));
    if (n.guest) blocks.push(block(t('machineGuestTitle'), rows(n.guest)));
  } else if (s.host && s.host.error) {
    blocks.push(h('p', { class: 'muted', text: t('hostUnavailable') }));
  }
  blocks.push(block('', [[t('appVersion'), s.version], [t('claudeVersion'), s.claudeVersion], [t('antigravityVersion'), s.antigravityVersion], ['tmux', s.tmuxSocket]]));
  body.replaceChildren(...blocks);
}