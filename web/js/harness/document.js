// One text file of the harness: its editor, saving with the version it was read at, the choice
// after a conflict, and moving it to the trash. The text lives in `buffer`, outside the DOM.
import { h } from '../core/dom.js';
import { t } from '../i18n/index.js';
import { askDialog } from '../ui/dialog.js';
import { toast } from '../ui/toast.js';
import { keyLabel } from '../core/platform.js';
import * as model from './model.js';
import { confirmFacts, diffDialog } from './dialogs.js';
import { createEditor } from './editor.js';
import { button, errorText, problemList, scopeChip, stateNote } from './text.js';

const unix = (text) => String(text ?? '').replace(/\r\n/g, '\n');
export const isDirty = (b) => !!b && b.loaded && b.text !== b.saved;

export function createBuffer(path) {
  return { path, loaded: false, loading: null, error: null, text: '', saved: '', base: '', hash: null, problems: [], external: null, goto: null };
}

// Takes what the server has. A buffer with unsaved text keeps it and notes the change.
export async function loadBuffer(app, b, { force = false } = {}) {
  if (b.loading) return b.loading;
  b.loading = (async () => {
    try {
      const file = await app.api.file(b.path);
      b.error = null;
      if (b.loaded && !force && file.hash === b.hash) { b.external = null; return; }
      if (b.loaded && !force && isDirty(b)) { b.external = file; return; }
      Object.assign(b, {
        loaded: true, external: null, scope: file.scope, kind: file.kind, writable: file.writable, exists: file.exists, existed: b.existed || file.exists,
        masked: file.masked, hash: file.hash, base: file.content, problems: file.problems, problemsFor: null,
      });
      b.saved = b.text = app.markers.show(unix(file.content));
    } catch (e) {
      b.error = errorText(e);
    } finally {
      b.loading = null;
    }
  })();
  return b.loading;
}

