// Image preview and the text editor. The editor is a tab (a pane or a window of its own), so a
// file stays beside the agent working on it. CRLF is kept; closing with unsaved changes asks.
import { h, icon, iconButton, setText } from '../../core/dom.js';
import { post } from '../../core/api.js';
import { createEmitter } from '../../core/emitter.js';
import { t } from '../../i18n/index.js';
import { askDialog, createDialog, openDialog } from '../../ui/dialog.js';
import { fail, toast } from '../../ui/toast.js';
import { rootOf } from './paths.js';
import { BINARY_EXT, EDIT_LIMIT, IMAGE_EXT, absolute, download, info, readText, readUrl, refused } from './fs.js';

const events = createEmitter();
export const onSaved = (fn) => events.on('saved', fn);

const editors = new Map(); // path -> the mounted editor showing it
export const editorDirty = () => [...editors.values()].some((e) => e.dirty());
window.addEventListener('beforeunload', (e) => { if (editorDirty()) e.preventDefault(); });

// Something else rewrote the file (a project-wide replacement): an open editor without unsaved
// work shows the new text. Answers 'reloaded', 'unsaved' (left alone) or null (not open).
export async function diskChanged(rel) {
  const editor = editors.get(rel);
  if (!editor) return null;
  return (await editor.reload()) ? 'reloaded' : 'unsaved';
}

export function openFile(rel, entry, options) {
  if (IMAGE_EXT.test(entry.name)) showImage(rel, entry);
  else if (BINARY_EXT.test(entry.name)) download(rel, entry);
  else editFile(rel, entry, options);
}

export async function showImage(rel, entry) {
  if (await refused(rel, entry)) return;
  const { name } = entry;
  const dialog = createDialog('modal viewer',
    h('div', { class: 'dialog-head' },
      h('h2', { id: 'viewer-name', text: name }),
      h('span', { class: 'spacer' }),
      iconButton('download', t('download'), () => download(rel)),
      iconButton('x', t('close'), () => dialog.close())),
    h('div', { class: 'viewer-body' }, h('img', { id: 'viewer-img', src: readUrl(rel), alt: name })));
  dialog.id = 'viewer';
  dialog.setAttribute('aria-labelledby', 'viewer-name');
  openDialog(dialog);
}

async function offerDownload(rel, message) {
  if (await askDialog({ title: message, okLabel: t('download') })) download(rel);
}

// `entry` is {name, size?, link?}; `line` puts the cursor on that line; `openTab` is
// ctx.openTab (a tab that is already open for this path is shown again, not reloaded).
export async function editFile(rel, entry, { line, openTab, within } = {}) {
  if (await refused(rel, entry)) return;
  if (entry.size > EDIT_LIMIT) { offerDownload(rel, t('tooBig', { name: entry.name })); return; }
  let text;
  try { text = await readText(rel); } catch (e) { fail(e); return; }
  if (text !== null && text.length > EDIT_LIMIT) { offerDownload(rel, t('tooBig', { name: entry.name })); return; }
  if (text === null) { offerDownload(rel, t('notText', { name: entry.name })); return; }

  let tab = null;
  tab = openTab({
    type: 'file', id: rel, title: entry.name, icon: 'file',
    size: { w: 760, h: 620, minW: 360, minH: 240 },
    mount: (container) => mountEditor(container, { rel, name: entry.name, text, within, onDirty: (dirty) => tab?.setDirty(dirty) }),
  });
  if (line > 1) editors.get(rel)?.goTo(line);
}

function mountEditor(container, { rel, name, text, within, onDirty }) {
  const readOnly = !info.rw;
  const area = h('textarea', { class: 'editor-text', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', wrap: 'off', 'aria-label': name });
  area.value = text;
  area.readOnly = readOnly;
  const doc = {
    original: area.value, // the textarea normalises line endings
    crlf: text.includes('\r\n'),
    indent: /^\t/m.test(text) || /^makefile$/i.test(name) ? '\t' : '  ',
    dirty: () => !readOnly && area.value !== doc.original,
  };

  const chip = h('span', { class: 'chip warn editor-dirty', text: t('unsaved'), hidden: true });
  const saveButton = h('button', { type: 'button', class: 'btn editor-save', text: t('save'), hidden: readOnly, disabled: true });
  const update = () => {
    chip.hidden = !doc.dirty();
    saveButton.disabled = !doc.dirty();
    saveButton.classList.toggle('primary', doc.dirty()); // accent only when there is something to save
    onDirty(doc.dirty());
  };

  async function save() {
    if (!doc.dirty()) return;
    const value = area.value;
    try {
      await post('fs/save', { path: rel, content: doc.crlf ? value.replace(/\n/g, '\r\n') : value });
    } catch (e) {
      fail(e);
      return;
    }
    doc.original = value;
    update();
    toast(t('saved', { name }));
    events.emit('saved', rel);
  }

  // Inside the workspace a path from its root reads best.
  const full = absolute(rel);
  const path = h('span', { class: 'editor-path', title: full });
  setText(path, within && full.startsWith(within) && /^[\\/]/.test(full.slice(within.length)) ? full.slice(within.length + 1) : rootOf(rel) ? full : rel);
  container.classList.add('editor-view');
  container.append(
    h('div', { class: 'editor-bar' },
      icon('file'), path, chip,
      h('span', { class: 'chip', text: t('readOnly'), hidden: !readOnly }),
      h('span', { class: 'spacer' }),
      iconButton('download', t('download'), () => download(rel)),
      saveButton),
    area);

  saveButton.addEventListener('click', save);
  area.addEventListener('input', update);
  area.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab' || e.shiftKey || area.readOnly) return;
    e.preventDefault();
    // execCommand keeps the edit on the native undo stack.
    document.execCommand('insertText', false, doc.indent);
  });
  container.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 's') { e.preventDefault(); save(); }
  });
  area.setSelectionRange(0, 0);

  const editor = {
    dirty: doc.dirty,
    goTo(line) {
      area.setSelectionRange(0, 0);
      const position = area.value.split('\n', line - 1).join('\n').length + 1;
      area.setSelectionRange(position, position);
      area.scrollTop = Math.max(0, (line - 5) * parseFloat(getComputedStyle(area).lineHeight));
    },
    focus: () => area.focus({ preventScroll: true }),
    async reload() {
      if (doc.dirty()) return false;
      let fresh;
      try { fresh = await readText(rel); } catch (e) { return true; } // gone: nothing to protect
      if (fresh === null || doc.dirty()) return !doc.dirty();
      const { scrollTop, selectionStart } = area;
      area.value = fresh;
      doc.original = area.value;
      doc.crlf = fresh.includes('\r\n');
      area.setSelectionRange(selectionStart, selectionStart);
      area.scrollTop = scrollTop;
      update();
      return true;
    },
    // Asked before the tab closes.
    canClose: () => !doc.dirty() || askDialog({ title: t('discardTitle'), body: t('discardBody', { name }), okLabel: t('discard'), danger: true }),
    destroy: () => { if (editors.get(rel) === editor) editors.delete(rel); },
  };
  editors.set(rel, editor);
  return editor;
}
