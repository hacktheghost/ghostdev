// Review notes on the diff: the line cursor and range selection (mouse drag, shift-click, tap,
// keyboard), the inline editor and the saved notes. The draft survives re-renders.

import { h, iconButton } from './dom.js';
import { anchorNote } from './notes.js';
import { firstVisibleRecord, recordKeys, rowOf } from './body.js';

const linesIn = (record, side) => {
  if (record.line) return [record.line];
  const line = side === 'old' ? record.left : record.right;
  return line ? [line] : [];
};

// What a selection from one record to another means: which side, which line numbers, which text.
export function selectionData(records, from, to, side) {
  let i = records.indexOf(from);
  let j = records.indexOf(to);
  if (i > j) [i, j] = [j, i];
  const lines = [];
  for (const record of records.slice(i, j + 1)) {
    for (const line of linesIn(record, side)) lines.push(line);
  }
  if (!lines.length) return null;
  const removedOnly = lines.every((l) => l.t === 'del');
  const key = removedOnly ? 'old' : 'new';
  const numbers = lines.filter((l) => (removedOnly ? true : l.t !== 'del')).map((l) => l[key]).filter((n) => n !== null);
  if (!numbers.length) return null;
  return {
    side: key,
    start: Math.min(...numbers),
    end: Math.max(...numbers),
    lines: lines.slice(0, 40).map((l) => ({ t: l.t, text: l.text.slice(0, 400) })),
    first: i,
    last: j,
  };
}

