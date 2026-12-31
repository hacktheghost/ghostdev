'use strict';
// Which files make up the harness, and reading and writing them without leaving the project (user
// files and the project's parent folders: without leaving the files root).
const fs = require('fs');
const P = require('path');
const crypto = require('crypto');
const { renameRetry } = require('../../lib/util');
const { inside, lstatOrNull } = require('../../lib/paths');

const fsp = fs.promises;
const MEMORY = new Set(['CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md']);
const SKIPPED = new Set(['node_modules', 'vendor', 'dist', 'build', 'target', 'out', 'coverage', '__pycache__', 'venv']);
const MAX_DOC = 1 << 20;
const WALK_DIRS = 3000;
const WALK_DEPTH = 6;
const LIST_CAP = 300;
const NOFOLLOW = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;

const hashOf = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 32);

// The kind of a path inside a .claude directory.
function inConfigDir(sub) {
  const head = sub[0], name = sub[sub.length - 1], md = name.endsWith('.md');
  if (sub.some((part) => part.startsWith('.'))) return null; // .env, .trash, ...
  if (sub.length === 1) {
    if (name === 'CLAUDE.md' || name === 'AGENTS.md') return 'memory';
    return name === 'settings.json' || name === 'settings.local.json' ? 'settings' : null;
  }
  if (head === 'rules' || head === 'agents' || head === 'commands') return md ? head.slice(0, -1) : null;
  if (head === 'hooks') return 'script';
  if (head === 'skills' && sub.length >= 3 && sub[1] !== 'synced') return sub.length === 3 && name === 'SKILL.md' ? 'skill' : 'skill-file';
  return null;
}

// What a client path names: { path, scope, kind, rest, up } or null when it is not a harness file.
// "~/.claude/…" is the user's configuration, "../CLAUDE.md" a memory file above the project.
// Windows: "\" separates too and ":" names a drive or a stream, so a segment such as "..\..\x"
// would lead elsewhere while passing as one name here.
function classify(path, { platform = process.platform } = {}) {
  if (typeof path !== 'string' || !path || path.length > 1024 || /[\0\r\n]/.test(path)) return null;
  if (platform === 'win32' && /[\\:]/.test(path)) return null;
  const user = path.startsWith('~/.claude/');
  let rest = user ? path.slice('~/.claude/'.length) : path;
  let up = 0;
  while (!user && rest.startsWith('../')) { up++; rest = rest.slice(3); }
  const parts = rest.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..' || part === '.git')) return null;
  const name = parts[parts.length - 1];
  const of = (kind, scope) => (kind ? { path, kind, scope, rest, up } : null);

  if (up) return of(MEMORY.has(name) && (parts.length === 1 || (parts.length === 2 && parts[0] === '.claude')) && 'memory', 'parent');
  if (user) {
    // Claude Code reads neither of these at user level.
    const unread = parts.length === 1 && (name === 'AGENTS.md' || name === 'settings.local.json');
    return of(!unread && inConfigDir(parts), 'user');
  }
  if (rest === '.mcp.json') return of('mcp', 'project');
  // The project skills of the other agents (mcp-agents.js), which plugins put there.
  if (parts[0] === '.agents') {
    const kind = parts[1] === 'skills' && parts.length >= 4 && !parts.slice(1).some((part) => part.startsWith('.')) ? inConfigDir(parts.slice(1)) : null;
    return of(kind, 'project');
  }
  const at = parts.indexOf('.claude');
  const above = parts.slice(0, at < 0 ? -1 : at);
  if (above.some((part) => part.startsWith('.') || SKIPPED.has(part))) return null;
  const scope = name === 'CLAUDE.local.md' || name === 'settings.local.json' ? 'local' : 'project';
  if (at < 0) return of(MEMORY.has(name) && 'memory', scope);
  const sub = parts.slice(at + 1);
  const kind = sub.length ? inConfigDir(sub) : null;
  // Below the root only instructions and skills load (on demand), not settings or agents.
  return of(!above.length || ['memory', 'rule', 'skill', 'skill-file'].includes(kind) ? kind : null, scope);
}

