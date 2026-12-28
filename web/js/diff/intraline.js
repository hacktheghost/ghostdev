// Word-level differences inside changed lines, and pairing of removed with added lines.
// Pure: no DOM, unit-tested with node --test.

const TOKEN = /[\p{L}\p{N}_]+|\s+|[^\p{L}\p{N}_\s]/gu;
const BLANK = /^\s*$/;

export function tokenize(text) {
  return text.match(TOKEN) || [];
}

const inkLength = (token) => (BLANK.test(token) ? 0 : token.length);
const sumInk = (tokens) => tokens.reduce((n, t) => n + inkLength(t), 0);

// Longest common subsequence of two token arrays: returns two boolean arrays marking the
// tokens that are part of it.
function lcsMarks(a, b) {
  const n = a.length;
  const m = b.length;
  const keepA = new Uint8Array(n);
  const keepB = new Uint8Array(m);
  const width = m + 1;
  const table = new Uint16Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      table[i * width + j] = a[i] === b[j]
        ? table[(i + 1) * width + j + 1] + 1
        : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
    }
  }
  for (let i = 0, j = 0; i < n && j < m;) {
    if (a[i] === b[j]) { keepA[i] = 1; keepB[j] = 1; i += 1; j += 1; }
    else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) i += 1;
    else j += 1;
  }
  return [keepA, keepB];
}

// Character ranges of the tokens not marked as kept. Whitespace between two changed tokens is
// absorbed so "foo bar" -> "baz qux" reads as one change, not two.
function changedSpans(tokens, keep) {
  const spans = [];
  let offset = 0;
  let open = null;
  for (let i = 0; i < tokens.length; i += 1) {
    const length = tokens[i].length;
    const changed = !keep[i];
    const bridge = !changed && open && BLANK.test(tokens[i]) && i + 1 < tokens.length && !keep[i + 1];
    if (changed || bridge) {
      if (!open) open = [offset, offset + length];
      else open[1] = offset + length;
    } else if (open) {
      spans.push(open);
      open = null;
    }
    offset += length;
  }
  if (open) spans.push(open);
  return spans;
}

const MAX_CELLS = 60_000;
const MAX_CHARS = 2_000;
const MIN_SIMILARITY = 0.3;

// Returns { a: [[from,to]], b: [[from,to]], similarity }. Spans are empty when the two lines are
// too different for word highlighting to help.
export function diffWords(a, b) {
  const none = (similarity) => ({ a: [], b: [], similarity });
  if (a === b) return none(1);
  if (a.length > MAX_CHARS || b.length > MAX_CHARS) return trimmedDiff(a, b);
  const ta = tokenize(a);
  const tb = tokenize(b);
  let head = 0;
  while (head < ta.length && head < tb.length && ta[head] === tb[head]) head += 1;
  let tail = 0;
  while (tail < ta.length - head && tail < tb.length - head && ta[ta.length - 1 - tail] === tb[tb.length - 1 - tail]) tail += 1;
  const midA = ta.slice(head, ta.length - tail);
  const midB = tb.slice(head, tb.length - tail);
  const keepA = new Uint8Array(ta.length);
  const keepB = new Uint8Array(tb.length);
  for (let i = 0; i < ta.length; i += 1) if (i < head || i >= ta.length - tail) keepA[i] = 1;
  for (let i = 0; i < tb.length; i += 1) if (i < head || i >= tb.length - tail) keepB[i] = 1;
  if (midA.length && midB.length && midA.length * midB.length <= MAX_CELLS) {
    const [ka, kb] = lcsMarks(midA, midB);
    for (let i = 0; i < ka.length; i += 1) if (ka[i]) keepA[head + i] = 1;
    for (let i = 0; i < kb.length; i += 1) if (kb[i]) keepB[head + i] = 1;
  }
  const shared = ta.reduce((n, token, i) => n + (keepA[i] ? inkLength(token) : 0), 0);
  const total = sumInk(ta) + sumInk(tb);
  const similarity = total ? (2 * shared) / total : 1;
  if (similarity < MIN_SIMILARITY) return none(similarity);
  return { a: changedSpans(ta, keepA), b: changedSpans(tb, keepB), similarity };
}

