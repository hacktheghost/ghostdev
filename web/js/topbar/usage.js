// Claude usage limits: "5h 76% · wk 13%", with reset times in a popover.
import { $, h, setAttr, setText } from '../core/dom.js';
import * as store from '../core/store.js';
import { clock, span } from '../core/format.js';
import { t } from '../i18n/index.js';

const level = (pct) => (pct >= 85 ? 'high' : pct >= 65 ? 'mid' : 'ok');
const WINDOWS = [['fiveHour', 'usage5h', 'usage5hLong'], ['sevenDay', 'usageWeek', 'usageWeekLong']];

export function renderUsage() {
  const usage = store.data.usage;
  const button = $('usage');
  const known = WINDOWS.filter(([key]) => usage?.[key]);
  button.hidden = !known.length;
  if (!known.length) return;
  const parts = known.map(([key, short]) => h('span', { class: 'usage-part ' + level(usage[key].pct) },
    h('span', { class: 'usage-label', text: t(short) }), ' ', h('span', { class: 'usage-value', text: usage[key].pct + '%' })));
  const nodes = [];
  parts.forEach((p, i) => nodes.push(...(i ? [h('span', { class: 'usage-sep', text: '·' }), p] : [p])));
  button.replaceChildren(...nodes);
  const label = known.map(([key, , long]) => t(long) + ' ' + usage[key].pct + '%').join(', ');
  setAttr(button, 'aria-label', t('usageTitle') + ': ' + label);
  setAttr(button, 'title', label);
  if ($('usage-pop').matches(':popover-open')) renderUsageDetails();
}

export function renderUsageDetails() {
  const usage = store.data.usage;
  const body = $('usage-body');
  if (!usage) {
    body.replaceChildren(h('p', { class: 'muted', text: t('noUsage') }));
    return;
  }
  body.replaceChildren(...WINDOWS.filter(([key]) => usage[key]).map(([key, , long]) => {
    const { pct, resetsAt } = usage[key];
    const fill = h('span');
    fill.style.width = Math.min(100, pct) + '%';
    const reset = resetsAt > Date.now() ? t('resetsIn', { time: span(resetsAt - Date.now()), at: clock(resetsAt) }) : resetsAt ? t('resetsDue') : '';
    const row = h('section', { class: 'limit ' + level(pct) },
      h('div', { class: 'limit-head' }, h('h3', { text: t(long) }), h('span', { class: 'limit-value' })),
      h('span', { class: 'meter-bar' }, fill),
      reset ? h('p', { class: 'muted', text: reset }) : null);
    setText(row.querySelector('.limit-value'), pct + '%');
    return row;
  }));
}