export function createAnnotator({ store, t, scroller, unplacedHost, isTouch, lineActions, onClose }) {
  let body = null;
  let target = null;
  let lines = [];
  let hunks = [];
  // Cursor, selection and unsent text of files that are being redrawn or were left.
  const parked = new Map();
  let placements = new Map();
  let unplaced = [];
  const cards = new Map();
  let editor = null;
  let selection = null; // { from, to, side }
  let cursor = null; // { record, side }
  let painted = [];
  let draft = null; // { key, text }
  let dragging = null;

  const tr = (key, vars = {}) => t(key).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m));
  const rangeLabel = (start, end) => (start === end ? tr('rv_lineOne', { n: start }) : tr('rv_lines', { a: start, b: end }));

  function place() {
    placements = new Map();
    unplaced = [];
    if (!target) return;
    for (const note of store.notes.forTarget(target)) {
      const at = anchorNote(note, lines);
      store.notes.place(note.id, at);
      if (at.state === 'ok' || at.state === 'moved') {
        const key = (note.side === 'old' ? 'o:' : 'n:') + at.end;
        if (!placements.has(key)) placements.set(key, []);
        placements.get(key).push({ note, at });
      } else {
        unplaced.push({ note, at });
      }
    }
    renderUnplaced();
  }

  function card(note, at, { inline = true } = {}) {
    const chips = [];
    if (note.sent) chips.push(h('span', { class: 'chip', text: t('rv_sent') }));
    if (at?.state === 'moved') chips.push(h('span', { class: 'chip', text: tr('rv_moved', { n: at.end }) }));
    if (at?.state === 'outdated') chips.push(h('span', { class: 'chip warn', text: t('rv_outdated') }));
    if (at?.state === 'away') chips.push(h('span', { class: 'chip', text: t('rv_away') }));
    const where = at && (at.state === 'ok' || at.state === 'moved') ? rangeLabel(at.start, at.end) : rangeLabel(note.start, note.end);
    const el = h('div', { class: 'rv-note' + (note.sent ? ' rv-sent' : ''), 'data-note': note.id, role: 'note' },
      h('div', { class: 'rv-note-head' },
        h('span', { class: 'rv-note-where', text: where }),
        ...chips,
        h('span', { class: 'spacer' }),
        inline ? iconButton('edit', t('rv_edit'), () => edit(note.id), 'rv-mini') : null,
        iconButton('trash', t('rv_delete'), () => {
          store.notes.remove(note.id);
          scroller.focus({ preventScroll: true });
        }, 'rv-mini')),
      h('p', { class: 'rv-note-text', text: note.text }));
    return el;
  }

  function renderUnplaced() {
    if (!unplacedHost) return;
    unplacedHost.replaceChildren(...unplaced.map(({ note, at }) => card(note, at, { inline: false })));
    unplacedHost.hidden = !unplaced.length;
  }

  function decorate(record, api) {
    for (const key of recordKeys(record)) {
      for (const { note, at } of placements.get(key) || []) {
        if (cards.has(note.id) || editor?.noteId === note.id) continue;
        cards.set(note.id, api.insertAfter(record, note.side, card(note, at)));
      }
    }
  }

  function clearCards() {
    for (const remove of cards.values()) remove();
    cards.clear();
  }

  function refreshNotes() {
    if (!body) return;
    clearCards();
    place();
    for (const record of body.records) if (record.els) decorate(record, body);
  }

  // ---- selection ----
  function sideFor(record, side) {
    if (record.line) return side;
    if (side === 'old' && record.left) return 'old';
    if (side === 'new' && record.right) return 'new';
    return record.right ? 'new' : 'old';
  }

  function paintSelection() {
    for (const el of painted) el.classList.remove('df-sel', 'df-cur', 'df-on-old', 'df-on-new');
    painted = [];
    if (!body) return;
    const mark = (record, cls, side) => {
      if (!record.els) return;
      const els = body.columnsMode ? [record.els[side === 'old' ? 0 : 1]] : record.els;
      for (const el of els) {
        el.classList.add(cls);
        if (body.layout === 'split') el.classList.add('df-on-' + side);
        painted.push(el);
      }
    };
    if (selection) {
      let i = body.records.indexOf(selection.from);
      let j = body.records.indexOf(selection.to);
      if (i > j) [i, j] = [j, i];
      for (let k = Math.max(0, i); k <= j; k += 1) mark(body.records[k], 'df-sel', selection.side);
    }
    if (cursor) mark(cursor.record, 'df-cur', cursor.side);
  }

  function clearSelection() {
    selection = null;
    paintSelection();
  }

  function setCursor(record, side, { extend = false, scroll = true } = {}) {
    if (!body || !record) return;
    body.ensure(record);
    const from = extend ? (selection?.from || cursor?.record || record) : null;
    cursor = { record, side: sideFor(record, side || cursor?.side || 'new') };
    selection = extend ? { from, to: record, side: cursor.side } : null;
    paintSelection();
    if (scroll) {
      const el = body.columnsMode ? record.els[cursor.side === 'old' ? 0 : 1] : record.els[0];
      el.scrollIntoView({ block: 'nearest' });
    }
  }

  const usable = (record, side) => !!record.line || (side === 'old' ? !!record.left : !!record.right);


  function move(delta, extend) {
    if (!body?.records.length) return;
    if (!cursor || !cursor.record.els?.[0].isConnected) {
      setCursor(firstVisibleRecord(scroller, body.records), 'new');
      return;
    }
    const { records } = body;
    let i = records.indexOf(cursor.record);
    do { i += delta; } while (records[i] && !usable(records[i], cursor.side));
    if (records[i]) setCursor(records[i], cursor.side, { extend });
  }

  function switchSide(side) {
    if (!cursor || cursor.record.line || !usable(cursor.record, side)) return false;
    cursor = { ...cursor, side };
    selection = null;
    paintSelection();
    return true;
  }

  // ---- editor ----
  const rangeKey = (data) => [target?.path, data.side, data.start, data.end].join(':');

  function closeEditor({ keepDraft = true } = {}) {
    if (!editor) return;
    const { area, data, noteId } = editor;
    if (keepDraft && area.value.trim()) draft = { key: rangeKey(data), text: area.value };
    else if (draft?.key === rangeKey(data)) draft = null;
    editor.remove();
    editor = null;
    if (noteId) refreshNotes();
  }

  function openEditor(data, { noteId = null, text = null, focus = true } = {}) {
    if (!body || !data) return;
    closeEditor();
    const record = body.records[data.last];
    if (!record) return;
    if (noteId && cards.has(noteId)) {
      cards.get(noteId)();
      cards.delete(noteId);
    }
    const label = rangeLabel(data.start, data.end) + (data.side === 'old' ? ' · ' + t('rv_removed') : '');
    const area = h('textarea', { class: 'rv-input', rows: '2', placeholder: t('rv_placeholder'), 'aria-label': t('rv_placeholder') + ' (' + label + ')', maxlength: '2000' });
    area.value = text ?? (draft?.key === rangeKey(data) ? draft.text : '');
    const save = h('button', { type: 'submit', class: 'btn primary rv-save', text: t(noteId ? 'rv_save' : 'rv_add') });
    // What else can be done with the selected lines (stage or unstage just these).
    const actions = (!noteId && lineActions ? lineActions(body.records.slice(data.first, data.last + 1)) : []).map((action) => h('button', {
      type: 'button', class: 'btn rv-line-action' + (action.danger ? ' danger' : ''), text: action.label,
      // Asked first: saying no leaves the selection and the note as they were.
      onclick: async () => {
        if (action.confirm && !(await action.confirm())) return;
        cancel();
        action.run();
      },
    }));
    const form = h('form', { class: 'rv-editor' },
      area,
      h('div', { class: 'rv-editor-row' },
        h('span', { class: 'rv-note-where', text: label }),
        isTouch() && !noteId ? h('span', { class: 'rv-extend muted', text: t('rv_extend') }) : null,
        h('span', { class: 'spacer' }),
        ...actions,
        // Kept together and at the end, however the row wraps.
        h('span', { class: 'rv-submit' }, h('button', { type: 'button', class: 'btn', text: t('git_cancel'), onclick: () => cancel() }), save)));
    const grow = () => {
      area.style.height = 'auto';
      area.style.height = Math.min(200, area.scrollHeight + 2) + 'px';
    };
    area.addEventListener('input', grow);
    area.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') { e.preventDefault(); cancel(); }
      else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submit(); }
    });
    form.addEventListener('submit', (e) => { e.preventDefault(); submit(); });
    const remove = body.insertAfter(record, data.side, form);
    editor = { area, data, noteId, remove, form };
    selection = { from: body.records[data.first], to: record, side: data.side };
    paintSelection();
    requestAnimationFrame(grow);
    if (focus) {
      area.focus({ preventScroll: true });
      form.scrollIntoView({ block: 'nearest' });
    }
  }

  function cancel() {
    const keep = !!editor?.area.value.trim();
    closeEditor({ keepDraft: keep });
    clearSelection();
    scroller.focus({ preventScroll: true });
    onClose?.();
  }

  function submit() {
    if (!editor) return;
    const text = editor.area.value.trim();
    if (!text) { editor.area.focus(); return; }
    const { data, noteId } = editor;
    closeEditor({ keepDraft: false });
    selection = null;
    paintSelection();
    if (noteId) {
      store.notes.update(noteId, { text, sent: null });
    } else {
      const commit = target.scope.startsWith('commit:') ? target.scope.slice(7) : undefined;
      store.notes.add({ path: target.path, scope: target.scope, side: data.side, start: data.start, end: data.end, lines: data.lines, text, ...(commit ? { commit } : {}) });
    }
    scroller.focus({ preventScroll: true });
    onClose?.();
  }

  function comment() {
    if (!body) return;
    if (!cursor && !selection) move(1, false);
    const range = selection || (cursor && { from: cursor.record, to: cursor.record, side: cursor.side });
    if (!range) return;
    openEditor(selectionData(body.records, range.from, range.to, range.side));
  }

  // Opens the editor for an existing note, on the lines it is attached to.
  function edit(id) {
    const note = store.notes.all().find((n) => n.id === id);
    if (!note || !body) return;
    const at = anchorNote(note, lines);
    const first = body.records.findIndex((r) => matches(r, note.side, at.start));
    const last = body.records.findIndex((r) => matches(r, note.side, at.end));
    if (last < 0) return;
    openEditor({ side: note.side, start: at.start, end: at.end, lines: note.lines, first: first < 0 ? last : first, last }, { noteId: id, text: note.text });
  }

  const matches = (record, side, number) => recordKeys(record).includes((side === 'old' ? 'o:' : 'n:') + number);

  // Scrolls to a note and marks it, rendering up to it if needed.
  function reveal(id) {
    const note = store.notes.all().find((n) => n.id === id);
    if (!note || !body) return false;
    const at = anchorNote(note, lines);
    const record = body.records.find((r) => matches(r, note.side, at.end));
    if (record) body.ensureView(record);
    const el = scroller.parentElement.querySelector('[data-note="' + CSS.escape(id) + '"]');
    if (!el) return false;
    el.scrollIntoView({ block: 'center' });
    el.classList.add('rv-flash');
    setTimeout(() => el.classList.remove('rv-flash'), 1200);
    return true;
  }

  // ---- across redraws ----
  const keyOf = (x) => (x ? x.scope + '|' + x.path : '');

  // A position that survives a redraw: the line's place inside its hunk, named by the hunk's
  // content hash, so "same hunk" means the very same lines.
  function mark(record, side) {
    const line = linesIn(record, side)[0] || record.left || record.right;
    const hunk = hunks.find((x) => x.lines.includes(line));
    return { keys: recordKeys(record), text: line.text, hunk: hunk?.id || null, at: hunk ? hunk.lines.indexOf(line) : -1, start: hunk?.oldStart ?? 0 };
  }

  // Where a marked line is now; `exact` when it is certainly the same line.
  function locate(spot) {
    const holds = (record, test) => [record.line, record.left, record.right].some((l) => l && test(l));
    if (spot.hunk) {
      const [hunk] = hunks.filter((x) => x.id === spot.hunk).sort((a, b) => Math.abs(a.oldStart - spot.start) - Math.abs(b.oldStart - spot.start));
      const line = hunk?.lines[spot.at];
      const record = line && body.records.find((r) => holds(r, (l) => l === line));
      if (record) return { record, exact: true };
    }
    const sameKey = body.records.filter((r) => recordKeys(r).some((k) => spot.keys.includes(k)));
    const twin = sameKey.find((r) => holds(r, (l) => l.text === spot.text));
    const record = twin || sameKey[0];
    // Outside a hunk (expanded lines, whole files) the number and the text are the identity.
    return record ? { record, exact: !spot.hunk && !!twin } : null;
  }

  function park() {
    if (!target || (!cursor && !selection && !editor)) return;
    parked.set(keyOf(target), {
      cursor: cursor ? { spot: mark(cursor.record, cursor.side), side: cursor.side } : null,
      selection: selection ? { from: mark(selection.from, selection.side), to: mark(selection.to, selection.side), side: selection.side } : null,
      editor: editor ? { data: editor.data, noteId: editor.noteId, text: editor.area.value, focused: editor.form.contains(document.activeElement) } : null,
    });
  }

  // Puts back what was parked for this file. With `final: false`, lines that may still be coming
  // (hidden lines being re-opened) are waited for. Returns what could not be kept.
  function restore({ final = true } = {}) {
    const key = keyOf(target);
    const kept = parked.get(key);
    if (!kept || !body) return null;
    const at = kept.cursor && locate(kept.cursor.spot);
    const from = kept.selection && locate(kept.selection.from);
    const to = kept.selection && locate(kept.selection.to);
    if (!final && ((kept.cursor && !at) || (kept.selection && !(from && to)))) return null;
    parked.delete(key);
    if (at?.record) cursor = { record: at.record, side: kept.cursor.side };
    const same = !!(from?.exact && to?.exact);
    const written = !!kept.editor?.text.trim();
    let lost = null;
    if (kept.selection) {
      const { side } = kept.selection;
      if (same || (written && to)) {
        const data = selectionData(body.records, (from || to).record, to.record, side);
        if (kept.editor && data) openEditor(data, { noteId: kept.editor.noteId, text: kept.editor.text, focus: kept.editor.focused });
        else selection = { from: (from || to).record, to: to.record, side };
      } else if (written) {
        draft = { key: rangeKey(kept.editor.data), text: kept.editor.text };
      }
      if (!same) lost = written ? 'note' : 'selection';
    }
    paintSelection();
    return lost;
  }

  // ---- pointer ----
  function recordAt(node) {
    const el = node?.closest?.('.df-l');
    return el && scroller.contains(el) ? rowOf.get(el) : null;
  }

  function onPointerDown(e) {
    const cell = e.target.closest?.('.df-n[data-n]');
    if (!cell || e.button !== 0 || !body) return;
    const record = recordAt(cell);
    if (!record) return;
    const side = cell.dataset.side;
    if (e.pointerType === 'touch') return; // handled on click so a swipe still scrolls
    e.preventDefault();
    if (e.shiftKey && (selection || cursor)) {
      const from = selection?.from || cursor.record;
      openEditor(selectionData(body.records, from, record, selection?.side || cursor.side));
      return;
    }
    closeEditor();
    cursor = { record, side: sideFor(record, side) };
    selection = { from: record, to: record, side: cursor.side };
    paintSelection();
    dragging = { pointerId: e.pointerId };
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp, { once: true });
    window.addEventListener('pointercancel', onPointerUp, { once: true });
  }

  function onPointerMove(e) {
    if (!dragging || e.pointerId !== dragging.pointerId) return;
    const record = recordAt(document.elementFromPoint(e.clientX, e.clientY));
    if (record && record !== selection?.to) {
      selection = { ...selection, to: record };
      paintSelection();
    }
    const box = scroller.getBoundingClientRect();
    if (e.clientY > box.bottom - 20) scroller.scrollTop += 12;
    else if (e.clientY < box.top + 20) scroller.scrollTop -= 12;
  }

  function onPointerUp(e) {
    window.removeEventListener('pointermove', onPointerMove);
    window.removeEventListener('pointerup', onPointerUp);
    window.removeEventListener('pointercancel', onPointerUp);
    dragging = null;
    if (e.type === 'pointercancel' || !selection) { clearSelection(); return; }
    openEditor(selectionData(body.records, selection.from, selection.to, selection.side));
  }

  let lastPointer = 'mouse';
  function trackPointer(e) { lastPointer = e.pointerType; }

  function onClick(e) {
    if (lastPointer !== 'touch') return;
    const cell = e.target.closest?.('.df-n[data-n]');
    const record = cell && recordAt(cell);
    if (!record) return;
    const side = sideFor(record, cell.dataset.side);
    // A second tap while writing extends the range and keeps the text.
    if (editor && !editor.noteId && editor.area.value !== undefined) {
      const text = editor.area.value;
      const from = body.records[editor.data.first];
      const to = body.records.indexOf(record) < editor.data.first ? body.records[editor.data.last] : record;
      const start = body.records.indexOf(record) < editor.data.first ? record : from;
      closeEditor({ keepDraft: false });
      openEditor(selectionData(body.records, start, to, side), { text });
      return;
    }
    cursor = { record, side };
    openEditor(selectionData(body.records, record, record, side));
  }

  scroller.addEventListener('pointerdown', trackPointer, true);
  scroller.addEventListener('pointerdown', onPointerDown);
  scroller.addEventListener('click', onClick);

  return {
    // Called before the body is torn down: what is being typed stays with its file.
    detach() {
      if (body) park();
      if (editor) { editor.remove(); editor = null; }
      clearCards();
      body = null;
      selection = null;
      cursor = null;
      painted = [];
    },
    prepare(nextTarget, nextLines, nextHunks = []) {
      // Leaving a file, only unsent text is worth keeping for the way back.
      if (keyOf(nextTarget) !== keyOf(target)) {
        const kept = parked.get(keyOf(target));
        if (kept && !kept.editor?.text.trim()) parked.delete(keyOf(target));
      }
      target = nextTarget;
      lines = nextLines;
      hunks = nextHunks;
      place();
    },
    decorate,
    addLines(more) {
      lines = [...lines, ...more];
      refreshNotes();
    },
    attach(api, options) {
      body = api;
      return restore(options);
    },
    restore,
    refreshNotes,
    move,
    switchSide,
    setCursor,
    comment,
    reveal,
    escape() {
      if (editor) { cancel(); return true; }
      if (selection) { clearSelection(); return true; }
      return false;
    },
    isEditing: () => !!editor,
    hasText: () => !!editor?.area.value.trim(),
    lastLine: () => (cursor ? linesIn(cursor.record, cursor.side)[0] : null),
    reset() {
      closeEditor();
      cursor = null;
      selection = null;
    },
    destroy() {
      window.removeEventListener('pointermove', onPointerMove);
      scroller.removeEventListener('pointerdown', onPointerDown);
      scroller.removeEventListener('pointerdown', trackPointer, true);
      scroller.removeEventListener('click', onClick);
    },
  };
}
