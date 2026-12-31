'use strict';
// Parsers for git's machine formats. Pure functions; no human-readable output is interpreted.

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

// Splits off `n` space separated fields; the rest (a path, which may contain spaces) stays whole.
function splitFields(record, n) {
  const fields = [];
  let at = 0;
  for (let i = 0; i < n; i++) {
    const space = record.indexOf(' ', at);
    fields.push(record.slice(at, space));
    at = space + 1;
  }
  fields.push(record.slice(at));
  return fields;
}

function statusHeader(head, record) {
  const [, key, ...rest] = record.split(' ');
  if (key === 'branch.oid') head.oid = rest[0] === '(initial)' ? null : rest[0];
  else if (key === 'branch.head') head.branch = rest[0] === '(detached)' ? null : rest[0];
  else if (key === 'branch.upstream') head.upstream = rest[0];
  else if (key === 'branch.ab') { head.ahead = Math.abs(Number(rest[0])) || 0; head.behind = Math.abs(Number(rest[1])) || 0; }
}

const isSubmodule = (sub, modes) => sub[0] === 'S' || modes.includes('160000');

// `git status --porcelain=v2 --branch -z`
function parseStatus(text) {
  const head = { oid: null, branch: null, upstream: null, ahead: 0, behind: 0 };
  const entries = [];
  const records = text.split('\0');
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    const kind = record[0];
    if (kind === '#') statusHeader(head, record);
    else if (kind === '1') {
      const [, xy, sub, mH, mI, mW, , , path] = splitFields(record, 8);
      entries.push({ kind: 'changed', x: xy[0], y: xy[1], path, submodule: isSubmodule(sub, [mH, mI, mW]) });
    } else if (kind === '2') {
      const [, xy, sub, mH, mI, mW, , , , path] = splitFields(record, 9);
      entries.push({ kind: 'renamed', x: xy[0], y: xy[1], path, origPath: records[++i], submodule: isSubmodule(sub, [mH, mI, mW]) });
    } else if (kind === 'u') {
      const [, xy, sub, m1, m2, m3, mW, , , , path] = splitFields(record, 10);
      const stages = { base: m1 !== '000000', ours: m2 !== '000000', theirs: m3 !== '000000' };
      entries.push({ kind: 'unmerged', x: xy[0], y: xy[1], path, stages, submodule: isSubmodule(sub, [m1, m2, m3, mW]) });
    } else if (kind === '?') {
      const path = record.slice(2);
      // A directory is only listed when it is a nested repository (or in collapsed mode).
      if (path.endsWith('/')) entries.push({ kind: 'untracked', x: '?', y: '?', path: path.slice(0, -1), directory: true });
      else entries.push({ kind: 'untracked', x: '?', y: '?', path });
    }
  }
  return { head, entries };
}

// `git diff --numstat -z` -> Map(path -> counts)
function parseNumstat(text) {
  const stats = new Map();
  const fields = text.split('\0');
  for (let i = 0; i < fields.length; i++) {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(fields[i]);
    if (!match) continue;
    const [, added, deleted] = match;
    let path = match[3];
    if (!path) { i += 2; path = fields[i]; } // renames: empty path, then old and new
    const entry = { insertions: Number(added) || 0, deletions: Number(deleted) || 0, binary: added === '-' };
    const previous = stats.get(path); // unmerged paths are listed twice, once as 0/0
    if (!previous || previous.insertions + previous.deletions <= entry.insertions + entry.deletions) stats.set(path, entry);
  }
  return stats;
}

// `git diff --name-status -z` -> [{ status, path, origPath? }]
function parseNameStatus(text) {
  const fields = text.split('\0');
  const files = [];
  for (let i = 0; i + 1 < fields.length;) {
    const status = fields[i][0];
    if (status === 'R' || status === 'C') { files.push({ status, origPath: fields[i + 1], path: fields[i + 2] }); i += 3; }
    else { files.push({ status, path: fields[i + 1] }); i += 2; }
  }
  return files;
}

function headerLine(section, line) {
  section.header.push(line);
  const value = () => line.slice(line.lastIndexOf(' ') + 1);
  if (line.startsWith('new file mode ')) { section.added = true; section.newMode = value(); }
  else if (line.startsWith('deleted file mode ')) { section.deleted = true; section.oldMode = value(); }
  else if (line.startsWith('old mode ')) section.oldMode = value();
  else if (line.startsWith('new mode ')) section.newMode = value();
  else if (line.startsWith('rename from ')) section.renamed = true;
  else if (line.startsWith('index ') && line.split(' ').length === 3) section.oldMode = section.newMode = value();
  else if (line.startsWith('Binary files ') || line === 'GIT binary patch') section.binary = true;
}

// Consumes exactly the number of lines the hunk header announces, so content that looks like a
// header (a removed line "-- a/x" shows as "--- a/x") cannot confuse the parser.
function readHunk(lines, at, match, section) {
  const hunk = {
    header: lines[at],
    oldStart: Number(match[1]), oldLines: match[2] === undefined ? 1 : Number(match[2]),
    newStart: Number(match[3]), newLines: match[4] === undefined ? 1 : Number(match[4]),
    lines: []
  };
  let oldNo = hunk.oldStart, newNo = hunk.newStart, oldLeft = hunk.oldLines, newLeft = hunk.newLines;
  let i = at;
  while (i + 1 < lines.length && (oldLeft > 0 || newLeft > 0 || lines[i + 1][0] === '\\')) {
    const line = lines[++i];
    const mark = line[0], text = line.slice(1);
    if (mark === '\\') hunk.lines[hunk.lines.length - 1].noEol = true;
    else if (mark === '-') { hunk.lines.push({ t: 'del', old: oldNo++, new: null, text }); oldLeft--; }
    else if (mark === '+') { hunk.lines.push({ t: 'add', old: null, new: newNo++, text }); newLeft--; }
    else { hunk.lines.push({ t: 'ctx', old: oldNo++, new: newNo++, text }); oldLeft--; newLeft--; }
  }
  section.hunks.push(hunk);
  return i;
}

// `git diff --patch`, decoded as latin1 so that every byte of the files survives.
function parseDiff(text) {
  const lines = text.split('\n');
  const sections = [];
  let section = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('diff --')) {
      section = { header: [line], hunks: [], binary: false, combined: !line.startsWith('diff --git ') };
      sections.push(section);
    } else if (section && !section.combined) {
      const match = HUNK_RE.exec(line);
      if (match) i = readHunk(lines, i, match, section);
      else if (line && !section.hunks.length) headerLine(section, line);
    }
  }
  return sections;
}

// `git log -z --format=LOG_FORMAT`
const LOG_FORMAT = '%H%x00%P%x00%D%x00%aN%x00%aE%x00%at%x00%s';
function parseLog(text) {
  const fields = text.split('\0');
  const commits = [];
  for (let i = 0; i + 6 < fields.length; i += 7) {
    const [sha, parents, refs, author, email, ts, subject] = fields.slice(i, i + 7);
    commits.push({ sha, parents: parents ? parents.split(' ') : [], refs: refs ? refs.split(', ') : [], author, email, ts: Number(ts), subject });
  }
  return commits;
}

module.exports = { parseStatus, parseNumstat, parseNameStatus, parseDiff, parseLog, LOG_FORMAT, HUNK_RE };
