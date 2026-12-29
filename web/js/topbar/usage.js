// Usage limits for Claude and Antigravity: "5h 76% · wk 13%", with reset times in a tooltip and popover.
import { $, h, setAttr, setText } from '../core/dom.js';
import * as store from '../core/store.js';
import { clock, span } from '../core/format.js';
import { t } from '../i18n/index.js';

const level = (pct) => (pct >= 85 ? 'high' : pct >= 65 ? 'mid' : 'ok');
const WINDOWS = [['fiveHour', 'usage5h', 'usage5hLong'], ['sevenDay', 'usageWeek', 'usageWeekLong']];

const formatReset = (resetsAt) => (resetsAt > Date.now()
  ? t('resetsIn', { time: span(resetsAt - Date.now()), at: clock(resetsAt) })
  : resetsAt ? t('resetsDue') : '');

const knownWindows = (limits) => WINDOWS.filter(([key]) => limits?.[key]);

// What the bar shows of a meter: the five-hour window, or the only one known.
const barWindows = (limits) => {
  const known = knownWindows(limits);
  const five = known.filter(([key]) => key === 'fiveHour');
  return five.length ? five : known.slice(0, 1);
};
// The same as text ("5h 88%"), for the menu that stands in for the meters on a narrow screen.
export const usageHint = (limits) => barWindows(limits).map(([key, short]) => t(short) + ' ' + limits[key].pct + '%').join('');

export const hasClaudeUsage = (usage) => knownWindows(usage).length > 0;
export const hasAntigravityUsage = (usage) => knownWindows(usage?.antigravity?.gemini).length > 0;

function renderMeter(button, limits, { mark, titleKey, popId, renderDetails }) {
  if (!button) return;
  const known = knownWindows(limits);
  button.hidden = !known.length;
  if (!known.length) return;
  // The bar shows the five-hour window alone; the weekly one waits in the popover and the tooltip.
  const parts = barWindows(limits).map(([key, short]) => h('span', { class: 'usage-part ' + level(limits[key].pct) },
    h('span', { class: 'usage-label', text: t(short) }), ' ', h('span', { class: 'usage-value', text: limits[key].pct + '%' })));
  // The service's mark instead of its name: the name is in the tooltip and the accessible label.
  const nodes = [h('img', { class: 'usage-mark', src: 'brand/services/' + mark + '.svg', alt: '', width: 14, height: 14 })];
  parts.forEach((p, i) => nodes.push(...(i ? [h('span', { class: 'usage-sep', text: '·' }), p] : [p])));
  button.replaceChildren(...nodes);
  const label = known.map(([key, , long]) => t(long) + ' ' + limits[key].pct + '%').join(', ');
  const tooltip = known.map(([key, , long]) => {
    const reset = formatReset(limits[key].resetsAt);
    return t(long) + ' ' + limits[key].pct + '%' + (reset ? ' (' + reset + ')' : '');
  }).join(', ');
  setAttr(button, 'aria-label', t(titleKey) + ': ' + label);
  setAttr(button, 'title', t(titleKey) + ': ' + tooltip);
  if ($(popId)?.matches(':popover-open')) renderDetails();
}

function renderDetails(body, limits, emptyKey) {
  if (!body) return;
  const known = knownWindows(limits);
  if (!known.length) {
    body.replaceChildren(h('p', { class: 'muted', text: t(emptyKey) }));
    return;
  }
  body.replaceChildren(...known.map(([key, , long]) => {
    const { pct, resetsAt } = limits[key];
    const fill = h('span');
    fill.style.width = Math.min(100, pct) + '%';
    const reset = formatReset(resetsAt);
    const row = h('section', { class: 'limit ' + level(pct) },
      h('div', { class: 'limit-head' }, h('h3', { text: t(long) }), h('span', { class: 'limit-value' })),
      h('span', { class: 'meter-bar' }, fill),
      reset ? h('p', { class: 'muted', text: reset }) : null);
    setText(row.querySelector('.limit-value'), pct + '%');
    return row;
  }));
}

export function renderUsage() {
  const usage = store.data.usage;
  const antigravity = usage?.antigravity?.gemini || null;
  renderMeter($('usage'), usage, {
    mark: 'claude',
    titleKey: 'usageTitle',
    popId: 'usage-pop',
    renderDetails: renderUsageDetails,
  });
  renderMeter($('usage-antigravity'), antigravity, {
    mark: 'antigravity',
    titleKey: 'usageAntigravityTitle',
    popId: 'usage-antigravity-pop',
    renderDetails: renderAntigravityUsageDetails,
  });
}

export function renderUsageDetails() {
  renderDetails($('usage-body'), store.data.usage, 'noUsage');
}

export function renderAntigravityUsageDetails() {
  renderDetails($('usage-antigravity-body'), store.data.usage?.antigravity?.gemini || null, 'noAntigravityUsage');
}
