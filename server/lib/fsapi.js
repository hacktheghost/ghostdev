'use strict';
// File explorer operations, all confined to the allowed folders (roots.js, paths.js).
const fs = require('fs');
const P = require('path');
const crypto = require('crypto');
const { pipeline } = require('stream');
const { HttpError } = require('./http');
const { logLimited, renameRetry } = require('./util');
const { cleanRel, inside, lstatOrNull, safeName } = require('./paths');
const { allows, cleanShown, extraRoots, resolveShown, resolveShownEntry, resolveShownDir } = require('./roots');

const fsp = fs.promises;

function tempPath(dir, name) {
  return P.join(dir, `.${Array.from(name).slice(0, 50).join('')}.ghostdev-part-${crypto.randomBytes(6).toString('hex')}`);
}

// Stream `source` (an IncomingMessage) into the new file `tmp`, enforcing `max` bytes. On
// failure the source keeps being drained so the client can still receive the error response.
function receiveToFile(source, tmp, max) {
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(tmp, { flags: 'wx' });
    let size = 0, failed = null;
    const fail = (err) => {
      if (failed) return;
      failed = err;
      source.resume();
      out.destroy();
    };
    out.on('error', fail);
    out.on('close', () => (failed ? reject(failed) : resolve(size)));
    source.on('data', (chunk) => {
      if (failed) return;
      size += chunk.length;
      if (size > max) return fail(new HttpError(413, 'file too large', { code: 'fs.tooLarge', params: {} }));
      if (!out.write(chunk)) { source.pause(); out.once('drain', () => source.resume()); }
    });
    source.on('end', () => { if (!failed) out.end(); });
    source.on('error', () => fail(new HttpError(400, 'transfer aborted', { code: 'fs.aborted', params: {} })));
    source.on('close', () => { if (!source.complete) fail(new HttpError(400, 'transfer aborted', { code: 'fs.aborted', params: {} })); });
  });
}

// Create `dest` as a new, empty file; EEXIST when the name is taken, by a symlink too. O_EXCL
// says that by itself on POSIX. Windows follows a link whose target does not exist and creates
// the target, which can be anywhere: there the name is looked at first, without following it.
async function createNew(dest, { lstat = lstatOrNull, open = fsp.open } = {}) {
  if (await lstat(dest)) throw Object.assign(new Error(`EEXIST: file already exists, open '${dest}'`), { code: 'EEXIST' });
  await (await open(dest, 'wx')).close();
}

// Move `tmp` into dir/name. Without overwrite, pick name, name-1.ext, name-2.ext, ...
async function placeFile(tmp, dir, name, overwrite) {
  if (overwrite) {
    const old = await lstatOrNull(P.join(dir, name));
    if (old && old.isDirectory()) throw new HttpError(409, 'a folder with that name exists', { code: 'fs.folderExists', params: {} });
    if (old && old.isFile()) await fsp.chmod(tmp, old.mode & 0o777);
    await renameRetry(tmp, P.join(dir, name)); // replaces a symlink itself, never its target
    return name;
  }
  const ext = P.extname(name), base = name.slice(0, name.length - ext.length);
  for (let i = 0; i < 10000; i++) {
    const candidate = i ? `${base}-${i}${ext}` : name;
    const dest = P.join(dir, candidate);
    try { await createNew(dest); } // reserve the name
    catch (e) { if (e.code === 'EEXIST') continue; throw e; }
    try { await renameRetry(tmp, dest); }
    catch (e) { await fsp.rm(dest, { force: true }); throw e; }
    return candidate;
  }
  throw new HttpError(409, 'too many files with that name', { code: 'fs.tooManyNames', params: {} });
}

async function storeStream(source, dir, name, max, overwrite) {
  const tmp = tempPath(dir, name);
  try {
    const size = await receiveToFile(source, tmp, max);
    return { name: await placeFile(tmp, dir, name, overwrite), size };
  } finally { await fsp.rm(tmp, { force: true }).catch(() => {}); }
}

