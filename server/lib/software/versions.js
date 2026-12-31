'use strict';
/*
 * What ghostdev keeps side by side: tools/managed/<id>/<folder>/ for each version, and
 * versions.json, which says which one is in use and which one came before it. A version is only
 * written there once it is whole and has been started; changing over is one rename of that file,
 * and what runs meanwhile keeps the files it was started from. A folder nobody names is left over
 * from something interrupted.
 */
const fs = require('fs');
const P = require('path');
const crypto = require('crypto');
const { renameRetry, logLimited } = require('../util');

const fsp = fs.promises;
const EMPTY = { current: null, previous: null, versions: [] };

function createVersions({ dirs }) {
  const folder = (id) => P.join(dirs.managed, id);
  const file = (id) => P.join(folder(id), 'versions.json');

  async function read(id) {
    try {
      const doc = JSON.parse(await fsp.readFile(file(id), 'utf8'));
      return { current: doc.current || null, previous: doc.previous || null, versions: Array.isArray(doc.versions) ? doc.versions : [] };
    } catch (e) { return structuredClone(EMPTY); }
  }
  async function write(id, doc) {
    await fsp.mkdir(folder(id), { recursive: true, mode: 0o700 });
    const next = `${file(id)}.${crypto.randomBytes(4).toString('hex')}`;
    await fsp.writeFile(next, JSON.stringify(doc, null, 1), { mode: 0o600 });
    await renameRetry(next, file(id));
  }

  // Away with a folder. On Windows a program that runs from it holds it: it is moved aside first,
  // which fails as a whole, so that nothing is ever half there.
  async function drop(id, name) {
    const from = P.join(folder(id), name), aside = P.join(folder(id), '.old-' + name.replace(/^\.old-/, ''));
    try {
      if (from !== aside) await fsp.rename(from, aside);
      await fsp.rm(aside, { recursive: true, force: true, maxRetries: 3 });
      return true;
    } catch (e) { if (e.code !== 'ENOENT') logLimited('software-clean', e); return e.code === 'ENOENT'; }
  }

  return {
    read,
    async current(id) { const { current, versions } = await read(id); return versions.find((v) => v.dir === current) || null; },
    async previous(id) { const { previous, versions } = await read(id); return versions.find((v) => v.dir === previous) || null; },
    path: (id, entry) => P.join(folder(id), entry.dir),

    // An empty folder for a version: { dir, path }.
    async fresh(id) {
      const dir = `${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
      const path = P.join(folder(id), dir);
      await fsp.mkdir(path, { recursive: true, mode: 0o700 });
      return { dir, path };
    },
    discard: drop,

    // entry: { dir, version, target, script, node, env, integrity }. It is the one in use from here on.
    async use(id, entry) {
      const doc = await read(id);
      const next = { current: entry.dir, previous: doc.current, versions: doc.versions.filter((v) => v.dir !== entry.dir).concat(Object.assign({ installedAt: Date.now() }, entry)) };
      await write(id, next);
    },
    // The one before is in use again, and the present one is what can be gone back to.
    async swap(id) {
      const doc = await read(id);
      const back = doc.versions.find((v) => v.dir === doc.previous);
      if (!back) return null;
      await write(id, Object.assign({}, doc, { current: doc.previous, previous: doc.current }));
      return back;
    },
    // Out of use at once, whether or not its files can go now.
    async remove(id) {
      await fsp.rm(file(id), { force: true });
      for (const name of await fsp.readdir(folder(id)).catch(() => [])) await drop(id, name);
      await fsp.rmdir(folder(id)).catch(() => {});
    },
    // What is neither in use nor the one before. busy: a session may still run from an older one.
    async clean(id, { busy = false } = {}) {
      const doc = await read(id);
      const keep = new Set([doc.current, doc.previous]);
      const known = new Set(doc.versions.map((v) => v.dir));
      for (const name of await fsp.readdir(folder(id)).catch(() => [])) {
        if (name.startsWith('versions.json')) { if (name !== 'versions.json') await fsp.rm(P.join(folder(id), name), { force: true }); continue; }
        if (keep.has(name) || (busy && known.has(name))) continue;
        if (await drop(id, name)) known.delete(name);
      }
      const left = doc.versions.filter((v) => known.has(v.dir));
      if (left.length !== doc.versions.length) await write(id, Object.assign({}, doc, { versions: left }));
    },
    ids: () => fsp.readdir(dirs.managed).catch(() => [])
  };
}

module.exports = { createVersions };
