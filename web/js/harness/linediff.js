// A line diff in the shape the diff viewer draws: hunks of {t, old, new, text} with three lines
// of context. Myers' algorithm; a pair of files too different to compare is one replacement.
const CONTEXT = 3;
const MAX_EDITS = 3000;

export function splitLines(text) {
  const lines = String(text ?? '').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

// The edit script for the middle part: a string of '=', '-' and '+'.
function myers(a, b) {
  const n = a.length;
  const m = b.length;
  const max = Math.min(n + m, MAX_EDITS);
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace = [];
  for (let d = 0; d <= max; d += 1) {
    trace.push(v.slice(offset - d, offset + d + 1));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]) ? v[offset + k + 1] : v[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x += 1; y += 1; }
      v[offset + k] = x;
      if (x >= n && y >= m) return backtrack(trace, n, m, d);
    }
  }
  return '-'.repeat(n) + '+'.repeat(m);
}

function backtrack(trace, n, m, last) {
  const ops = [];
  let x = n;
  let y = m;
  for (let d = last; d > 0; d -= 1) {
    const row = trace[d]; // k from -d to d, as it was before step d
    const at = (k) => row[k + d];
    const k = x - y;
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
    const prevK = down ? k + 1 : k - 1;
    const prevX = at(prevK);
    const prevY = prevX - prevK;
    const startX = down ? prevX : prevX + 1;
    while (x > startX && y > startX - k) { ops.push('='); x -= 1; y -= 1; }
    ops.push(down ? '+' : '-');
    x = prevX;
    y = prevY;
  }
  while (x > 0 && y > 0) { ops.push('='); x -= 1; y -= 1; }
  return ops.reverse().join('');
}

export function diffOps(a, b) {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end += 1;
  return '='.repeat(start) + myers(a.slice(start, a.length - end), b.slice(start, b.length - end)) + '='.repeat(end);
}

export function diffHunks(before, after) {
  const a = splitLines(before);
  const b = splitLines(after);
  const lines = [];
  let i = 0;
  let j = 0;
  for (const op of diffOps(a, b)) {
    if (op === '=') { lines.push({ t: 'ctx', old: i + 1, new: j + 1, text: a[i] }); i += 1; j += 1; }
    else if (op === '-') { lines.push({ t: 'del', old: i + 1, new: null, text: a[i] }); i += 1; }
    else { lines.push({ t: 'add', old: null, new: j + 1, text: b[j] }); j += 1; }
  }
  const hunks = [];
  let at = 0;
  while (at < lines.length) {
    if (lines[at].t === 'ctx') { at += 1; continue; }
    const from = Math.max(0, at - CONTEXT);
    let to = at;
    for (let k = at; k < lines.length && k - to <= CONTEXT * 2; k += 1) if (lines[k].t !== 'ctx') to = k;
    const slice = lines.slice(from, Math.min(lines.length, to + CONTEXT + 1));
    const before_ = lines.slice(0, from);
    const oldStart = before_.filter((l) => l.old !== null).length;
    const newStart = before_.filter((l) => l.new !== null).length;
    const oldLines = slice.filter((l) => l.old !== null).length;
    const newLines = slice.filter((l) => l.new !== null).length;
    const first = (start, count) => (count ? start + 1 : start);
    hunks.push({
      oldStart: first(oldStart, oldLines), oldLines, newStart: first(newStart, newLines), newLines,
      header: `@@ -${first(oldStart, oldLines)},${oldLines} +${first(newStart, newLines)},${newLines} @@`,
      lines: slice,
    });
    at = from + slice.length;
  }
  return { hunks, lines, total: b.length };
}
