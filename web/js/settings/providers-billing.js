// The billing of one provider: the balance it reports, what ghostdev counted, a chart of the last
// thirty days and the tables, which also go out as CSV. Who says each number is written beside it.
import { h, icon } from '../core/dom.js';
import { apiUrl, get, post } from '../core/api.js';
import { subscribe } from '../core/live.js';
import { ago, clock, compact } from '../core/format.js';
import { lang, t } from '../i18n/index.js';
import { createDialog, dialogHead, dialogShowing, openDialog } from '../ui/dialog.js';
import { fail } from '../ui/toast.js';
import { bars, money } from './providers-model.js';

const cash = (n, currency) => money(n, lang(), currency);
const count = (n) => new Intl.NumberFormat(lang()).format(n);
const dayName = (date, options = { month: 'short', day: 'numeric' }) => new Intl.DateTimeFormat(lang(), options).format(new Date(date + 'T12:00:00'));
const PERIODS = ['today', 'week', 'month'];
const GROUPS = ['models', 'workspaces', 'missions', 'sessions'];

function balanceView(p, b, refresh) {
  const failed = b.error ? t('pv_b_failed', { why: t('pv_e_' + b.error.code) }) : '';
  const lines = (b.list || []).map((x) => h('div', { class: 'pv-balance-line' + (b.low ? ' is-low' : '') },
    h('strong', { class: 'pv-hero', text: cash(x.total, x.currency || undefined) }),
    h('span', { class: 'field-hint', text: [x.currency, x.toppedUp !== null ? `${t('pv_toppedUp')} ${cash(x.toppedUp, x.currency)}` : '', x.granted !== null ? `${t('pv_granted')} ${cash(x.granted, x.currency)}` : ''].filter(Boolean).join(' · ') }),
    b.low ? h('span', { class: 'chip warn', text: t('pv_low_now') }) : null));
  const button = h('button', { type: 'button', class: 'btn', id: 'pv-refresh', 'aria-label': t('pv_refresh'), title: t('pv_refresh'), onclick: refresh }, icon('refresh'));
  const readable = b.supported && !['noKey', 'noAddress'].includes(b.state);
  return h('section', { class: 'pv-balance', 'data-state': b.state },
    h('div', { class: 'pv-head' }, h('h3', { text: t('pv_balance') }), h('span', { class: 'field-hint', text: b.list ? `${t('pv_reported', { name: p.name })} · ${t('pv_read', { ago: ago(b.readAt) })}` : '' }), readable ? button : null),
    failed ? h('p', { class: 'note', role: 'status', text: [failed, b.list ? t('pv_b_old', { ago: ago(b.readAt) }) : ''].filter(Boolean).join(' ') }) : null,
    ...lines,
    !b.list && !failed ? h('p', { class: 'field-hint', text: t('pv_b_' + (['unsupported', 'noKey', 'noAddress'].includes(b.state) ? b.state : 'unread')) }) : null,
    b.list ? h('p', { class: 'field-hint', id: 'pv-runway', text: b.runway ? t(b.runway.days > 365 ? 'pv_runwayYear' : b.runway.over === 1 ? 'pv_runwayOne' : 'pv_runway', { days: count(b.runway.days), over: b.runway.over, perDay: cash(b.runway.perDay) }) : t('pv_runwayNone') }) : null,
    p.links.topUp ? h('p', {}, h('a', { href: p.links.topUp, target: '_blank', rel: 'noopener noreferrer', text: t('pv_topUp') })) : null);
}

// One series, so no legend: the title says what it is. Every bar can be pointed at or reached
// with the keyboard; the tables below hold the same numbers.
function chart(days) {
  const { top, bars: list } = bars(days);
  const said = (d) => `${dayName(d.date)}: ${cash(d.usd)} · ${count(d.requests)} ${t('pv_requests').toLowerCase()}`;
  const tip = h('p', { class: 'pv-tip', 'aria-live': 'polite' });
  const total = days.reduce((n, d) => n + d.usd, 0);
  const rest = () => { tip.textContent = cash(total); };
  rest();
  const plot = h('div', { class: 'pv-bars', role: 'group', 'aria-label': t('pv_perDay') }, list.map((d) => {
    const bar = h('span', { class: 'pv-bar' });
    bar.style.height = d.height ? `max(2px, ${d.height}%)` : '0';
    const show = () => { tip.textContent = said(d); };
    return h('button', { type: 'button', class: 'pv-day', tabindex: d.requests ? '0' : '-1', 'aria-label': said(d), onpointerenter: show, onfocus: show, onclick: show }, bar);
  }));
  plot.addEventListener('pointerleave', rest);
  return h('section', { class: 'pv-chart' }, h('div', { class: 'pv-head' }, h('h3', { text: t('pv_perDay') }), tip),
    h('div', { class: 'pv-plot' }, h('span', { class: 'pv-axis', 'aria-hidden': 'true' }, h('span', { text: top ? cash(top) : '' }), h('span', { text: cash(0) })), plot),
    h('div', { class: 'pv-days', 'aria-hidden': 'true' }, h('span', { text: dayName(days[0].date) }), h('span', { text: dayName(days[days.length - 1].date) })));
}