async function list(cfg, rel) {
  const dir = await resolveShownDir(cfg, rel);
  const names = await fsp.readdir(dir);
  const entries = [];
  for (let i = 0; i < names.length; i += 64) {
    entries.push(...await Promise.all(names.slice(i, i + 64).map(async (name) => {
      const full = P.join(dir, name);
      let st = await lstatOrNull(full);
      if (!st) return null;
      const link = st.isSymbolicLink();
      if (link) { // describe the target only when it lies inside an allowed folder
        try {
          const real = await fsp.realpath(full);
          if (allows(cfg, real)) st = await fsp.stat(real);
        } catch (e) { /* dangling */ }
      }
      return { name, type: st.isDirectory() ? 'dir' : 'file', size: st.size, mtime: st.mtimeMs, link };
    })));
  }
  const { path, atRoot } = cleanShown(cfg, rel);
  return {
    root: cfg.filesRoot, roots: extraRoots(cfg), path, atRoot, rw: cfg.filesRw,
    entries: entries.filter(Boolean).sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : (a.type === 'dir' ? -1 : 1)))
  };
}

// Never serve user files with an active content type on the app's origin.
const IMAGE_TYPES = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.bmp': 'image/bmp', '.ico': 'image/x-icon', '.avif': 'image/avif'
};
const TEXT_EXT = new Set(('txt md markdown log js mjs cjs jsx ts tsx json jsonl yml yaml toml ini cfg conf env sh bash zsh fish ' +
  'py rb go rs java kt c h cc cpp hpp cs php pl lua sql html htm xhtml css scss less xml csv tsv vue svelte diff patch lock ' +
  'service timer tmpl gitignore dockerignore editorconfig').split(' '));
const TEXT_NAMES = new Set(['Dockerfile', 'Makefile', 'LICENSE', 'README', 'CHANGELOG', '.bashrc', '.zshrc', '.profile']);

function contentHeaders(name) {
  const ext = P.extname(name).toLowerCase();
  if (ext === '.svg') return { 'Content-Type': 'image/svg+xml', 'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'" };
  if (IMAGE_TYPES[ext]) return { 'Content-Type': IMAGE_TYPES[ext] };
  if (TEXT_EXT.has((ext || name).replace(/^\./, '').toLowerCase()) || TEXT_NAMES.has(name)) return { 'Content-Type': 'text/plain; charset=utf-8' };
  return { 'Content-Type': 'application/octet-stream' };
}

function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header || '');
  if (!m || (!m[1] && !m[2])) return null; // absent, multi-range or malformed: send it all
  let start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  if (!m[1] && Number(m[2]) === 0) start = size;
  if (m[1] && m[2] && Number(m[2]) < start) return null;
  return start >= size ? { unsatisfiable: true } : { start, end };
}

