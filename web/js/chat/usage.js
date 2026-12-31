// What the session has used: a short figure in the header, the breakdown behind it.
import { h, setAttr, setText } from '../core/dom.js';
import { t } from '../i18n/index.js';
import { tokens } from './model.js';

const number = (n) => (typeof n === 'number' ? new Intl.NumberFormat(document.documentElement.lang || 'en').format(n) : '—');
const money = (n) => new Intl.NumberFormat(document.documentElement.lang || 'en', { style: 'currency', currency: 'USD', maximumFractionDigits: n < 1 ? 4 : 2 }).format(n);

/** ctx: { usage(), agent(), contextPct() }. Returns { el, render(), close() }. */
export function createUsage(ctx) {
  const figure = h('span');
  const button = h('button', { type: 'button', class: 'btn cv-usage-btn', 'aria-expanded': 'false', 'aria-haspopup': 'dialog' }, figure);
  const pop = h('div', { class: 'cv-usage-pop', role: 'dialog', 'aria-label': t('chat_usageTitle'), hidden: true });
  const el = h('div', { class: 'cv-usage' }, button, pop);

  function close() {
    if (pop.hidden) return;
    pop.hidden = true;
    button.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('keydown', escape, true);
  }
  function outside(e) { if (!el.contains(e.target)) close(); }
  function escape(e) { if (e.key !== 'Escape') return; e.stopPropagation(); e.preventDefault(); const inside = el.contains(document.activeElement); close(); if (inside) button.focus(); }
  function fill() {
    const u = ctx.usage() || {};
    const pct = ctx.contextPct();
    const row = (label, value) => h('div', { class: 'fact' }, h('dt', { text: label }), h('dd', {}, h('span', { class: 'fact-value', text: value })));
    pop.replaceChildren(h('h3', { text: t('chat_usageTitle') }), h('dl', {},
      typeof u.costUsd === 'number' ? row(t('chat_cost', { agent: ctx.agent() }), money(u.costUsd)) : null,
      row(t('chat_tokIn'), number(u.inputTokens)), row(t('chat_tokOut'), number(u.outputTokens)),
      row(t('chat_cacheRead'), number(u.cacheReadTokens)), row(t('chat_cacheWrite'), number(u.cacheWriteTokens)),
      row(t('chat_responses'), number(u.responses)), typeof pct === 'number' ? row(t('chat_context'), pct + ' %') : null),
    ...(typeof u.costUsd === 'number' ? [h('p', { class: 'muted', text: t('chat_costNote') })] : []));
  }
  button.addEventListener('click', () => {
    if (!pop.hidden) return close();
    fill();
    pop.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', escape, true);
  });

  return {
    el,
    close,
    render() {
      const u = ctx.usage();
      el.hidden = !u;
      if (!u) return;
      const text = typeof u.costUsd === 'number' ? money(u.costUsd) : t('chat_tokOutShort', { n: tokens(u.outputTokens || 0) });
      const pct = ctx.contextPct();
      setText(figure, text);
      setAttr(button, 'aria-label', typeof pct === 'number' ? t('chat_usageCtx', { figure: text, pct }) : t('chat_usageLabel', { figure: text }));
      if (!pop.hidden) fill();
    },
  };
}
