// Changed files as groups and as a compacted folder tree. Pure; unit-tested.

export const GROUPS = ['conflicts', 'staged', 'changes', 'untracked'];

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const byName = (a, b) => collator.compare(a.name, b.name);
const byPath = (a, b) => collator.compare(a.path, b.path);

const STATUS_KIND = { M: 'modified', A: 'added', D: 'deleted', R: 'renamed', C: 'copied', T: 'type', U: 'conflict', '?': 'untracked' };

export const statusKind = (letter) => STATUS_KIND[letter] || 'modified';
// What the badge shows: conflicts "!", untracked "U" (as editors do), else git's letter.
export const statusLetter = (kind) => ({ conflict: '!', untracked: 'U', added: 'A', deleted: 'D', renamed: 'R', copied: 'C', type: 'T' }[kind] || 'M');

// Per-side counts matter when a file has both staged and unstaged changes.
function counts(file, side) {
  const stats = side === 'staged' ? file.stagedStat : side === 'unstaged' ? file.unstagedStat : null;
  if (stats) return { insertions: stats.insertions, deletions: stats.deletions };
  return { insertions: file.insertions, deletions: file.deletions };
}

function entry(file, group, kind, side, collapsed) {
  return {
    path: file.path,
    origPath: file.origPath || null,
    group,
    kind,
    binary: !!file.binary,
    // A directory entry is a nested repository, or, in a collapsed listing, maybe just a folder.
    ...(file.directory ? { directory: true, folder: !!collapsed && !file.nested } : {}),
    ...(file.submodule ? { submodule: true } : {}),
    ...counts(file, side),
  };
}

// A file with staged and unstaged changes is listed in both groups.
export function groupStatus(files, { collapsed = false } = {}) {
  const groups = { conflicts: [], staged: [], changes: [], untracked: [] };
  for (const file of files || []) {
    if (file.conflicted) { groups.conflicts.push(entry(file, 'conflicts', 'conflict')); continue; }
    if (file.untracked) { groups.untracked.push(entry(file, 'untracked', 'untracked', null, collapsed)); continue; }
    const staged = file.staged ?? !' ?'.includes(file.index || ' ');
    const unstaged = file.unstaged ?? !' ?'.includes(file.worktree || ' ');
    if (staged) groups.staged.push(entry(file, 'staged', statusKind(file.index), unstaged ? 'staged' : null));
    if (unstaged) {
      const e = entry(file, 'changes', statusKind(file.worktree), staged ? 'unstaged' : null);
      // The rename belongs to the staged side; the unstaged change is to the new path.
      if (staged) e.origPath = null;
      groups.changes.push(e);
    }
  }
  for (const list of Object.values(groups)) list.sort(byPath);
  return groups;
}

// Entries of a comparison or a commit: { path, origPath?, status, insertions, deletions }.
export function compareEntries(files) {
  return (files || []).map((f) => ({
    path: f.path,
    origPath: f.origPath || null,
    group: 'compare',
    kind: statusKind((f.status || 'M')[0]),
    binary: !!f.binary,
    insertions: f.insertions,
    deletions: f.deletions,
  })).sort(byPath);
}

export function buildTree(entries) {
  const root = { name: '', path: '', dirs: new Map(), files: [] };
  for (const e of entries) {
    const parts = e.path.split('/');
    let node = root;
    for (let i = 0; i < parts.length - 1; i += 1) {
      let next = node.dirs.get(parts[i]);
      if (!next) {
        next = { name: parts[i], path: node.path ? node.path + '/' + parts[i] : parts[i], dirs: new Map(), files: [] };
        node.dirs.set(parts[i], next);
      }
      node = next;
    }
    node.files.push({ name: parts[parts.length - 1], entry: e });
  }
  return compact(root, true);
}

// "a" holding only "b" holding only "c" becomes one row "a/b/c".
function compact(node, isRoot = false) {
  let current = node;
  while (!isRoot && current.files.length === 0 && current.dirs.size === 1) {
    const [only] = current.dirs.values();
    current = { ...only, name: current.name + '/' + only.name };
  }
  const dirs = new Map();
  for (const [key, child] of current.dirs) dirs.set(key, compact(child));
  return { ...current, dirs };
}

