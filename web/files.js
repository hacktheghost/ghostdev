'use strict';
// File explorer panel, uploads, text editor and image preview.

(() => {
  const { t, $, h, icon, iconButton, api, settings, saveSetting, toast, fail, openDialog, askDialog } = GD;

  const EDIT_LIMIT = 2 * 1024 * 1024;
  const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i;
  const BINARY_EXT = /\.(zip|gz|tgz|bz2|xz|7z|rar|tar|iso|img|bin|exe|dll|so|o|a|class|jar|pyc|wasm|pdf|docx?|xlsx?|pptx?|odt|mp[34]|m4a|mkv|mov|avi|webm|ogg|flac|wav|ttf|otf|woff2?|sqlite|db)$/i;
  const DRAG_TYPE = 'application/x-ghostdev-path';

  const panel = $('files');
  const list = $('files-list');
  const filter = $('files-filter');

  let cwd = '';
  let root = '';
  let rw = true;
  let entries = [];
  let sort = { key: 'name', dir: 1 };
  let loadRun = 0;

  const join = (a, b) => (a ? a + '/' + b : b);
  const parentOf = (p) => p.slice(0, Math.max(0, p.lastIndexOf('/')));
  const absolute = (rel) => (rel ? root.replace(/\/$/, '') + '/' + rel : root || '/');
  const readUrl = (rel, download) => 'api/fs/read?path=' + encodeURIComponent(rel) + (download ? '&dl=1' : '');
  const isOpen = () => !panel.hidden;

  // ---- open / close ----
  function open() {
    panel.hidden = false;
    $('files-toggle').setAttribute('aria-expanded', 'true');
    load(cwd);
    if (!GD.coarsePointer.matches) filter.focus();
  }
  function close() {
    if (!isOpen()) return;
    panel.hidden = true;
    $('files-toggle').setAttribute('aria-expanded', 'false');
    GD.focusTerminal();
  }
  const toggle = () => { if (isOpen()) close(); else if (!$('files-toggle').hidden) open(); };

  // ---- listing ----
  async function load(path) {
    const run = ++loadRun;
    let data;
    try {
      data = await api('fs/list?path=' + encodeURIComponent(path));
    } catch (e) {
      // The remembered folder may have been deleted or renamed from the terminal.
      if (run === loadRun && path && e.status && e.status !== 403) load('');
      else fail(e);
      return;
    }
    if (run !== loadRun) return;
    const changed = data.path !== cwd;
    cwd = data.path || '';
    root = data.root || root;
    rw = data.rw !== false;
    entries = data.entries || [];
    if (changed) filter.value = '';
    renderPath();
    renderList();
    if (changed) list.scrollTop = 0;
  }
  const reload = () => load(cwd);

  function renderPath() {
    const nav = $('files-path');
    const crumbs = [crumb('', '~', t('home'))];
    let acc = '';
    for (const part of cwd ? cwd.split('/') : []) {
      acc = join(acc, part);
      crumbs.push(h('span', { class: 'sep', text: '/' }), crumb(acc, part));
    }
    nav.replaceChildren(...crumbs);
    nav.scrollLeft = nav.scrollWidth;
    $('files-up').disabled = !cwd;
    $('files-readonly').hidden = rw;
    for (const el of panel.querySelectorAll('[data-write]')) el.hidden = !rw;
  }

  function crumb(path, label, title) {
    const el = h('button', { type: 'button', class: 'crumb', text: label, title: title || absolute(path), onclick: () => load(path) });
    acceptDrop(el, path);
    return el;
  }

  function sorted() {
    const query = filter.value.trim().toLowerCase();
    const by = {
      name: (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }),
      size: (a, b) => a.size - b.size,
      mtime: (a, b) => a.mtime - b.mtime,
    }[sort.key];
    return entries
      .filter((e) => (settings.showHidden || !e.name.startsWith('.')) && e.name.toLowerCase().includes(query))
      .sort((a, b) => (a.type === b.type ? by(a, b) * sort.dir : a.type === 'dir' ? -1 : 1));
  }

  function renderList() {
    const shown = sorted();
    list.replaceChildren(...shown.map(createRow));
    const empty = $('files-empty');
    empty.hidden = shown.length > 0;
    empty.textContent = t(filter.value ? 'noMatches' : 'emptyFolder');
  }

  function createRow(entry) {
    const rel = join(cwd, entry.name);
    const isDir = entry.type === 'dir';
    const name = h('span', { class: 'file-name', text: entry.name });
    const meta = [!isDir && GD.bytes(entry.size), entry.mtime && GD.ago(entry.mtime)].filter(Boolean).join(' · ');
    const main = h('button', { type: 'button', class: 'file-main', title: entry.name, onclick: () => (isDir ? load(rel) : openFile(rel, entry)) },
      icon(isDir ? 'folder' : 'file'), name, entry.link ? icon('link') : null, h('span', { class: 'file-meta', text: meta }));
    const more = iconButton('dots', t('fileOptions', { name: entry.name }), () => {
      const box = more.getBoundingClientRect();
      rowMenu(row, rel, entry, box.right - 200, box.bottom + 2);
    });
    const row = h('li', { class: 'file' + (isDir ? ' dir' : '') }, main, more);
    row.addEventListener('contextmenu', (e) => { e.preventDefault(); rowMenu(row, rel, entry, e.clientX, e.clientY); });
    if (rw && !GD.coarsePointer.matches) {
      row.draggable = true;
      row.addEventListener('dragstart', (e) => {
        e.dataTransfer.setData(DRAG_TYPE, rel);
        e.dataTransfer.effectAllowed = 'move';
      });
    }
    if (isDir) acceptDrop(row, rel);
    return row;
  }

  function rowMenu(row, rel, entry, x, y) {
    const isDir = entry.type === 'dir';
    GD.openMenu([
      !isDir && IMAGE_EXT.test(entry.name) && { label: t('view'), icon: 'eye', action: () => showImage(rel, entry) },
      !isDir && !BINARY_EXT.test(entry.name) && { label: t(rw ? 'edit' : 'view'), icon: 'edit', action: () => editFile(rel, entry) },
      !isDir && { label: t('download'), icon: 'download', action: () => download(rel, entry) },
      { label: t('insertPath'), icon: 'terminal', action: () => insertPath(rel) },
      isDir && { label: t('cdHere'), icon: 'right', action: () => cdTo(rel) },
      { label: t('copyPath'), icon: 'copy', action: () => copyPath(rel) },
      rw && '-',
      rw && { label: t('rename'), icon: 'rename', action: () => renameEntry(row, rel, entry) },
      rw && { label: t('del'), icon: 'trash', danger: true, action: () => deleteEntry(rel, entry) },
    ], x, y);
  }

  // ---- operations ----
  async function operate(endpoint, body) {
    try {
      const result = await api('fs/' + endpoint, { body });
      reload();
      return result;
    } catch (e) {
      fail(e);
      return null;
    }
  }

  function renameEntry(row, rel, entry) {
    const target = row.querySelector('.file-main');
    GD.inlineInput(target, entry.name, t('rename'), (to) => { if (to) operate('rename', { path: rel, to }); });
  }

  async function deleteEntry(rel, entry) {
    const ok = await askDialog({
      title: t('delTitle', { name: entry.name }),
      body: t(entry.type === 'dir' ? 'delDir' : 'delFile'),
      okLabel: t('del'),
      danger: true,
    });
    if (ok) operate('delete', { path: rel });
  }

  async function move(rel, toDir) {
    if (rel === toDir || parentOf(rel) === toDir || toDir.startsWith(rel + '/')) return;
    if (await operate('move', { path: rel, toDir })) toast(t('moved', { name: rel.slice(rel.lastIndexOf('/') + 1) }));
  }

  function acceptDrop(el, dir) {
    el.addEventListener('dragover', (e) => {
      if (!e.dataTransfer.types.includes(DRAG_TYPE)) return;
      e.preventDefault();
      el.classList.add('drop-target');
    });
    el.addEventListener('dragleave', () => el.classList.remove('drop-target'));
    el.addEventListener('drop', (e) => {
      el.classList.remove('drop-target');
      const rel = e.dataTransfer.getData(DRAG_TYPE);
      if (!rel) return;
      e.preventDefault();
      move(rel, dir);
    });
  }

  // A symlink that leaves the file root is listed as a file but the server refuses to read it.
  async function refused(rel, entry) {
    if (!entry.link) return false;
    const res = await fetch(readUrl(rel), { method: 'HEAD', cache: 'no-store' }).catch(() => null);
    if (!res || res.ok) return false;
    toast(res.status === 403 ? t('linkOutside', { name: entry.name }) : 'HTTP ' + res.status, 'error');
    return true;
  }

  async function download(rel, entry) {
    if (entry && await refused(rel, entry)) return;
    const a = h('a', { href: readUrl(rel, true), download: '' });
    document.body.append(a);
    a.click();
    a.remove();
  }

  async function copyPath(rel) {
    const path = absolute(rel);
    if (await GD.copyText(path)) toast(t('copied'));
    else toast(t('copyFailed', { path }), 'error');
  }

  async function typePath(rel, build, extraCheck) {
    const session = GD.activeSession();
    if (!session) { toast(t('noActiveTab'), 'error'); return; }
    if (extraCheck && !extraCheck(session)) return;
    const path = absolute(rel);
    // send-keys types literally, so a newline in a file name would run the line.
    if (/[\x00-\x1f\x7f]/.test(path)) { toast(t('badPath'), 'error'); return; }
    const quoted = "'" + path.replace(/'/g, "'\\''") + "'";
    if (!await GD.send(session, build(quoted))) return;
    if (window.matchMedia('(max-width: 700px)').matches) close();
    else GD.focusTerminal();
  }
  const insertPath = (rel) => typePath(rel, (q) => ({ text: q + ' ' }));
  const cdTo = (rel) => typePath(rel, (q) => ({ text: 'cd ' + q, enter: true }), (session) => {
    const state = GD.stateOf(session);
    if (state === 'shell' || state === 'unknown') return true;
    toast(t('cdClaude'), 'error');
    return false;
  });

  // Inline "name, then Enter" row for new files and folders.
  function createNew(endpoint, label) {
    const holder = h('li', { class: 'file new' }, icon(endpoint === 'mkdir' ? 'folder' : 'file'), h('span'));
    list.prepend(holder);
    $('files-empty').hidden = true;
    const dir = cwd;
    GD.inlineInput(holder.lastChild, '', label, (name) => {
      holder.remove();
      if (name) operate(endpoint, { path: dir, name });
      else renderList();
    });
  }

  // ---- fetch from URL ----
  const urlForm = $('url-form');
  function showUrlForm(on) {
    urlForm.hidden = !on;
    $('files-url').setAttribute('aria-expanded', String(on));
    if (on) $('url-input').focus();
  }
  urlForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const url = $('url-input').value.trim();
    if (!url) return;
    const button = urlForm.querySelector('button');
    button.disabled = true;
    toast(t('fetching'));
    const result = await operate('fetch-url', { path: cwd, url });
    button.disabled = false;
    if (!result) return;
    toast(t('fetched', { name: result.name }));
    $('url-input').value = '';
    showUrlForm(false);
  });

  // ---- uploads ----
  const uploads = $('uploads');
  const queue = [];
  let uploading = false;

  function enqueue(files) {
    if (!rw) { toast(t('readOnly'), 'error'); return; }
    const dir = cwd;
    for (const file of files) {
      const status = h('span', { class: 'upload-status', text: t('queued') });
      const bar = h('progress', { max: '100', value: '0', 'aria-label': file.name });
      const job = { file, dir, status, bar, xhr: null, cancelled: false };
      job.el = h('li', { class: 'upload' },
        h('span', { class: 'upload-name', text: file.name, title: file.name }), status,
        iconButton('x', t('uploadCancel'), () => cancelUpload(job)), bar);
      uploads.append(job.el);
      queue.push(job);
    }
    pump();
  }

  function cancelUpload(job) {
    job.cancelled = true;
    if (job.xhr) job.xhr.abort();
    job.el.remove();
  }

  function put(job) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      job.xhr = xhr;
      xhr.open('PUT', 'api/fs/upload?path=' + encodeURIComponent(job.dir) + '&name=' + encodeURIComponent(job.file.name));
      xhr.setRequestHeader('X-Ghostdev', '1');
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.upload.onprogress = (e) => {
        if (!e.lengthComputable) return;
        const pct = Math.round((e.loaded / e.total) * 100);
        job.bar.value = pct;
        job.status.textContent = pct + '%';
      };
      xhr.onload = () => {
        let data = null;
        try { data = JSON.parse(xhr.responseText); } catch (e) { /* proxy error pages are not JSON */ }
        if (xhr.status < 300 && data && data.ok) resolve(data);
        else reject(new Error((data && data.error) || 'HTTP ' + xhr.status));
      };
      xhr.onerror = () => reject(new Error(t('networkError')));
      xhr.onabort = () => reject(new Error('aborted'));
      xhr.send(job.file);
    });
  }

  async function pump() {
    if (uploading) return;
    uploading = true;
    while (queue.length) {
      const job = queue.shift();
      if (job.cancelled) continue;
      try {
        await put(job);
        job.bar.value = 100;
        job.status.textContent = t('uploaded');
        setTimeout(() => job.el.remove(), 2500);
        if (job.dir === cwd) reload();
      } catch (e) {
        if (job.cancelled) continue;
        job.el.classList.add('failed');
        job.status.textContent = e.message;
        toast(job.file.name + ': ' + e.message, 'error');
      }
    }
    uploading = false;
  }

  $('files-input').addEventListener('change', (e) => { enqueue([...e.target.files]); e.target.value = ''; });

  const carriesFiles = (e) => e.dataTransfer && e.dataTransfer.types.includes('Files');
  // A file dropped outside the panel must not navigate away from the terminals.
  for (const type of ['dragover', 'drop']) window.addEventListener(type, (e) => { if (carriesFiles(e)) e.preventDefault(); });
  let dragDepth = 0;
  const setDropHint = (on) => { $('drop-hint').hidden = !on; };
  panel.addEventListener('dragenter', (e) => { if (rw && carriesFiles(e)) { dragDepth += 1; setDropHint(true); } });
  panel.addEventListener('dragleave', (e) => { if (rw && carriesFiles(e) && --dragDepth <= 0) { dragDepth = 0; setDropHint(false); } });
  panel.addEventListener('drop', (e) => {
    dragDepth = 0;
    setDropHint(false);
    if (!carriesFiles(e)) return;
    e.preventDefault();
    enqueue([...e.dataTransfer.files]);
  });

  document.addEventListener('paste', (e) => {
    if (!isOpen() || GD.anyDialogOpen() || !panel.contains(document.activeElement)) return;
    const files = [...e.clipboardData.files];
    if (!files.length) return;
    e.preventDefault();
    const stamp = new Date().toISOString().slice(0, 19).replace(/\D/g, '');
    enqueue(files.map((file, i) => {
      if (file.name !== 'image.png') return file;
      return new File([file], 'pasted-' + stamp + (i ? '-' + i : '') + '.png', { type: file.type });
    }));
  });

  // ---- viewer + editor ----
  const viewer = $('viewer');
  async function showImage(rel, entry) {
    if (await refused(rel, entry)) return;
    const { name } = entry;
    $('viewer-name').textContent = name;
    $('viewer-img').src = readUrl(rel);
    $('viewer-img').alt = name;
    $('viewer-download').onclick = () => download(rel);
    openDialog(viewer);
  }

  const editor = $('editor');
  const area = $('editor-text');
  let doc = null; // { rel, name, original, crlf, indent, readOnly }

  const dirty = () => !!doc && area.value !== doc.original;

  function openFile(rel, entry) {
    if (IMAGE_EXT.test(entry.name)) showImage(rel, entry);
    else if (BINARY_EXT.test(entry.name)) download(rel, entry);
    else editFile(rel, entry);
  }

  async function offerDownload(rel, message) {
    if (await askDialog({ title: message, okLabel: t('download') })) download(rel);
  }

  // Returns null for anything that would be damaged by a round trip through the textarea.
  async function readText(rel) {
    let res;
    try {
      res = await fetch(readUrl(rel), { cache: 'no-store' });
    } catch (e) {
      throw new Error(t('networkError'));
    }
    if (!res.ok) {
      const data = await res.json().catch(() => null);
      throw new Error((data && data.error) || 'HTTP ' + res.status);
    }
    try {
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await res.arrayBuffer());
      return text.includes('\0') ? null : text;
    } catch (e) {
      return null;
    }
  }

  async function editFile(rel, entry) {
    if (await refused(rel, entry)) return;
    if (entry.size > EDIT_LIMIT) { offerDownload(rel, t('tooBig', { name: entry.name })); return; }
    let text;
    try { text = await readText(rel); } catch (e) { fail(e); return; }
    if (text === null) { offerDownload(rel, t('notText', { name: entry.name })); return; }
    area.value = text;
    doc = {
      rel,
      name: entry.name,
      original: area.value, // the textarea normalises line endings
      crlf: text.includes('\r\n'),
      indent: /^\t/m.test(text) || /^makefile$/i.test(entry.name) ? '\t' : '  ',
      readOnly: !rw,
    };
    area.readOnly = doc.readOnly;
    $('editor-name').textContent = entry.name;
    $('editor-name').title = absolute(rel);
    $('editor-save').hidden = doc.readOnly;
    $('editor-readonly').hidden = !doc.readOnly;
    updateDirty();
    openDialog(editor);
    area.setSelectionRange(0, 0);
    area.scrollTop = 0;
    area.focus();
  }

  function updateDirty() {
    const changed = dirty();
    $('editor-dirty').hidden = !changed;
    $('editor-save').disabled = !changed;
  }

  async function save() {
    if (!doc || doc.readOnly || !dirty()) return;
    const current = doc;
    const value = area.value;
    try {
      await api('fs/save', { body: { path: current.rel, content: current.crlf ? value.replace(/\n/g, '\r\n') : value } });
    } catch (e) {
      fail(e);
      return;
    }
    current.original = value;
    updateDirty();
    toast(t('saved', { name: current.name }));
    reload();
  }

  async function requestClose() {
    if (dirty() && !await askDialog({ title: t('discardTitle'), okLabel: t('discard'), danger: true })) {
      area.focus();
      return;
    }
    editor.close();
  }

  area.addEventListener('input', updateDirty);
  area.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab' || e.shiftKey || area.readOnly) return;
    e.preventDefault();
    // execCommand keeps the edit on the native undo stack.
    document.execCommand('insertText', false, doc.indent);
  });
  editor.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); save(); }
    else if (e.key === 'Escape') { e.preventDefault(); requestClose(); }
  });
  editor.addEventListener('cancel', (e) => { e.preventDefault(); requestClose(); });
  editor.addEventListener('close', () => { doc = null; area.value = ''; });
  $('editor-save').addEventListener('click', save);
  $('editor-close').addEventListener('click', requestClose);
  $('editor-download').addEventListener('click', () => download(doc.rel));
  window.addEventListener('beforeunload', (e) => { if (dirty()) e.preventDefault(); });

  // ---- panel controls ----
  function setShowHidden(on) {
    saveSetting('showHidden', on);
    $('files-hidden').setAttribute('aria-pressed', String(on));
    renderList();
  }

  function setWidth(px) {
    const width = Math.round(Math.max(240, Math.min(px, window.innerWidth - 320)));
    panel.style.setProperty('--files-width', width + 'px');
    return width;
  }

  const handle = $('files-resize');
  handle.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    document.body.classList.add('resizing');
    const left = panel.getBoundingClientRect().left;
    let width = panel.offsetWidth;
    const onMove = (ev) => { width = setWidth(ev.clientX - left); };
    const onUp = () => {
      handle.removeEventListener('pointermove', onMove);
      document.body.classList.remove('resizing');
      saveSetting('filesWidth', width);
    };
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('lostpointercapture', onUp, { once: true });
  });
  handle.addEventListener('keydown', (e) => {
    const step = { ArrowLeft: -20, ArrowRight: 20 }[e.key];
    if (!step) return;
    e.preventDefault();
    saveSetting('filesWidth', setWidth(panel.offsetWidth + step));
  });

  panel.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    e.preventDefault();
    if (!urlForm.hidden) showUrlForm(false);
    else close();
  });

  function setSort(key, dir) {
    sort = { key, dir };
    $('files-sort').value = key;
    $('files-sort-dir').setAttribute('aria-pressed', String(dir < 0));
    $('files-sort-dir').querySelector('use').setAttribute('href', dir < 0 ? '#i-down' : '#i-up');
    renderList();
  }
  // Largest and newest first is what "sort by size/date" usually means.
  $('files-sort').addEventListener('change', (e) => setSort(e.target.value, e.target.value === 'name' ? 1 : -1));
  $('files-sort-dir').addEventListener('click', () => setSort(sort.key, -sort.dir));
  filter.addEventListener('input', renderList);
  $('files-hidden').addEventListener('click', () => setShowHidden(!settings.showHidden));
  $('files-toggle').addEventListener('click', toggle);
  $('files-close').addEventListener('click', close);
  $('files-up').addEventListener('click', () => load(parentOf(cwd)));
  $('files-refresh').addEventListener('click', reload);
  $('files-cd').addEventListener('click', () => cdTo(cwd));
  $('files-copy').addEventListener('click', () => copyPath(cwd));
  $('files-new-file').addEventListener('click', () => createNew('create', t('fileName')));
  $('files-new-folder').addEventListener('click', () => createNew('mkdir', t('folderName')));
  $('files-upload').addEventListener('click', () => $('files-input').click());
  $('files-url').addEventListener('click', () => showUrlForm(urlForm.hidden));

  setWidth(settings.filesWidth);
  $('files-hidden').setAttribute('aria-pressed', String(settings.showHidden));

  GD.files = {
    toggle,
    close,
    setShowHidden,
    relabel: () => { if (isOpen()) { renderPath(); renderList(); } },
  };
})();
