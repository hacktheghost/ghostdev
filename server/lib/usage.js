'use strict';
// Context and cost per session, and the usage limits of every service: Claude's from the status
// line input and from the error that ends a turn, Antigravity's and Codex's from their CLIs,
// Qwen's from its /usage screen, the usage records its CLI keeps and the quota stop a session prints.
const { truncate } = require('./util');
const { parseLimitHit, claudeLimits, antigravityLimits, codexLimits, qwenLimits } = require('./usage-limits');

const DEFAULT = 'default';
const MAX_HIT_MS = 24 * 3600 * 1000; // a limit without a known reset is not believed longer
const DAY_S = 86400;

const number = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// rate_limits.<window> -> { pct, resetsAt } (resetsAt in epoch seconds).
function limit(window) {
  const pct = window && number(window.used_percentage);
  return pct === null || pct === undefined ? null : { pct, resetsAt: number(window.resets_at) };
}

// rate_limits.spend_limit (behind a Claude apps gateway) also has amounts, each optional.
function spendLimit(window) {
  const base = limit(window);
  return base && Object.assign(base, { usedUsd: number(window.used_usd), limitUsd: number(window.limit_usd), period: typeof window.period === 'string' ? window.period.slice(0, 20) : null });
}

function sessionUsage(data) {
  const model = data.model && (data.model.display_name || data.model.id);
  return {
    contextPct: number(data.context_window && data.context_window.used_percentage),
    costUsd: number(data.cost && data.cost.total_cost_usd),
    model: typeof model === 'string' ? truncate(model, 80) : null
  };
}

const sameModel = (family, model) => typeof model === 'string' && model.toLowerCase().includes(family.toLowerCase());
const hitKey = (h) => (h.kind === 'model' ? `model:${h.model.toLowerCase()}` : h.kind);