export function treeFiles(node, out = []) {
  for (const dir of [...node.dirs.values()].sort(byName)) treeFiles(dir, out);
  for (const file of [...node.files].sort(byName)) out.push(file.entry);
  return out;
}

function summary(node) {
  const files = treeFiles(node);
  return {
    files,
    count: files.length,
    insertions: files.reduce((n, f) => n + (f.insertions || 0), 0),
    deletions: files.reduce((n, f) => n + (f.deletions || 0), 0),
  };
}

export const groupKey = (group) => 'g:' + group;
export const dirKey = (group, path) => 'd:' + group + ':' + path;
export const fileKey = (group, path) => 'f:' + group + ':' + path;

// The rows the list shows, in order. `collapsed` holds keys of closed groups and folders.
// Every file row has `order` = its position among all files of the list, collapsed or not.
export function visibleRows(groups, { mode = 'tree', collapsed = new Set(), filter = '', order = GROUPS, headers = true, limit = 2000 } = {}) {
  const rows = [];
  const needle = filter.trim().toLowerCase();
  for (const group of order) {
    const all = groups[group] || [];
    const entries = needle ? all.filter((e) => e.path.toLowerCase().includes(needle) || (e.origPath || '').toLowerCase().includes(needle)) : all;
    if (!entries.length) continue;
    const gk = groupKey(group);
    const open = needle ? true : !collapsed.has(gk);
    if (headers) rows.push({ type: 'group', key: gk, group, count: entries.length, total: all.length, expanded: open, depth: 0, entries });
    if (!open) continue;
    const base = headers ? 1 : 0;
    let shown = 0;
    if (mode === 'flat') {
      for (const e of entries) {
        if (shown >= limit) break;
        rows.push({ type: 'file', key: fileKey(group, e.path), group, depth: base, entry: e });
        shown += 1;
      }
    } else {
      const walk = (node, depth) => {
        for (const dir of [...node.dirs.values()].sort(byName)) {
          if (shown >= limit) return;
          const key = dirKey(group, dir.path);
          const expanded = needle ? true : !collapsed.has(key);
          const info = summary(dir);
          rows.push({ type: 'dir', key, group, depth, name: dir.name, path: dir.path, expanded, count: info.count, insertions: info.insertions, deletions: info.deletions, entries: info.files });
          if (expanded) walk(dir, depth + 1);
        }
        for (const file of [...node.files].sort(byName)) {
          if (shown >= limit) return;
          rows.push({ type: 'file', key: fileKey(group, file.entry.path), group, depth, name: file.name, entry: file.entry });
          shown += 1;
        }
      };
      walk(buildTree(entries), base);
    }
    if (entries.length > shown && shown >= limit) rows.push({ type: 'more', key: 'm:' + group, group, depth: base, hidden: entries.length - shown });
  }
  return rows;
}

// Files in the order the list shows them, ignoring collapsed folders: used by next / previous.
export function fileSequence(groups, { mode = 'tree', order = GROUPS, filter = '' } = {}) {
  const out = [];
  const needle = filter.trim().toLowerCase();
  for (const group of order) {
    let entries = groups[group] || [];
    if (needle) entries = entries.filter((e) => e.path.toLowerCase().includes(needle) || (e.origPath || '').toLowerCase().includes(needle));
    if (mode === 'tree') out.push(...treeFiles(buildTree(entries)));
    else out.push(...entries);
  }
  return out;
}

export function baseName(path) {
  return path.slice(path.lastIndexOf('/') + 1);
}

export function dirName(path) {
  const i = path.lastIndexOf('/');
  return i < 0 ? '' : path.slice(0, i);
}

// "old → new" for a rename: basenames when the folder did not change, full paths otherwise.
export function renameLabel(origPath, path) {
  if (dirName(origPath) === dirName(path)) return [baseName(origPath), baseName(path)];
  return [origPath, path];
}
