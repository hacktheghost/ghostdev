'use strict';
// Context and cost per session, and the account's usage limits, from the status line input.
const { truncate } = require('./util');

const number = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// rate_limits.<window> -> { pct, resetsAt } (resetsAt in epoch seconds).
function limit(window) {
  const pct = window && number(window.used_percentage);
  return pct === null || pct === undefined ? null : { pct, resetsAt: number(window.resets_at) };
}

function sessionUsage(data) {
  const model = data.model && (data.model.display_name || data.model.id);
  return {
    contextPct: number(data.context_window && data.context_window.used_percentage),
    costUsd: number(data.cost && data.cost.total_cost_usd),
    model: typeof model === 'string' ? truncate(model, 80) : null
  };
}

function createUsage({ store, events, launches, onSession = () => {}, antigravity = null }) {
  let limits = store.get('usage') || { fiveHour: null, sevenDay: null };

  // A window that already reset says nothing about the current one.
  const current = (w) => (w && w.resetsAt && w.resetsAt * 1000 < Date.now() ? null : w);
  const get = () => ({
    fiveHour: current(limits.fiveHour),
    sevenDay: current(limits.sevenDay),
    antigravity: antigravity ? antigravity.get() : null
  });

  function record(launch, data) {
    const usage = sessionUsage(data);
    if (JSON.stringify(usage) !== JSON.stringify(launch.usage)) {
      launches.patch(launch.session, { usage });
      onSession(launch.session);
    }
    const rates = data.rate_limits;
    if (!rates) return;
    const next = { fiveHour: limit(rates.five_hour) || limits.fiveHour, sevenDay: limit(rates.seven_day) || limits.sevenDay };
    if (JSON.stringify(next) === JSON.stringify(limits)) return;
    limits = next;
    store.set('usage', limits);
    events.emit('usage', get());
  }

  return {
    record,
    get,
    watch: () => { if (antigravity) antigravity.touch(); },
    stop: () => { if (antigravity) antigravity.stop(); }
  };
}

module.exports = { createUsage };