function table(key, rows) {
  const head = ['pv_requests', 'pv_hit', 'pv_miss', 'pv_out', 'pv_cost'];
  const name = (r) => (key === 'sessions' && r.id === 'test' ? t('pv_testRow') : r.name);
  return h('div', { class: 'pv-table' }, h('table', { 'data-group': key },
    h('thead', {}, h('tr', {}, h('th', { scope: 'col', text: t('pv_by_' + key) }), head.map((k) => h('th', { scope: 'col', text: t(k) })))),
    h('tbody', {}, rows.map((r) => h('tr', {}, h('th', { scope: 'row' }, h('span', { text: name(r) }), key === 'sessions' && r.workspace ? h('small', { text: r.workspace }) : null),
      [count(r.requests), compact(r.hit), compact(r.miss), compact(r.out), r.unpriced && !r.usd ? '—' : cash(r.usd)].map((v, i) => h('td', { 'data-label': t(head[i]), text: v })))))));
}

export async function openBilling(id) {
  if (dialogShowing('pv-billing')) return;
  let data, p, period = 'today';
  const read = async () => {
    [data, p] = await Promise.all([get('providers/spend', { id }), get('providers').then((v) => v.providers.find((x) => x.id === id))]);
  };
  try { await read(); } catch (e) { fail(e); return; }
  const body = h('div', { class: 'form-body pv-billing' });
  const dialog = createDialog('modal form-dialog pv-wide', body);
  dialog.id = 'pv-billing';
  dialog.prepend(dialogHead(t('pv_billingOf', { name: data.name }), dialog, 'pv-billing-title'));
  dialog.setAttribute('aria-labelledby', 'pv-billing-title');

  async function refresh(e) {
    e.currentTarget.disabled = true;
    try { await post('providers/balance', { id }); await read(); } catch (err) { fail(err); }
    draw();
  }
  function draw() {
    const r = data[period];
    const b = data.budget;
    const cap = period === 'today' ? b.day.cap : period === 'month' ? b.month.cap : null;
    const tabs = h('div', { class: 'segmented-buttons', role: 'group', 'aria-label': t('pv_counted') }, PERIODS.map((k) => h('button', { type: 'button', class: 'btn', 'data-period': k, 'aria-pressed': String(k === period), text: t('pv_' + k), onclick: () => { period = k; draw(); body.querySelector(`[data-period="${k}"]`).focus(); } })));
    const tile = (label, value, more) => h('div', { class: 'pv-figure' }, h('dt', { text: label }), h('dd', {}, h('strong', { text: value }), more ? h('span', { text: more }) : null));
    const rate = b.peak ? h('span', { class: 'chip', text: b.peak.now ? t('pv_peakNow', { at: clock(b.peak.changesAt) }) : t('pv_offNow', { pct: Math.round(b.peak.factor * 100), at: clock(b.peak.changesAt) }) }) : null;
    const top = body.scrollTop;
    body.replaceChildren(
      p.local ? '' : balanceView(p, data.balance, refresh),
      h('section', {}, h('div', { class: 'pv-head' }, tabs, h('span', { class: 'field-hint', text: t('pv_counted') }), rate),
        h('dl', { class: 'pv-figures pv-total' }, tile(t('pv_cost'), r.total.unpriced && !r.total.usd ? '—' : cash(r.total.usd), cap === null ? '' : t('pv_ofCap', { cap: cash(cap) })), tile(t('pv_requests'), count(r.total.requests)),
          tile(t('pv_hit'), compact(r.total.hit)), tile(t('pv_miss'), compact(r.total.miss)), tile(t('pv_out'), compact(r.total.out))),
        r.total.unpriced ? h('p', { class: 'note', text: t('pv_unpriced', { n: count(r.total.unpriced) }) }) : null),
      chart(data.days),
      h('section', { class: 'pv-tables' }, r.total.requests ? GROUPS.filter((k) => r[k].length).map((k) => table(k, r[k])) : h('p', { class: 'field-hint', text: t('pv_nothing') }),
        h('div', {}, h('a', { class: 'btn', id: 'pv-export', href: apiUrl('providers/export', { id, period }), download: '' }, icon('download'), h('span', { text: t('pv_export') })))),
      h('p', { class: 'field-hint', id: 'pv-differs', text: t('pv_differs') }));
    body.scrollTop = top;
  }
  draw();
  let timer = null;
  const off = subscribe('providers', () => { clearTimeout(timer); timer = setTimeout(() => read().then(draw).catch(() => {}), 500); });
  dialog.addEventListener('close', () => { clearTimeout(timer); off(); });
  openDialog(dialog);
}
