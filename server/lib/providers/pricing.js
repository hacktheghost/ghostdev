'use strict';
// What tokens cost: prices by model, the hours at the full price, days and months of the
// server's own clock. Pure: nothing here reads a file or the time.

const MINUTE = 60000, DAY = 86400000;

// Is `at` (ms) in the hours at the full price? Providers name them in UTC. Their public holidays,
// which DeepSeek leaves out of the peak, are not known here: such a day is counted at the full price.
function isPeak(peak, at) {
  if (!peak) return true;
  const d = new Date(at);
  const minute = d.getUTCHours() * 60 + d.getUTCMinutes();
  return peak.days.includes(d.getUTCDay()) && peak.windows.some(([from, to]) => minute >= from && minute < to);
}

// When the rate changes next, in ms, or null when it never does.
function nextChange(peak, at) {
  if (!peak) return null;
  const now = isPeak(peak, at);
  const midnight = Math.floor(at / DAY) * DAY;
  for (let day = 0; day < 9; day++) {
    for (const edge of [...new Set([0, ...peak.windows.flat()])].sort((a, b) => a - b)) {
      const when = midnight + day * DAY + edge * MINUTE;
      if (when > at && isPeak(peak, when) !== now) return when;
    }
  }
  return null;
}

// The model of the provider that a name in a record means, or null. "[1m]" is Claude Code's own.
function modelOf(provider, name, aliases = []) {
  const id = String(name || '').replace(/\[1m\]$/i, '');
  const own = provider.models.find((m) => m.id === id);
  if (own) return own;
  const alias = aliases.find(([prefix]) => id.startsWith(prefix));
  return alias ? provider.models.find((m) => m.id === alias[1]) || null : null;
}

// USD of one answer: tokens { hit, miss, out }. null when the price is not known. A provider that
// names no price for cached input bills it like the rest, as far as anybody knows.
function costOf(model, tokens, { peak = null, at = 0, free = false } = {}) {
  if (free) return 0;
  if (!model || !model.price) return null;
  const { in: miss, out } = model.price;
  const hit = model.price.cached === null || model.price.cached === undefined ? miss : model.price.cached;
  const rate = peak && !isPeak(peak, at) ? peak.factor : 1;
  return ((tokens.miss * miss + tokens.hit * hit + tokens.out * out) * rate) / 1e6;
}

const two = (n) => String(n).padStart(2, '0');
const dayKey = (at) => { const d = new Date(at); return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`; };
const monthKey = (at) => dayKey(at).slice(0, 7);
const startOfDay = (at, back = 0) => { const d = new Date(at); return new Date(d.getFullYear(), d.getMonth(), d.getDate() - back).getTime(); };
const startOfMonth = (at, back = 0) => { const d = new Date(at); return new Date(d.getFullYear(), d.getMonth() - back, 1).getTime(); };
const endOfDay = (at) => startOfDay(at, -1);
const endOfMonth = (at) => startOfMonth(at, -1);

module.exports = { isPeak, nextChange, modelOf, costOf, dayKey, monthKey, startOfDay, startOfMonth, endOfDay, endOfMonth };
