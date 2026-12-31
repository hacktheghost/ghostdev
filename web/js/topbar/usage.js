// Usage limits per service: a meter in the bar with the limit that will stop you first, and a
// panel with all of them. What a limit is and which one counts is decided in limits-model.js.
import { $, h, icon, setAttr } from '../core/dom.js';
import * as store from '../core/store.js';
import { ago, clock, compact, span } from '../core/format.js';
import { lang, t } from '../i18n/index.js';
import { serviceMark } from '../ui/service-mark.js';
import { money } from '../settings/providers-model.js';
import { current, isStale, level, mostConstraining, runsOutAt } from './limits-model.js';

const WEEK = 7 * 24 * 60;
export const METERS = [['claude', 'usage'], ['codex', 'usage-codex'], ['antigravity', 'usage-antigravity'], ['qwen', 'usage-qwen'], ['provider', 'usage-provider']];

// Every model provider shares one meter: the one that will stop you first stands in the bar.
const servicesOf = (id) => (store.data.usage?.services || []).filter((s) => (id === 'provider' ? s.kind === 'provider' : s.id === id && s.kind !== 'provider'));
const NAMES = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity', qwen: 'Qwen Code' };
// The bar speaks of the account in use; the panel of every account something is known of.
const inUse = (id) => {
  if (id === 'provider') {
    const top = mostConstraining(servicesOf(id).flatMap((service) => service.limits.map((l) => ({ ...l, service }))));
    return top ? top.service : null;
  }
  const s = servicesOf(id).find((x) => x.active);
  const limits = s ? current(s.limits) : [];
  return limits.length ? { ...s, limits } : null;
};
export const hasUsage = (id) => !!inUse(id);

// ---- words --------------------------------------------------------------------

const day = (ms) => new Intl.DateTimeFormat(lang(), { month: 'short', day: 'numeric' }).format(ms);
export const moment = (ms, dayOnly) => (dayOnly ? day(ms) : ms - Date.now() > 6 * 86400000 ? `${day(ms)}, ${new Intl.DateTimeFormat(lang(), { hour: '2-digit', minute: '2-digit' }).format(ms)}` : clock(ms));

export function resetText(l) {
  if (!l.resetsAt) return '';
  if (l.resetEstimated && l.resetsAt > Date.now()) return t('resetsAbout', { time: span(l.resetsAt - Date.now()), at: moment(l.resetsAt) });
  if (l.resetsDay) return t('resetsOn', { at: day(l.resetsAt) });
  return l.resetsAt > Date.now() ? t('resetsIn', { time: span(l.resetsAt - Date.now()), at: moment(l.resetsAt) }) : t('resetsDue');
}

export function limitName(l) {
  if (l.scope === 'model') return t('limitModel', { model: l.model || l.label });
  if (l.id === 'spend_limit') return t('limitSpend');
  if (l.id === 'provider:day') return t('pv_spentToday');
  if (l.id === 'provider:month') return t('pv_spentMonth');
  if (l.id === 'qwen:today') return t('limitRequestsToday');
  if (l.id === 'qwen:tokens') return t('limitTokensToday');
  if (l.id === 'qwen:hit:quota') return t('limitQuota');
  if (l.id === 'qwen:cooldown') return t('limitCooldown');
  if (l.windowMins === 300) return t('usage5hLong');
  if (l.windowMins === WEEK) return t('usageWeekLong');
  return l.windowMins ? t('limitWindow', { time: span(l.windowMins * 60000) }) : l.label;
}
const shortName = (l) => (l.scope === 'model' ? l.model || l.label : l.id === 'spend_limit' ? '$' : l.id === 'provider:day' ? t('pv_today') : l.id === 'provider:month' ? t('pv_month') : l.id === 'qwen:today' ? t('usageToday') : l.id === 'qwen:tokens' ? t('usageTokens') : l.id === 'qwen:hit:quota' ? t('limitQuota') : l.id === 'qwen:cooldown' ? t('limitCooldown') : l.windowMins === 300 ? t('usage5h') : l.windowMins === WEEK ? t('usageWeek') : l.windowMins ? span(l.windowMins * 60000) : l.label);
// A count taken here reads as a number; tokens are compacted, requests are not.
const usd = (n, currency) => money(n, lang(), currency);
const countText = (l) => (l.unit === 'usd' ? (l.quota === null ? usd(l.count) : `${usd(l.count)} / ${usd(l.quota)}`) : l.unit === 'tokens' ? compact(l.count) : new Intl.NumberFormat(lang()).format(l.count));
const valueText = (l) => (l.unit === 'usd' ? countText(l) : l.state === 'reached' ? t('limitReached') : l.pct !== null ? l.pct + '%' : countText(l));
const bucketName = (l) => (l.bucket === 'Gemini models' ? t('bucketGemini') : l.bucket === 'Claude and GPT models' ? t('bucketOther') : l.bucket);
const fullName = (l) => [bucketName(l), limitName(l)].filter(Boolean).join(', ');