export function documentView(app, path) {
  const b = app.buffer(path);
  const el = h('div', { class: 'hn-doc' });
  const head = h('div', {});
  const notes = h('div', { class: 'hn-notes' });
  const meta = h('div', { class: 'hn-meta' });
  const problems = h('div', {});
  const slot = h('div', { class: 'hn-ed-slot' });
  el.append(head, notes, meta, problems, slot);
  let editor = null;
  let headShown = '';
  let saving = false;
  let dead = false;
  const save = button(t('hn_save'), () => doSave(), { kind: 'primary' });
  save.title = keyLabel('Mod+S');
  const revert = button(t('hn_revert'), () => { b.text = b.saved; editor.value = b.text; refreshState(); });
  const remove = button(t('hn_delete'), () => doDelete());

  const item = () => app.item(path);

  function refreshState() {
    if (!b.loaded) return;
    const dirty = isDirty(b);
    save.disabled = !b.writable || saving || (!dirty && b.exists);
    revert.disabled = !dirty || saving;
    app.dirtyChanged();
  }

  function paintNotes() {
    const out = [];
    if (!b.writable) out.push(h('p', { class: 'hn-note', text: app.readOnlyReason(b.scope) }));
    if (!b.exists) out.push(h('p', { class: 'hn-note', text: t(b.existed ? 'hn_fileGone' : 'hn_newFile') }));
    if (b.external) {
      out.push(h('div', { class: 'hn-note is-warn', role: 'status' }, h('span', { text: t('hn_changedDisk') }),
        button(t('hn_compare'), () => diffDialog({ path, before: app.markers.show(unix(b.external.content)), after: b.text, title: t('hn_diffMine'), choose: false })),
        button(t('hn_reload'), () => reload())));
    }
    if (b.masked) out.push(h('p', { class: 'hn-note', text: t('hn_secretNote') }));
    notes.replaceChildren(...out);
  }

  function paintMeta() {
    const x = item();
    const out = [];
    const line = (label, value) => out.push(h('div', { class: 'hn-meta-line' }, h('span', { class: 'hn-meta-label', text: label }), h('span', { class: 'hn-meta-value', text: value })));
    if (x?.kind === 'agent') {
      line(t('hn_tools'), x.tools ? x.tools.join(', ') || '—' : t('hn_allTools'));
      if (x.model) line(t('hn_modelField'), x.model);
    }
    if (x?.paths?.length) line(t('hn_globs'), x.paths.join(', '));
    if (x?.files?.length) {
      out.push(h('div', { class: 'hn-meta-line' }, h('span', { class: 'hn-meta-label', text: t('hn_supporting') }),
        h('span', { class: 'hn-meta-files' }, x.files.map((f) => h('button', { type: 'button', class: 'hn-link mono', text: f.slice(path.lastIndexOf('/') + 1), onclick: () => app.go({ type: 'doc', path: f }) })))));
    }
    meta.replaceChildren(...out);
  }

  // A new title row, keeping the focus that was on the old one (narrow tabs put it there).
  function setHead(row) {
    const had = head.contains(document.activeElement);
    head.replaceChildren(row);
    if (had && !head.contains(document.activeElement)) row.querySelector('h2')?.focus({ preventScroll: true });
  }

  function paint() {
    if (dead) return;
    if (b.loading && !b.loaded) { headShown = ''; setHead(app.head(path)); slot.replaceChildren(stateNote(t('hn_loading'))); return; }
    if (b.error && !b.loaded) {
      headShown = '';
      setHead(app.head(path));
      slot.replaceChildren(stateNote(b.error, button(t('hn_retry'), () => start())));
      return;
    }
    const deletable = b.writable && b.exists && !['settings', 'mcp', 'script', 'skill-file'].includes(b.kind);
    const shape = `${b.scope} ${b.writable} ${deletable}`;
    if (shape !== headShown) { // moving the buttons again would drop keyboard focus
      headShown = shape;
      setHead(app.head(path, {
        mono: true,
        chips: [scopeChip(b.scope), !b.writable ? h('span', { class: 'chip', text: t('hn_readOnly') }) : null],
        actions: b.writable ? [save, revert, deletable ? remove : null] : [],
      }));
    }
    paintNotes();
    paintMeta();
    const list = problemList(b.problems, (line, column) => editor.goTo(line, column));
    problems.replaceChildren(...(list ? [list] : []));
    if (!editor) {
      editor = createEditor({
        value: b.text, readOnly: !b.writable, label: t('hn_contentsOf', { path }),
        onInput: (value) => { b.text = value; refreshState(); },
        onSave: () => doSave(),
      });
      slot.replaceChildren(editor.el);
    }
    editor.value = b.text;
    editor.setReadOnly(!b.writable);
    editor.setProblems(b.problems, b.problemsFor ?? b.saved); // the text the lines refer to
    if (b.goto) { editor.goTo(b.goto.line, b.goto.column); b.goto = null; }
    refreshState();
  }

  async function start() {
    paint();
    await loadBuffer(app, b);
    paint();
  }

  async function reload() {
    if (isDirty(b) && !await askDialog({ title: t('hn_discardTitle'), body: t('hn_discardBody', { path }), okLabel: t('hn_discard'), danger: true })) return;
    await loadBuffer(app, b, { force: true });
    paint();
  }

  const scopeOf = () => (b.scope === 'user' ? 'user' : undefined);

  async function doSave() {
    if (!b.writable || saving || (!isDirty(b) && b.exists)) return;
    const text = b.text;
    const content = app.markers.hide(text);
    const facts = model.factsFor(b.kind, unix(b.base), content);
    if (facts.length && !await confirmFacts({ path, facts: app.markers.showAll(facts) })) return;
    saving = true;
    refreshState();
    try {
      const res = await app.api.post('harness/file/save', { path, content, hash: b.hash, scope: scopeOf() });
      Object.assign(b, { base: content, hash: res.hash, exists: true, existed: true, external: null, problems: res.problems || [], problemsFor: null });
      b.saved = text;
      toast(t('hn_saved', { path }), 'success');
      if (b.text === text) await loadBuffer(app, b, { force: true }); // as masked as the server shows it
      app.refresh();
    } catch (e) {
      if (e.data?.code === 'harness.changed') { saving = false; await conflict(e.data.current); return; }
      if (e.data?.code === 'harness.json' && e.data.line) {
        b.problems = [{ severity: 'error', code: 'invalid-json', message: e.message, line: e.data.line, column: e.data.column }];
        b.problemsFor = text;
        b.goto = { line: e.data.line, column: e.data.column };
      }
      toast(errorText(e), 'error');
    } finally {
      saving = false;
      paint();
    }
  }

  async function conflict(current) {
    const theirs = app.markers.show(unix(current.content));
    const choice = await app.chooseAfterConflict(path, theirs, b.text, t('hn_diffMine'));
    if (!choice) { b.external = current; paint(); return; }
    Object.assign(b, { base: current.content ?? '', hash: current.hash, exists: current.content !== null, external: null });
    b.saved = theirs;
    if (choice === 'theirs') {
      b.text = theirs;
      await loadBuffer(app, b, { force: true });
      paint();
      app.refresh();
      return;
    }
    await doSave();
  }

  async function doDelete() {
    const x = item();
    const skill = b.kind === 'skill' && path.endsWith('/SKILL.md');
    const body = skill ? `${path}. ${t('hn_deleteSkill', { n: x?.files?.length || 0 })}` : t('hn_deleteBody', { path });
    if (!await askDialog({ title: t('hn_deleteTitle'), body, okLabel: t('hn_delete'), danger: true })) return;
    try {
      const res = await app.api.post('harness/item/delete', { path, hash: b.hash, scope: scopeOf() });
      app.forget(path);
      app.go({ type: 'overview' });
      toast(t('hn_deleted', { path }), 'success', { action: t('hn_undo'), onAction: () => app.restore(res.trashed) });
      app.refresh();
    } catch (e) {
      toast(errorText(e), 'error');
      if (e.data?.code === 'harness.changed') reload();
    }
  }

  start();
  return {
    el,
    save: () => doSave(),
    update: () => paint(),
    check: async () => { if (b.loaded) { const before = b.hash; await loadBuffer(app, b); if (before !== b.hash || b.external) paint(); else paintMeta(); } },
    destroy() { dead = true; },
  };
}
