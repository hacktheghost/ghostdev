'use strict';
// Every path that comes from a client goes through here before git or the filesystem sees it.
const fsp = require('fs').promises;
const P = require('path');

const MAX_PATHS = 10000;

const inside = (root, abs) => abs === root || abs.startsWith(root.endsWith(P.sep) ? root : root + P.sep);
// What git stores for a symbolic link. Windows keeps the target with "\\"; git writes "/".
const linkText = (target, platform = process.platform) => (platform === 'win32' ? target.replace(/\\/g, '/') : target);
const literal = (path) => `:(literal)${path}`;

// Returns `value` (relative to the repository root, "/" separated) or throws.
// git names paths with "/" on every system. On Windows "\" is a separator too and ":" names a
// drive or a stream, so "\etc", "..\x" or "C:x" would be read as somewhere else by the file
// system (and "\etc" is one ordinary name to the split below): refused there. No file of a
// repository checked out on Windows has such a name.
function cleanPath(fail, value, { platform = process.platform } = {}) {
  if (typeof value !== 'string' || !value || value.includes('\0') || value.length > 4096) throw fail(400, 'invalid path');
  const rel = value.endsWith('/') ? value.slice(0, -1) : value;
  const parts = rel.split('/');
  if (parts.some((s) => s === '' || s === '.' || s === '..')) throw fail(403, 'path must stay inside the repository');
  if (platform === 'win32' && /[\\:]/.test(rel)) throw fail(403, 'path must stay inside the repository');
  if (parts.some((s) => s.toLowerCase() === '.git')) throw fail(403, 'paths inside .git are off limits');
  return rel;
}

// Refuses a path whose directories lead out of the repository through a symlink. The last
// component is not followed: git and discard act on the link itself. Returns the absolute path.
async function confine(fail, root, rel) {
  let dir = P.dirname(P.join(root, rel));
  for (;;) {
    let real;
    try { real = await fsp.realpath(dir); }
    catch (e) {
      if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw fail(403, 'path cannot be resolved');
      dir = P.dirname(dir); // deleted files: check the nearest directory that exists
      continue;
    }
    if (!inside(root, real)) throw fail(403, 'path leads outside the repository');
    return P.join(root, rel);
  }
}

async function clientPath(repo, value) {
  const rel = cleanPath(repo.fail, value);
  await confine(repo.fail, repo.root, rel);
  return rel;
}

async function clientPaths(repo, values) {
  if (!Array.isArray(values) || !values.length || values.length > MAX_PATHS) throw repo.fail(400, 'paths must be a non-empty list');
  const paths = [];
  for (const value of values) paths.push(await clientPath(repo, value));
  return paths;
}

async function lstatOrNull(path) {
  try { return await fsp.lstat(path); }
  catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null; throw e; }
}

// A work tree file can be deleted or replaced at any moment. Whatever fails because it is gone,
// git included, is "no such file"; one that was only replaced is read a second time.
async function whilePresent(fail, abs, work) {
  for (let attempt = 1; ; attempt++) {
    try { return await work(); }
    catch (e) {
      if (!(await lstatOrNull(abs))) throw fail(404, 'no such file');
      if (attempt === 2) throw e;
    }
  }
}

module.exports = { inside, linkText, literal, cleanPath, confine, clientPath, clientPaths, lstatOrNull, whilePresent };
