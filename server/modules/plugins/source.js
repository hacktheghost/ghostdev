'use strict';
/*
 * Where a plugin comes from: a folder or a git repository. Both are read the same way: the
 * manifest, then only the files it names, into memory, and nothing else is kept. A repository
 * is cloned bare and its files are read from the object store: with no checkout there are no
 * links to follow, no hooks, no filters (git-lfs and the like) and no submodules.
 */
const fs = require('fs');
const P = require('path');
const crypto = require('crypto');
const { run } = require('../../lib/exec');
const { gitEnv } = require('../../lib/git');
const { inside, lstatOrNull } = require('../../lib/paths');
const { firstLine, openNoFollow } = require('../../lib/util');
const manifests = require('./manifest');

const fsp = fs.promises;
const MAX_MANIFEST = 64 << 10;
const MAX_FILE = 1 << 20;
const MAX_TOTAL = 5 << 20;
const MAX_FILES = 200;
const MAX_DEPTH = 6;
const CLONE_MS = 90 * 1000;

const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

// One name for exactly these files: what the user confirms is this, not a name and a version.
function digestOf(files) {
  const hash = crypto.createHash('sha256');
  for (const path of [...files.keys()].sort()) hash.update(`${path}\0${sha(files.get(path))}\n`);
  return hash.digest('hex');
}

/**
 * Reads a plugin through `reader`: read(path, max) -> Buffer or null, list(folder) -> paths of
 * the files below it. Returns { manifest, files: Map(path -> Buffer), digest }.
 */
async function collect(reader, fail) {
  const refuse = (message, params = {}) => fail(400, message, 'plugin.files', Object.assign({ reason: message }, params));
  const source = await reader.read(manifests.FILE, MAX_MANIFEST);
  if (!source) throw fail(404, `there is no ${manifests.FILE} there`, 'plugin.noManifest', { file: manifests.FILE });
  let manifest;
  try { manifest = manifests.parse(source.toString('utf8')); } catch (e) {
    if (e instanceof manifests.ManifestError) throw fail(400, e.message, 'plugin.manifest', { field: e.field || manifests.FILE, reason: e.reason });
    throw e;
  }
  const files = new Map([[manifests.FILE, source]]);
  const names = new Set();
  let total = source.length;
  const take = async (path) => {
    if (!manifests.relPath(path)) throw refuse(`the name of ${JSON.stringify(path.slice(0, 200))} is not allowed`);
    if (names.has(path.toLowerCase())) throw refuse(`${path} is there twice (names that differ only in case)`);
    names.add(path.toLowerCase());
    const bytes = await reader.read(path, MAX_FILE);
    if (!bytes) throw refuse(`${path} is missing`);
    total += bytes.length;
    if (names.size > MAX_FILES || total > MAX_TOTAL) throw refuse(`a plugin has at most ${MAX_FILES} files and ${MAX_TOTAL >> 20} MB`);
    files.set(path, bytes);
  };
  if (manifest.panel) {
    await take(manifest.panel.page);
    if (files.get(manifest.panel.page).includes(0)) throw refuse(`${manifest.panel.page} is not text`);
  }
  for (const skill of manifest.skills) {
    const list = await reader.list(skill.path);
    if (!list.includes(`${skill.path}/SKILL.md`)) throw refuse(`${skill.path} has no SKILL.md`);
    for (const path of list) await take(path);
    if (files.get(`${skill.path}/SKILL.md`).includes(0)) throw refuse(`${skill.path}/SKILL.md is not text`);
  }
  return { manifest, files, digest: digestOf(files) };
}

const hidden = (path, below = '') => path.slice(below.length).split('/').some((s) => s.startsWith('.'));

// Reads below `root` (a real path). Links are refused wherever they are, not followed.
function folderReader(root, fail) {
  const refuse = (path, what) => fail(400, `${path} ${what}`, 'plugin.files', { reason: `${path} ${what}` });
  async function real(path) {
    let at = root;
    for (const part of path.split('/')) {
      at = P.join(at, part);
      const stat = await lstatOrNull(at).catch((e) => { if (e.code === 'ENOTDIR') return null; throw e; });
      if (!stat) return null;
      if (stat.isSymbolicLink()) throw refuse(path, 'is or goes through a symbolic link');
    }
    // What Windows calls a junction, and a folder swapped for a link meanwhile.
    if (!inside(root, await fsp.realpath(at))) throw refuse(path, 'leads outside the plugin');
    return at;
  }
  return {
    async read(path, max) {
      const at = await real(path);
      if (!at) return null;
      const handle = await openNoFollow(at);
      try {
        const stat = await handle.stat();
        if (!stat.isFile()) throw refuse(path, 'is not a regular file');
        if (stat.size > max) throw refuse(path, `is larger than ${max >> 10} KB`);
        const bytes = await handle.readFile();
        if (bytes.length > max) throw refuse(path, `is larger than ${max >> 10} KB`);
        return bytes;
      } finally { await handle.close(); }
    },
    async list(folder) {
      const found = [];
      const visit = async (rel, depth) => {
        const at = await real(rel);
        if (!at) return;
        if (depth > MAX_DEPTH) throw refuse(rel, 'is nested too deeply');
        for (const entry of await fsp.readdir(at, { withFileTypes: true })) {
          if (entry.name.startsWith('.')) continue; // .git, .DS_Store: never part of a plugin
          const path = `${rel}/${entry.name}`;
          if (entry.isDirectory()) await visit(path, depth + 1);
          else if (entry.isFile()) found.push(path);
          else throw refuse(path, 'is not a regular file');
          if (found.length > MAX_FILES) throw refuse(folder, `has more than ${MAX_FILES} files`);
        }
      };
      await visit(folder, 1);
      return found.sort();
    }
  };
}

