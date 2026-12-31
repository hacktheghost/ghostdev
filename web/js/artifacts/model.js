// Artifacts without a page: which version shows, what is new, and what a link's address is.

export const latest = (a) => a.versions[a.versions.length - 1];

/** The version to show: the one asked for while it exists, else the newest. */
export const pickVersion = (a, wanted) => a.versions.find((v) => v.n === wanted) || latest(a);

/** Those of a workspace, the last published first. */
export const ofWorkspace = (list, ws) => list.filter((a) => a.workspaceId === ws).sort((a, b) => latest(b).at - latest(a).at);

/** `seen`: { artifact id: newest version the user has looked at }. */
export const isNew = (a, seen) => (seen[a.id] || 0) < latest(a).n;

/** `seen` after looking at version n, without the artifacts that are gone. */
export function markSeen(seen, list, id, n) {
  const out = {};
  for (const a of list) if (seen[a.id]) out[a.id] = seen[a.id];
  out[id] = Math.max(out[id] || 0, n);
  return out;
}

// HTML runs its scripts; the pages the server writes have none and may open their links in a tab.
// Never allow-same-origin: the page would be in ghostdev's own origin.
export const sandboxFor = (kind) => (kind === 'html' || kind === 'site' ? 'allow-scripts' : 'allow-popups allow-popups-to-escape-sandbox');

/** The address to give to somebody: at the public origin the server was told, or where the app is open. */
export const shareUrl = (path, origin, base) => new URL('api/' + path, origin ? origin.replace(/\/*$/, '/') : base).href;

export function isLoopback(url) {
  const { hostname } = new URL(url);
  return hostname === 'localhost' || hostname === '[::1]' || /^127(\.\d+){3}$/.test(hostname);
}

/** The key of the sentence for a refusal of the server, or null when there is none. */
export function errorKey(error, has) {
  const code = String(error?.data?.code || '');
  if (!code.startsWith('artifacts.')) return null;
  const key = 'ar_e_' + code.slice('artifacts.'.length);
  return has(key) ? key : null;
}
