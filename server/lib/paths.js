'use strict';
// Path confinement: every path is checked *after resolving symlinks*.
const fs = require('fs');
const P = require('path');
const { HttpError } = require('./http');

const fsp = fs.promises;

function cleanRel(rel) {
  rel = String(rel == null ? '' : rel);
  if (rel.includes('\0')) throw new HttpError(400, 'bad path', { code: 'fs.badPath', params: {} });
  return P.posix.normalize('/' + rel).replace(/^\/+|\/+$/g, '');
}

const inside = (root, abs) => abs === root || abs.startsWith(root.endsWith(P.sep) ? root : root + P.sep);

// Real path of `rel` (it, or its nearest existing ancestor, is resolved). Throws if outside.
async function resolveIn(root, rel) {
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
  if (!inside(root, real)) throw new HttpError(403, 'path is outside the files root', { code: 'fs.outsideRoot', params: {} });
  return P.join(real, ...missing);
}

// Same, but the final component is NOT followed (delete/rename/move act on the link itself).
async function resolveEntry(root, rel) {
  const clean = cleanRel(rel);
  if (!clean) throw new HttpError(400, 'cannot modify the files root', { code: 'fs.isRoot', params: {} });
  return P.join(await resolveIn(root, P.posix.dirname(clean)), P.posix.basename(clean));
}

async function resolveDir(root, rel) {
  const dir = await resolveIn(root, rel);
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
  try { cur = fs.realpathSync(cur); } catch (e) { /* keep the unresolved path */ }
  return P.join(cur, ...missing);
}

async function lstatOrNull(p) {
  try { return await fsp.lstat(p); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}

function safeName(n) {
  n = typeof n === 'string' ? n.trim() : '';
  if (!n || n === '.' || n === '..' || /[/\\\0]/.test(n) || Buffer.byteLength(n) > 255) throw new HttpError(400, 'invalid name', { code: 'fs.badName', params: {} });
  return n;
}

module.exports = { cleanRel, inside, resolveIn, resolveEntry, resolveDir, confineDir, realpathSoft, lstatOrNull, safeName };