// The user's own configuration reached through another name (a project that is the home folder or
// ~/.claude itself, or a link): only the user scope, with its own permission, may touch it.
const USERS = new Set(['CLAUDE.md', 'settings.json', 'rules', 'skills', 'agents', 'commands', 'hooks']);
// The same for the other agents: in the home folder these are the user's, not a project's.
const USER_DIRS = ['.agents', '.codex', '.gemini', '.qwen', '.pi', '.kiro'];

function isUsers(ctx, real) {
  if (ctx.claudeJson && real === ctx.claudeJson) return true;
  if (ctx.home && USER_DIRS.some((dir) => inside(P.join(ctx.home, dir), real))) return true;
  if (!ctx.userDir || !inside(ctx.userDir, real)) return false;
  const top = P.relative(ctx.userDir, real).split(P.sep)[0];
  return top === '' || USERS.has(top);
}

const baseOf = (ctx, info) => (info.scope === 'user' ? ctx.userDir : P.resolve(ctx.root, './' + '../'.repeat(info.up)));
const allowedOf = (ctx, info) => (info.scope === 'user' ? ctx.userRoot : info.scope === 'parent' ? ctx.projectRoot : ctx.root);

// Where `abs` really is: every symlink resolved, a missing tail appended. Null for a dangling or
// looping link, which must not be written through.
async function realTarget(abs) {
  let current = abs;
  const missing = [];
  for (;;) {
    try { await fsp.lstat(current); break; }
    catch (e) {
      if ((e.code !== 'ENOENT' && e.code !== 'ENOTDIR') || current === P.dirname(current)) return null;
      missing.unshift(P.basename(current));
      current = P.dirname(current);
    }
  }
  try { return P.join(await fsp.realpath(current), ...missing); }
  catch (e) { return null; }
}

// Where the folder of a script ("hooks") or of a supporting file (its skill) really is, or null.
function ownFolder(ctx, info) {
  const parts = info.rest.split('/');
  const top = info.scope === 'user' ? 0 : parts[0] === '.agents' ? 1 : parts.indexOf('.claude') + 1; // of "hooks" or "skills"
  return realTarget(P.join(baseOf(ctx, info), ...parts.slice(0, top + (info.kind === 'script' ? 1 : 2))));
}

// { abs, real, external }: `external` means the file must not be read or written.
async function resolve(ctx, info) {
  const abs = P.join(baseOf(ctx, info), info.rest);
  const allowed = allowedOf(ctx, info);
  const real = await realTarget(abs);
  let external = !real || !inside(allowed, real) || real.split(P.sep).includes('.git') || (info.scope !== 'user' && isUsers(ctx, real));
  if (!external && info.kind !== 'script' && info.kind !== 'skill-file') {
    external = P.extname(real) !== P.extname(abs); // a link may not turn a document into another file
  } else if (!external) {
    // Scripts and supporting files stay inside their own folder.
    const dir = await ownFolder(ctx, info);
    external = !dir || !inside(allowed, dir) || !inside(dir, real);
  }
  return { abs, real, external };
}

// The entry `rest` (a file, folder or link) for moving it: its folder is resolved, it is not.
async function entryOf(ctx, info, rest = info.rest) {
  const abs = P.join(baseOf(ctx, info), rest);
  const parent = await realTarget(P.dirname(abs));
  const real = parent && P.join(parent, P.basename(abs));
  let external = !real || !inside(allowedOf(ctx, info), real) || real.split(P.sep).includes('.git') ||
    (info.scope !== 'user' && isUsers(ctx, real));
  if (!external && (info.kind === 'script' || info.kind === 'skill-file')) {
    // As in resolve: a folder that is a link must not lead a script's path to another folder's file.
    const dir = await ownFolder(ctx, info);
    external = !dir || !inside(allowedOf(ctx, info), dir) || !inside(dir, real);
  }
  return { abs, real, external };
}

const outside = (ctx) => ctx.fail(403, 'this file is a link that leads outside what the harness may touch', { code: 'harness.outside' });

// { bytes, stat, abs, real } or null when there is no such file.
async function read(ctx, info, limit = MAX_DOC) {
  const at = await resolve(ctx, info);
  if (at.external) throw outside(ctx);
  const stat = await lstatOrNull(at.real).catch((e) => { if (e.code === 'ENOTDIR') return null; throw e; });
  if (!stat) return null;
  if (!stat.isFile()) throw ctx.fail(400, 'not a regular file', { code: 'harness.not-file' });
  if (stat.size > limit) throw ctx.fail(413, 'file too large', { code: 'harness.too-large', params: { limit } });
  const bytes = await fsp.readFile(at.real, { flag: NOFOLLOW });
  if (bytes.includes(0)) throw ctx.fail(415, 'not a text file', { code: 'harness.binary' });
  return { bytes, stat, abs: at.abs, real: at.real };
}

