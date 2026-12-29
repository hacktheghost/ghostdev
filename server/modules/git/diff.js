'use strict';
// GET /git/diff (one file, or the file list of a branch) and GET /git/file.
const fs = require('fs');
const P = require('path');
const crypto = require('crypto');
const { parseDiff, parseNameStatus, parseNumstat } = require('./parse');
const { literal, clientPath, lstatOrNull, whilePresent } = require('./paths');
const { readStatus, untrackedStat, COUNT_BUDGET } = require('./status');
const { commitRange } = require('./history');
const fsp = fs.promises;

// How much patch is parsed and sent. `force=1` raises it to the ceiling, never further.
const LIMITS = { bytes: 2 << 20, lines: 20000 };
const CEILING = { bytes: 16 << 20, lines: 100000 };
const MAX_FILE_BYTES = 5 << 20;
const MAX_CONTEXT = 100000;
const PATCH_FLAGS = ['--patch', '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/',
  '--inter-hunk-context=0', '-M'];
const STATUS_NAMES = { A: 'added', D: 'deleted', R: 'renamed', C: 'copied', M: 'modified', T: 'modified', U: 'conflicted' };
const STAGES = new Map([['base', 1], ['ours', 2], ['theirs', 3]]);

function contextOf(value) {
  const n = value === null || value === undefined || value === '' ? NaN : Number(value);
  return Number.isInteger(n) ? Math.min(Math.max(n, 0), MAX_CONTEXT) : 3;
}

// `limit` tells a forced request that there is nothing left to raise.
const tooLarge = (limits) => Object.assign({ tooLarge: true, sections: [] }, limits === CEILING && { limit: CEILING });

// Runs a patch producing git command and parses its output, within the size limits.
async function patchView(repo, args, limits, okCodes = [0]) {
  const result = await repo.read(args, { maxBytes: limits.bytes });
  if (result.truncated) return tooLarge(limits);
  if (!okCodes.includes(result.code) || (result.code && !result.stdout.length)) throw repo.failure(result, 'diff');
  const sections = parseDiff(result.stdout.toString('latin1'));
  const lines = sections.reduce((n, s) => n + s.hunks.reduce((m, h) => m + h.lines.length, 0), 0);
  return lines > limits.lines ? tooLarge(limits) : { tooLarge: false, sections };
}

// `revs` picks the two sides: [] index to worktree, ['--cached'] HEAD to index, [commit] commit to
// worktree, [from, to] two commits.
async function trackedDiff(repo, path, revs, context, flags = [], limits = LIMITS) {
  // Renames are only found when git sees both names, so look the old one up first.
  const changes = parseNameStatus(await repo.text(['diff', '--name-status', '-z', '-M', ...revs, '--']));
  const change = changes.find((c) => c.path === path);
  // Also keeps a directory path from matching, and merging, the changes of everything below it.
  if (!change) return { tooLarge: false, sections: [], origPath: null };
  const origPath = change.origPath || null;
  const paths = [origPath, path].filter(Boolean).map(literal);
  const view = await patchView(repo, ['diff', ...PATCH_FLAGS, `-U${context}`, ...flags, ...revs, '--', ...paths], limits);
  return Object.assign(view, { origPath, letter: change.status });
}

// git's own heuristic: a NUL byte near the start.
async function looksBinary(abs) {
  const handle = await fsp.open(abs, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(8000), 0, 8000, 0);
    return buffer.subarray(0, bytesRead).includes(0);
  } finally {
    await handle.close();
  }
}

// An untracked file shows as entirely added.
const untrackedDiff = (repo, path, context, limits = LIMITS) =>
  whilePresent(repo.fail, P.join(repo.root, path), () => addedView(repo, path, context, limits));

