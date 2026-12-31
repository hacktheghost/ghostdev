'use strict';
// Identifies the content of a workspace folder, to tell whether it changed since a check ran:
// the git tree of the work tree, or for plain folders a digest of file names, sizes and times.
const fsp = require('fs').promises;
const P = require('path');
const crypto = require('crypto');
const { gitIn, gitDirOf, snapshotTree } = require('../shared/snapshot');

const CACHE_MS = 10000;
const MAX_FILES = 20000;

async function folderDigest(root) {
  const hash = crypto.createHash('sha1');
  let count = 0;
  async function walk(dir) {
    const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (count >= MAX_FILES) return;
      if (entry.name === '.git' || entry.name === 'node_modules') continue;
      const path = P.join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else {
        count++;
        const st = await fsp.lstat(path).catch(() => null);
        if (st) hash.update(`${P.relative(root, path)}\0${st.size}\0${st.mtimeMs}\n`);
      }
    }
  }
  await walk(root);
  return `dir:${hash.digest('hex')}`;
}

function createFingerprints({ app, tmpDir }) {
  const cache = new Map(); // workspace -> { at, value: Promise }

  async function compute(ws) {
    const root = app.workspaces.path(ws);
    const git = gitIn(app, root);
    const repo = await gitDirOf(git, root);
    if (!repo) return folderDigest(root);
    const { tree, skipped } = await snapshotTree({ git, root, gitDir: repo.gitDir, tmpDir });
    // Secrets are not copied into git; their size and time still tell that they changed.
    const secrets = skipped.filter((s) => s.reason === 'secret');
    if (!secrets.length) return tree;
    const hash = crypto.createHash('sha1');
    for (const { path } of secrets) {
      const st = await fsp.lstat(P.join(root, path)).catch(() => null);
      hash.update(`${path}\0${st && st.size}\0${st && st.mtimeMs}\n`);
    }
    return `${tree}:${hash.digest('hex')}`;
  }

  return {
    // `fresh`: computed now; otherwise a recent one will do.
    of(ws, { fresh = false } = {}) {
      const hit = cache.get(ws);
      if (!fresh && hit && Date.now() - hit.at < CACHE_MS) return hit.value;
      const entry = { at: Date.now(), value: compute(ws) };
      cache.set(ws, entry);
      entry.value.catch(() => { if (cache.get(ws) === entry) cache.delete(ws); });
      return entry.value;
    },
    invalidate: (ws) => cache.delete(ws)
  };
}

module.exports = { createFingerprints };
