'use strict';
// Worker thread of project search and replace: reads the candidate files and runs the pattern
// over them. The route terminates it when it takes too long, which is the only way to stop a
// regular expression that backtracks without end. It never writes.
const { parentPort, workerData } = require('worker_threads');
const fs = require('fs');
const P = require('path');
const crypto = require('crypto');
const { compile, scan, rewrite } = require('./search-core');

const { root, mode, spec, replacement, limits } = workerData;
const re = compile(spec);
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const inside = (abs) => abs === root || abs.startsWith(root.endsWith(P.sep) ? root : root + P.sep);
const realDirs = new Map(); // directory -> whether it really lies inside the root

function confined(abs) {
  const dir = P.dirname(abs);
  if (!realDirs.has(dir)) {
    let ok = false;
    try { ok = inside(fs.realpathSync(dir)); } catch (e) { /* gone */ }
    realDirs.set(dir, ok);
  }
  return realDirs.get(dir);
}

// { text, rev } of a regular UTF-8 text file, or { skip: reason }.
function load(rel) {
  const abs = P.join(root, rel);
  if (rel.split('/').some((part) => part === '..' || part === '.git') || !confined(abs)) return { skip: 'outside' };
  let data;
  try {
    const st = fs.lstatSync(abs);
    if (!st.isFile()) return { skip: 'notFile' }; // links are never followed
    if (st.size > limits.fileBytes) return { skip: 'large' };
    data = fs.readFileSync(abs, { flag: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK });
  } catch (e) { return { skip: 'missing' }; }
  if (data.subarray(0, 8000).includes(0)) return { skip: 'binary' };
  let text;
  try { text = decoder.decode(data); } catch (e) { return { skip: 'binary' }; }
  return { text, rev: crypto.createHash('sha1').update(data).digest('hex').slice(0, 16) };
}

function search(files) {
  const skipped = { large: 0, binary: 0 };
  let listed = 0, scanned = 0, truncated = false;
  for (const path of files) {
    if (listed >= limits.matches) { truncated = true; break; }
    const file = load(path);
    if (file.skip) { if (file.skip in skipped) skipped[file.skip] += 1; continue; }
    scanned += 1;
    const found = scan(file.text, re, spec, { replacement, limit: Math.min(limits.perFile, limits.matches - listed) });
    if (!found.count) continue;
    listed += found.matches.length;
    parentPort.postMessage({ file: { path, rev: file.rev, count: found.count, matches: found.matches } });
  }
  parentPort.postMessage({ done: { scanned, skipped, truncated } });
}

function replace(files) {
  let bytes = 0;
  for (const { path, rev, except } of files) {
    const file = load(path);
    if (file.skip) { parentPort.postMessage({ skipped: { path, reason: file.skip } }); continue; }
    // Not the content the preview was made from: leave it alone.
    if (file.rev !== rev) { parentPort.postMessage({ skipped: { path, reason: 'changed' } }); continue; }
    const result = rewrite(file.text, re, spec, replacement, new Set(except));
    if (!result.count) continue;
    bytes += result.text.length;
    if (bytes > limits.totalBytes) { parentPort.postMessage({ done: { tooMuch: true } }); return; }
    parentPort.postMessage({ file: { path, content: result.text, count: result.count } });
  }
  parentPort.postMessage({ done: {} });
}

if (mode === 'replace') replace(workerData.files);
else search(workerData.files);
