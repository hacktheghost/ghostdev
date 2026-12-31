'use strict';
// The spending of one provider, one line per answer of its models, in a file per month:
// <state>/providers/<id>/spend-2026-12.jsonl (0600). Only counts and names: never a word of a
// conversation, never a key. A line with an id that is there already replaces it, because an
// answer is recorded while it is still being written and again when it is complete.
//
//   { i: id, t: ms, m: model, h: input from the cache, n: input that was not, o: output,
//     u: USD or null, p: 1 at the full price, x: 'cli' | 'rest' | 'test',
//     s: session, w: workspace, wn: its name, k: mission, kn: its title, c: conversation }
const fs = require('fs');
const P = require('path');
const { monthKey, dayKey, startOfDay, startOfMonth } = require('./pricing');

const NAME_RE = /^spend-(\d{4}-\d{2})\.jsonl$/;
const zero = () => ({ requests: 0, hit: 0, miss: 0, out: 0, usd: 0, unpriced: 0 });
function count(sum, e) {
  sum.requests += e.r === undefined ? 1 : e.r;
  sum.hit += e.h; sum.miss += e.n; sum.out += e.o;
  if (e.u === null) sum.unpriced += e.r === undefined ? 1 : e.r;
  else sum.usd += e.u;
}

function createLedger({ dir, now = Date.now }) {
  const entries = new Map(); // id -> entry, of this month and the two before
  const oldest = () => startOfMonth(now(), 2);

  function load() {
    let names = [];
    try { names = fs.readdirSync(dir); } catch (e) { return; }
    for (const name of names.filter((n) => NAME_RE.test(n)).sort()) {
      if (NAME_RE.exec(name)[1] < monthKey(oldest())) continue;
      for (const line of fs.readFileSync(P.join(dir, name), 'utf8').split('\n')) {
        try { const e = JSON.parse(line); if (e && e.i && e.t) entries.set(e.i, e); } catch (err) { /* a line cut by a crash */ }
      }
    }
  }
  load();

  const same = (a, b) => a.h === b.h && a.n === b.n && a.o === b.o && a.m === b.m && a.u === b.u;

  return {
    // true when something new was written.
    put(entry) {
      if (entry.t < oldest()) return false;
      const before = entries.get(entry.i);
      if (before && same(before, entry)) return false;
      // The price of the moment it was first seen stays, and so does where it was spent.
      const e = before ? Object.assign({}, entry, { t: before.t }) : entry;
      entries.set(e.i, e);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.appendFileSync(P.join(dir, `spend-${monthKey(e.t)}.jsonl`), JSON.stringify(e) + '\n', { mode: 0o600 });
      return true;
    },
    get: (id) => entries.get(id) || null,
    all: () => [...entries.values()],
    sum(from, to = Infinity, match = () => true) {
      const total = zero();
      for (const e of entries.values()) if (e.t >= from && e.t < to && match(e)) count(total, e);
      return total;
    }
  };
}

// The tables of a period: totals, and the same by model, session, workspace and mission.
function report(entries, from, to = Infinity) {
  const total = zero();
  const groups = { models: new Map(), sessions: new Map(), workspaces: new Map(), missions: new Map() };
  const into = (map, id, name, e, more = {}) => {
    if (!id) return;
    if (!map.has(id)) map.set(id, Object.assign({ id, name: name || id }, more, zero()));
    const row = map.get(id);
    if (name) row.name = name;
    count(row, e);
  };
  for (const e of entries) {
    if (e.t < from || e.t >= to) continue;
    count(total, e);
    into(groups.models, e.m, e.m, e);
    into(groups.sessions, e.s || (e.x === 'test' ? 'test' : null), e.s || null, e, { workspace: e.wn || null });
    into(groups.workspaces, e.w, e.wn, e);
    into(groups.missions, e.k, e.kn, e);
  }
  const rows = (map) => [...map.values()].sort((a, b) => b.usd - a.usd || b.requests - a.requests).slice(0, 100);
  return { total, models: rows(groups.models), sessions: rows(groups.sessions), workspaces: rows(groups.workspaces), missions: rows(groups.missions) };
}

// One row per day, empty ones too: what the chart draws.
function byDay(entries, days, at) {
  const rows = new Map();
  for (let back = days - 1; back >= 0; back--) { const date = dayKey(startOfDay(at, back)); rows.set(date, Object.assign({ date }, zero())); }
  for (const e of entries) { const row = rows.get(dayKey(e.t)); if (row) count(row, e); }
  return [...rows.values()];
}

// A text a spreadsheet does not take for a formula, quoted for CSV.
function cell(value) {
  if (typeof value === 'number') return String(value);
  const text = value === null || value === undefined ? '' : String(value);
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}
const COLUMNS = ['date', 'model', 'session', 'workspace', 'mission', 'requests', 'input_cache_hit', 'input_cache_miss', 'output', 'cost_usd', 'unpriced_requests'];
function csv(entries, from, to = Infinity) {
  const rows = new Map();
  for (const e of [...entries].sort((a, b) => a.t - b.t)) {
    if (e.t < from || e.t >= to) continue;
    const head = [dayKey(e.t), e.m, e.s || (e.x === 'test' ? 'test' : ''), e.wn || '', e.kn || ''];
    const key = JSON.stringify(head);
    if (!rows.has(key)) rows.set(key, { head, sum: zero() });
    count(rows.get(key).sum, e);
  }
  const lines = [...rows.values()].map(({ head, sum }) => [...head, sum.requests, sum.hit, sum.miss, sum.out, Number(sum.usd.toFixed(6)), sum.unpriced].map(cell).join(','));
  return [COLUMNS.join(','), ...lines].join('\r\n') + '\r\n';
}

module.exports = { createLedger, report, byDay, csv };
