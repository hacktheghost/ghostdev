// Pure diff model: line clean-up, hidden unchanged regions, whitespace filtering, pairing of
// changed lines and the layout arithmetic used by the renderer. No DOM; unit-tested.

import { alignRows, pairLines } from './intraline.js';

export const CONTEXT = 3;
export const ROW_HEIGHT = 20;
export const CHUNK_ROWS = 100;

export function cleanLine(line) {
  let text = typeof line.text === 'string' ? line.text : '';
  let cr = false;
  if (text.endsWith('\r')) { text = text.slice(0, -1); cr = true; }
  return { t: line.t, old: line.old ?? null, new: line.new ?? null, text, cr, noEol: !!line.noEol };
}

// Display width in monospace cells: tabs advance to the next tab stop, East Asian wide and
// emoji characters take two cells.
const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{1f300}-\u{1faff}\u{20000}-\u{3fffd}]/u;
export function columns(text, tabSize = 4) {
  if (!/[^\x20-\x7e]/.test(text)) return text.length;
  let n = 0;
  for (const ch of text) {
    if (ch === '\t') n += tabSize - (n % tabSize);
    else n += WIDE.test(ch) ? 2 : 1;
  }
  return n;
}

export const sideStart = (start, count) => (count > 0 ? start : start + 1);
export const sideEnd = (start, count) => sideStart(start, count) + count - 1;

export function trailingContext(lines) {
  let n = 0;
  for (let i = lines.length - 1; i >= 0 && lines[i].t === 'ctx'; i -= 1) n += 1;
  return n;
}

// Unchanged regions the hunks leave out. `at` is the index of the hunk the region precedes
// (hunks.length for the region after the last one). `count` is null when it is unknown.
export function findGaps(hunks, { context = CONTEXT, whole = false, totalNew = null } = {}) {
  const gaps = [];
  if (!hunks.length || whole) return gaps;
  let oldEnd = 0;
  let newEnd = 0;
  hunks.forEach((hunk, i) => {
    const newStart = sideStart(hunk.newStart, hunk.newLines);
    const count = newStart - newEnd - 1;
    if (count > 0) gaps.push({ at: i, newStart: newEnd + 1, oldStart: oldEnd + 1, count });
    oldEnd = sideEnd(hunk.oldStart, hunk.oldLines);
    newEnd = sideEnd(hunk.newStart, hunk.newLines);
  });
  const last = hunks[hunks.length - 1];
  if (totalNew !== null) {
    if (totalNew > newEnd) gaps.push({ at: hunks.length, newStart: newEnd + 1, oldStart: oldEnd + 1, count: totalNew - newEnd });
  } else if (trailingContext(last.lines) >= context) {
    gaps.push({ at: hunks.length, newStart: newEnd + 1, oldStart: oldEnd + 1, count: null });
  }
  return gaps;
}

// Every unchanged line, keyed by its new-side number, from a diff fetched with full context.
export function contextFromFullDiff(diff) {
  const byNew = new Map();
  let total = 0;
  for (const hunk of diff.hunks || []) {
    for (const raw of hunk.lines) {
      if (raw.new !== null && raw.new !== undefined) total = Math.max(total, raw.new);
      if (raw.t === 'ctx') byNew.set(raw.new, cleanLine(raw));
    }
  }
  return { byNew, total };
}

export function gapLines(gap, from, to, byNew) {
  const lines = [];
  const offset = gap.newStart - gap.oldStart;
  for (let n = from; n <= to; n += 1) {
    const known = byNew.get(n);
    if (!known) continue;
    lines.push({ ...known, t: 'ctx', new: n, old: n - offset });
  }
  return lines;
}

// Gives every changed line a `pair` (the line it was most likely rewritten from or into).
export function markPairs(lines) {
  let i = 0;
  while (i < lines.length) {
    if (lines[i].t === 'ctx') { i += 1; continue; }
    const dels = [];
    const adds = [];
    while (i < lines.length && lines[i].t !== 'ctx') {
      (lines[i].t === 'del' ? dels : adds).push(lines[i]);
      i += 1;
    }
    for (const [d, a] of pairLines(dels.map((l) => l.text), adds.map((l) => l.text))) {
      dels[d].pair = adds[a];
      adds[a].pair = dels[d];
    }
  }
  return lines;
}

