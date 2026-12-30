// What a drop, a paste or a picker brings, what an agent asked for, and how the two compare.
// No imports: runs under node (test/files.test.js). An item is { file, path }, the path being
// the file's name or, from a folder, "folder/sub/name".
export const isImage = (file) => /^image\/(png|jpeg|gif|webp)$/.test(file.type);

export const filesOf = (data) => (data.files?.length ? [...data.files]
  : [...(data.items || [])].filter((item) => item.kind === 'file').map((item) => item.getAsFile()).filter(Boolean));

// null: leave the paste to the terminal, which treats it as it always has. Text wins (a
// spreadsheet also offers a picture of its cells), except when it only names the files:
// copying a file in a file manager puts its name or path there as well.
export function filesToTake(files, text) {
  if (!files.length) return null;
  if (!text?.trim()) return files;
  const lines = text.trim().split(/\r\n?|\n/);
  const named = lines.length === files.length
    && lines.every((line) => files.some((f) => f.name && (line === f.name || line.endsWith('/' + f.name) || line.endsWith('\\' + f.name))));
  return named ? files : null;
}

// Every screenshot on a clipboard is called image.png.
export function pastedItems(files, now = new Date()) {
  const stamp = now.toISOString().slice(0, 19).replace(/\D/g, '').replace(/^(\d{8})/, '$1-');
  return files.map((file, i) => ({ file, path: /^image\.\w+$/.test(file.name || 'image.png') ? `pasted-${stamp}${i ? '-' + (i + 1) : ''}.${(file.type || 'image/png').split('/')[1].replace('jpeg', 'jpg').replace(/\W.*/, '')}` : file.name }));
}
export const pickedItems = (files) => [...files].map((file) => ({ file, path: file.webkitRelativePath || file.name }));

/**
 * The files of a drop, folders included. Call it inside the drop event (the browser forgets the
 * entries after it); the promise is what takes time. Stops at `most` + 1 files: a folder dropped
 * by mistake is not read to its end only to be refused.
 */
export function droppedItems(data, most = Infinity) {
  const entries = [...(data.items || [])].filter((item) => item.kind === 'file').map((item) => item.webkitGetAsEntry?.() || null);
  if (!entries.some((entry) => entry?.isDirectory)) return Promise.resolve(pickedItems(filesOf(data)));
  const loose = [...(data.items || [])].filter((item) => item.kind === 'file').map((item, i) => (entries[i] ? null : item.getAsFile())).filter(Boolean);
  const out = pickedItems(loose);
  async function walk(entry, prefix) {
    if (out.length > most) return;
    if (entry.isFile) {
      out.push({ file: await new Promise((resolve, reject) => entry.file(resolve, reject)), path: prefix + entry.name });
      return;
    }
    const reader = entry.createReader();
    // A folder is read in batches (100 in Chrome) until one is empty.
    for (;;) {
      const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
      if (!batch.length) return;
      for (const child of batch) await walk(child, prefix + entry.name + '/');
    }
  }
  return (async () => { for (const entry of entries) if (entry) await walk(entry, ''); return out; })();
}

/** What a drag carries for us: 'files', 'path' (from the file explorer), 'link', or null. */
export const DRAG_TYPE = 'application/x-ghostdev-path';
export function carries(types) {
  const list = [...(types || [])];
  if (list.includes(DRAG_TYPE)) return 'path';
  if (list.includes('Files')) return 'files';
  return list.includes('text/uri-list') ? 'link' : null;
}
export const linksOf = (text) => String(text || '').split(/\r?\n/).filter((line) => /^https?:\/\//i.test(line)).slice(0, 20);

/** As server/modules/files-drop/accept.js, which has the last word: it reads the bytes. */
export function accepts(accept, item) {
  if (!accept?.length) return true;
  const name = item.path.toLowerCase(), type = (item.file.type || '').toLowerCase();
  return accept.some((rule) => (rule.startsWith('.') ? name.endsWith(rule)
    // Some systems know no type for a file: then it is for the server to say.
    : !type || (rule.endsWith('/*') ? type.startsWith(rule.slice(0, -1)) : type === rule)));
}

/** How many things were given: a folder counts as one. */
export const topCount = (items) => new Set(items.map((item, i) => (item.path.includes('/') ? 'd' + item.path.split('/')[0] : 'f' + i))).size;
export const totalSize = (items) => items.reduce((n, item) => n + item.file.size, 0);
export function titleOf(items) {
  const tops = [...new Set(items.map((item) => (item.path.includes('/') ? item.path.split('/')[0] + '/' : item.path)))];
  return tops.length > 1 ? { name: tops[0], more: tops.length - 1 } : { name: tops[0] || '', more: 0 };
}

/** What the server would refuse, said before anything is sent: { key, vars } or null. */
export function problem(items, { file, total, files }, format = String) {
  if (!items.length) return { key: 'drop_e_empty', vars: {} };
  if (items.length > files) return { key: 'drop_e_tooMany', vars: { max: files } };
  const big = items.find((item) => item.file.size > file);
  if (big) return { key: 'drop_e_tooLarge', vars: { name: big.path.split('/').pop(), max: format(file) } };
  if (total && totalSize(items) > total) return { key: 'drop_e_totalTooLarge', vars: { max: format(total) } };
  return null;
}

/** Text put into a message box at the cursor, apart from the words around it: { value, at }. */
export function insertAt(value, start, end, text) {
  const before = value.slice(0, start), after = value.slice(end);
  const lead = before && !/\s$/.test(before) ? ' ' : '';
  const body = text.trimEnd();
  const tail = /^\s/.test(after) ? '' : ' ';
  return { value: before + lead + body + tail + after, at: (before + lead + body).length + 1 };
}
