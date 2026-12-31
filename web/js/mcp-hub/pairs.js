// NAME=value lines, as typed for variables and headers. A name alone keeps the stored value (null).
export const printPairs = (names) => (names || []).join('\n');
export function parsePairs(text) {
  const out = {};
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const at = line.indexOf('=');
    if (at < 0) out[line] = null;
    else out[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return out;
}
