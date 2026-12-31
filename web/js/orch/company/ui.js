// Pieces shared by the company views: how a brake, a rhythm and a crew are said and drawn.
import { h } from '../../core/dom.js';
import { has, lang, t } from '../../i18n/index.js';
import { span } from '../../core/format.js';
import { refusalText } from '../../machine/model.js';
import { listText, weekdayName, whenFull } from '../ui.js';
import { codeText } from '../codes.js';
import { cronText } from '../automations.js';
import { portrait, roleName } from '../crews/ui.js';
import { rhythmOf } from './model.js';

const tools = { t, has, list: listText, date: whenFull, span };

/** Why something waits, in the user's language. */
export function brakeText(b) {
  const p = b.params || {};
  const text = refusalText(b, tools) || codeText(b.code === 'limit.agents' ? 'company.limit.agents' : b.code === 'limit.day' ? 'company.limit.day' : b.code, p, tools) || b.message;
  return p.resetsAt ? `${text} ${t('or_coResets', { at: whenFull(p.resetsAt * 1000) })}` : text;
}

export function rhythmText(trigger) {
  const r = rhythmOf(trigger);
  const zone = r.tz ? ' · ' + r.tz : '';
  switch (r.kind) {
    case 'manual': return t('or_coRhythmManual');
    case 'hours': return r.hours === 1 ? t('or_coRhythmHour') : t('or_coRhythmHours', { n: r.hours });
    case 'daily': return t('or_coRhythmDaily', { time: r.time }) + zone;
    case 'weekdays': return t('or_coRhythmWeekdays', { time: r.time }) + zone;
    case 'weekly': return t('or_coRhythmWeekly', { day: weekdayName(r.day), time: r.time }) + zone;
    default: return cronText(r.cron) + zone;
  }
}

export const people = (list) => h('span', { class: 'cr-stack' }, list.map((m) => portrait(m.avatar, m.name, { size: 's', label: `${m.name} · ${roleName(m.role)}` })));
export const chip = (state, text) => h('span', { class: 'co-chip is-' + state }, h('span', { class: 'co-dot', 'aria-hidden': 'true' }), h('span', { text }));
export const money = (n) => new Intl.NumberFormat(lang(), { style: 'currency', currency: 'USD' }).format(n);
export const percent = (n) => new Intl.NumberFormat(lang(), { style: 'percent' }).format(n / 100);

/** A window of a service as the usage meters name it. */
export function limitName(row) {
  if (row.bucket === 'spend-day') return t('or_coSpentDay');
  if (row.bucket === 'spend-month') return t('or_coSpentMonth');
  const name = row.weekly ? t('or_coWeekly') : row.windowMins ? t('or_coWindowOf', { time: span(row.windowMins * 60000) }) : t('or_coWindow');
  return [name, row.model || row.bucket].filter(Boolean).join(' · ');
}

// Set through the style object: the page's policy allows no style attributes.
export function bar(pct, max, tone, label) {
  const fill = h('span', { class: 'co-bar-fill' });
  fill.style.width = Math.max(0, Math.min(100, pct)) + '%';
  const el = h('span', { class: 'co-bar is-' + tone, role: 'meter', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(Math.round(pct)), 'aria-label': label }, fill);
  if (max !== null && max !== undefined) {
    const mark = h('span', { class: 'co-bar-mark', 'aria-hidden': 'true' });
    mark.style.left = Math.min(100, max) + '%';
    el.append(mark);
  }
  return el;
}
