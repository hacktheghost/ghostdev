// The changed-files list: group headers, folders and files with keyed updates (selection,
// focus, scroll and collapsed folders survive refreshes), a single tab stop with arrow keys,
// multi-selection and row actions.

import { h, icon, setLabel } from './dom.js';
import { baseName, dirName, renameLabel, statusLetter } from './tree.js';

const GROUP_LABEL = { conflicts: 'git_conflicts', staged: 'git_staged', changes: 'git_changesGroup', untracked: 'git_untracked' };

// Which buttons a row offers. `act` is passed back to the owner with the files it covers.
function rowActions(row) {
  const group = row.group;
  if (group === 'compare') return [];
  const all = row.type === 'group';
  if (group === 'conflicts') return row.type === 'file' ? [['resolve', 'check', 'git_resolve']] : [];
  // Directories cannot be discarded, and staging a nested repository would embed it.
  if (row.entry?.directory) return row.entry.folder ? [['stage', 'plus', 'git_stage']] : [];
  if (group === 'staged') return [['unstage', 'minus', all ? 'git_unstageAll' : 'git_unstage']];
  if (group === 'changes') {
    return [['discard', 'undo', all ? 'git_discardAll' : 'git_discard'], ['stage', 'plus', all ? 'git_stageAll' : 'git_stage']];
  }
  return [['discard', 'trash', all ? 'git_deleteUntracked' : 'git_deleteFile'], ['stage', 'plus', all ? 'git_stageAll' : 'git_stage']];
}

