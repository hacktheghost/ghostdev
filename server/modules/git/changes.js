'use strict';
// POST /git/stage, /git/unstage, /git/discard and the three *-hunk routes.
const fs = require('fs');
const P = require('path');
const crypto = require('crypto');
const { renameRetry } = require('../../lib/util');
const { HUNK_RE } = require('./parse');
const { literal, clientPath, clientPaths, confine, lstatOrNull, whilePresent } = require('./paths');
const { readStatus, isStaged, isUnstaged } = require('./status');
const { trackedDiff, untrackedDiff, contextOf, hunkId } = require('./diff');
const { buildPatch, selection, revertHunk } = require('./patch');
const { tidy } = require('./repo');

const fsp = fs.promises;

const MAX_REWRITE = 64 << 20; // largest file a single hunk is discarded from
const WHOLE = {
  stage: 'this change cannot be staged in parts: stage the whole file',
  discard: 'this change cannot be discarded in parts: discard the whole file'
};
const covers = (wanted, path) => wanted.some((w) => path === w || path.startsWith(`${w}/`));

// Runs a git command over `paths`, passed on stdin so their number is not limited by argv.
async function overPaths(repo, args, paths, encoding = 'utf8') {
  const input = Buffer.from(paths.map((p) => `${literal(p)}\0`).join(''), encoding);
  const result = await repo.write([...args, '--pathspec-from-file=-', '--pathspec-file-nul'], { input });
  if (result.code === 0) return;
  // The second form is `add` on a file that was deleted while git was reading it.
  if (/did not match any file|(?:open\("[^\n]*"\)|unable to stat '[^\n]*'): No such file or directory/.test(result.stderr)) {
    throw repo.fail(404, 'no such file');
  }
  throw repo.failure(result, args[0]);
}

// "All" replays the names git reports, so those are kept byte for byte (see readStatus).
const encodingFor = (body) => (body.all === true ? 'latin1' : 'utf8');

async function stage(repo, body) {
  const encoding = encodingFor(body);
  const wanted = body.all === true ? null : await clientPaths(repo, body.paths);
  const { entries } = await readStatus(repo, undefined, encoding);
  let paths;
  if (!wanted) {
    // Conflicts are resolved one by one, and nested repositories are added on purpose only.
    // (They have to be listed: `git add` ignores exclude pathspecs for unmerged files.)
    paths = entries.filter((e) => e.kind !== 'unmerged' && !e.nested && isUnstaged(e))
      .flatMap((e) => (e.y === 'R' ? [e.path, e.origPath] : [e.path]));
  } else {
    // `git add` rejects a path whose deletion is already staged: leave what is settled alone.
    const settled = new Set(entries.filter((e) => !isUnstaged(e)).flatMap((e) => [e.path, e.origPath]));
    for (const e of entries.filter(isUnstaged)) settled.delete(e.path);
    paths = wanted.filter((path) => !settled.has(path));
  }
  if (paths.length) await overPaths(repo, ['add', '-A'], paths, encoding);
  return { ok: true };
}

async function unstage(repo, body) {
  const encoding = encodingFor(body);
  const { entries } = await readStatus(repo, undefined, encoding);
  let chosen = entries.filter(isStaged);
  if (body.all !== true) {
    const wanted = await clientPaths(repo, body.paths);
    if (entries.some((e) => e.kind === 'unmerged' && covers(wanted, e.path))) {
      throw repo.fail(409, 'conflicted files cannot be unstaged', { conflicts: true });
    }
    chosen = chosen.filter((e) => covers(wanted, e.path) || (e.origPath && covers(wanted, e.origPath)));
  }
  // Both names of a staged rename, or the old one would stay deleted in the index.
  const paths = chosen.flatMap((e) => (e.x === 'R' ? [e.path, e.origPath] : [e.path]));
  if (paths.length) await overPaths(repo, ['reset', '-q'], paths, encoding);
  return { ok: true };
}

// Sorts the entries under the requested paths by what discarding has to do with each of them.
function planDiscard(repo, entries, wanted) {
  const plan = { restore: [], forget: [], remove: [], skipped: wanted.filter((w) => !entries.some((e) => covers([w], e.path))) };
  for (const e of entries.filter((entry) => covers(wanted, entry.path))) {
    // Such a name arrives mangled: deleting by it would do nothing and report success.
    if (e.path.includes('\ufffd')) throw repo.fail(409, `${e.path} has a name that is not valid UTF-8: discard it from a terminal`);
    if (e.kind === 'unmerged') throw repo.fail(409, `${e.path} has a conflict: resolve it or abort the operation`, { conflicts: true });
    if (e.nested) throw repo.fail(409, `${e.path} is a separate git repository: delete it from a terminal`);
    if (e.directory) throw repo.fail(409, `${e.path} has too many untracked files to list: delete it from a terminal`);
    if (e.kind === 'untracked') plan.remove.push(e.path);
    else if (e.submodule || e.y === '.') plan.skipped.push(e.path); // nothing unstaged that can be undone
    else if (e.y === 'A') { plan.forget.push(e.path); plan.remove.push(e.path); } // `git add -N`
    else if (e.y === 'R') { plan.restore.push(e.origPath); plan.forget.push(e.path); plan.remove.push(e.path); }
    else plan.restore.push(e.path);
  }
  return plan;
}