// accounts: { activeOf(agentId), nameOf(agentId, account) } (accounts.js), for whose limits these are.
function createUsage({ store, events, launches, onSession = () => {}, antigravity = null, codex = null, qwen = null, accounts = null, providers = null, now = Date.now }) {
  // `usage` is the default account's, where it has always been; other accounts have their own.
  const claude = new Map(Object.entries(store.get('usageAccounts') || {}));
  claude.set(DEFAULT, store.get('usage') || {});
  const heard = new Map();    // account -> when the status line last reported it (ms)
  const metered = new Map();  // session -> when its status line last named its model (ms)

  const activeOf = (id) => (accounts ? accounts.activeOf(id) : DEFAULT);
  const accountOf = (record) => (record && record.account) || DEFAULT;
  // Claude Code at work for a model provider: not on Claude's account.
  const foreign = (record) => !!(record && providers && providers.has(record.agent));

  // A window that already reset says nothing about the current one.
  const current = (w) => (w && w.resetsAt && w.resetsAt * 1000 < now() ? null : w || null);
  // "resets Jan 4" is over when that day is.
  const holds = (h) => (h.resetsAt ? (h.resetsAt + (h.resetsDay ? DAY_S : 0)) * 1000 > now() : now() - h.at < MAX_HIT_MS);
  const read = (account) => {
    const kept = claude.get(account) || {};
    return { fiveHour: current(kept.fiveHour), sevenDay: current(kept.sevenDay), spend: current(kept.spend), hits: (kept.hits || []).filter(holds), at: kept.at || null };
  };

  function service(id, name, limits, { account = null, active = true, checkedAt = null } = {}) {
    const label = account && accounts ? accounts.nameOf(id, account) : null;
    return { id, name, account: account && account !== DEFAULT ? { id: account, name: label } : null, active, checkedAt, limits };
  }

  function services() {
    const mine = activeOf('claude');
    // An account that was removed has no name any more: nor limits to show.
    const known = [...claude.keys()].filter((account) => account === DEFAULT || !accounts || accounts.nameOf('claude', account));
    const out = known.map((account) => {
      const kept = read(account);
      return service('claude', 'Claude', claudeLimits(kept, kept.hits), { account, active: account === mine, checkedAt: heard.get(account) || kept.at });
    }).filter((s) => s.limits.length);
    const agy = antigravity ? antigravityLimits(antigravity.get()) : [];
    if (agy.length) out.push(service('antigravity', 'Antigravity', agy, { checkedAt: antigravity.checkedAt ? antigravity.checkedAt() : null }));
    const cdx = codex ? codexLimits(codex.get()) : [];
    if (cdx.length) out.push(service('codex', 'Codex', cdx, { account: activeOf('codex'), checkedAt: codex.checkedAt() }));
    const qwn = qwen ? qwenLimits(qwen.get()) : [];
    if (qwn.length) out.push(service('qwen', 'Qwen Code', qwn, { account: activeOf('qwen'), checkedAt: qwen.checkedAt() }));
    // Model providers: money spent against the user's own caps, and the balance (lib/providers).
    return providers ? out.concat(providers.services()) : out;
  }

  // fiveHour, sevenDay and antigravity are what ghostdev 3.0 answered; `services` holds it all.
  const get = () => {
    const { fiveHour, sevenDay } = read(activeOf('claude'));
    const q = qwen ? qwen.get() : null;
    return { fiveHour, sevenDay, antigravity: antigravity ? antigravity.get() : null, qwen: q && (q.plan || q.windows.length || q.counted || q.hits.length) ? q : null, services: services() };
  };

  // Windows of the account in use that have reset since they were last read: what is used of the
  // new one, nobody has said. Only Claude's: the others are asked again by themselves.
  function expired(id) {
    if (id !== 'claude') return [];
    const kept = claude.get(activeOf('claude')) || {};
    return [['fiveHour', 'five_hour', 'window'], ['sevenDay', 'seven_day', 'weekly']]
      .filter(([key]) => kept[key] && !current(kept[key])).map(([key, limitId, scope]) => ({ id: limitId, scope, pct: kept[key].pct, resetsAt: kept[key].resetsAt }));
  }

  function keep(account, next) {
    claude.set(account, next);
    if (account === DEFAULT) store.set('usage', next);
    else store.set('usageAccounts', Object.fromEntries([...claude].filter(([id]) => id !== DEFAULT)));
    events.emit('usage', get());
  }

  function record(launch, data) {
    const usage = sessionUsage(data);
    if (JSON.stringify(usage) !== JSON.stringify(launch.usage)) {
      launches.patch(launch.session, { usage });
      onSession(launch.session);
    }
    if (usage.model) metered.set(launch.session, now());
    const rates = data.rate_limits;
    if (!rates || foreign(launch)) return;
    const account = accountOf(launch);
    const kept = claude.get(account) || {};
    heard.set(account, now());
    const next = Object.assign({}, kept, { fiveHour: limit(rates.five_hour) || kept.fiveHour || null, sevenDay: limit(rates.seven_day) || kept.sevenDay || null });
    const spend = spendLimit(rates.spend_limit);
    if (spend) next.spend = spend;
    if (JSON.stringify(next) === JSON.stringify(kept)) return;
    keep(account, Object.assign(next, { at: now() }));
  }

  // Claude Code tells no per-model percentage anywhere. What it does tell is the sentence it
  // stops with: the StopFailure hook carries it in last_assistant_message, documented as "the
  // rendered error text shown in the conversation". A turn that ends well proves the opposite.
  function observe({ session }, event) {
    const name = event && event.hook_event_name;
    if (name === 'SessionEnd') { metered.delete(session); return; }
    if (name !== 'StopFailure' && name !== 'Stop') return;
    const launch = launches.get(session);
    if (foreign(launch)) return; // an error of that provider says nothing about Claude's limits
    const account = accountOf(launch);
    const kept = claude.get(account) || {};
    const hits = (kept.hits || []).filter(holds);
    let next = hits;
    if (name === 'StopFailure') {
      const hit = parseLimitHit(event.last_assistant_message, now()) || parseLimitHit(event.error_details, now());
      if (hit) next = hits.filter((h) => hitKey(h) !== hitKey(hit)).concat(Object.assign(hit, { at: now() })).slice(-8);
    } else if (!event.agent_id) {
      const model = launch && launch.usage && launch.usage.model;
      const since = metered.get(session) || 0;
      // The session and weekly limits stop every model. A model's own is lifted by a turn of that
      // model, which the status line must have named since: it may have been switched.
      next = hits.filter((h) => h.kind === 'model' && !(sameModel(h.model, model) && since > h.at));
    }
    if (JSON.stringify(next) !== JSON.stringify(kept.hits || [])) keep(account, Object.assign({}, kept, { hits: next }));
  }

  return {
    record,
    observe,
    get,
    expired,
    changed: () => events.emit('usage', get()),
    watch: () => { if (antigravity) antigravity.touch(); if (codex) codex.touch(); if (qwen) qwen.touch(); if (providers) providers.touch(); },
    stop: () => { if (antigravity) antigravity.stop(); if (codex) codex.stop(); if (qwen) qwen.stop(); }
  };
}

module.exports = { createUsage };
