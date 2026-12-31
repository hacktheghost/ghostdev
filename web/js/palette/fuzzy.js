// Fuzzy matching for the command palette. Positions index the original string.
const foldChar = (c) => (c.normalize('NFD')[0] || c).toLowerCase()[0] || c;
export const foldKeepLength = (s) => {
  let out = '';
  for (let i = 0; i < s.length; i++) out += foldChar(s[i]);
  return out;
};

const SEPARATOR = /[\s\-_./:·\\|()[\]]/;
const startsWord = (text, i) => i === 0 || SEPARATOR.test(text[i - 1]) || (text[i] !== text[i].toLowerCase() && text[i - 1] === text[i - 1].toLowerCase());

const CONSECUTIVE = 6;
const WORD = 8;
const GAP = 0.15;

// Best placement of one token as a subsequence: { score, positions } or null.
function place(token, text, folded) {
  const n = token.length;
  const m = folded.length;
  if (!n || n > m) return null;
  let previous = new Array(m).fill(-Infinity);
  const from = [];
  for (let i = 0; i < n; i++) {
    const current = new Array(m).fill(-Infinity);
    const back = new Array(m).fill(-1);
    let best = -Infinity; // max of previous[k] + GAP * k over k < j - 1
    let bestAt = -1;
    for (let j = 0; j < m; j++) {
      if (i > 0 && j >= 2 && previous[j - 2] + GAP * (j - 2) > best) {
        best = previous[j - 2] + GAP * (j - 2);
        bestAt = j - 2;
      }
      if (folded[j] !== token[i]) continue;
      const bonus = 1 + (startsWord(text, j) ? WORD : 0);
      if (i === 0) {
        current[j] = bonus - Math.min(3, j * 0.1);
        continue;
      }
      const chained = j > 0 ? previous[j - 1] + CONSECUTIVE : -Infinity;
      const jumped = best - GAP * (j - 1);
      if (chained === -Infinity && jumped === -Infinity) continue;
      if (chained >= jumped) {
        current[j] = chained + bonus;
        back[j] = j - 1;
      } else {
        current[j] = jumped + bonus;
        back[j] = bestAt;
      }
    }
    from.push(back);
    previous = current;
  }
  let end = -1;
  for (let j = 0; j < m; j++) if (previous[j] > (end < 0 ? -Infinity : previous[end])) end = j;
  if (end < 0) return null;
  const positions = [];
  for (let i = n - 1, j = end; i >= 0; j = from[i][j], i--) positions.unshift(j);
  return { score: previous[end], positions };
}

// Every word of the query must match somewhere in the text, in any order.
export function fuzzy(query, text) {
  const folded = foldKeepLength(text);
  const tokens = foldKeepLength(query).split(/\s+/).filter(Boolean);
  if (!tokens.length) return { score: 0, positions: [] };
  let score = 0;
  const positions = new Set();
  for (const token of tokens) {
    const found = place(token, text, folded);
    if (!found) return null;
    score += found.score;
    found.positions.forEach((p) => positions.add(p));
  }
  if (folded.startsWith(tokens.join(' '))) score += 12;
  // Shorter texts are the more exact match.
  score -= text.length * 0.02;
  return { score, positions: [...positions].sort((a, b) => a - b) };
}