// Side-by-side rows: [{ left, right }] where context lines appear on both sides.
export function splitRows(lines) {
  const rows = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i].t === 'ctx') { rows.push({ left: lines[i], right: lines[i] }); i += 1; continue; }
    const dels = [];
    const adds = [];
    while (i < lines.length && lines[i].t !== 'ctx') {
      (lines[i].t === 'del' ? dels : adds).push(lines[i]);
      i += 1;
    }
    const pairs = [];
    dels.forEach((del, d) => {
      if (!del.pair) return;
      const a = adds.indexOf(del.pair);
      if (a >= 0) pairs.push([d, a]);
    });
    rows.push(...alignRows(dels, adds, pairs));
  }
  return rows;
}

export function chunk(rows, size = CHUNK_ROWS) {
  const out = [];
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size));
  return out;
}

export function widestColumns(hunks, cap = 4000) {
  let widest = 0;
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      const c = line.text.length > cap ? cap : columns(line.text);
      if (c > widest) widest = c;
    }
  }
  return Math.min(widest, cap);
}

export function digits(hunks, extra = 0) {
  let max = extra;
  for (const hunk of hunks) {
    max = Math.max(max, sideEnd(hunk.oldStart, hunk.oldLines), sideEnd(hunk.newStart, hunk.newLines));
  }
  return Math.max(3, String(max).length);
}

// A diff whose lines are all additions (new file) or all removals (deleted file).
export function oneSided(hunks) {
  let add = false;
  let del = false;
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (line.t === 'ctx') return null;
      if (line.t === 'add') add = true;
      else del = true;
      if (add && del) return null;
    }
  }
  return add ? 'add' : del ? 'del' : null;
}

export function countChanges(hunks) {
  let add = 0;
  let del = 0;
  for (const hunk of hunks) {
    for (const line of hunk.lines) {
      if (line.t === 'add') add += 1;
      else if (line.t === 'del') del += 1;
    }
  }
  return { add, del };
}

// Conflict markers in a working-tree file: which side each line belongs to.
export function conflictRegions(text) {
  const lines = text.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const kinds = new Array(lines.length).fill(null);
  let state = null;
  let count = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].replace(/\r$/, '');
    if (!state && /^<{7}(\s|$)/.test(line)) { state = 'ours'; kinds[i] = 'marker-ours'; count += 1; }
    else if (state === 'ours' && /^\|{7}(\s|$)/.test(line)) { state = 'base'; kinds[i] = 'marker-base'; }
    else if ((state === 'ours' || state === 'base') && /^={7}$/.test(line)) { state = 'theirs'; kinds[i] = 'marker-sep'; }
    else if (state === 'theirs' && /^>{7}(\s|$)/.test(line)) { state = null; kinds[i] = 'marker-theirs'; }
    else kinds[i] = state;
  }
  return { lines, kinds, count };
}

// ---- three-way merge (GET /git/conflict) ----
// `blocks` are { lines } where the sides agree and { base, ours, theirs } where they conflict.
export const PICKS = ['ours', 'theirs', 'both'];
export const conflictsOf = (blocks) => blocks.filter((block) => !block.lines);

// The lines a choice keeps of one conflict; null while nothing is chosen.
export function pickedLines(block, pick) {
  if (pick === 'ours') return block.ours;
  if (pick === 'theirs') return block.theirs;
  if (pick === 'both') return [...block.ours, ...block.theirs];
  return null;
}

// The file with every conflict replaced by its choice (`picks`, one per conflict, in order);
// null while one is undecided. `eof` is whether the file ends with a line break.
export function resolvedText(blocks, picks, eof) {
  const out = [];
  let n = 0;
  for (const block of blocks) {
    const lines = block.lines || pickedLines(block, picks[n++]);
    if (!lines) return null;
    for (const line of lines) out.push(line);
  }
  return out.length ? out.join('\n') + (eof ? '\n' : '') : '';
}

// The agreed lines around conflicts, cut to `keep` next to each one: { head, hidden, tail }.
// `first` and `last` say the block has no conflict before or after it.
export function contextParts(lines, { first = false, last = false, keep = 3 } = {}) {
  const head = first ? [] : lines.slice(0, keep);
  const tail = last ? [] : lines.slice(Math.max(head.length, lines.length - keep));
  return { head, hidden: lines.length - head.length - tail.length, tail };
}
