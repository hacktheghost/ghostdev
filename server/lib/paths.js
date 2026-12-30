'use strict';
// Path confinement: every path is checked *after resolving symlinks*.
const fs = require('fs');
const P = require('path');
const { HttpError } = require('./http');

const fsp = fs.promises;

// fs.realpathSync as fs.promises.realpath answers. On Windows the two differ: only the system's
// own lookup turns an 8.3 short name (C:\Users\RUNNER~1) into the long one, and a root resolved
// one way would never contain a path resolved the other way.
const realpathSync = (path, { platform = process.platform } = {}) => (platform === 'win32' ? fs.realpathSync.native(path) : fs.realpathSync(path));

const badPath = () => new HttpError(400, 'bad path', { code: 'fs.badPath', params: {} });

// Names Windows gives a meaning of its own, whatever folder they are in: a device (also with
// spaces before an extension, or superscript COM/LPT digits), or a name with trailing dots/spaces.
const WIN_DEVICE = /^(con|prn|aux|nul|com[1-9\u00b2\u00b3\u00b9]|lpt[1-9\u00b2\u00b3\u00b9]|conin\$|conout\$) *(\.|$)/i;
// Characters Win32 refuses in any file or folder name (lstat would fail with EINVAL).
const WIN_ILLEGAL = /[<>:"|?*\x00-\x1f]/;
const winReserved = (segment) => WIN_DEVICE.test(segment) || /[. ]$/.test(segment);

// A path relative to a root, with "/" between segments and no way up. On Windows "\" is a
// separator too, ":" names a drive or stream, and WIN_ILLEGAL characters are refused by the OS.
function cleanRel(rel, { platform = process.platform } = {}) {
  rel = String(rel == null ? '' : rel);
  if (rel.includes('\0')) throw badPath();
  const win = platform === 'win32';
  if (win && (rel.includes('\\') || WIN_ILLEGAL.test(rel))) throw badPath();
  const clean = P.posix.normalize('/' + rel).replace(/^\/+|\/+$/g, '');
  if (win && clean && clean.split('/').some(winReserved)) throw badPath();
  return clean;
}

function normInside(p, win) {
  let s = String(p);
  if (win) {
    s = s.replace(/\//g, '\\');
    // Extended-length prefixes (long paths, realpath.native) refer to the same path.
    if (/^\\\\\?\\unc\\/i.test(s)) s = '\\\\' + s.slice(8);
    else if (/^\\\\\?\\[a-z]:/i.test(s)) s = s.slice(4);
    s = P.win32.normalize(s).toLowerCase();
    return s.length > 1 && !/^[a-z]:\\$/.test(s) && !/^\\+$/.test(s) ? s.replace(/\\+$/, '') : s;
  }
  s = P.posix.normalize(s);
  return s.length > 1 ? s.replace(/\/+$/, '') : s;
}

// Whether `abs` is `root` or below it; both are absolute paths. Windows compares without case,
// with either slash, and across \\?\ and \\?\UNC\ extended prefixes.
function inside(root, abs, { platform = process.platform, sep = platform === 'win32' ? '\\' : '/' } = {}) {
  const win = platform === 'win32';
  root = normInside(root, win);
  abs = normInside(abs, win);
  return abs === root || abs.startsWith(root.endsWith(sep) ? root : root + sep);
}

// `abs` relative to `root`, in the form cleanRel() takes: "/" between segments on every
// platform (path.relative answers with "\\" on Windows, which cleanRel refuses).
const relIn = (root, abs, path = P) => path.relative(root, abs).split(path.sep).join('/');

// What the interface shows for a file a tool names: relative to `root`, with "/" on every platform,
// when `file` is an absolute path below it; else null.
function relBelow(root, file, path = P) {
  const rel = root && path.isAbsolute(file) ? path.relative(root, file) : '';
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : null;
}

// Folders of the state directory that hold keys and sign-ins (protect). They usually lie inside
// the files root, which is the home directory by default, and nothing that answers over HTTP may
// reach into them: not to read, and not to move or rename a folder that contains them either.
const guarded = new Set();
function protect(dir) { guarded.add(realpathSoft(dir)); }
// Only Linux file systems can be trusted to tell "Secrets" from "secrets".
const fold = (p) => (process.platform === 'linux' ? p : p.toLowerCase());
const isPrivate = (abs) => [...guarded].some((dir) => inside(fold(dir), fold(abs)));
const holdsPrivate = (abs) => [...guarded].some((dir) => inside(fold(abs), fold(dir)));
const privatePath = () => new HttpError(403, 'this folder holds keys and sign-ins of ghostdev and is not shown', { code: 'fs.private', params: {} });

// Real path of `rel` (it, or its nearest existing ancestor, is resolved). Throws if outside.
// `allowed(real)`: where a link may lead, when that is more than `root` (roots.js).
async function resolveIn(root, rel, { allowed = (real) => inside(root, real) } = {}) {
  let cur = P.join(root, cleanRel(rel));
  const missing = [];
  for (;;) {
    try { await fsp.lstat(cur); break; }
    catch (e) {
      if (e.code !== 'ENOENT' || cur === P.dirname(cur)) throw e;
      missing.unshift(P.basename(cur));
      cur = P.dirname(cur);
    }
  }
  let real;
  try { real = await fsp.realpath(cur); }
  catch (e) { throw new HttpError(403, 'broken or looping symlink', { code: 'fs.brokenLink', params: {} }); } // never write through it
  if (!allowed(real)) throw new HttpError(403, 'path is outside the files root', { code: 'fs.outsideRoot', params: {} });
  const abs = P.join(real, ...missing);
  if (isPrivate(abs)) throw privatePath();
  return abs;
}

// Same, but the final component is NOT followed (delete/rename/move act on the link itself).
async function resolveEntry(root, rel, options) {
  const clean = cleanRel(rel);
  if (!clean) throw new HttpError(400, 'cannot modify the files root', { code: 'fs.isRoot', params: {} });
  const abs = P.join(await resolveIn(root, P.posix.dirname(clean), options), P.posix.basename(clean));
  if (isPrivate(abs) || holdsPrivate(abs)) throw privatePath();
  return abs;
}

async function resolveDir(root, rel, options) {
  const dir = await resolveIn(root, rel, options);
  if (!(await fsp.stat(dir)).isDirectory()) throw new HttpError(400, 'not a directory', { code: 'fs.notDirectory', params: {} });
  return dir;
}

// `input` is absolute or relative to `root`; returns the real path of a directory inside it.
async function confineDir(root, input) {
  if (typeof input !== 'string' || !input || input.includes('\0')) throw new HttpError(400, 'path required', { code: 'fs.pathRequired', params: {} });
  let real;
  try { real = await fsp.realpath(P.resolve(root, input)); }
  catch (e) { throw new HttpError(e.code === 'ENOENT' ? 404 : 400, 'folder not found', { code: 'fs.folderNotFound', params: {} }); }
  if (!inside(root, real)) throw new HttpError(403, 'path is outside the files root', { code: 'fs.outsideRoot', params: {} });
  if (isPrivate(real)) throw privatePath();
  if (!(await fsp.stat(real)).isDirectory()) throw new HttpError(400, 'not a directory', { code: 'fs.notDirectory', params: {} });
  return real;
}

// Real path of the nearest existing ancestor, with the missing part appended (startup only).
function realpathSoft(path) {
  let cur = P.resolve(path);
  const missing = [];
  while (!fs.existsSync(cur) && cur !== P.dirname(cur)) {
    missing.unshift(P.basename(cur));
    cur = P.dirname(cur);
  }
  try { cur = realpathSync(cur); } catch (e) { /* keep the unresolved path */ }
  return P.join(cur, ...missing);
}

async function lstatOrNull(p) {
  try { return await fsp.lstat(p); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}

// One file or folder name. Windows: the rules of a path segment in cleanRel().
function safeName(n, { platform = process.platform } = {}) {
  n = typeof n === 'string' ? n.trim() : '';
  const bad = !n || n === '.' || n === '..' || /[/\\\0]/.test(n) || Buffer.byteLength(n) > 255 ||
    (platform === 'win32' && (WIN_ILLEGAL.test(n) || winReserved(n)));
  if (bad) throw new HttpError(400, 'invalid name', { code: 'fs.badName', params: {} });
  return n;
}

module.exports = { cleanRel, inside, relIn, relBelow, resolveIn, resolveEntry, resolveDir, confineDir, realpathSoft, realpathSync, lstatOrNull, safeName, protect, isPrivate, WIN_DEVICE };