// Of every service in use, the limit that will stop you first: what one button says for all.
function topOfAll() {
  const all = METERS.map(([id]) => inUse(id)).filter(Boolean);
  const top = mostConstraining(all.flatMap((service) => service.limits.map((l) => ({ ...l, service }))));
  return top && { service: top.service, top, all };
}
// "Claude Fable reached", for the menu of a narrow screen.
export function usageHint() {
  const found = topOfAll();
  return found ? `${found.service.name} ${shortName(found.top)} ${valueText(found.top)}` : '';
}

// ---- the bar ------------------------------------------------------------------

const say = (l) => [`${fullName(l)}: ${valueText(l)}`, resetText(l), isStale(l) ? t('limitUpdated', { ago: ago(l.checkedAt) }) : ''].filter(Boolean).join(', ');

// Today's spending, unless the month is what stops it.
const moneyTop = (limits) => limits.find((l) => l.id === 'provider:month' && l.state !== 'ok') || limits[0];
const balanceText = ({ balance: b }) => (b ? [t('pv_meterLeft', { left: usd(b.total, b.currency || undefined) }), b.days !== null ? (b.days > 365 ? t('pv_meterYear') : t('pv_meterDays', { days: b.days })) : '', b.stale ? t('limitStale', { ago: ago(b.readAt) }) : ''].filter(Boolean).join(', ') : '');

function fillMeter(button, service, top) {
  const reached = top.state === 'reached';
  button.classList.toggle('is-reached', reached);
  // Money: what is left, and today's spending against its cap.
  const b = service.balance;
  const left = b ? h('span', { class: 'usage-part usage-left ' + (b.low ? 'high' : 'ok') }, h('span', { class: 'usage-value', text: usd(b.total, b.currency || undefined) })) : null;
  button.replaceChildren(serviceMark(service.mark || service.id, service.name, 'bar'), ...(left ? [left] : []), h('span', { class: 'usage-part ' + level(top) },
    h('span', { class: 'usage-label', text: shortName(top) }), ' ',
    reached && top.unit !== 'usd' ? icon('blocked', 'usage-blocked') : h('span', { class: 'usage-value', text: valueText(top) })));
}

// One button for every service, where the bar has no room for a meter each (topbar/index.js).
function renderAll(button) {
  const found = topOfAll();
  button.hidden = !found;
  if (!found) return;
  const { service, top, all } = found;
  fillMeter(button, service, top);
  if (all.length > 1) button.append(h('span', { class: 'usage-more', 'aria-hidden': 'true', text: '+' + (all.length - 1) }));
  setAttr(button, 'aria-label', `${t('limitsTitle')}. ${service.name}, ${say(top)}`);
  setAttr(button, 'title', [t('limitsTitle'), ...all.map((s) => `${s.name}: ${say(mostConstraining(s.limits))}`)].join('\n'));
}

function renderMeter(id, button) {
  const service = inUse(id);
  button.hidden = !service;
  if (!service) return;
  const top = id === 'provider' ? moneyTop(service.limits) : mostConstraining(service.limits);
  fillMeter(button, service, top);
  const title = [t('usageTitleOf', { service: service.name }), balanceText(service)].filter(Boolean).join('. ');
  setAttr(button, 'aria-label', `${title}. ${say(top)}`);
  setAttr(button, 'title', `${title}\n${service.limits.map(say).join('\n')}`);
}

// ---- the panel ----------------------------------------------------------------

function limitRow(l, service) {
  const reached = l.state === 'reached';
  const runsOut = runsOutAt(l, l.checkedAt || service.checkedAt);
  let bar = null;
  if (l.pct !== null) {
    const fill = h('span');
    fill.style.width = (reached ? 100 : l.pct) + '%';
    bar = h('span', { class: 'meter-bar', role: 'progressbar', 'aria-label': fullName(l), 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(l.pct) }, fill);
  }
  const reset = resetText(l);
  return h('section', { class: 'limit ' + level(l) + (reached ? ' reached' : ''), 'data-limit': l.id },
    h('div', { class: 'limit-head' }, h('h3', { text: limitName(l) }),
      h('span', { class: 'limit-value' }, reached ? icon('blocked') : null, reached && l.pct !== null && l.pct < 100 ? `${t('limitReached')} (${l.pct}%)` : valueText(l))),
    bar,
    reset ? h('p', { class: 'muted', text: reset }) : null,
    l.checkedAt ? h('p', { class: 'muted limit-age', text: t(isStale(l) ? 'limitStale' : 'limitUpdated', { ago: ago(l.checkedAt) }) }) : null,
    runsOut ? h('p', { class: 'limit-pace', text: t('limitPace', { at: moment(runsOut) }) }) : null,
    reached && ['claude-error', 'qwen-error', 'qwen-usage-screen'].includes(l.source) ? h('p', { class: 'muted', text: [l.seenAt ? t('limitSeen', { ago: ago(l.seenAt) }) : '', l.source === 'claude-error' && l.scope === 'model' ? t('limitNoPct') : ''].filter(Boolean).join(' ') }) : null);
}