// Deletes files that git does not track, then the directories that leaves empty.
async function removeFiles(repo, paths) {
  for (const path of paths) {
    const abs = await confine(repo.fail, repo.root, path);
    await fsp.rm(abs, { force: true }); // removes a symlink itself, never its target
    for (let dir = P.dirname(abs); dir !== repo.root; dir = P.dirname(dir)) {
      try { await fsp.rmdir(dir); } catch (e) { break; }
    }
  }
}

// Throws away unstaged work only: tracked files are restored from the index.
async function discard(repo, body) {
  const wanted = await clientPaths(repo, body.paths);
  const plan = planDiscard(repo, (await readStatus(repo)).entries, wanted);
  if (plan.forget.length) await overPaths(repo, ['rm', '--cached', '-q', '-f'], plan.forget);
  // Delete first: an untracked file or link can be in the way of what has to be restored.
  await removeFiles(repo, plan.remove);
  if (plan.restore.length) await overPaths(repo, ['restore', '--worktree'], plan.restore);
  return { ok: true, restored: plan.restore, deleted: plan.remove, skipped: plan.skipped };
}

// The ranges of a hunk header as GET /git/diff returned it.
function hunkRange(repo, header) {
  const match = typeof header === 'string' && HUNK_RE.exec(header);
  if (!match) throw repo.fail(400, 'hunk must be a hunk header');
  return { oldStart: Number(match[1]), oldLines: Number(match[2] ?? 1), newStart: Number(match[3]), newLines: Number(match[4] ?? 1) };
}

function findHunk(sections, range, id) {
  for (const section of sections) {
    const hunk = section.hunks.find((h) => Object.keys(range).every((key) => h[key] === range[key]));
    if (hunk) return !id || id === hunkId(hunk) ? { section, hunk } : null;
  }
  return null;
}

// `git apply` has to accept the whole patch before anything is written.
async function checkPatch(repo, args, input) {
  const check = await repo.write([...args, '--check'], { input });
  if (check.code !== 0) throw repo.fail(409, 'the change no longer applies: reload the diff', { stale: true, output: tidy(check.stderr) });
}

const isLink = (section) => section.oldMode === '120000' || section.newMode === '120000';

const applyArgs = (flags, zeroContext) => ['apply', ...flags, '--whitespace=nowarn', ...(zeroContext ? ['--unidiff-zero'] : [])];

async function applyToIndex(repo, patch, { reverse, zeroContext }) {
  const args = applyArgs(['--cached', ...(reverse ? ['--reverse'] : [])], zeroContext);
  const input = Buffer.from(patch, 'latin1');
  await checkPatch(repo, args, input);
  const result = await repo.write(args, { input });
  if (result.code !== 0) throw repo.failure(result, 'apply');
}

// A hunk of an untracked file is cut from the raw file. If `git add` would store something else
// (line ending normalisation, LFS and other clean filters), picking lines would bypass that.
function isFiltered(repo, path) {
  const abs = P.join(repo.root, path);
  const hash = async (flags) => (await repo.text(['hash-object', ...flags, '--', path])).trim();
  return whilePresent(repo.fail, abs, async () => {
    if ((await fsp.lstat(abs)).isSymbolicLink()) return false;
    return (await hash([])) !== (await hash(['--no-filters']));
  });
}

// A filter or a re-encoding makes the file's bytes something else than the lines of the diff.
async function isRewritten(repo, path) {
  const fields = (await repo.text(['check-attr', '-z', 'filter', 'working-tree-encoding', '--', path])).split('\0');
  return fields.some((value, i) => i % 3 === 2 && value !== 'unspecified' && value !== 'unset');
}

// What a *-hunk request asks for.
async function hunkRequest(repo, body) {
  const path = await clientPath(repo, body.path);
  const range = hunkRange(repo, body.hunk);
  const lines = body.lines === undefined ? null : body.lines;
  if (lines && !(Array.isArray(lines) && lines.length && lines.every(Number.isInteger))) {
    throw repo.fail(400, 'lines must be a non-empty list of line indexes');
  }
  const context = contextOf(body.context);
  const entry = (await readStatus(repo, path)).entries.find((e) => e.path === path);
  if (entry && entry.kind === 'unmerged') throw repo.fail(409, 'resolve the conflict first', { conflicts: true });
  return { path, range, lines, context, entry, untracked: !!entry && entry.kind === 'untracked' };
}

// The named hunk in a fresh diff of the side the request acts on (`revs` as for trackedDiff).
async function currentHunk(repo, request, id, revs, refusal) {
  const { path, range, lines, context, entry, untracked } = request;
  const view = untracked ? await untrackedDiff(repo, path, context) : await trackedDiff(repo, path, revs, context);
  const whole = (entry && entry.submodule) || view.tooLarge || view.directory || view.sections.length > 1 ||
    view.sections.some((s) => s.binary || s.oldMode === '160000' || s.newMode === '160000') ||
    (untracked && lines && await isFiltered(repo, path));
  if (whole) throw repo.fail(400, refusal);
  const found = findHunk(view.sections, range, id);
  if (!found) throw repo.fail(409, 'the file changed: reload the diff', { stale: true });
  // Part of a symlink's target is not a target.
  const selected = lines && isLink(found.section) && selection(found.hunk, lines, 'old');
  if (selected && selected.partial) throw repo.fail(400, refusal);
  return found;
}

