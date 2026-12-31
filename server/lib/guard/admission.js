'use strict';
/*
 * Whether something new may start. The answer depends on the level, on what an agent of that CLI
 * has been seen to use, and on what was let in a moment ago and has not grown to its size yet:
 * ten agents asked for in one second are not ten times "there is room for one".
 */
const { MB, GB, rank } = require('./levels');

// Memory of one more, until some have been measured.
const COSTS = { agent: 600 * MB, browser: 700 * MB, preview: 64 * MB, heavy: 1536 * MB, install: 512 * MB, shell: 16 * MB };
const LIMITS = { min: 200 * MB, max: 4 * GB };
const HOLD_MS = 60000; // how long what was let in is counted on top of what is seen
// What a kind of start is, for its cost. The others are an agent.
const KIND = { browser: 'browser', preview: 'preview', heavy: 'heavy', install: 'install', shell: 'shell' };
const NAMES = {
  agent: 'an agent', workspace: 'a workspace', delegation: 'a crew member', mission: 'a mission', automation: 'an automation run',
  company: 'a company cycle', browser: 'an agent browser', preview: 'a preview', heavy: 'a heavy job', install: 'an installation', restore: 'a restored session'
};

// learned: { [agent]: bytes } kept between runs; save(learned) is called when it changed.
function createAdmission({ now = Date.now, learned = {}, save = () => {} }) {
  const costs = Object.assign({}, learned);
  let held = []; // { bytes, until }

  // What running sessions use: the upper part of what is seen counts, slowly forgotten.
  function learn(seen) {
    const byAgent = new Map();
    for (const { agent, rss, age } of seen) {
      if (!agent || agent === 'shell' || age < HOLD_MS || rss < 50 * MB) continue;
      if (!byAgent.has(agent)) byAgent.set(agent, []);
      byAgent.get(agent).push(rss);
    }
    let changed = false;
    for (const [agent, list] of byAgent) {
      list.sort((a, b) => a - b);
      const typical = Math.min(LIMITS.max, Math.max(LIMITS.min, list[Math.floor((list.length - 1) * 0.75)]));
      const before = costs[agent];
      const next = before === undefined ? typical : typical > before ? before * 0.7 + typical * 0.3 : before * 0.95 + typical * 0.05;
      if (before === undefined || Math.abs(next - before) > before * 0.02) changed = true;
      costs[agent] = Math.round(next);
    }
    if (changed) save(Object.assign({}, costs));
  }

  const costOf = (kind, agent) => (KIND[kind] ? COSTS[KIND[kind]] : agent === 'shell' ? COSTS.shell : costs[agent] || COSTS.agent);
  const pending = () => {
    const at = now();
    held = held.filter((h) => h.until > at);
    return held.reduce((n, h) => n + h.bytes, 0);
  };

  /*
   * ask: { kind, agent?, count = 1, force = false }
   * state: { level, reading, limits, enforce, heavy: number of heavy jobs seen outside the queue }
   * -> { ok: true, bytes } or { ok: false, code, message, params }. Nothing is counted yet.
   */
  function decide({ kind = 'agent', agent = null, count = 1, force = false }, { level, reading, limits, enforce = true, heavy = 0 }) {
    const bytes = costOf(kind, agent) * Math.max(1, count);
    // A plain shell is how somebody saves a machine: it is never refused.
    if (!enforce || !reading || kind === 'shell' || (agent === 'shell' && !KIND[kind])) return { ok: true, bytes };
    const say = NAMES[kind] || NAMES.agent;
    const gb = (n) => Math.round(n / GB * 10) / 10;
    const base = { kind, agent, count, available: gb(reading.memAvailable), needs: gb(bytes), until: gb(limits.memWarning * MB) };
    const refuse = (code, message, params = {}) => ({ ok: false, bytes, code, message, params: Object.assign(base, params), force: code !== 'machine.emergency' });
    if (level === 'emergency') {
      return refuse('machine.emergency', `the machine is about to run out of resources: ${say} cannot be started now. Try again when the machine is out of the emergency (at least ${base.until} GB of memory available)`);
    }
    if (force) return { ok: true, bytes, forced: true };
    if (rank(level) >= rank('contain')) {
      return refuse('machine.contain', `the machine is under pressure: ${say} is not started now. Finish what is open, and try again when it is back to normal`);
    }
    // A preview costs next to nothing: only the level counts for it.
    if (kind === 'preview') return { ok: true, bytes };
    // What compiles and tests now is still growing.
    const growth = pending() + heavy * 256 * MB;
    const left = reading.memAvailable - growth - bytes;
    if (left < limits.memContain * MB) {
      return refuse('machine.memory', `there is not enough memory for ${count > 1 ? `${count} more agents` : say}: about ${base.needs} GB needed, ${base.available} GB available${growth ? `, ${gb(growth)} GB of it promised to what has just started` : ''}. Try again when something else has finished`, { promised: gb(growth) });
    }
    return { ok: true, bytes };
  }

  return {
    learn, decide, costOf, pending,
    // It starts: count it until it shows in the readings.
    hold: (bytes) => { held.push({ bytes, until: now() + HOLD_MS }); },
    costs: () => Object.assign({}, costs)
  };
}

module.exports = { createAdmission, COSTS, HOLD_MS };
