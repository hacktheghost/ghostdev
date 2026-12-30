'use strict';
// Files on their way in. A drop is announced whole (names and sizes), sent in pieces, each at
// the offset the last one ended, and put in place only when all of it is here: a connection that
// breaks goes on where it was, and a drop that is given up leaves nothing. Nothing is held in
// memory but the piece being written.
const fs = require('fs');
const P = require('path');
const crypto = require('crypto');
const { placeFile } = require('../../lib/fsapi');
const { resolveIn } = require('../../lib/paths');
const { typeOf, cleanPath, HEAD_BYTES } = require('./accept');

const fsp = fs.promises;
const OPEN_MAX = 20;                   // drops under way at once
const FREE_MARGIN = 64 * 1024 * 1024;  // left on the disk by any drop
const PART = '.ghostdev-drop-';

// refuse(status, code, message, params), parts: { list(), set(list) } the folders of unfinished
// drops, kept over a restart; staleMs: a drop nobody sends anything for is given up.
function createUploads({ refuse, parts, staleMs, now = Date.now }) {
  const open = new Map(); // id -> drop

  function checkItems(items, limits) {
    if (!Array.isArray(items) || !items.length) throw refuse(400, 'drops.noFiles', 'no files');
    if (items.length > limits.files) throw refuse(413, 'drops.tooMany', `at most ${limits.files} files at once`, { max: limits.files });
    let total = 0;
    const out = items.map((item) => {
      const segments = cleanPath(item && item.path);
      if (!segments) throw refuse(400, 'drops.badName', 'invalid file name');
      const size = item.size;
      if (!Number.isSafeInteger(size) || size < 0) throw refuse(400, 'drops.badSize', 'invalid file size');
      const name = segments[segments.length - 1];
      if (size > limits.file) throw refuse(413, 'drops.tooLarge', `"${name}" is larger than ${Math.floor(limits.file / 1048576)} MB`, { name, maxMb: Math.floor(limits.file / 1048576) });
      total += size;
      return { segments, top: String(item.path).split('/')[0], name, size, have: 0, hash: crypto.createHash('sha256'), writer: null };
    });
    if (total > limits.total) throw refuse(413, 'drops.totalTooLarge', `at most ${Math.floor(limits.total / 1048576)} MB at once`, { maxMb: Math.floor(limits.total / 1048576) });
    return { items: out, total };
  }

  // dir: where the files end up (exists); about: what the caller wants to find again at finish().
  async function begin({ items: given, limits, dir, mode, about }) {
    const { items, total } = checkItems(given, limits);
    if (open.size >= OPEN_MAX) throw refuse(429, 'drops.busy', 'too many uploads at once');
    const disk = await fsp.statfs(dir).catch(() => null);
    if (disk && disk.bavail * disk.bsize < total + FREE_MARGIN) throw refuse(507, 'fs.noSpace', 'no space left');
    const id = crypto.randomBytes(12).toString('hex');
    const drop = { id, items, total, dir, mode, about, partDir: P.join(dir, PART + id), touched: now(), finishing: false };
    parts.set([...parts.list(), drop.partDir]); // before it exists: a crash leaves no orphan
    open.set(id, drop);
    try { await fsp.mkdir(drop.partDir, { mode: 0o700 }); } catch (e) { await abandon(drop); throw e; }
    return drop;
  }

  const find = (id) => {
    const drop = typeof id === 'string' ? open.get(id) : null;
    if (!drop) throw refuse(404, 'drops.gone', 'this upload no longer exists');
    return drop;
  };
  const partOf = (drop, n) => P.join(drop.partDir, String(n));

  // One piece of file `n`, from byte `at`. What arrived before a cut counts.
  async function chunk(req, { id, n, at }) {
    const drop = find(id);
    const item = drop.items[n];
    if (!item) throw refuse(400, 'drops.badPiece', 'no such file in this upload');
    // A piece whose connection died without a word is still "being written": the new one wins.
    while (item.writer) { item.writer.req.destroy(); await item.writer.done; }
    if (drop.finishing || open.get(drop.id) !== drop) throw refuse(404, 'drops.gone', 'this upload no longer exists');
    if (at !== item.have) throw refuse(409, 'drops.offset', 'this piece does not follow the last one', { have: item.have }, { have: item.have });
    if (Number(req.headers['content-length'] || 0) > item.size - at) throw refuse(413, 'drops.tooMuch', 'more bytes than announced');
    let release;
    item.writer = { req, done: new Promise((resolve) => { release = resolve; }) };
    let handle = null;
    try {
      handle = await fsp.open(partOf(drop, n), fs.constants.O_WRONLY | fs.constants.O_CREAT, drop.mode);
      for await (const bytes of req) {
        if (item.have + bytes.length > item.size) throw refuse(413, 'drops.tooMuch', 'more bytes than announced');
        // At its own place, so that what a failed write left behind is written over.
        for (let from = 0; from < bytes.length;) from += (await handle.write(bytes, from, bytes.length - from, item.have + from)).bytesWritten;
        item.hash.update(bytes);
        item.have += bytes.length;
        drop.touched = now();
      }
    } catch (e) {
      if (e.code === 'ECONNRESET' || e.code === 'ERR_STREAM_PREMATURE_CLOSE') throw refuse(400, 'fs.aborted', 'transfer aborted');
      throw e;
    } finally {
      if (handle) await handle.close().catch(() => {});
      item.writer = null;
      release();
    }
    return { have: item.have };
  }

  async function kinds(drop) {
    for (const [n, item] of drop.items.entries()) {
      if (item.type) continue;
      const handle = await fsp.open(partOf(drop, n), fs.constants.O_RDWR | fs.constants.O_CREAT, drop.mode); // an empty file has had no piece
      try {
        await handle.truncate(item.size);
        const head = Buffer.alloc(Math.min(HEAD_BYTES, item.size));
        await handle.read(head, 0, head.length, 0);
        item.type = typeOf(item.name, head);
      } finally { await handle.close(); }
    }
  }

  // The folder of a dropped folder is always a new one: nothing is merged into what is there.
  async function newFolder(dir, name) {
    for (let i = 0; i < 10000; i++) {
      const path = P.join(dir, i ? `${name}-${i}` : name);
      try { await fsp.mkdir(path); return path; } catch (e) { if (e.code !== 'EEXIST') throw e; }
    }
    throw refuse(409, 'fs.tooManyNames', 'too many files with that name');
  }

  async function place(drop) {
    const tops = new Map(); // a dropped folder, by the name it had -> where it went
    const made = [];        // to take back when something fails half way
    const files = [];
    try {
      for (const [n, item] of drop.items.entries()) {
        let dir = drop.dir;
        if (item.segments.length > 1) {
          if (!tops.has(item.top)) {
            const top = await newFolder(drop.dir, item.segments[0]);
            tops.set(item.top, top);
            made.push(top);
          }
          // Resolved again below the new folder: a link that appeared meanwhile leads nowhere else.
          dir = await resolveIn(tops.get(item.top), item.segments.slice(1, -1).join('/'));
          await fsp.mkdir(dir, { recursive: true });
        }
        const name = await placeFile(partOf(drop, n), dir, item.name, false);
        const path = P.join(dir, name);
        if (dir === drop.dir) made.push(path);
        files.push({ path, name, size: item.size, type: item.type, sha256: item.sha256 });
      }
    } catch (e) {
      for (const path of made) await fsp.rm(path, { recursive: true, force: true }).catch(() => {});
      throw e;
    }
    // What to name to an agent: a dropped folder once, not each file in it.
    const entries = [...new Set(drop.items.map((item, i) => (item.segments.length > 1 ? tops.get(item.top) : files[i].path)))]
      .map((path) => ({ path, dir: [...tops.values()].includes(path), type: (files.find((f) => f.path === path) || {}).type || null }));
    return { files, entries };
  }

  // check(items): throws to refuse what arrived; the drop then stays, to be finished otherwise.
  async function finish(id, check = () => {}) {
    const drop = find(id);
    if (drop.finishing) throw refuse(409, 'drops.finishing', 'this upload is being finished');
    const missing = drop.items.filter((item) => item.have !== item.size || item.writer).length;
    if (missing) throw refuse(409, 'drops.incomplete', `${missing} file(s) are not complete`, { n: missing });
    drop.finishing = true;
    try {
      await kinds(drop);
      await check(drop.items);
      for (const item of drop.items) if (!item.sha256) item.sha256 = item.hash.digest('hex');
    } catch (e) { drop.finishing = false; drop.touched = now(); throw e; }
    try { return await place(drop); } finally { await abandon(drop); }
  }

  async function removePart(dir) {
    // Only what was made here, and not through a folder that has since become a link.
    if (!P.basename(dir).startsWith(PART) || await fsp.realpath(P.dirname(dir)).catch(() => null) !== P.dirname(dir)) return;
    await fsp.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
  async function abandon(drop) {
    open.delete(drop.id);
    for (const item of drop.items) if (item.writer) { item.writer.req.destroy(); await item.writer.done; }
    await removePart(drop.partDir).catch((e) => console.error(`[files-drop] ${e.message}`));
    parts.set(parts.list().filter((dir) => dir !== drop.partDir));
  }

  return {
    begin, chunk, finish, find,
    peek: (id) => (open.has(id) ? open.get(id).about : null),
    state: (id) => { const drop = find(id); drop.touched = now(); return { id: drop.id, files: drop.items.map((item) => ({ have: item.have, size: item.size })) }; },
    cancel: async (id) => { const drop = open.get(id); if (drop && !drop.finishing) await abandon(drop); },
    cancelWhere: async (match) => { for (const drop of [...open.values()]) if (!drop.finishing && match(drop.about)) await abandon(drop); },
    async sweep() { for (const drop of [...open.values()]) if (!drop.finishing && now() - drop.touched > staleMs) await abandon(drop); },
    // What a server that stopped in the middle left.
    async clean() {
      const left = parts.list();
      for (const dir of left) await removePart(dir).catch((e) => console.error(`[files-drop] ${e.message}`));
      parts.set(parts.list().filter((dir) => !left.includes(dir)));
    }
  };
}

module.exports = { createUploads, PART };
