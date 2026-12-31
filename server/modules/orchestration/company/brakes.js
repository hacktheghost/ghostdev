'use strict';
// What holds a company back. Every function answers with a list of brakes, [] when nothing does:
// { code, params, message }, where the message is the English of the code. The rule for usage: a
// reading that is not there, or too old to mean anything, holds; it is never taken for a low one.
const { isQuiet } = require('./model');

const DAY = 24 * 60 * 60 * 1000;
const WEEK_MINS = 7 * 24 * 60;
const STALE_MS = 15 * 60 * 1000; // the services ghostdev asks are asked every five minutes
// Claude is not asked: its sessions report, both windows at once.
const REPORTS_ITSELF = 'claude';

const brake = (code, message, params = {}) => ({ code, message, params });
const at = (seconds) => (seconds ? ` (resets ${new Date(seconds * 1000).toISOString().slice(0, 16).replace('T', ' ')}Z)` : '');

const ceilingOf = (c, service) => (Object.prototype.hasOwnProperty.call(c.ceilings.services, service) ? c.ceilings.services[service] : c.ceilings.all);

// `drawn` is what models.limits() says of one agent and model; `probe`: the chief may start on
// windows that have reset since the last reading (its own session takes the new one).
function usageOf(c, drawn, now, { probe = false } = {}) {
  const { service, name, limits } = drawn;
  const ceiling = ceilingOf(c, service);
  const reached = limits.find((l) => l.state === 'reached');
  if (reached) return [brake('usage.reached', `${name}: the ${reached.label || 'usage limit'} is reached${at(reached.resetsAt)}`, { service, name, limit: reached.label || '', windowMins: reached.windowMins || null, resetsAt: reached.resetsAt || null })];
  if (ceiling === null) return []; // the user accepted working without this meter
  const out = [];
  const read = limits.filter((l) => typeof l.pct === 'number');
  for (const l of read) {
    const weekly = l.scope === 'weekly' || (l.windowMins || 0) >= WEEK_MINS;
    const max = weekly ? ceiling.weekly : ceiling.window;
    if (l.pct > max) {
      out.push(brake('usage.ceiling', `${name}: ${l.label || (weekly ? 'weekly limit' : 'usage window')} at ${Math.round(l.pct)} %, above your ceiling of ${max} %${at(l.resetsAt)}`,
        { service, name, limit: l.label || '', windowMins: weekly ? WEEK_MINS : l.windowMins || null, pct: Math.round(l.pct), max, resetsAt: l.resetsAt || null }));
    }
  }
  if (out.length) return out;
  if (service === REPORTS_ITSELF) {
    const missing = [['five_hour', 'window'], ['seven_day', 'weekly']].filter(([id]) => !read.some((l) => l.id === id));
    if (!missing.length) return [];
    const expired = missing.map(([id]) => drawn.expired.find((e) => e.id === id));
    if (expired.every(Boolean)) {
      if (probe) return [];
      return [brake('usage.expired', `${name}: a usage window has reset since it was last read, and nothing has been read since`, { service, name, resetsAt: expired[0].resetsAt })];
    }
    return [brake('usage.missing', `${name}: its usage is not known, so nothing new starts`, { service, name })];
  }
  if (!read.length) return [brake('usage.missing', `${name}: its usage is not known, so nothing new starts`, { service, name })];
  if (!drawn.checkedAt || now - drawn.checkedAt > STALE_MS) return [brake('usage.stale', `${name}: the last usage reading is too old; it is being read again`, { service, name })];
  return [];
}

// A model provider is paid by the token: its meter is what was spent of the caps the user set. The
// company's ceilings count here too, so that a day's cap is not emptied by agents. `b` is what
// providers.budget() says.
function moneyOf(c, b) {
  const params = { service: b.id, name: b.name };
  if (b.enabled === false) return [brake('provider.off', `${b.name} is switched off`, params)];
  if (b.state === 'reached') return [brake('provider.reached', `${b.name}: its ${b.by === 'day' ? 'daily' : 'monthly'} cap is spent${at(b.resetsAt / 1000)}`, Object.assign(params, { period: b.by, resetsAt: b.resetsAt / 1000 }))];
  const ceiling = ceilingOf(c, b.id);
  if (b.free || ceiling === null) return [];
  // Work nobody watches does not spend money without a limit.
  if (b.state === 'none') return [brake('provider.noCap', `${b.name} is paid by the token and has no spending cap: set one in Settings, Model providers`, params)];
  return [['day', ceiling.window], ['month', ceiling.weekly]].filter(([period, max]) => b[period].cap !== null && b[period].pct > max)
    .map(([period, max]) => brake('provider.ceiling', `${b.name}: ${b[period].pct} % of its ${period === 'day' ? 'daily' : 'monthly'} cap is spent, above your ceiling of ${max} %`, Object.assign({}, params, { limit: period, period, pct: b[period].pct, max, resetsAt: b[period].resetsAt / 1000 })));
}

// The same agent and model once.
function distinct(specs) {
  const seen = new Map();
  for (const s of specs) if (s && s.agent) seen.set(`${s.agent} ${s.model || ''}`, { agent: s.agent, model: s.model || null });
  return [...seen.values()];
}