async function addedView(repo, path, context, limits) {
  const st = await lstatOrNull(P.join(repo.root, path));
  if (!st) throw repo.fail(404, 'no such file');
  if (st.isDirectory()) return { tooLarge: false, sections: [], directory: true };
  if (!st.isFile() && !st.isSymbolicLink()) throw repo.fail(400, 'not a regular file');
  if (st.size > limits.bytes) {
    // Large images and the like are "binary", which the viewer can preview, not "too large".
    if (await looksBinary(P.join(repo.root, path))) return { tooLarge: false, sections: [{ binary: true, hunks: [] }] };
    return tooLarge(limits);
  }
  const file = path === '-' ? './-' : path; // a lone "-" would mean stdin
  const view = await patchView(repo, ['diff', '--no-index', ...PATCH_FLAGS, `-U${context}`, '--', '/dev/null', file], limits, [0, 1]);
  if (file !== path) for (const s of view.sections) s.header = s.header.map((l) => l.replace(/([ab])\/\.\//g, '$1/'));
  return view;
}

const text = (latin1) => Buffer.from(latin1, 'latin1').toString('utf8');

// Identifies the content of a hunk, so staging can notice that the file changed meanwhile.
const hunkId = (hunk) => crypto.createHash('sha1')
  .update(hunk.lines.map((l) => `${l.t}${l.noEol ? '!' : ' '}${l.text}`).join('\n'), 'latin1')
  .digest('hex').slice(0, 12);

const publicHunk = (h) => ({
  header: text(h.header), id: hunkId(h),
  oldStart: h.oldStart, oldLines: h.oldLines, newStart: h.newStart, newLines: h.newLines,
  lines: h.lines.map((l) => Object.assign({ t: l.t, old: l.old, new: l.new, text: text(l.text) }, l.noEol && { noEol: true }))
});

// `entry` is the file's status entry, when there is one.
function fileDiff(path, view, status, entry) {
  const { sections } = view;
  const first = (key, list) => (list.find((s) => s[key]) || {})[key] || null;
  const oldMode = first('oldMode', sections);
  const newMode = first('newMode', [...sections].reverse()); // a type change is two sections
  return Object.assign({
    path, oldPath: view.origPath || null,
    status: status || STATUS_NAMES[view.letter] || 'unchanged',
    binary: sections.some((s) => s.binary), tooLarge: view.tooLarge, oldMode, newMode,
    hunks: sections.flatMap((s) => s.hunks).map(publicHunk)
  },
  // A dirty submodule has no mode line in its diff, only the status knows.
  ((entry && entry.submodule) || oldMode === '160000' || newMode === '160000') && { submodule: true },
  view.directory && { directory: true }, view.limit && { limit: view.limit });
}

// Bytes on one side of a diff, null where that side does not exist. A side is a git object name,
// or { file } for the work tree.
async function sideSize(repo, side) {
  if (side === null) return null;
  if (side.file) {
    const st = await lstatOrNull(P.join(repo.root, side.file));
    return st && !st.isDirectory() ? st.size : null;
  }
  const size = await repo.query(['cat-file', '-s', side]);
  return size === null ? null : Number(size);
}

// A binary diff has no hunks to show; the viewer shows the sizes instead.
async function withSizes(repo, result, from, to) {
  if (!result.binary) return result;
  const [oldSize, newSize] = await Promise.all([sideSize(repo, from), sideSize(repo, to)]);
  return Object.assign(result, { oldSize, newSize });
}

async function mergeBaseOf(repo, base) {
  const [sha, head] = await Promise.all([repo.resolveCommit(base), repo.head()]);
  if (!sha) throw repo.fail(404, 'unknown base ref');
  if (!head) throw repo.fail(409, 'there are no commits yet');
  const mergeBase = await repo.mergeBase(sha, head);
  if (!mergeBase) throw repo.fail(409, `this branch has no history in common with ${base}`);
  return { sha, mergeBase };
}

// The whole branch against its merge base: committed and uncommitted changes and untracked files.
async function compareBranch(repo, base) {
  const { sha, mergeBase } = await mergeBaseOf(repo, base);
  const [names, counts, current, divergence] = await Promise.all([
    repo.text(['diff', '--name-status', '-z', '-M', mergeBase, '--']),
    repo.text(['diff', '--numstat', '-z', '-M', '--no-ext-diff', '--no-textconv', mergeBase, '--']),
    readStatus(repo),
    repo.divergence(sha, 'HEAD')
  ]);
  const stats = parseNumstat(counts);
  const byPath = new Map();
  for (const change of parseNameStatus(names)) {
    const stat = stats.get(change.path) || { insertions: 0, deletions: 0, binary: false };
    const status = change.status === 'T' ? 'M' : change.status;
    byPath.set(change.path, Object.assign({ path: change.path, status }, stat, change.origPath && { origPath: change.origPath }));
  }
  const budget = { left: COUNT_BUDGET };
  for (const e of current.entries) {
    if (e.kind !== 'untracked' || e.directory) continue;
    byPath.set(e.path, Object.assign({ path: e.path, status: '?' }, await untrackedStat(P.join(repo.root, e.path), budget)));
  }
  const files = [...byPath.values()].sort((a, b) => (a.path < b.path ? -1 : 1));
  const total = (key) => files.reduce((sum, f) => sum + (f[key] || 0), 0);
  return {
    base, mergeBase, ...divergence, files,
    totals: { insertions: total('insertions'), deletions: total('deletions'), files: files.length }
  };
}

async function diff(repo, query) {
  const commit = query.get('commit'), base = query.get('base');
  // Without a path: the files of the whole branch, against the workspace's base unless told otherwise.
  if (!query.has('path')) {
    const against = base || repo.ws.base;
    if (!against) throw repo.fail(400, 'path or base is required: this workspace has no base branch', { noBase: true });
    return repo.ctx.reads.share(repo.commonDir, ['compare', repo.root, against],
      () => compareBranch(repo, against), repo.since);
  }
  const path = await clientPath(repo, query.get('path'));
  const context = contextOf(query.get('context'));
  const flags = query.get('w') === '1' ? ['--ignore-all-space'] : [];
  const limits = query.get('force') === '1' ? CEILING : LIMITS;
  // One tracked comparison. `from` and `to` name its sides for git (":0" is the index); without a
  // `to`, the new side is the work tree.
  const compared = async (revs, from, to, status, entry) => {
    const view = await trackedDiff(repo, path, revs, context, flags, limits);
    return withSizes(repo, fileDiff(path, view, status, entry),
      `${from}:${view.origPath || path}`, to ? `${to}:${path}` : { file: path });
  };
  if (commit) {
    const revs = await commitRange(repo, commit);
    return compared(revs, revs[0], revs[1]);
  }

  const staged = query.get('staged') === '1';
  const entry = (await readStatus(repo, path)).entries.find((e) => e.path === path);
  if (entry && entry.kind === 'untracked' && (base || !staged)) {
    const view = await untrackedDiff(repo, path, context, limits);
    return withSizes(repo, fileDiff(path, view, 'untracked'), null, { file: path });
  }
  if (entry && entry.kind === 'unmerged' && !base) {
    // A combined diff has no usable line model: show the worktree file, markers included.
    const result = await compared(['HEAD'], 'HEAD', null, 'conflicted');
    return Object.assign(result, { conflicted: true, conflict: entry.stages });
  }
  if (base) {
    const { mergeBase } = await mergeBaseOf(repo, base);
    return compared([mergeBase], mergeBase, null, null, entry);
  }
  return staged ? compared(['--cached'], 'HEAD', ':0', null, entry) : compared([], ':0', null, null, entry);
}

function readWorktree(repo, path) {
  const abs = P.join(repo.root, path);
  return whilePresent(repo.fail, abs, () => worktreeBytes(repo, abs));
}

async function worktreeBytes(repo, abs) {
  const st = await lstatOrNull(abs);
  if (!st) throw repo.fail(404, 'no such file');
  // What git stores; never followed. Windows keeps the target of a link with backslashes, git with "/".
  if (st.isSymbolicLink()) return Buffer.from(process.platform === 'win32' ? (await fsp.readlink(abs)).replace(/\\/g, '/') : await fsp.readlink(abs));
  if (!st.isFile()) throw repo.fail(400, 'not a file');
  if (st.size > MAX_FILE_BYTES) throw repo.fail(413, 'file too large');
  return fsp.readFile(abs, { flag: fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK });
}

// `ref` is a commit-ish, "index", or one side of a conflict.
async function readObject(repo, ref, path) {
  let object = `:0:${path}`;
  if (STAGES.has(ref)) object = `:${STAGES.get(ref)}:${path}`;
  else if (ref !== 'index') {
    const sha = await repo.resolveCommit(ref);
    if (!sha) throw repo.fail(404, 'unknown ref');
    object = `${sha}:${path}`;
  }
  const type = await repo.query(['cat-file', '-t', object]);
  if (type === null) throw repo.fail(404, 'no such file at that ref');
  if (type !== 'blob') throw repo.fail(400, 'not a file');
  const result = await repo.read(['cat-file', 'blob', object], { maxBytes: MAX_FILE_BYTES });
  if (result.truncated) throw repo.fail(413, 'file too large');
  if (result.code !== 0) throw repo.failure(result, 'cat-file');
  return result.stdout;
}

// Raw bytes, never with a type the browser would execute.
async function file(repo, query, res) {
  const path = await clientPath(repo, query.get('path'));
  const ref = query.get('ref') || 'worktree';
  const data = ref === 'worktree' ? await readWorktree(repo, path) : await readObject(repo, ref, path);
  res.writeHead(200, {
    'Content-Type': data.includes(0) ? 'application/octet-stream' : 'text/plain; charset=utf-8',
    'Content-Length': data.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'
  });
  res.end(data);
}

module.exports = { diff, file, trackedDiff, untrackedDiff, contextOf, hunkId };