// Very long lines (minified code): only the common prefix and suffix are cheap enough.
function trimmedDiff(a, b) {
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1;
  const similarity = (2 * (head + tail)) / (a.length + b.length || 1);
  if (similarity < MIN_SIMILARITY) return { a: [], b: [], similarity };
  return {
    a: a.length > head + tail ? [[head, a.length - tail]] : [],
    b: b.length > head + tail ? [[head, b.length - tail]] : [],
    similarity,
  };
}

// Cheap similarity used to decide which removed line corresponds to which added line.
function bag(text) {
  const counts = new Map();
  let size = 0;
  const limit = text.length > 400 ? text.slice(0, 400) : text;
  for (const token of tokenize(limit)) {
    if (BLANK.test(token)) continue;
    counts.set(token, (counts.get(token) || 0) + 1);
    size += 1;
  }
  return { counts, size };
}

export function similarity(a, b) {
  return bagSimilarity(bag(a), bag(b));
}

function bagSimilarity(a, b) {
  if (!a.size && !b.size) return 1;
  if (!a.size || !b.size) return 0;
  const [small, large] = a.counts.size <= b.counts.size ? [a, b] : [b, a];
  let shared = 0;
  for (const [token, n] of small.counts) shared += Math.min(n, large.counts.get(token) || 0);
  return (2 * shared) / (a.size + b.size);
}

const PAIR_THRESHOLD = 0.35;
const POSITIONAL_LINES = 2000;

// Order-preserving alignment of removed and added lines: returns [[delIndex, addIndex]].
export function pairLines(dels, adds) {
  const n = dels.length;
  const m = adds.length;
  if (!n || !m) return [];
  // A rewritten file: comparing lines would cost more than it tells. Pair them in order; the
  // word diff still marks nothing on lines that have nothing in common.
  if (Math.min(n, m) > POSITIONAL_LINES) return Array.from({ length: Math.min(n, m) }, (_, i) => [i, i]);
  const da = dels.map(bag);
  const ab = adds.map(bag);
  if (n * m > 10_000) return greedyPairs(da, ab);
  const width = m + 1;
  const score = new Float64Array((n + 1) * width);
  const sims = new Float64Array(n * m);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      const s = bagSimilarity(da[i], ab[j]);
      sims[i * m + j] = s;
      let best = Math.max(score[(i + 1) * width + j], score[i * width + j + 1]);
      // The small bias keeps the first of two equally good candidates on top.
      if (s >= PAIR_THRESHOLD) best = Math.max(best, score[(i + 1) * width + j + 1] + s + 1e-6 * (n - i));
      score[i * width + j] = best;
    }
  }
  const pairs = [];
  for (let i = 0, j = 0; i < n && j < m;) {
    const s = sims[i * m + j];
    if (s >= PAIR_THRESHOLD && score[i * width + j] === score[(i + 1) * width + j + 1] + s + 1e-6 * (n - i)) {
      pairs.push([i, j]);
      i += 1;
      j += 1;
    } else if (score[(i + 1) * width + j] >= score[i * width + j + 1]) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return pairs;
}

function greedyPairs(dels, adds) {
  const pairs = [];
  let from = 0;
  for (let i = 0; i < dels.length && from < adds.length; i += 1) {
    let best = -1;
    let bestScore = PAIR_THRESHOLD;
    for (let j = from; j < Math.min(adds.length, from + 24); j += 1) {
      const s = bagSimilarity(dels[i], adds[j]);
      if (s > bestScore || (s === bestScore && best < 0)) { best = j; bestScore = s; }
    }
    if (best >= 0) { pairs.push([i, best]); from = best + 1; }
  }
  return pairs;
}

// Side-by-side rows for one change block: paired lines share a row, the unpaired lines between
// two pairs are placed side by side and the shorter side is padded with null.
export function alignRows(dels, adds, pairs) {
  const rows = [];
  let i = 0;
  let j = 0;
  const flush = (toI, toJ) => {
    const count = Math.max(toI - i, toJ - j);
    for (let k = 0; k < count; k += 1) {
      rows.push({ left: i + k < toI ? dels[i + k] : null, right: j + k < toJ ? adds[j + k] : null });
    }
  };
  for (const [pi, pj] of pairs) {
    flush(pi, pj);
    rows.push({ left: dels[pi], right: adds[pj] });
    i = pi + 1;
    j = pj + 1;
  }
  flush(dels.length, adds.length);
  return rows;
}
