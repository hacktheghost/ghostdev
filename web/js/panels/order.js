// The order of the panel tabs: the user's, and for what they never moved the default one, which
// does not depend on which panel happened to load first.
const DEFAULT = ['changes', 'files', 'search', 'preview', 'agent-browser', 'database', 'artifacts', 'messages', 'info'];

export function ordered(ids, chosen) {
  const wanted = Array.isArray(chosen) ? chosen : [];
  const place = (id) => { const at = DEFAULT.indexOf(id); return at < 0 ? DEFAULT.length : at; };
  const out = wanted.filter((id) => ids.includes(id));
  // A panel the user's order does not know goes after the one that precedes it by default.
  for (const id of ids.filter((x) => !out.includes(x)).sort((a, b) => place(a) - place(b))) {
    const before = out.findLastIndex((x) => place(x) <= place(id));
    out.splice(before + 1, 0, id);
  }
  return out;
}

export function moved(ids, id, by) {
  const from = ids.indexOf(id), to = from + by;
  if (from < 0 || to < 0 || to >= ids.length) return ids;
  const out = [...ids];
  out.splice(to, 0, ...out.splice(from, 1));
  return out;
}