const SOURCE = { claude: 'sourceClaude', antigravity: 'sourceAntigravity', codex: 'sourceCodex', qwen: 'sourceQwen' };

function serviceView(service, several) {
  const limits = current(service.limits).sort((a, b) => (b.state === 'reached') - (a.state === 'reached'));
  if (!limits.length) return [];
  const buckets = [...new Set(limits.map((l) => l.bucket))];
  const age = service.checkedAt ? t('limitUpdated', { ago: ago(service.checkedAt) }) : '';
  // A count taken here is not what the service reported: say so under the rows.
  const counted = limits.some((l) => l.source === 'qwen-counted') ? [h('p', { class: 'limit-source', text: t('sourceQwenCounted') })] : [];
  return [
    several ? h('p', { class: 'limit-account' }, h('strong', { text: service.account?.name || t('acc_default') }), service.active ? h('span', { class: 'chip', text: t('acc_inUse') }) : null) : null,
    ...buckets.flatMap((b) => [buckets.length > 1 || b ? h('p', { class: 'limit-bucket', text: b ? bucketName({ bucket: b }) : t('bucketGeneral') }) : null, ...limits.filter((l) => l.bucket === b).map((l) => limitRow(l, service))]),
    ...counted,
    service.id === 'qwen' ? qwenAccount(service) : null,
    h('p', { class: 'limit-source', text: [t(SOURCE[service.id] || 'sourceOther'), age].filter(Boolean).join(' · ') }),
  ];
}

// What Qwen Code does not tell: the resets that can be spent, and a plan it could not read.
const QWEN_ACCOUNT = 'https://chat.qwen.ai/';
function qwenAccount(service) {
  const plan = service.limits.some((l) => l.source === 'qwen-usage-screen');
  return h('p', { class: 'limit-source' }, t(plan ? 'qwenResets' : 'qwenNoPlan'), ' ',
    h('a', { href: QWEN_ACCOUNT, target: '_blank', rel: 'noopener noreferrer', text: t('qwenAccount') }));
}

function providerView(service) {
  return h('section', { class: 'limits-service', 'data-service': service.id },
    h('h3', { class: 'limits-name' }, serviceMark(service.mark || service.id, service.name, 'bar'), h('span', { text: service.name })),
    service.balance ? h('p', { class: 'limit-head pv-meter-balance' }, h('span', { text: t('pv_balance') }), h('span', { class: 'limit-value' + (service.balance.low ? ' is-low' : ''), text: balanceText(service) })) : null,
    ...service.limits.map((l) => limitRow(l, service)),
    h('button', { type: 'button', class: 'btn pv-open', onclick: () => openBilling(service.id), text: t('pv_open') }));
}
// The billing opens from here without this file loading the settings.
let openBilling = () => {};
export const setOpenBilling = (fn) => { openBilling = fn; };

function detailsOf(id) {
  if (id === 'provider') {
    const list = servicesOf(id);
    return list.length ? [...list.map(providerView), h('p', { class: 'limit-source', text: t('pv_source') })] : null;
  }
  const list = servicesOf(id).sort((a, b) => b.active - a.active);
  const views = list.flatMap((s) => serviceView(s, list.length > 1)).filter(Boolean);
  if (!views.length) return null;
  const hint = id === 'claude' && !list.some((s) => current(s.limits).some((l) => l.scope === 'model'));
  return [...views, ...(hint ? [h('p', { class: 'limit-source', text: t('limitModelHint') })] : [])];
}
export function renderUsageDetails(id) {
  const body = $(`${METERS.find(([service]) => service === id)[1]}-body`);
  body?.replaceChildren(...(detailsOf(id) || [h('p', { class: 'muted', text: t(id === 'claude' ? 'noUsage' : 'noUsageOf') })]));
}

/** Every service with something to tell, one after the other: the bar's one button, and the settings. */
export function renderLimits(body) {
  const parts = METERS.map(([id]) => [id, detailsOf(id)]).filter(([, views]) => views);
  if (!parts.length) { body.replaceChildren(h('p', { class: 'muted', text: t('limitsNone') })); return; }
  body.replaceChildren(...parts.map(([id, views]) => (id === 'provider' ? h('div', { class: 'limits-service' }, ...views) : h('section', { class: 'limits-service', 'data-service': id },
    h('h3', { class: 'limits-name' }, serviceMark(id, NAMES[id], 'bar'), h('span', { text: NAMES[id] })), ...views))));
}

export function renderUsage() {
  for (const [id, buttonId] of METERS) {
    const button = $(buttonId);
    if (!button) continue;
    renderMeter(id, button);
    if ($(buttonId + '-pop')?.matches(':popover-open')) renderUsageDetails(id);
  }
  renderAll($('limits-button'));
  if ($('limits-pop').matches(':popover-open')) renderLimits($('limits-body'));
}