// ctx: { now(), limitsOf(agent, model), touch(), budgetOf(agent) -> a provider's budget or null,
//        room(agent) -> the answer of the resource guard (lib/guard) }
function createBrakes({ now, limitsOf, touch, budgetOf = () => null, room = () => ({ ok: true }) }) {
  function usage(c, specs, options) {
    touch();
    const out = [];
    for (const { agent, model } of distinct(specs)) {
      const budget = budgetOf(agent);
      for (const b of budget ? moneyOf(c, budget) : usageOf(c, limitsOf(agent, model), now(), options)) {
        if (!out.some((o) => o.code === b.code && o.params.service === b.params.service && o.params.limit === b.params.limit)) out.push(b);
      }
    }
    return out;
  }

  // Whatever the company would start: paused, quiet hours, the usage of who would work.
  function common(c, specs, options) {
    const out = [];
    if (c.state !== 'running') out.push(brake('company.paused', 'the company is paused'));
    if (isQuiet(c.quiet, now())) out.push(brake('quiet', `quiet hours (${c.quiet.from} to ${c.quiet.to})`, { from: c.quiet.from, to: c.quiet.to }));
    return out.concat(usage(c, specs, options));
  }

  // Asked last, and for the one agent that starts now: only what else may start needs room.
  function machine(out, spec) {
    if (out.length || !spec) return out;
    const answer = room(spec.agent);
    return answer.ok ? out : [brake(answer.code, answer.message, answer.params || {})];
  }

  const startsToday = (c) => c.starts.filter((t) => now() - t < DAY);

  return {
    startsToday,
    // A cycle: the chief is started.
    cycle: (c, chief) => machine(common(c, [chief], { probe: c.afterReset === 'chief' }), chief),
    // One more agent in a mission that is already under way (the queue asks the machine itself).
    agent: (c, spec) => common(c, [spec]),
    // A mission for a department. crew: its crew or null; open: ids of its open missions;
    // active: the company's agents at work.
    mission(c, { crew, open, active, despite }) {
      if (!crew) return [brake('crew.gone', 'the crew of this department was deleted')];
      const out = common(c, crew.members);
      if (crew.paused) out.push(brake('crew.paused', `the crew "${crew.name}" is paused`, { crew: crew.name }));
      if (open.length && !despite) out.push(brake('department.busy', `the department still has an open mission (${open.join(', ')})`, { missions: open }));
      const today = startsToday(c);
      if (today.length >= c.limits.missionsPerDay) out.push(brake('limit.day', `${c.limits.missionsPerDay} missions were started in the last 24 hours, the limit you set`, { max: c.limits.missionsPerDay, freeAt: Math.min(...today) + DAY }));
      if (active >= c.limits.maxAgents) out.push(brake('limit.agents', `${active} agents of the company are at work, the limit you set is ${c.limits.maxAgents}`, { active, max: c.limits.maxAgents }));
      return machine(out, crew.members.find((m) => m.lead));
    },

    // For the budget panel: every service the company would use, each window with its ceiling.
    meters(c, specs) {
      const out = new Map();
      for (const { agent, model } of distinct(specs)) {
        const budget = budgetOf(agent);
        if (budget) {
          const ceiling = ceilingOf(c, budget.id);
          out.set(budget.id, {
            service: budget.id, name: budget.name, checkedAt: now(), ceiling, brakes: moneyOf(c, budget), money: true, free: budget.free,
            rows: [['day', 'window'], ['month', 'weekly']].filter(([period]) => budget[period].cap !== null).map(([period, key]) => ({
              id: period, label: period === 'day' ? 'Spent today' : 'Spent this month', bucket: `spend-${period}`, model: null, windowMins: null, weekly: period === 'month',
              pct: budget[period].pct, reached: budget[period].pct >= 100, resetsAt: Math.round(budget[period].resetsAt / 1000), max: ceiling ? ceiling[key] : null, spent: budget[period].spent, cap: budget[period].cap
            }))
          });
          continue;
        }
        const drawn = limitsOf(agent, model);
        const held = usageOf(c, drawn, now());
        const known = out.get(drawn.service) || { service: drawn.service, name: drawn.name, checkedAt: drawn.checkedAt, ceiling: ceilingOf(c, drawn.service), rows: [], brakes: [] };
        for (const l of drawn.limits) {
          if (typeof l.pct !== 'number' && l.state !== 'reached') continue;
          if (known.rows.some((r) => r.id === l.id)) continue;
          const weekly = l.scope === 'weekly' || (l.windowMins || 0) >= WEEK_MINS;
          known.rows.push({ id: l.id, label: l.label || '', bucket: l.bucket || null, model: l.model || null, windowMins: l.windowMins || null, weekly, pct: typeof l.pct === 'number' ? Math.round(l.pct) : null, reached: l.state === 'reached', resetsAt: l.resetsAt || null, max: known.ceiling ? (weekly ? known.ceiling.weekly : known.ceiling.window) : null });
        }
        for (const b of held) if (!known.brakes.some((x) => x.code === b.code && x.params.limit === b.params.limit)) known.brakes.push(b);
        out.set(drawn.service, known);
      }
      return [...out.values()];
    }
  };
}

module.exports = { createBrakes, usageOf, moneyOf, DAY, STALE_MS };
