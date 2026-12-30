// The file explorer panel. With a workspace selected it starts in the workspace folder,
// with a switch back to everything under the file root.
import { h, icon, iconButton, setText } from '../../core/dom.js';
import * as store from '../../core/store.js';
import { post } from '../../core/api.js';
import { settings, saveSetting, onSetting } from '../../core/settings.js';
import { ago, bytes, fold } from '../../core/format.js';
import { t } from '../../i18n/index.js';
import { askDialog, anyDialogOpen } from '../../ui/dialog.js';
import { openMenu } from '../../ui/menu.js';
import { inlineInput } from '../../ui/inline.js';
import { contextTrigger } from '../../ui/longpress.js';
import { copyWithToast } from '../../ui/clipboard.js';
import { fail, toast } from '../../ui/toast.js';
import { coarsePointer, narrow } from '../../terminal/keybar.js';
import * as wb from '../../workbench/index.js';
import { agentSession } from '../../sessions/send.js';
import { sessionLabel } from '../../sessions/labels.js';
import { BINARY_EXT, IMAGE_EXT, absolute, download, ensureRoot, info, join, list, parentOf, relative } from './fs.js';
import { rootOf } from './paths.js';
import { subscribe } from '../../core/live.js';
import { editFile, onSaved, openFile, showImage } from './viewer.js';
import { enqueue, onUploaded, uploadList } from './uploads.js';

const DRAG_TYPE = 'application/x-ghostdev-path';

// Survives remounts (language change, panel switch).
const memory = { all: '', byWorkspace: new Map(), scope: 'workspace', sort: { key: 'name', dir: 1 } };