// Atomic: a temporary file next to the real target, then a rename. An existing file keeps its mode.
async function write(ctx, info, text, mode = 0o644) {
  const at = await resolve(ctx, info);
  if (at.external) throw outside(ctx);
  const stat = await lstatOrNull(at.real);
  if (stat && !stat.isFile()) throw ctx.fail(400, 'not a regular file', { code: 'harness.not-file' });
  const dir = P.dirname(at.real);
  await fsp.mkdir(dir, { recursive: true });
  if (!inside(allowedOf(ctx, info), await fsp.realpath(dir))) throw outside(ctx);
  const temporary = P.join(dir, `.ghostdev-harness-${crypto.randomBytes(6).toString('hex')}`);
  try {
    await fsp.writeFile(temporary, text, { flag: 'wx', mode: 0o600 });
    await fsp.chmod(temporary, stat ? stat.mode & 0o777 : mode);
    await renameRetry(temporary, at.real);
  } finally {
    await fsp.rm(temporary, { force: true });
  }
  return { hash: hashOf(Buffer.from(text)), stat: await fsp.stat(at.real) };
}

const entries = (dir) => fsp.readdir(dir, { withFileTypes: true }).then(
  (list) => list.sort((a, b) => (a.name < b.name ? -1 : 1)),
  (e) => { if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(e.code)) return []; throw e; });

// Whether `path` (possibly a link) is a directory that may be listed.
async function listable(path, allowed) {
  const real = await realTarget(path);
  if (!real || !inside(allowed, real)) return null;
  const stat = await fsp.stat(real).catch(() => null);
  return stat && stat.isDirectory() ? real : null;
}

// Files below `dir` as "/" separated paths, following links that stay inside `allowed`; links to
// folders elsewhere are reported to `refused`.
async function listTree(dir, allowed, wanted = () => true, refused = () => {}) {
  const found = [], seen = new Set();
  async function visit(current, prefix) {
    const real = await listable(current, allowed);
    if (!real || seen.has(real) || found.length >= LIST_CAP) return;
    seen.add(real);
    for (const entry of await entries(current)) {
      if (entry.name.startsWith('.') || found.length >= LIST_CAP) continue;
      const path = P.join(current, entry.name), rel = prefix + entry.name;
      let directory = entry.isDirectory();
      if (entry.isSymbolicLink()) {
        const stat = await fsp.stat(path).catch(() => null);
        directory = !!stat && stat.isDirectory();
        if (directory && !await listable(path, allowed)) { refused(rel); continue; }
      }
      if (directory) await visit(path, `${rel}/`);
      else if (wanted(entry.name)) found.push(rel);
    }
  }
  await visit(dir, '');
  return found;
}

// Memory files and .claude directories anywhere in the project.
async function walkProject(root) {
  const memory = [], configDirs = [];
  const queue = [['', 0]];
  let visited = 0;
  while (queue.length && visited < WALK_DIRS) {
    const [dir, depth] = queue.shift();
    visited++;
    for (const entry of await entries(P.join(root, dir))) {
      const rel = dir ? `${dir}/${entry.name}` : entry.name;
      if (MEMORY.has(entry.name) && !entry.isDirectory()) memory.push(rel);
      else if (entry.name === '.claude' && (entry.isDirectory() || entry.isSymbolicLink())) configDirs.push(dir);
      else if (entry.isDirectory() && depth < WALK_DEPTH && !entry.name.startsWith('.') && !SKIPPED.has(entry.name)) {
        queue.push([rel, depth + 1]);
      }
    }
  }
  return { memory: memory.slice(0, LIST_CAP), configDirs, truncated: queue.length > 0 || memory.length > LIST_CAP };
}

module.exports = {
  classify, resolve, entryOf, outside, read, write, realTarget, listTree, listable, entries, walkProject, hashOf, MAX_DOC, SKIPPED
};