// https://host/…, ssh://[user@]host/…, user@host:path and file:///…; null for anything else, among
// it "ext::command", an option, plain http, and an address with a password in it.
function gitUrl(input) {
  const url = typeof input === 'string' ? input.trim() : '';
  if (!url || url.length > 500 || /\s/.test(url) || manifests.TRICKY.test(url)) return null;
  if (/^[A-Za-z0-9][\w.-]*@[A-Za-z0-9][A-Za-z0-9.-]*:(?![:/-])[^\\]+$/.test(url)) return { url, scheme: 'ssh' };
  const m = /^(https|ssh|file):\/\//.exec(url);
  if (!m) return null;
  let parsed;
  try { parsed = new URL(url); } catch (e) { return null; }
  if (parsed.password || (m[1] === 'https' && parsed.username) || parsed.search || parsed.hash) return null;
  if (m[1] === 'file' ? parsed.host !== '' : !/^[A-Za-z0-9[]/.test(parsed.hostname)) return null;
  if (parsed.username.startsWith('-')) return null;
  return { url, scheme: m[1] };
}

// Clones `url` into `dir` (which does not exist yet) and answers { reader, commit }.
async function gitReader(cfg, url, dir, fail) {
  const baseEnv = Object.assign(gitEnv(cfg.env), { GIT_ALLOW_PROTOCOL: 'https:ssh:file' });
  const git = async (args, options) => {
    try { return await run('git', args, Object.assign({ baseEnv, timeout: 20000 }, options)); } catch (e) {
      if (e.code === 'ENOENT') throw fail(503, 'git is not installed', 'git.notInstalled');
      if (e.code === 'ETIMEDOUT') throw fail(504, 'git took too long', 'plugin.cloneSlow');
      throw e;
    }
  };
  const none = process.platform === 'win32' ? 'NUL' : '/dev/null';
  const cloned = await git(['-c', `core.hooksPath=${none}`, '-c', 'submodule.recurse=false', 'clone', '--quiet', '--bare', '--depth', '1', '--single-branch', '--no-tags',
    '--no-recurse-submodules', '--template=', '--', url, dir], { timeout: CLONE_MS });
  if (cloned.code !== 0) {
    const reason = firstLine(cloned.stderr.replace(/^(fatal|error): /gm, '')).slice(0, 300) || `exit ${cloned.code}`;
    throw fail(502, `git could not clone it: ${reason}`, 'plugin.clone', { reason });
  }
  const at = (...args) => ['-C', dir, '-c', `core.hooksPath=${none}`, ...args];
  const commit = (await git(at('rev-parse', '--verify', '--quiet', 'HEAD^{commit}'))).stdout.trim();
  if (!commit) throw fail(400, 'the repository is empty', 'plugin.clone', { reason: 'the repository is empty' });
  const listed = await git(at('ls-tree', '-r', '-z', '-l', '--full-tree', commit), { maxBuffer: 32 << 20 });
  if (listed.code !== 0) throw fail(502, 'git could not list its files', 'plugin.clone', { reason: 'ls-tree' });
  const tree = new Map();
  for (const entry of listed.stdout.split('\0').filter(Boolean)) {
    const [, mode, , oid, size, path] = /^(\d+) (\w+) ([0-9a-f]+) +(-|\d+)\t([\s\S]+)$/.exec(entry);
    tree.set(path, { mode, oid, size: Number(size) || 0 });
  }
  const refuse = (path, what) => fail(400, `${path} ${what}`, 'plugin.files', { reason: `${path} ${what}` });
  const reader = {
    async read(path, max) {
      const entry = tree.get(path);
      if (!entry) {
        // The folder itself may be a link or a submodule: say so instead of "missing".
        const above = [...tree.keys()].find((p) => path.startsWith(`${p}/`));
        if (above) throw refuse(above, 'is a link or a submodule');
        return null;
      }
      if (!entry.mode.startsWith('100')) throw refuse(path, 'is a link or a submodule');
      if (entry.size > max) throw refuse(path, `is larger than ${max >> 10} KB`);
      const blob = await git(at('cat-file', 'blob', entry.oid), { encoding: 'buffer', maxBuffer: max + 4096 });
      if (blob.code !== 0) throw refuse(path, 'cannot be read');
      return blob.stdout;
    },
    async list(folder) {
      const below = `${folder}/`;
      const found = [...tree].filter(([path]) => path.startsWith(below) && !hidden(path, below));
      const odd = found.find(([, entry]) => !entry.mode.startsWith('100'));
      if (odd) throw refuse(odd[0], 'is a link or a submodule');
      if (found.length > MAX_FILES) throw refuse(folder, `has more than ${MAX_FILES} files`);
      return found.map(([path]) => path).sort();
    }
  };
  return { reader, commit };
}

module.exports = { collect, folderReader, gitReader, gitUrl, digestOf, sha };