function mount(container, firstCtx) {
  let ctx = firstCtx;
  let base = null;      // workspace folder relative to the root, or null
  let outside = false;  // the workspace folder is not under the file root
  let cwd = '';
  let entries = [];
  let loadRun = 0;
  const offs = [];

  const scopeButtons = ['workspace', 'all'].map((value) => h('button', { type: 'button', class: 'seg', 'data-scope': value, text: t(value === 'all' ? 'allFiles' : 'thisWorkspace'), onclick: () => setScope(value) }));
  const scope = h('div', { class: 'segmented-buttons', role: 'group', 'aria-label': t('filesScope') }, scopeButtons);
  const readonlyChip = h('span', { id: 'files-readonly', class: 'chip warn', text: t('readOnly'), hidden: true });
  const upButton = iconButton('up', t('up'), () => load(parentOf(cwd)));
  upButton.id = 'files-up';
  const refreshButton = iconButton('refresh', t('refresh'), () => reload());
  refreshButton.id = 'files-refresh';
  const cdButton = iconButton('terminal', t('cdHere'), () => cdTo(cwd));
  cdButton.id = 'files-cd';
  const copyButton = iconButton('copy', t('copyPath'), () => copyPath(cwd));
  copyButton.id = 'files-copy';

  const note = h('p', { class: 'files-note', hidden: true });
  const crumbs = h('nav', { id: 'files-path', class: 'files-path', 'aria-label': t('folderPath') });
  // Where you are sits next to what you can do with it; the scope switch gets its own row,
  // shown only when there is a choice to make.
  const head = h('div', { class: 'files-head' }, crumbs, upButton, refreshButton, cdButton, copyButton);
  // Which allowed folder to browse, when there is more than one.
  const rootSelect = h('select', { id: 'files-root', 'aria-label': t('roots'), hidden: true, onchange: () => load(rootSelect.value) });
  const scopeRow = h('div', { class: 'files-scope', hidden: true }, scope, readonlyChip);
  const showScopeRow = () => { scopeRow.hidden = scope.hidden && readonlyChip.hidden; };

  const fileInput = h('input', { type: 'file', id: 'files-input', multiple: true, hidden: true });
  const action = (id, ic, key, onclick) => h('button', { type: 'button', id, class: 'btn', onclick }, icon(ic), h('span', { text: t(key) }));
  const urlToggle = action('files-url', 'link', 'fromUrl', () => showUrlForm(urlForm.hidden));
  urlToggle.setAttribute('aria-expanded', 'false');
  urlToggle.setAttribute('aria-controls', 'url-form');
  const actions = h('div', { class: 'files-actions' },
    action('files-new-file', 'new-file', 'newFile', () => createNew('create', t('fileName'))),
    action('files-new-folder', 'new-folder', 'newFolder', () => createNew('mkdir', t('folderName'))),
    action('files-upload', 'upload', 'upload', () => fileInput.click()),
    urlToggle);

  const urlInput = h('input', { type: 'url', id: 'url-input', required: true, placeholder: t('urlPlaceholder'), 'aria-label': t('urlPlaceholder') });
  const urlSubmit = h('button', { type: 'submit', class: 'btn primary', text: t('fetch') });
  const urlForm = h('form', { id: 'url-form', class: 'url-form', hidden: true }, urlInput, urlSubmit);

  const filter = h('input', { type: 'search', id: 'files-filter', placeholder: t('filterFiles'), 'aria-label': t('filterFiles') });
  const sortSelect = h('select', { id: 'files-sort', 'aria-label': t('sortBy') },
    ['name', 'size', 'mtime'].map((v) => h('option', { value: v, text: t(v === 'name' ? 'sortName' : v === 'size' ? 'sortSize' : 'sortTime') })));
  const sortDir = iconButton('up', t('sortReverse'), () => setSort(memory.sort.key, -memory.sort.dir));
  sortDir.id = 'files-sort-dir';
  const hidden = h('button', { type: 'button', id: 'files-hidden', class: 'btn toggle', 'aria-pressed': String(settings.showHidden), title: t('showHidden'), text: t('hidden'), onclick: () => saveSetting('showHidden', !settings.showHidden) });
  const tools = h('div', { class: 'files-tools' }, filter, sortSelect, sortDir, hidden);

  const empty = h('p', { id: 'files-empty', class: 'muted pad', hidden: true });
  const listEl = h('ul', { id: 'files-list', class: 'files-list', 'aria-label': t('files') });
  const dropHint = h('div', { class: 'drop-hint', text: t('dropToUpload'), hidden: true });
  const root = h('div', { class: 'files', id: 'files', tabindex: '-1' }, head, scopeRow, rootSelect, note, actions, urlForm, tools, empty, listEl, uploadList, dropHint, fileInput);
  container.append(root);

  // ---- scope ----
  async function setScope(value, { keepNote = false } = {}) {
    memory.scope = value;
    if (!keepNote) note.hidden = true;
    await syncScope();
  }

  async function syncScope() {
    // While it is being set up the folder may not exist yet: show the file root meanwhile.
    const ws = ctx.workspace?.status === 'creating' ? null : ctx.workspace;
    base = null;
    outside = false;
    scope.hidden = !ws?.path;
    showScopeRow();
    if (ws?.path) {
      try {
        await ensureRoot();
      } catch (e) {
        fail(e);
        return;
      }
      base = relative(ws.path);
      outside = base === null;
    }
    const useWorkspace = ws?.path && !outside && memory.scope === 'workspace';
    for (const button of scopeButtons) {
      button.setAttribute('aria-pressed', String((button.dataset.scope === 'workspace') === !!useWorkspace));
      button.disabled = button.dataset.scope === 'workspace' && outside;
    }
    note.hidden = !outside;
    setText(note, outside ? t('outsideRoot', { root: [info.root, ...info.roots.map((r) => r.path)].join(', ') }) : '');
    const target = useWorkspace ? memory.byWorkspace.get(ws.id) ?? base : memory.all;
    await load(target);
  }

  // ---- listing ----
  async function load(path) {
    const run = ++loadRun;
    let data;
    try {
      data = await list(path);
    } catch (e) {
      // The remembered folder may have been deleted or renamed from the terminal.
      const fallback = base !== null && memory.scope === 'workspace' ? base : '';
      if (run === loadRun && path && path !== fallback && e.status && e.status !== 403) load(fallback);
      else if (run === loadRun) {
        entries = [];
        render();
        empty.hidden = false;
        setText(empty, e.message);
      }
      return;
    }
    if (run !== loadRun) return;
    const changed = data.path !== cwd;
    cwd = data.path || '';
    entries = data.entries || [];
    if (inWorkspace()) memory.byWorkspace.set(ctx.workspace.id, cwd);
    else memory.all = cwd;
    if (changed) filter.value = '';
    renderPath();
    render();
    if (changed) listEl.scrollTop = 0;
  }
  const reload = () => load(cwd);
  const inWorkspace = () => base !== null && memory.scope === 'workspace';

  function renderPath() {
    const scoped = inWorkspace() && (cwd === base || cwd.startsWith(base ? base + '/' : ''));
    const start = scoped ? base : rootOf(cwd);
    const nodes = [crumb(start, scoped ? ctx.workspace.name : start ? absolute(start) : '~', scoped || start ? absolute(start) : t('home'))];
    let acc = start;
    for (const part of cwd.slice(start.length).split('/').filter(Boolean)) {
      acc = join(acc, part);
      nodes.push(h('span', { class: 'sep', text: '/' }), crumb(acc, part));
    }
    crumbs.replaceChildren(...nodes);
    crumbs.scrollLeft = crumbs.scrollWidth;
    upButton.disabled = cwd === start;
    rootSelect.hidden = scoped || !info.roots.length;
    if (!rootSelect.hidden) {
      rootSelect.replaceChildren(...[{ value: '', text: info.root }, ...info.roots.map((r) => ({ value: '//' + r.id, text: r.path }))].map((o) => h('option', o)));
      rootSelect.value = start;
    }
    readonlyChip.hidden = info.rw;
    showScopeRow();
    actions.hidden = !info.rw;
    if (!info.rw) urlForm.hidden = true;
    urlToggle.hidden = store.data.stats?.fetchUrl === false;
    scopeButtons[0].title = base !== null ? absolute(base) : '';
    scopeButtons[1].title = info.root;
  }

  function crumb(path, label, title) {
    const el = h('button', { type: 'button', class: 'crumb', text: label, title: title || absolute(path), onclick: () => load(path) });
    acceptDrop(el, path);
    return el;
  }

  function sorted() {
    const query = fold(filter.value.trim());
    const { key, dir } = memory.sort;
    const by = {
      name: (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }),
      size: (a, b) => a.size - b.size,
      mtime: (a, b) => a.mtime - b.mtime,
    }[key];
    return entries
      .filter((e) => (settings.showHidden || !e.name.startsWith('.')) && fold(e.name).includes(query))
      .sort((a, b) => (a.type === b.type ? by(a, b) * dir : a.type === 'dir' ? -1 : 1));
  }

  function render() {
    const focused = listEl.contains(document.activeElement) ? document.activeElement.closest('.file')?.dataset.name : null;
    const shown = sorted();
    listEl.replaceChildren(...shown.map(createRow));
    empty.hidden = shown.length > 0;
    setText(empty, t(filter.value ? 'noMatches' : 'emptyFolder'));
    if (focused) listEl.querySelector(`.file[data-name="${CSS.escape(focused)}"] .file-main`)?.focus({ preventScroll: true });
  }

  function createRow(entry) {
    const rel = join(cwd, entry.name);
    const isDir = entry.type === 'dir';
    const meta = [!isDir && bytes(entry.size), entry.mtime && ago(entry.mtime)].filter(Boolean).join(' · ');
    const main = h('button', { type: 'button', class: 'file-main', title: entry.name, onclick: () => (isDir ? load(rel) : openFile(rel, entry, { openTab: ctx.openTab, within: ctx.workspace?.path })) },
      icon(isDir ? 'folder' : 'file'), h('span', { class: 'file-name', text: entry.name }), entry.link ? icon('link') : null, h('span', { class: 'file-meta', text: meta }));
    const more = iconButton('dots', t('fileOptions', { name: entry.name }), () => rowMenu(row, rel, entry, more));
    more.setAttribute('aria-haspopup', 'menu');
    const row = h('li', { class: 'file' + (isDir ? ' dir' : ''), 'data-name': entry.name }, main, more);
    contextTrigger(row, (x, y) => rowMenu(row, rel, entry, { x, y }));
    if (info.rw && !coarsePointer.matches) {
      row.draggable = true;
      row.addEventListener('dragstart', (e) => {
        e.dataTransfer.setData(DRAG_TYPE, rel);
        e.dataTransfer.effectAllowed = 'move';
      });
    }
    if (isDir) acceptDrop(row, rel);
    return row;
  }

  function rowMenu(row, rel, entry, at) {
    const isDir = entry.type === 'dir';
    const rw = info.rw;
    openMenu([
      !isDir && IMAGE_EXT.test(entry.name) && { label: t('view'), icon: 'eye', action: () => showImage(rel, entry) },
      !isDir && !BINARY_EXT.test(entry.name) && { label: t(rw ? 'edit' : 'view'), icon: 'edit', action: () => editFile(rel, entry, { openTab: ctx.openTab, within: ctx.workspace?.path }) },
      !isDir && { label: t('download'), icon: 'download', action: () => download(rel, entry) },
      { label: t('insertPath'), icon: 'terminal', action: () => insertPath(rel) },
      isDir && { label: t('cdHere'), icon: 'right', action: () => cdTo(rel) },
      { label: t('copyPath'), icon: 'copy', action: () => copyPath(rel) },
      rw && '-',
      rw && { label: t('rename'), icon: 'rename', action: () => renameEntry(row, rel, entry) },
      rw && { label: t('del'), icon: 'trash', danger: true, action: () => deleteEntry(rel, entry) },
    ], at);
  }

  // ---- operations ----
  async function operate(endpoint, body) {
    try {
      const result = await post('fs/' + endpoint, body, endpoint === 'fetch-url' ? { timeout: 660000 } : {});
      reload();
      return result;
    } catch (e) {
      fail(e);
      return null;
    }
  }

  function renameEntry(row, rel, entry) {
    inlineInput(row.querySelector('.file-main'), entry.name, t('rename'), (to) => { if (to) operate('rename', { path: rel, to }); });
  }

  async function deleteEntry(rel, entry) {
    const ok = await askDialog({ title: t('delTitle', { name: entry.name }), body: t(entry.type === 'dir' ? 'delDir' : 'delFile'), okLabel: t('del'), danger: true });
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

  const copyPath = (rel) => copyWithToast(absolute(rel));

  // The terminal the path goes to: the focused one, else the workspace's agent.
  function target() {
    const active = wb.activeSession();
    if (active) return store.session(active) || { name: active, state: 'unknown' };
    return ctx.workspace ? agentSession(ctx.workspace.id) : null;
  }

  async function typePath(rel, build, allowed) {
    const session = target();
    if (!session) { toast(t('noActiveTab'), 'error'); return; }
    if (session.state === 'perms') { toast(t('sendPerms', { name: sessionLabel(session.name) }), 'error'); return; }
    if (allowed && !allowed(session)) return;
    let path = absolute(rel);
    // send-keys types literally, so a newline in a file name would run the line.
    if (/[\x00-\x1f\x7f]/.test(path)) { toast(t('badPath'), 'error'); return; }
    // Agents work in their worktree, so a relative path reads better there.
    const ws = session.workspaceId && store.workspace(session.workspaceId);
    const agent = ws && session.agent && session.agent !== 'shell';
    let quoted = "'" + path.replace(/'/g, "'\\''") + "'";
    if (agent && ws.path && /^[\\/]/.test(path.slice(ws.path.length)) && path.startsWith(ws.path)) {
      path = path.slice(ws.path.length + 1);
      quoted = /^[\w./@+,=-]+$/.test(path) ? path : "'" + path.replace(/'/g, "'\\''") + "'";
    }
    try {
      await post('sessions/send', { s: session.name, ...build(quoted) });
    } catch (e) {
      fail(e);
      return;
    }
    if (narrow.matches) ctx.showTerminal?.();
    else wb.focusTerminal();
  }
  const insertPath = (rel) => typePath(rel, (q) => ({ text: q + ' ' }));
  const cdTo = (rel) => typePath(rel, (q) => ({ text: 'cd ' + q, enter: true }), (session) => {
    if (session.state === 'shell' || session.state === 'unknown') return true;
    toast(t('cdClaude'), 'error');
    return false;
  });

  // Inline "name, then Enter" row for new files and folders.
  function createNew(endpoint, label) {
    const holder = h('li', { class: 'file new' }, icon(endpoint === 'mkdir' ? 'folder' : 'file'), h('span'));
    listEl.prepend(holder);
    empty.hidden = true;
    const dir = cwd;
    inlineInput(holder.lastChild, '', label, (name) => {
      holder.remove();
      if (name) operate(endpoint, { path: dir, name });
      else render();
    });
  }

  function showUrlForm(on) {
    urlForm.hidden = !on;
    urlToggle.setAttribute('aria-expanded', String(on));
    if (on) urlInput.focus();
  }
  urlForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const url = urlInput.value.trim();
    if (!url) return;
    urlSubmit.disabled = true;
    toast(t('fetching'));
    const result = await operate('fetch-url', { path: cwd, url });
    urlSubmit.disabled = false;
    if (!result) return;
    toast(t('fetched', { name: result.name }));
    urlInput.value = '';
    showUrlForm(false);
  });

  // ---- uploads: picker, drag and drop, paste ----
  const upload = (files) => {
    if (!info.rw) { toast(t('readOnly'), 'error'); return; }
    enqueue(files, cwd);
  };
  fileInput.addEventListener('change', () => { upload([...fileInput.files]); fileInput.value = ''; });
  const carriesFiles = (e) => e.dataTransfer && e.dataTransfer.types.includes('Files');
  let depth = 0;
  root.addEventListener('dragenter', (e) => { if (info.rw && carriesFiles(e)) { depth += 1; dropHint.hidden = false; } });
  root.addEventListener('dragleave', (e) => { if (info.rw && carriesFiles(e) && --depth <= 0) { depth = 0; dropHint.hidden = true; } });
  root.addEventListener('drop', (e) => {
    depth = 0;
    dropHint.hidden = true;
    if (!carriesFiles(e)) return;
    e.preventDefault();
    upload([...e.dataTransfer.files]);
  });
  const onPaste = (e) => {
    if (anyDialogOpen() || !root.contains(document.activeElement)) return;
    const files = [...e.clipboardData.files];
    if (!files.length) return;
    e.preventDefault();
    const stamp = new Date().toISOString().slice(0, 19).replace(/\D/g, '');
    upload(files.map((file, i) => (file.name === 'image.png' ? new File([file], 'pasted-' + stamp + (i ? '-' + i : '') + '.png', { type: file.type }) : file)));
  };
  document.addEventListener('paste', onPaste);

  // ---- controls ----
  function setSort(key, dir) {
    memory.sort = { key, dir };
    sortSelect.value = key;
    sortDir.setAttribute('aria-pressed', String(dir < 0));
    sortDir.querySelector('use').setAttribute('href', dir < 0 ? '#i-down' : '#i-up');
    render();
  }
  // Largest and newest first is what "sort by size or date" usually means.
  sortSelect.addEventListener('change', () => setSort(sortSelect.value, sortSelect.value === 'name' ? 1 : -1));
  filter.addEventListener('input', render);
  root.addEventListener('keydown', (e) => {
    if (e.defaultPrevented) return;
    const main = e.target.closest('.file-main');
    if (main && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      const rows = [...listEl.querySelectorAll('.file-main')];
      rows[rows.indexOf(main) + (e.key === 'ArrowDown' ? 1 : -1)]?.focus();
      e.preventDefault();
    } else if (main && e.key === 'Backspace' && !upButton.disabled) {
      e.preventDefault();
      load(parentOf(cwd));
    } else if (e.key === 'Escape') {
      e.preventDefault();
      if (!urlForm.hidden) showUrlForm(false);
      else ctx.close?.();
    }
  });
  offs.push(
    subscribe('roots', () => syncScope()),
    onSetting('showHidden', () => { hidden.setAttribute('aria-pressed', String(settings.showHidden)); render(); }),
    onSaved(() => reload()),
    onUploaded((dir) => { if (dir === cwd) reload(); }),
  );
  sortSelect.value = memory.sort.key;
  sortDir.querySelector('use').setAttribute('href', memory.sort.dir < 0 ? '#i-down' : '#i-up');
  syncScope();
  if (!coarsePointer.matches) filter.focus({ preventScroll: true });

  return {
    update(next) {
      // Its folder is shown once it is set up (syncScope), so that is a change too.
      const place = () => [ctx.workspace?.id, ctx.workspace?.path, ctx.workspace?.status === 'creating'].join(':');
      const before = place();
      ctx = next;
      if (place() !== before) syncScope();
      else renderPath();
    },
    shown() { if (cwd !== undefined && entries) reload(); },
    destroy() {
      loadRun += 1;
      offs.forEach((off) => off());
      document.removeEventListener('paste', onPaste);
      root.remove();
    },
  };
}

export default {
  id: 'files',
  title: (tr) => tr('files'),
  icon: 'i-folder',
  where: 'right',
  badge: () => null,
  mount,
};