// Streams the file itself; writes `res`.
async function read(cfg, req, res, query) {
  const abs = await resolveShown(cfg, query.get('path'));
  // O_NONBLOCK so that opening a FIFO cannot hang a worker thread.
  const handle = await fsp.open(abs, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  let streaming = false;
  try {
    const st = await handle.stat();
    if (!st.isFile()) throw new HttpError(400, st.isDirectory() ? 'is a directory' : 'not a regular file',
      { code: st.isDirectory() ? 'fs.isDirectory' : 'fs.notFile', params: {} });
    const name = P.basename(cleanRel(query.get('path')));
    const headers = Object.assign(contentHeaders(name), {
      'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store', 'Accept-Ranges': 'bytes'
    });
    if (query.get('dl')) {
      const enc = encodeURIComponent(name.toWellFormed ? name.toWellFormed() : name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
      headers['Content-Disposition'] = `attachment; filename="${name.replace(/[^\x20-\x7e]|["\\]/g, '_')}"; filename*=UTF-8''${enc}`;
    }
    const range = parseRange(req.headers.range, st.size);
    if (range && range.unsatisfiable) {
      res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
      return void res.end();
    }
    const start = range ? range.start : 0, end = range ? range.end : st.size - 1;
    headers['Content-Length'] = end - start + 1;
    if (range) headers['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
    res.writeHead(range ? 206 : 200, headers);
    if (req.method === 'HEAD' || st.size === 0) return void res.end();
    streaming = true; // the stream now owns (and closes) the handle
    pipeline(handle.createReadStream({ start, end }), res, (err) => {
      if (err && err.code !== 'ERR_STREAM_PREMATURE_CLOSE') logLimited('fs-read', err);
    });
  } finally { if (!streaming) await handle.close(); }
}

async function upload(cfg, req, query) {
  const dir = await resolveShownDir(cfg, query.get('path'));
  const name = safeName(query.get('name'));
  if (Number(req.headers['content-length']) > cfg.maxUpload) { req.resume(); throw new HttpError(413, 'file too large', { code: 'fs.tooLarge', params: {} }); }
  return Object.assign({ ok: true }, await storeStream(req, dir, name, cfg.maxUpload, query.get('overwrite') === '1'));
}

async function save(cfg, { path, content }) {
  if (typeof content !== 'string') throw new HttpError(400, 'content must be a string', { code: 'fs.content', params: {} });
  if (!cleanRel(path)) throw new HttpError(400, 'bad path', { code: 'fs.badPath', params: {} });
  const abs = await resolveShown(cfg, path);
  const old = await lstatOrNull(abs);
  if (old && !old.isFile()) throw new HttpError(400, 'not a regular file', { code: 'fs.notFile', params: {} });
  if (old) await fsp.access(abs, fs.constants.W_OK); // rename would bypass a read-only mode
  const tmp = tempPath(P.dirname(abs), P.basename(abs));
  try {
    await fsp.writeFile(tmp, content, { flag: 'wx' });
    if (old) await fsp.chmod(tmp, old.mode & 0o777);
    await renameRetry(tmp, abs);
  } finally { await fsp.rm(tmp, { force: true }).catch(() => {}); }
  return { ok: true };
}

async function create(cfg, { path, name }) {
  const file = safeName(name);
  await createNew(P.join(await resolveShownDir(cfg, path), file));
  return { ok: true, name: file };
}

async function mkdir(cfg, { path, name }) {
  const dir = safeName(name);
  await fsp.mkdir(P.join(await resolveShownDir(cfg, path), dir));
  return { ok: true, name: dir };
}

async function rename(cfg, { path, to }) {
  const name = safeName(to);
  const from = await resolveShownEntry(cfg, path);
  const target = P.join(P.dirname(from), name);
  await fsp.lstat(from);
  if (target !== from) {
    if (await lstatOrNull(target)) throw new HttpError(409, 'target already exists', { code: 'fs.exists', params: {} });
    await renameRetry(from, target);
  }
  return { ok: true, name };
}

async function move(cfg, { path, toDir }) {
  const from = await resolveShownEntry(cfg, path);
  const to = P.join(await resolveShownDir(cfg, toDir), P.basename(from));
  const st = await fsp.lstat(from);
  if (to === from) return { ok: true };
  if (await lstatOrNull(to)) throw new HttpError(409, 'target already exists', { code: 'fs.exists', params: {} });
  if (st.isDirectory() && inside(from, to)) throw new HttpError(400, 'cannot move a folder into itself', { code: 'fs.intoItself', params: {} });
  try { await renameRetry(from, to); }
  catch (e) {
    if (e.code !== 'EXDEV') throw e; // another filesystem mounted inside the root
    await fsp.cp(from, to, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false, preserveTimestamps: true });
    await fsp.rm(from, { recursive: true });
  }
  return { ok: true };
}

async function remove(cfg, { path }) {
  const abs = await resolveShownEntry(cfg, path);
  await fsp.lstat(abs);
  // Tried again for a moment: Windows refuses while an antivirus or an editor has a file open.
  await fsp.rm(abs, { recursive: true, maxRetries: 5, retryDelay: 100 }); // removes symlinks, never follows them
  return { ok: true };
}

module.exports = { list, read, upload, save, create, mkdir, rename, move, remove, storeStream, placeFile, createNew };
