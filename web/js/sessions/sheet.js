// Every tmux session on the machine, loose ones and workspace terminals alike.
import { h, iconButton, setAttr, setClass, setText } from '../core/dom.js';
import * as store from '../core/store.js';
import { refresh } from '../core/live.js';
import { ago, shortPath } from '../core/format.js';
import { t } from '../i18n/index.js';
import { closeThen, createDialog, openDialog } from '../ui/dialog.js';
import { machineName } from '../machines/index.js';
import { SCOPES, scopeOf, whereOf } from '../workspaces/scope.js';
import { coarsePointer } from '../terminal/keybar.js';
import { backgroundText, contextPct, sessionLabel, stateText } from './labels.js';
import { createArt } from '../fx/art.js';

const PRIORITY = { perms: 0, error: 1, done: 2, busy: 3, input: 4, shell: 5 };
const byUrgency = (a, b) => ((PRIORITY[store.sessionStatus(a)] ?? 6) - (PRIORITY[store.sessionStatus(b)] ?? 6)) || a.name.localeCompare(b.name);

// Whose a session is: the user's workspaces, plain ones, a mission's or a company's.
const scopeOfSession = (s) => (s.workspaceId ? scopeOf(store.workspace(s.workspaceId)) : 'sessions');
const byScope = (a, b) => SCOPES.indexOf(scopeOfSession(a)) - SCOPES.indexOf(scopeOfSession(b)) || byUrgency(a, b);

