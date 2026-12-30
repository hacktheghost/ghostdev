'use strict';
// The `engines.node` ranges of npm packages, as far as agent CLIs write them: comparators
// (>=, >, <=, <, =, ^, ~), x-ranges, hyphen ranges, "a b" (and), "a || b" (or). No dependency.
const PART = /^(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:[-+].*)?$/;

const numbers = (version) => {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(version || ''));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
};
const compare = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

// One comparator as [from, to): either end may be null. Null when it cannot be read.
function interval(op, text) {
  const m = PART.exec(text.replace(/^v/, ''));
  if (!m) return null;
  const given = [m[1], m[2], m[3]].map((x) => (x === undefined || /[xX*]/.test(x) ? null : Number(x)));
  const low = given.map((x) => x || 0);
  const after = given[0] === null ? null // the first version past everything `text` covers
    : given[1] === null ? [given[0] + 1, 0, 0] : given[2] === null ? [given[0], given[1] + 1, 0] : [given[0], given[1], given[2] + 1];
  switch (op) {
    case '>=': return [low, null];
    case '>': return [after, null];
    case '<': return [null, low];
    case '<=': return [null, after];
    case '^': return [low, given[0] === null ? null : low[0] > 0 || given[1] === null ? [low[0] + 1, 0, 0] : low[1] > 0 ? [0, low[1] + 1, 0] : after];
    case '~': return [low, given[0] === null ? null : given[1] === null ? [low[0] + 1, 0, 0] : [low[0], low[1] + 1, 0]];
    default: return [low, after];
  }
}

// true, false, or null when the version or the range cannot be read (then nothing is claimed).
function satisfies(version, range) {
  const v = numbers(version);
  if (!v || typeof range !== 'string') return null;
  if (!range.trim()) return true;
  let unreadable = false;
  for (const choice of range.split('||')) {
    const text = choice.trim().replace(/^(\S+)\s+-\s+(\S+)$/, '>=$1 <=$2').replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1');
    let ok = true;
    for (const token of text.split(/\s+/).filter(Boolean)) {
      const m = /^(>=|<=|>|<|=|\^|~)?(.+)$/.exec(token);
      const span = interval(m[1] || '=', m[2]);
      if (!span) { unreadable = true; ok = false; break; }
      if ((span[0] && compare(v, span[0]) < 0) || (span[1] && compare(v, span[1]) >= 0)) { ok = false; break; }
    }
    if (ok) return true;
  }
  return unreadable ? null : false;
}

module.exports = { satisfies };