// Moves one hunk (or some of its lines) into the index, or with `unstaging` back out of it.
async function applyHunk(repo, body, unstaging) {
  const request = await hunkRequest(repo, body);
  if (request.untracked && unstaging) throw repo.fail(409, 'nothing is staged for this file', { stale: true });
  // The only hunk of a new file is the whole file: `git add` gets its mode and filters right.
  if (request.untracked && !request.lines) return stage(repo, { paths: [request.path] });

  const { section, hunk } = await currentHunk(repo, request, body.id, unstaging ? ['--cached'] : [], WHOLE.stage);
  const patch = buildPatch(section, hunk, request.lines, unstaging ? 'new' : 'old');
  if (!patch) throw repo.fail(400, 'no changed lines selected');
  await applyToIndex(repo, patch, { reverse: unstaging, zeroContext: request.context === 0 });
  return { ok: true };
}

// The answer when a file is no longer what it was a moment ago.
async function movedOn(repo, abs) {
  return await lstatOrNull(abs) ? repo.fail(409, 'the file changed: reload the diff', { stale: true })
    : repo.fail(404, 'no such file');
}

// Writes an existing file atomically, keeping its permissions; a missing one as git would create it.
// `existing` is the lstat taken before the file was read.
async function writeContent(repo, abs, content, existing, executable) {
  if (!existing) {
    await fsp.mkdir(P.dirname(abs), { recursive: true });
    return fsp.writeFile(abs, content, { flag: 'wx', mode: executable ? 0o777 : 0o666 });
  }
  const temporary = P.join(P.dirname(abs), `.ghostdev-discard-${crypto.randomBytes(6).toString('hex')}`);
  try {
    await fsp.writeFile(temporary, content, { flag: 'wx', mode: 0o600 });
    await fsp.chmod(temporary, existing.mode & 0o777);
    // An agent or an editor may have written or deleted it while the new text was worked out.
    const now = await lstatOrNull(abs);
    if (!now || ['ino', 'size', 'mtimeMs'].some((key) => now[key] !== existing[key])) throw await movedOn(repo, abs);
    await renameRetry(temporary, abs);
  } finally {
    await fsp.rm(temporary, { force: true });
  }
}

// Carries out an accepted discard. Only the work tree changes.
async function revertInWorktree(repo, { path, entry }, section, hunk, selected) {
  if (!selected.partial && section.added) { // without its lines a new file is no file
    if (entry.y === 'A') await overPaths(repo, ['rm', '--cached', '-q', '-f'], [path]); // `git add -N`
    return removeFiles(repo, [path]);
  }
  // A whole deletion or link comes back exactly as a checkout would write it.
  if (!selected.partial && (section.deleted || isLink(section))) return overPaths(repo, ['restore', '--worktree'], [path]);

  const abs = P.join(repo.root, path);
  const existing = await lstatOrNull(abs);
  if (existing && !existing.isFile()) throw repo.fail(409, 'the file changed: reload the diff', { stale: true });
  if ((existing && existing.size > MAX_REWRITE) || await isRewritten(repo, path)) throw repo.fail(400, WHOLE.discard);
  const flag = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
  const content = existing ? await fsp.readFile(abs, { flag }).catch(async () => { throw await movedOn(repo, abs); })
    : Buffer.alloc(0);
  const result = revertHunk(content, hunk, selected.lines, !!existing && await isFiltered(repo, path));
  // git accepted the patch but the bytes differ from its view of them, as with `ident`.
  if (!result) throw repo.fail(400, WHOLE.discard);
  await writeContent(repo, abs, result, existing, section.oldMode === '100755');
}

// Undoes one unstaged hunk (or some of its lines) in the work tree; the index stays as it is.
async function discardHunk(repo, body) {
  // Without the content id, a file edited since the diff was shown would lose unseen changes.
  if (typeof body.id !== 'string' || !body.id) throw repo.fail(400, 'id is required to discard a hunk');
  const request = await hunkRequest(repo, body);
  const { section, hunk } = await currentHunk(repo, request, body.id, [], WHOLE.discard);
  const selected = selection(hunk, request.lines, 'new');
  if (!selected) throw repo.fail(400, 'no changed lines selected');
  const patch = buildPatch(section, hunk, request.lines, 'new');
  await checkPatch(repo, applyArgs(['--reverse'], request.context === 0), Buffer.from(patch, 'latin1'));
  await revertInWorktree(repo, request, section, hunk, selected);
  return { ok: true };
}

const stageHunk = (repo, body) => applyHunk(repo, body, false);
const unstageHunk = (repo, body) => applyHunk(repo, body, true);

module.exports = { stage, unstage, discard, stageHunk, unstageHunk, discardHunk };
