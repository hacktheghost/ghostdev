// The folder browser without its page: paths of the server's system (this may be another one),
// what is listed, and where the keyboard goes. Pure: runs under node.
import { fold } from '../core/format.js';

const windows = (path) => /^[a-z]:|^\\\\/i.test(path);
export const isAbsolute = (path) => /^(\/|[a-z]:[\\/]|\\\\)/i.test(path);

/** The folders down to `path`: [{ name, path }], the first being the top of its drive. */
export function crumbsOf(path) {
  if (!isAbsolute(path)) return [];
  const win = windows(path), sep = win ? '\\' : '/';
  const full = win ? path.replace(/\//g, '\\') : path;
  // A share of the network (\\server\share) has nothing above it.
  const top = win ? /^(\\\\[^\\]+\\[^\\]+|[a-z]:)\\?/i.exec(full)?.[1] : '';
  if (top === undefined) return [];
  const crumbs = [{ name: top || '/', path: top + sep }];
  let at = top;
  for (const name of full.slice(top.length).split(sep).filter(Boolean)) {
    at += sep + name;
    crumbs.push({ name, path: at });
  }
  return crumbs;
}
export const parentOf = (path) => crumbsOf(path).at(-2)?.path || null;

const plain = (path) => crumbsOf(path).at(-1)?.path || path;
export const sameFolder = (a, b) => {
  const [x, y] = [plain(a), plain(b)];
  return windows(x) ? x.toLowerCase() === y.toLowerCase() : x === y;
};

/** The crumbs from the first of `places` on: what is above an allowed folder cannot be opened. */
export function crumbsWithin(path, places) {
  const crumbs = crumbsOf(path);
  const from = crumbs.findIndex((c) => places.some((p) => sameFolder(p.path, c.path)));
  return from < 0 ? crumbs.slice(-1) : crumbs.slice(from);
}

/** The folders whose name has `query` in it; those that start with it first. */
export function matching(folders, query) {
  const wanted = fold(query.trim());
  if (!wanted) return folders;
  const starts = (f) => fold(f.name).startsWith(wanted);
  const found = folders.filter((f) => fold(f.name).includes(wanted));
  return [...found.filter(starts), ...found.filter((f) => !starts(f))];
}

/** Which row a key leads to; null for a key that moves nothing. at: -1 while none is active. */
export function moved(key, at, count, page = 10) {
  if (!count) return null;
  const to = { ArrowDown: at + 1, ArrowUp: at < 0 ? count - 1 : at - 1, PageDown: Math.max(at, 0) + page, PageUp: at - page }[key];
  return to === undefined ? null : Math.max(0, Math.min(to, count - 1));
}