export function createFileList({ t, label, onSelect, onOpen, onAction, onMenu, onToggle }) {
  const tr = (key, vars = {}) => t(key, vars).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m));
  const el = h('div', { class: 'ch-list', role: 'tree', 'aria-multiselectable': 'true', 'aria-label': label });
  const items = new Map(); // key -> { el, sig, row }
  let rows = [];
  let selection = new Set();
  let focusKey = null;
  let offset = 1; // group headers sit at depth 0, their files do not indent for it
  let anchorKey = null;
  let currentKey = null;
  const coarse = window.matchMedia('(pointer: coarse)');

  const isFile = (row) => row?.type === 'file';
  const collapsible = (row) => row && (row.type === 'group' || row.type === 'dir');

  function signature(row) {
    const e = row.entry;
    return JSON.stringify([row.type, row.depth, row.name, row.expanded, row.count, row.total, row.hidden, row.insertions, row.deletions, e?.kind, e?.path, e?.origPath, e?.binary, e?.submodule, e?.directory, e?.insertions, e?.deletions, coarse.matches, t('git_stage')]);
  }

  function stats(add, del, binary) {
    const box = h('span', { class: 'ch-stat' });
    if (binary) box.append(h('span', { class: 'ch-bin', text: tr('git_bin') }));
    else if (add !== undefined && add !== null) {
      if (add) box.append(h('span', { class: 'ch-add', text: '+' + add }));
      if (del) box.append(h('span', { class: 'ch-del', text: '−' + del }));
    }
    return box;
  }

  function actionButtons(row) {
    const box = h('span', { class: 'ch-actions' });
    const name = row.type === 'group' ? tr(GROUP_LABEL[row.group]) : row.type === 'dir' ? row.path : row.entry.path;
    for (const [act, ico, key] of rowActions(row)) {
      const button = h('button', { type: 'button', class: 'ch-act', 'data-act': act, tabindex: '-1' }, icon(ico));
      setLabel(button, tr(key) + (row.type === 'group' ? '' : ' ' + name));
      box.append(button);
    }
    if (coarse.matches && row.type === 'file') {
      const menu = h('button', { type: 'button', class: 'ch-act ch-menu-btn', 'data-act': 'menu', tabindex: '-1' }, icon('dots'));
      setLabel(menu, tr('git_fileActions', { name: baseName(row.entry.path) }));
      box.append(menu);
    }
    return box;
  }

  function fill(node, row) {
    node.className = 'ch-row ch-' + row.type + ' ch-g-' + row.group;
    node.style.setProperty('--depth', String(Math.max(0, row.depth - offset)));
    node.setAttribute('aria-level', String(row.depth + 1));
    node.removeAttribute('aria-expanded');
    if (collapsible(row)) node.setAttribute('aria-expanded', String(row.expanded));

    const parts = [];
    if (row.type === 'group') {
      parts.push(h('span', { class: 'ch-twisty' }, icon(row.expanded ? 'down' : 'right')),
        h('span', { class: 'ch-group-name', text: tr(GROUP_LABEL[row.group]) }),
        h('span', { class: 'ch-count', text: row.count === row.total ? String(row.count) : row.count + '/' + row.total }),
        h('span', { class: 'spacer' }), actionButtons(row));
      node.setAttribute('aria-label', tr(GROUP_LABEL[row.group]) + ', ' + tr(row.total === 1 ? 'git_files1' : 'git_files', { n: row.total }));
    } else if (row.type === 'dir') {
      parts.push(h('span', { class: 'ch-twisty' }, icon(row.expanded ? 'down' : 'right')),
        h('span', { class: 'ch-name ch-dir-name', text: row.name }),
        h('span', { class: 'spacer' }),
        row.expanded ? null : stats(row.insertions, row.deletions),
        actionButtons(row));
      node.setAttribute('aria-label', row.path + ', ' + tr(row.count === 1 ? 'git_files1' : 'git_files', { n: row.count }));
      node.title = row.path;
    } else if (row.type === 'more') {
      parts.push(h('span', { class: 'ch-more', text: tr('git_showMore', { n: row.hidden }) }));
      node.setAttribute('aria-label', tr('git_showMore', { n: row.hidden }));
    } else {
      const e = row.entry;
      const badge = h('span', { class: 'ch-badge k-' + e.kind, text: statusLetter(e.kind), title: tr('git_k_' + e.kind) });
      const name = h('span', { class: 'ch-name' });
      let folder = null;
      if (e.origPath && e.origPath !== e.path) {
        const [from, to] = renameLabel(e.origPath, e.path);
        name.append(h('span', { class: 'ch-from', text: from }), ' → ', to);
        if (!row.name && from === baseName(e.origPath)) folder = dirName(e.path);
      } else {
        name.textContent = baseName(e.path);
        if (!row.name) folder = dirName(e.path);
      }
      const note = e.submodule ? 'git_submodule' : e.directory ? (e.folder ? 'git_folder' : 'git_nestedRepo') : null;
      // Flat view shows the folder after the name; the tree already shows it above.
      parts.push(badge, name, folder ? h('span', { class: 'ch-folder', text: folder }) : null,
        note ? h('span', { class: 'ch-kind', text: tr(note) }) : null, h('span', { class: 'spacer' }),
        stats(e.insertions, e.deletions, e.binary), actionButtons(row));
      const spoken = [e.origPath && e.origPath !== e.path ? e.origPath + ' → ' + e.path : e.path, tr('git_k_' + e.kind)];
      if (e.insertions || e.deletions) spoken.push(tr('git_lines', { add: e.insertions || 0, del: e.deletions || 0 }));
      node.setAttribute('aria-label', spoken.join(', '));
      node.title = e.origPath && e.origPath !== e.path ? e.origPath + ' → ' + e.path : e.path;
    }
    node.replaceChildren(...parts.filter(Boolean));
  }

  function create(row) {
    return h('div', { role: 'treeitem', tabindex: '-1', 'data-key': row.key });
  }

  // Which row gets the focus when the focused one disappears (staged, discarded…). After a file
  // it is the next file of the same group, so Space, Space, Space walks down the list.
  function successor(oldRows, key) {
    const at = oldRows.findIndex((r) => r.key === key);
    if (at < 0) return rows[0]?.key || null;
    const old = oldRows[at];
    const fits = (r) => items.has(r.key) && r.group === old.group && (old.type !== 'file' || r.type === 'file');
    for (const r of oldRows.slice(at + 1)) if (fits(r)) return r.key;
    for (const r of oldRows.slice(0, at).reverse()) if (fits(r)) return r.key;
    for (const r of oldRows.slice(at + 1)) if (items.has(r.key)) return r.key;
    return rows[0]?.key || null;
  }

  function render(next, { current = null } = {}) {
    offset = next.some((r) => r.type === 'group') ? 1 : 0;
    const hadFocus = el.contains(document.activeElement) ? document.activeElement.closest('.ch-row')?.dataset.key : null;
    const oldRows = rows;
    const keys = new Set(next.map((r) => r.key));
    for (const [key, item] of items) {
      if (!keys.has(key)) { item.el.remove(); items.delete(key); }
    }
    let cursor = el.firstChild;
    for (const row of next) {
      let item = items.get(row.key);
      if (!item) { item = { el: create(row), sig: null }; items.set(row.key, item); }
      item.row = row;
      const sig = signature(row);
      if (item.sig !== sig) { fill(item.el, row); item.sig = sig; }
      if (item.el === cursor) cursor = cursor.nextSibling;
      else el.insertBefore(item.el, cursor);
    }
    rows = next;
    currentKey = current;
    for (const key of [...selection]) if (!items.has(key)) selection.delete(key);
    if (hadFocus) {
      if (items.has(hadFocus)) {
        if (!el.contains(document.activeElement)) items.get(hadFocus).el.focus({ preventScroll: true });
      } else {
        const to = successor(oldRows, hadFocus);
        if (to) {
          focusKey = to;
          anchorKey = to;
          if (isFile(items.get(to)?.row)) selection = new Set([to]);
          items.get(to)?.el.focus({ preventScroll: true });
        }
      }
    }
    if (!items.has(focusKey)) focusKey = currentKey && items.has(currentKey) ? currentKey : rows[0]?.key || null;
    paint();
  }

  function paint() {
    for (const [key, item] of items) {
      const selected = selection.has(key);
      item.el.classList.toggle('ch-selected', selected);
      item.el.classList.toggle('ch-current', key === currentKey);
      if (isFile(item.row)) item.el.setAttribute('aria-selected', String(selected || key === currentKey));
      if (key === currentKey) item.el.setAttribute('aria-current', 'true');
      else item.el.removeAttribute('aria-current');
      item.el.tabIndex = key === focusKey ? 0 : -1;
    }
  }

  function focusRow(key, { scroll = true } = {}) {
    const item = items.get(key);
    if (!item) return false;
    focusKey = key;
    paint();
    item.el.focus({ preventScroll: true });
    if (scroll) item.el.scrollIntoView({ block: 'nearest' });
    return true;
  }

  function range(a, b) {
    let i = rows.findIndex((r) => r.key === a);
    let j = rows.findIndex((r) => r.key === b);
    if (i < 0) i = j;
    if (i > j) [i, j] = [j, i];
    return rows.slice(i, j + 1).filter(isFile).map((r) => r.key);
  }

  // The files an action on `row` applies to: the whole selection when the row is part of it.
  function targets(row) {
    if (row.type === 'group' || row.type === 'dir') return row.entries;
    if (selection.has(row.key) && selection.size > 1) return rows.filter((r) => isFile(r) && selection.has(r.key)).map((r) => r.entry);
    return [row.entry];
  }

  const rowOfNode = (node) => items.get(node.closest('.ch-row')?.dataset.key)?.row;

  function toggle(row, open) {
    if (!collapsible(row)) return;
    onToggle(row.key, open ?? !row.expanded);
  }

  function select(row, { extend = false, add = false } = {}) {
    if (extend) {
      selection = new Set(range(anchorKey || row.key, row.key));
    } else if (add) {
      if (selection.has(row.key)) selection.delete(row.key);
      else selection.add(row.key);
      anchorKey = row.key;
    } else {
      selection = isFile(row) ? new Set([row.key]) : new Set();
      anchorKey = row.key;
    }
    paint();
  }

  el.addEventListener('click', (e) => {
    const row = rowOfNode(e.target);
    if (!row) return;
    const act = e.target.closest('[data-act]');
    focusKey = row.key;
    if (act) {
      e.stopPropagation();
      if (act.dataset.act === 'menu') {
        const box = act.getBoundingClientRect();
        onMenu(row, targets(row), box.right - 220, box.bottom + 2);
      } else onAction(act.dataset.act, targets(row), row);
      return;
    }
    if (row.type === 'more') { onAction('showMore', [], row); return; }
    if (collapsible(row)) { items.get(row.key).el.focus({ preventScroll: true }); toggle(row); return; }
    items.get(row.key).el.focus({ preventScroll: true });
    if (e.ctrlKey || e.metaKey) { select(row, { add: true }); return; }
    if (e.shiftKey) { select(row, { extend: true }); return; }
    select(row);
    onSelect(row);
    onOpen(row, { pointer: true });
  });

  el.addEventListener('dblclick', (e) => {
    const row = rowOfNode(e.target);
    if (isFile(row) && !e.target.closest('[data-act]')) onOpen(row, { pinned: true });
  });

  el.addEventListener('contextmenu', (e) => {
    const row = rowOfNode(e.target);
    if (!row || row.type === 'more') return;
    e.preventDefault();
    if (!selection.has(row.key)) select(row);
    focusRow(row.key, { scroll: false });
    onMenu(row, targets(row), e.clientX, e.clientY);
  });

  // Shift-click must not select page text.
  el.addEventListener('mousedown', (e) => { if (e.shiftKey || e.detail > 1) e.preventDefault(); });

  el.addEventListener('focusin', (e) => {
    const key = e.target.closest('.ch-row')?.dataset.key;
    if (key && key !== focusKey) { focusKey = key; paint(); }
  });

  el.addEventListener('keydown', (e) => {
    const row = rowOfNode(e.target);
    if (!row) return;
    const at = rows.findIndex((r) => r.key === row.key);
    const move = (to, extend) => {
      const next = rows[Math.max(0, Math.min(rows.length - 1, to))];
      if (!next) return;
      if (extend) {
        anchorKey ||= row.key;
        select(next, { extend: true });
      } else {
        select(next);
      }
      focusRow(next.key);
      if (isFile(next) && !extend) onSelect(next);
    };
    const mod = e.ctrlKey || e.metaKey;
    if (e.altKey) return;
    if (e.key === 'ArrowDown') move(at + 1, e.shiftKey);
    else if (e.key === 'ArrowUp') move(at - 1, e.shiftKey);
    else if (e.key === 'Home') move(0, e.shiftKey);
    else if (e.key === 'End') move(rows.length - 1, e.shiftKey);
    else if (e.key === 'ArrowRight') {
      if (collapsible(row) && !row.expanded) toggle(row, true);
      else if (collapsible(row)) move(at + 1);
      else if (isFile(row)) onOpen(row, { keyboard: true });
    } else if (e.key === 'ArrowLeft') {
      if (collapsible(row) && row.expanded) toggle(row, false);
      else {
        for (let i = at - 1; i >= 0; i -= 1) if (rows[i].depth < row.depth) { move(i); break; }
      }
    } else if (e.key === 'Enter') {
      if (collapsible(row)) toggle(row);
      else if (row.type === 'more') onAction('showMore', [], row);
      else onOpen(row, { keyboard: true });
    } else if (e.key === ' ') {
      if (row.group === 'compare') onOpen(row, { keyboard: true });
      else onAction('toggle', targets(row), row);
    } else if (e.key === 'Delete' || (e.key === 'Backspace' && !mod)) {
      if (row.group === 'compare' || row.group === 'staged' || row.group === 'conflicts') return;
      onAction('discard', targets(row), row);
    } else if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) {
      const box = items.get(row.key).el.getBoundingClientRect();
      onMenu(row, targets(row), box.left + 24, box.bottom);
    } else if (mod && e.key.toLowerCase() === 'a') {
      selection = new Set(rows.filter((r) => isFile(r) && r.group === row.group).map((r) => r.key));
      paint();
    } else if (e.key === 'Escape' && selection.size > 1) {
      select(row);
    } else {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
  });

  return {
    el,
    render,
    focusRow,
    focus() {
      if (!focusRow(focusKey)) focusRow(rows[0]?.key);
    },
    setCurrent(key, { scroll = false } = {}) {
      currentKey = key;
      if (key && items.has(key)) {
        focusKey = key;
        selection = new Set([key]);
        anchorKey = key;
        if (scroll) items.get(key).el.scrollIntoView({ block: 'nearest' });
      }
      paint();
    },
    hasFocus: () => el.contains(document.activeElement),
    selected: () => rows.filter((r) => isFile(r) && selection.has(r.key)).map((r) => r.entry),
    rows: () => rows,
  };
}
