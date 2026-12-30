// Paths as the file explorer names them: relative to the main root ("code/app"), or, in another
// allowed folder, "//<root id>/<path>" (server/lib/roots.js). Pure: runs under node.
const ID = /^\/\/(r[0-9a-f]{10})(?=\/|$)\/?/;

/** Windows paths come with "\" and without a case. */
const windows = (path) => /^[a-z]:|^\\\\/i.test(path);
const trimEnd = (path) => path.replace(windows(path) ? /[\\/]+$/ : /\/+$/, '');

// `path` below `root`: '' for the root itself, null outside.
function below(root, path) {
  const base = trimEnd(root), full = trimEnd(path);
  const win = windows(root);
  const same = win ? (s) => s.replace(/\//g, '\\').toLowerCase() : (s) => s;
  if (same(full) === same(base)) return '';
  if (!same(full).startsWith(same(base) + (win ? '\\' : '/'))) return null;
  const rest = full.slice(base.length + 1);
  return win ? rest.replace(/\\/g, '/') : rest;
}

/** The allowed folder a path of the explorer is in: '' for the main one. */
export const rootOf = (rel) => ID.exec(rel)?.[0].replace(/\/$/, '') || '';

/** The real path. `info`: { root, roots: [{ id, path }] }. */
export function toAbsolute(info, rel) {
  const m = ID.exec(rel);
  const root = m ? info.roots.find((r) => r.id === m[1])?.path : info.root;
  if (!root) return rel || '/';
  const rest = m ? rel.slice(m[0].length) : rel;
  if (!rest) return root;
  return windows(root) ? trimEnd(root) + '\\' + rest.replace(/\//g, '\\') : trimEnd(root) + '/' + rest;
}

/** What the explorer calls a real path; null outside every allowed folder. */
export function toRelative(info, path) {
  if (!path || !info.root) return null;
  const main = below(info.root, path);
  if (main !== null) return main;
  for (const r of [...info.roots].sort((a, b) => b.path.length - a.path.length)) {
    const rest = below(r.path, path);
    if (rest !== null) return '//' + r.id + (rest && '/' + rest);
  }
  return null;
}

/** The last part of a path somebody typed, on any system. */
export const baseName = (path) => trimEnd(String(path).trim()).split(windows(path) ? /[\\/]/ : '/').pop() || path;