export function openSessionsSheet(api) {
  const existing = document.getElementById('sessions');
  if (existing) return;
  const rows = new Map();
  const heads = new Map(SCOPES.map((id) => [id, h('li', { class: 'sheet-scope', hidden: true }, h('h3', { text: t('scp_' + id) }))]));
  let order = [];
  let cursor = 0;

  const filter = h('input', { type: 'search', id: 'sessions-filter', placeholder: t('filterSessions'), 'aria-label': t('filterSessions') });
  const emptyArt = h('div', { id: 'sessions-empty-art', hidden: true });
  const empty = h('p', { id: 'sessions-empty', class: 'muted pad', hidden: true });
  const list = h('ul', { id: 'sessions-list' });
  const dialog = createDialog('sheet',
    h('div', { class: 'dialog-head' },
      h('h2', { id: 'sessions-title', text: t('allSessions') }),
      iconButton('x', t('close'), () => dialog.close())),
    filter, emptyArt, empty, list);
  dialog.id = 'sessions';
  dialog.tabIndex = -1;
  dialog.setAttribute('aria-labelledby', 'sessions-title');

  const choose = (name) => closeThen(dialog, () => api.open(name));

  function createRow(name) {
    const refs = {
      dot: h('span', { class: 'dot' }),
      name: h('span', { class: 'row-name' }),
      tags: h('span', { class: 'row-tags' }),
      state: h('span', { class: 'row-state' }),
      meta: h('span', { class: 'row-meta' }),
    };
    refs.main = h('button', { type: 'button', class: 'row-main', onclick: () => choose(name) },
      refs.dot,
      h('span', { class: 'row-text' }, h('span', { class: 'row-title' }, refs.name, refs.tags), refs.state, refs.meta));
    refs.peek = iconButton('eye', t('peek'), () => api.peek(name));
    refs.rename = iconButton('edit', t('rename'), () => api.rename(name));
    refs.kill = iconButton('trash', t('killSession'), () => api.kill(name), 'danger');
    return { el: h('li', { class: 'sheet-row' }, refs.main, h('span', { class: 'row-actions' }, refs.peek, refs.rename, refs.kill)), refs };
  }

  function updateRow({ el, refs }, info) {
    const label = sessionLabel(info.name, info);
    setClass(el, 'sheet-row st-' + store.sessionStatus(info));
    setClass(refs.dot, 'dot st-' + store.sessionStatus(info));
    setText(refs.name, label);
    refs.name.classList.toggle('is-session', !info.workspaceId);
    // The background count sits beside the name, where a narrow row will not cut it off.
    setText(refs.tags, [machineName(info.name), api.isOpen(info.name) && t('openTag'), info.attached && t('attached'), backgroundText(info)].filter(Boolean).join(' · '));
    setText(refs.state, stateText(info, { background: false }) + (info.detail ? ' · ' + info.detail : ''));
    const pct = contextPct(info);
    const ws = info.workspaceId && store.workspace(info.workspaceId);
    setText(refs.meta, [ws && whereOf(ws), info.cmd, info.cwd && shortPath(info.cwd), info.activity && t('activeAgo', { time: ago(info.activity * 1000) }), pct !== null && t('contextShort', { pct })].filter(Boolean).join(' · '));
    setAttr(refs.main, 'title', info.cwd || info.name);
    refs.rename.hidden = !!info.workspaceId;
    for (const [button, key] of [[refs.peek, 'peek'], [refs.rename, 'rename'], [refs.kill, 'killSession']]) {
      setAttr(button, 'title', t(key));
      setAttr(button, 'aria-label', t(key) + ': ' + label);
    }
  }

  // A session is moved to its scope when a workspace is kept or given back.
  const inOrder = () => SCOPES.flatMap((id) => order.filter((name) => scopeOfSession(store.session(name) || {}) === id));
  const visibleRows = () => order.map((name) => rows.get(name)).filter((row) => row && !row.el.hidden);

  function markCursor() {
    const visible = visibleRows();
    cursor = Math.max(0, Math.min(cursor, visible.length - 1));
    for (const { el } of rows.values()) el.classList.toggle('cursor', visible[cursor]?.el === el);
  }

  // Order is fixed while the sheet is open so rows do not move under the pointer.
  function render() {
    const sessions = new Map(store.allSessions().map((s) => [s.name, s]));
    for (const [name, row] of rows) if (!sessions.has(name)) { row.el.remove(); rows.delete(name); }
    order = order.filter((name) => sessions.has(name));
    order.push(...[...sessions.values()].filter((s) => !order.includes(s.name)).sort(byScope).map((s) => s.name));

    order = inOrder();

    const query = filter.value.trim().toLowerCase();
    let shown = 0;
    const drawn = new Map();
    order.forEach((name) => {
      const info = sessions.get(name);
      if (!rows.has(name)) rows.set(name, createRow(name));
      const row = rows.get(name);
      updateRow(row, info);
      const ws = info.workspaceId && store.workspace(info.workspaceId);
      const haystack = [name, ws && whereOf(ws), machineName(name), sessionLabel(name, info), info.cwd, info.cmd, stateText(info, { since: false })].join(' ').toLowerCase();
      row.el.hidden = !!query && !haystack.includes(query);
      if (!row.el.hidden) shown += 1;
      const scope = scopeOfSession(info);
      if (!drawn.has(scope)) drawn.set(scope, []);
      drawn.get(scope).push(row.el);
    });
    const scopes = [...drawn].filter(([, els]) => els.some((el) => !el.hidden));
    for (const [id, el] of heads) el.hidden = scopes.length < 2 || !scopes.some(([x]) => x === id);
    [...drawn].flatMap(([id, els]) => [heads.get(id), ...els]).forEach((el, i) => { if (list.children[i] !== el) list.insertBefore(el, list.children[i] || null); });
    empty.hidden = shown > 0;
    emptyArt.hidden = shown > 0;
    if (!shown) {
      const artId = sessions.size ? 'search-empty' : 'no-sessions';
      if (emptyArt.dataset.art !== artId) {
        const art = createArt(artId, 'fx-art is-compact is-alive');
        emptyArt.dataset.art = artId;
        emptyArt.replaceChildren(...(art ? [art] : []));
      }
    }
    setText(empty, t(sessions.size ? 'noMatches' : 'noSessions'));
    markCursor();
  }

  filter.addEventListener('input', () => { cursor = 0; render(); });
  filter.addEventListener('keydown', (e) => {
    const visible = visibleRows();
    if (e.key === 'ArrowDown') cursor += 1;
    else if (e.key === 'ArrowUp') cursor -= 1;
    else if (e.key === 'Enter' && visible[cursor]) visible[cursor].refs.main.click();
    else if (e.key === 'Escape') dialog.close();
    else return;
    e.preventDefault();
    markCursor();
    visibleRows()[cursor]?.el.scrollIntoView({ block: 'nearest' });
  });

  const offs = [store.on('sessions', render), store.on('workspaces', render)];
  dialog.addEventListener('close', () => offs.forEach((off) => off()));

  openDialog(dialog);
  render();
  if (coarsePointer.matches) dialog.focus();
  else filter.focus();
  refresh('sessions');
}

export const closeSessionsSheet = () => document.getElementById('sessions')?.close();
