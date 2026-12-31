'use strict';
// GET /git/conflict and POST /git/resolve: a conflicted file as the blocks of a three-way merge
// of its index stages (base, ours, theirs), and writing the chosen result as the resolution.
const fs = require('fs');
const os = require('os');
const P = require('path');
const crypto = require('crypto');
const { renameRetry } = require('../../lib/util');
const { literal, clientPath, confine, lstatOrNull } = require('./paths');
const { readStatus, detectOperation } = require('./status');

const fsp = fs.promises;

const MAX_SIDE = 2 << 20; // one version of the file
const MAX_RESULT = 8 << 20;
const STAGES = { base: 1, ours: 2, theirs: 3 };
const HEADS = { merge: 'MERGE_HEAD', 'cherry-pick': 'CHERRY_PICK_HEAD', revert: 'REVERT_HEAD', rebase: 'REBASE_HEAD' };

async function unmergedEntry(repo, path) {
  const entry = (await readStatus(repo, path)).entries.find((e) => e.path === path);
  if (!entry || entry.kind !== 'unmerged') throw repo.fail(409, 'this file has no conflict to resolve', { notConflicted: true });
  return entry;
}

// One side of the conflict as bytes; null when that side has no such file.
async function stage(repo, name, path) {
  const result = await repo.read(['cat-file', 'blob', `:${STAGES[name]}:${path}`], { maxBytes: MAX_SIDE });
  if (result.truncated) throw repo.fail(413, 'file too large');
  return result.code === 0 ? result.stdout : null;
}

// Longer than any run of marker characters at the start of a line in the texts, so that a marker
// in the merged output can only be one that git wrote.
function markerSize(texts) {
  let longest = 0;
  for (const text of texts) {
    for (const run of text.match(/^(?:<+|\|+|=+|>+)/gm) || []) longest = Math.max(longest, run.length);
  }
  return Math.max(7, longest + 1);
}

// The output of `git merge-file --diff3` as blocks: { lines } where the sides agree (or merged
// cleanly), { ours, base, theirs } where they conflict. Lines keep a trailing "\r".
function parseMerged(text, size) {
  const marks = { ours: `${'<'.repeat(size)} ours`, base: `${'|'.repeat(size)} base`, sep: '='.repeat(size), theirs: `${'>'.repeat(size)} theirs` };
  const lines = text.split('\n');
  const eof = lines[lines.length - 1] === '';
  if (eof) lines.pop();
  const blocks = [];
  let plain = [], conflict = null, side = null;
  for (const raw of lines) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (!conflict && line === marks.ours) {
      if (plain.length) blocks.push({ lines: plain });
      plain = [];
      conflict = { ours: [], base: [], theirs: [] };
      side = 'ours';
    } else if (conflict && side === 'ours' && line === marks.base) side = 'base';
    else if (conflict && side !== 'theirs' && line === marks.sep) side = 'theirs';
    else if (conflict && side === 'theirs' && line === marks.theirs) {
      blocks.push(conflict);
      conflict = null;
    } else if (conflict) conflict[side].push(raw);
    else plain.push(raw);
  }
  if (conflict) return null; // never closed: not something this can describe
  if (plain.length) blocks.push({ lines: plain });
  return { blocks, eof };
}

async function mergeBlocks(repo, sides) {
  const texts = ['ours', 'base', 'theirs'].map((name) => (sides[name] || Buffer.alloc(0)).toString('utf8'));
  const size = markerSize(texts);
  const dir = await fsp.mkdtemp(P.join(os.tmpdir(), 'ghostdev-merge-'));
  try {
    const files = ['ours', 'base', 'theirs'].map((name) => P.join(dir, name));
    await Promise.all(files.map((file, i) => fsp.writeFile(file, sides[['ours', 'base', 'theirs'][i]] || '', { mode: 0o600 })));
    const result = await repo.read(['merge-file', '-p', '--diff3', `--marker-size=${size}`, '-L', 'ours', '-L', 'base', '-L', 'theirs', ...files],
      { maxBytes: MAX_RESULT });
    // The exit status counts the conflicts; errors are negative (255 for the shell).
    if (result.truncated || result.code < 0 || result.code > 127) throw repo.failure(result, 'merge-file');
    return parseMerged(result.stdout.toString('utf8'), size);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

// What each side is called: the branch (or commit) checked out, and the commit being brought in.
async function labels(repo, operation) {
  const [branch, head] = await Promise.all([repo.branch(), repo.head()]);
  const incoming = operation && HEADS[operation] ? await repo.query(['rev-parse', '--verify', '--quiet', '--short', HEADS[operation]]) : null;
  return { ours: branch || (head ? head.slice(0, 7) : null), theirs: incoming };
}

// GET /git/conflict?path=: { path, operation, labels, sides, blocks, eof }. `blocks` is null,
// with `reason`, when the conflict is not one between two texts.
async function conflict(repo, query) {
  const path = await clientPath(repo, query.get('path'));
  const entry = await unmergedEntry(repo, path);
  const operation = await detectOperation(repo.gitDir);
  const [base, ours, theirs] = await Promise.all(['base', 'ours', 'theirs'].map((name) => stage(repo, name, path)));
  const answer = {
    path, operation, labels: await labels(repo, operation),
    sides: { base: base !== null, ours: ours !== null, theirs: theirs !== null }, blocks: null, eof: true
  };
  const reason = (why) => Object.assign(answer, { reason: why });
  if (entry.submodule) return reason('submodule');
  if (ours === null || theirs === null) return reason('deleted'); // one side removed the file
  if ([base, ours, theirs].some((side) => side && side.includes(0))) return reason('binary');
  const merged = await mergeBlocks(repo, { base, ours, theirs });
  if (!merged) return reason('unreadable');
  return Object.assign(answer, merged);
}

// POST /git/resolve { path, content }: writes the file and stages it, which ends its conflict.
async function resolve(repo, body) {
  // It writes what the client sends into the work tree, like the file explorer and /git/replace.
  if (repo.ctx.app.cfg.filesRw === false) throw repo.fail(403, 'read-only mode', { code: 'files.readOnly', params: {} });
  const path = await clientPath(repo, body.path);
  const { content } = body;
  if (typeof content !== 'string' || content.includes('\0')) throw repo.fail(400, 'content must be text');
  await unmergedEntry(repo, path);
  const abs = await confine(repo.fail, repo.root, path);
  const existing = await lstatOrNull(abs);
  if (existing && !existing.isFile()) throw repo.fail(409, 'the path is not a regular file: resolve it from a terminal');
  await fsp.mkdir(P.dirname(abs), { recursive: true });
  const temporary = P.join(P.dirname(abs), `.ghostdev-resolve-${crypto.randomBytes(6).toString('hex')}`);
  try {
    await fsp.writeFile(temporary, content, { flag: 'wx', mode: existing ? 0o600 : 0o666 });
    if (existing) await fsp.chmod(temporary, existing.mode & 0o777);
    await renameRetry(temporary, abs);
  } finally {
    await fsp.rm(temporary, { force: true });
  }
  const added = await repo.write(['add', '--', literal(path)]);
  if (added.code !== 0) throw repo.failure(added, 'add');
  return { ok: true };
}

module.exports = { conflict, resolve, parseMerged, markerSize };
