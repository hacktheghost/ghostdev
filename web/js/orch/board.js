// The task board of a project: five columns, cards moved by drag or keyboard, review with
// approve and send back, and the editor beside it. On narrow tabs one column shows at a time.
import { h, icon, iconButton, setAttr, setClass, setText } from '../core/dom.js';
import * as store from '../core/store.js';
import { t } from '../i18n/index.js';
import { askDialog } from '../ui/dialog.js';
import { openMenu } from '../ui/menu.js';
import { fail, toast } from '../ui/toast.js';
import * as wb from '../workbench/index.js';
import { changeTask, deleteTask, loadTasks, on, projectTasks, status as loadState, tasks } from './data.js';
import { atLeast } from '../core/role.js';
import { STATUSES, columnsOf, moveRefusal, neighbourStatus, unfinishedDeps } from './model.js';
import { createEditor } from './editor.js';
import { completeAnyway, isCheckRefusal } from './checkgate.js';
import { assign } from './crews/home.js';
import { openOffice } from './crews/office.js';
import { canGoToCrew, missionOf } from './crews/board-link.js';
import { button, dot, isShown, openView, option, stateBlock, wsName, wsState, wsStateText } from './ui.js';

// What another entry point asked the board of a project to show: { task } or { create }.
const intents = new Map();
const views = new Set();

export function openBoard(projectId, intent) {
  if (intent) intents.set(projectId, intent);
  openView({
    key: 'board:' + projectId,
    title: () => t('or_boardTitle', { name: store.project(projectId)?.name || '' }),
    icon: 'or-board',
    project: projectId,
    build: (root) => boardView(root, projectId),
  });
  for (const view of views) view.takeIntent();
}

const titles = (ids) => ids.map((id) => tasks.get(id)?.title || id).join(', ');

function explainTask(e, task) {
  if (!e) return toast(t('or_taskDeleted'), 'error');
  if (e.conflict) return toast(t('or_movedConflict', { title: task.title }), 'error');
  if (e.gate) return toast(t('or_gateRefusal'), 'error');
  if (e.dependencies) return toast(t('or_waitingFor', { names: titles(e.dependencies) }), 'error');
  if (e.notReview) return toast(t('or_notReview', { title: task.title }), 'error');
  if (e.status === 404) return toast(t('or_taskDeleted'), 'error');
  return fail(e);
}

export async function approveTask(task) {
  if (!task) return;
  const outcome = await changeTask('tasks/approve', task.id, {}, { patch: { status: 'done' }, version: task.version });
  if (outcome.ok) toast(t('or_approved', { title: task.title }));
  else explainTask(outcome.error, task);
}

export async function rejectTask(task) {
  if (!task) return;
  const who = task.assignee ? wsName(task.assignee) : null;
  const note = await askDialog({
    title: t('or_sendBackTitle', { title: task.title }),
    body: who ? t('or_sendBackBody', { name: who }) : t('or_sendBackUnassigned'),
    field: '',
    multiline: true,
    okLabel: t('or_sendBack'),
  });
  if (note === null) return;
  if (note.length > 2000) { toast(t('or_noteTooLong'), 'error'); return; }
  const outcome = await changeTask('tasks/approve', task.id, { reject: true, note }, { patch: { status: task.assignee ? 'doing' : 'todo' }, version: task.version });
  if (outcome.ok) toast(t('or_sentBack', { title: task.title }));
  else explainTask(outcome.error, task);
}

export async function moveTask(task, target) {
  if (!task || task.status === target) return false;
  // Finishing a reviewed, gated task is the approval: ask, so a slip of the pointer cannot.
  if (task.status === 'review' && target === 'done' && task.gate === 'human') {
    const ok = await askDialog({ title: t('or_approveTitle', { title: task.title }), okLabel: t('or_approve') });
    if (!ok) return false;
    await approveTask(tasks.get(task.id));
    return true;
  }
  const refusal = moveRefusal(tasks, task, target);
  if (refusal?.reason === 'dependencies') {
    toast(t('or_waitingFor', { names: titles(refusal.ids) }), 'error');
    return false;
  }
  if (refusal?.reason === 'gate') {
    toast(t('or_gateRefusal'), 'error', { action: t('or_toReview'), onAction: () => moveTask(tasks.get(task.id), 'review') });
    return false;
  }
  const outcome = await changeTask('tasks/update', task.id, { status: target }, { patch: { status: target } });
  if (!outcome.ok && isCheckRefusal(outcome.error)) {
    const forced = await completeAnyway(outcome.error, task, { status: target });
    if (forced && !forced.ok) explainTask(forced.error, task);
    return !!forced?.ok;
  }
  if (!outcome.ok) explainTask(outcome.error, task);
  return outcome.ok;
}

async function removeTask(task) {
  if (!task) return false;
  const waiting = [...tasks.values()].filter((x) => x.dependsOn.includes(task.id)).length;
  const ok = await askDialog({
    title: t('or_deleteTaskTitle', { title: task.title }),
    body: [t('or_deleteTaskBody'), waiting ? t(waiting === 1 ? 'or_deleteTaskDepsOne' : 'or_deleteTaskDeps', { n: waiting }) : ''].filter(Boolean).join(' '),
    okLabel: t('or_deleteTask'),
    danger: true,
  });
  if (!ok) return false;
  try {
    await deleteTask(task.id, task.version);
    return true;
  } catch (e) {
    if (e.conflict) { toast(t('or_movedConflict', { title: task.title }), 'error'); loadTasks(); }
    else fail(e);
    return false;
  }
}

function boardView(root, projectId) {
  root.classList.add('or-board');
  let editor = null;
  let column = 'todo'; // the one shown when narrow
  let focusId = null;
  let drag = null;
  let suppressClick = false;
  const cards = new Map();
  let grid = {}; // status -> ids, as shown

  const title = h('h2', { class: 'or-title', text: t('or_tasks') });
  const projects = h('select', { class: 'or-project', 'aria-label': t('project') });
  const filter = h('input', { type: 'search', class: 'or-filter', placeholder: t('or_filterTasks'), 'aria-label': t('or_filterTasks') });
  const create = button(t('or_newTask'), () => openEditor(null), { kind: 'primary', icon: 'plus', needs: 'editor' });
  const head = h('header', { class: 'or-head' },
    h('div', { class: 'or-head-row' }, title, projects),
    h('div', { class: 'or-head-tools' }, filter, create));
  const switcher = h('div', { class: 'or-switch segmented-buttons', role: 'group', 'aria-label': t('or_status') });
  const switches = Object.fromEntries(STATUSES.map((s) => {
    const count = h('span', { class: 'or-count' });
    const b = h('button', { type: 'button', class: 'seg', onclick: () => { column = s; render(); } }, h('span', { text: t('or_st_' + s) }), count);
    switcher.append(b);
    return [s, { b, count }];
  }));
  const banner = h('p', { class: 'or-banner is-warn', role: 'status', hidden: true });
  const columns = h('div', { class: 'or-columns' });
  const cols = Object.fromEntries(STATUSES.map((s) => {
    const count = h('span', { class: 'or-count' });
    const list = h('ul', { class: 'or-col-list', 'aria-labelledby': 'or-col-' + projectId + '-' + s });
    const none = h('p', { class: 'or-col-empty muted', text: t('or_emptyColumn_' + s) });
    const el = h('section', { class: 'or-col', dataset: { status: s } },
      h('header', { class: 'or-col-head' }, h('h3', { id: 'or-col-' + projectId + '-' + s, text: t('or_st_' + s) }), count,
        h('span', { class: 'spacer' }), s === 'todo' ? iconButton('plus', t('or_newTask'), () => openEditor(null)) : null),
      list, none);
    columns.append(el);
    return [s, { el, count, list, none }];
  }));
  const fill = h('div', { class: 'or-fill', hidden: true });
  const keys = h('p', { class: 'or-keys keys-hint muted', text: t('or_boardKeys') });
  const live = h('p', { class: 'offscreen', role: 'status' });
  const main = h('div', { class: 'or-board-main' }, switcher, banner, fill, columns, keys, live);
  const split = h('div', { class: 'or-split' }, main);
  root.append(head, split);

  projects.addEventListener('change', () => {
    const next = projects.value;
    projects.value = projectId;
    openBoard(next);
  });
  filter.addEventListener('input', () => render());

  // ---- editor ----
  async function openEditor(taskId) {
    if (editor && editor.id === taskId && taskId) { editor.focus(); return; }
    if (editor && !await editor.mayClose()) return;
    closeEditor(false);
    if (taskId && !tasks.has(taskId)) { toast(t('or_taskDeleted'), 'error'); return; }
    editor = createEditor(projectId, taskId, {
      approve: approveTask,
      reject: rejectTask,
      crew: (task) => assign({ task, projectId: task.project }),
      remove: async (task) => { if (await removeTask(task)) closeEditor(true); },
      closed: (id) => {
        closeEditor(!id);
        if (id) { focusId = id; column = tasks.get(id)?.status || column; render(); cards.get(id)?.main.focus({ preventScroll: true }); }
      },
    });
    editor.init();
    split.append(editor.el);
    root.classList.add('has-drawer');
    editor.focus();
    render();
  }
  function closeEditor(restoreFocus) {
    if (!editor) return;
    editor.el.remove();
    editor = null;
    root.classList.remove('has-drawer');
    render();
    if (restoreFocus) (cards.get(focusId)?.main || create).focus({ preventScroll: true });
  }

  // ---- cards ----
  function cardMenu(id, anchor) {
    const task = tasks.get(id);
    if (!task) return;
    const assignee = task.assignee && store.workspace(task.assignee);
    openMenu([
      { label: t('open'), icon: 'edit', action: () => openEditor(id) },
      assignee && { label: t('or_openAssignee', { name: assignee.name }), icon: 'terminal', action: () => wb.select(assignee.id) },
      canGoToCrew(task) && { needs: 'owner', label: t('or_crAssignToCrew'), icon: 'or-crew', action: () => assign({ task, projectId: task.project }) },
      missionOf(task) && { needs: 'owner', label: t('or_crOpenMission'), icon: 'or-crew', action: () => openOffice(missionOf(task).id) },
      { needs: 'editor', header: t('or_moveTo') },
      ...STATUSES.map((s) => ({ needs: 'editor', label: t('or_st_' + s), checked: task.status === s, action: () => move(id, s) })),
      '-',
      { needs: 'editor', label: t('or_deleteTask'), icon: 'trash', danger: true, action: async () => { if (await removeTask(tasks.get(id)) && editor?.id === id) closeEditor(false); } },
    ], anchor);
  }

  async function move(id, target) {
    const task = tasks.get(id);
    if (!task) return;
    const had = cards.get(id)?.el.contains(document.activeElement);
    focusId = id;
    const moving = moveTask(task, target);
    column = tasks.get(id)?.status || column;
    render();
    if (had) cards.get(id)?.main.focus();
    if (await moving) {
      setText(live, t('or_movedTo', { title: task.title, column: t('or_st_' + target) }));
    } else {
      column = tasks.get(id)?.status || column;
      render();
    }
  }

  function createCard(id) {
    const titleEl = h('span', { class: 'or-task-title' });
    const whoDot = h('span', { class: 'dot' });
    const whoName = h('span', { class: 'or-task-who-name' });
    const who = h('span', { class: 'or-task-who' }, whoDot, whoName);
    const gate = h('span', { class: 'chip or-gate', text: t('or_gateChip') });
    const deps = h('span', { class: 'or-task-deps' });
    const meta = h('span', { class: 'or-task-meta' }, who, gate);
    const note = h('span', { class: 'or-task-note' });
    const main = h('button', { type: 'button', class: 'or-task-main', tabindex: '-1' }, titleEl, meta, deps, note);
    const menu = iconButton('dots', t('options'), () => cardMenu(id, menu), 'or-task-menu');
    menu.tabIndex = -1;
    const approve = button(t('or_approve'), () => approveTask(tasks.get(id)), { kind: 'or-mini primary', icon: 'check' });
    const reject = button(t('or_sendBack'), () => rejectTask(tasks.get(id)), { kind: 'or-mini' });
    const review = h('div', { class: 'or-task-review' }, approve, reject);
    const el = h('li', { class: 'or-task', dataset: { task: id } }, main, menu, review);
    main.addEventListener('click', () => {
      if (suppressClick) { suppressClick = false; return; }
      openEditor(id);
    });
    main.addEventListener('focus', () => { focusId = id; roving(); });
    el.addEventListener('contextmenu', (e) => { e.preventDefault(); cardMenu(id, menu); });
    el.addEventListener('pointerdown', (e) => startDrag(e, id, el));
    return { el, main, titleEl, who, whoDot, whoName, gate, deps, meta, note, menu, review };
  }

  function updateCard(node, task) {
    setText(node.titleEl, task.title);
    const assignee = task.assignee ? store.workspace(task.assignee) : null;
    node.who.hidden = !task.assignee;
    if (task.assignee) {
      setClass(node.whoDot, 'dot st-' + wsState(assignee));
      setText(node.whoName, assignee?.name || t('or_wsGone'));
      setAttr(node.who, 'title', assignee ? assignee.name + ' · ' + wsStateText(assignee) : null);
    }
    node.gate.hidden = task.gate !== 'human' || task.status === 'done';
    node.meta.hidden = node.who.hidden && node.gate.hidden;
    const waiting = new Set(unfinishedDeps(tasks, task));
    const sig = JSON.stringify(task.dependsOn.map((id) => [id, tasks.get(id)?.title, waiting.has(id)]));
    if (node.depSig !== sig) {
      node.depSig = sig;
      node.deps.replaceChildren(...task.dependsOn.filter((id) => tasks.has(id)).map((id) => {
        const blocked = waiting.has(id);
        return h('span', { class: 'chip or-dep' + (blocked ? ' warn' : ' is-done'), title: t(blocked ? 'or_blockedByTitle' : 'or_depDoneTitle', { title: tasks.get(id).title }) },
          blocked ? icon('or-clock') : icon('check'), h('span', { text: tasks.get(id).title }));
      }));
    }
    node.deps.hidden = !task.dependsOn.length;
    const note = (task.status === 'blocked' || task.status === 'review') ? task.result : '';
    node.note.hidden = !note;
    setText(node.note, note);
    node.review.hidden = task.status !== 'review';
    setClass(node.el, 'or-task st-' + task.status + (assignee && ['perms', 'error'].includes(wsState(assignee)) ? ' needs' : '') + (editor?.id === task.id ? ' is-open' : ''));
    setAttr(node.menu, 'aria-label', t('optionsFor', { name: task.title }));
    setAttr(node.main, 'aria-label', [task.title, t('or_st_' + task.status),
      task.assignee ? t('or_assignedTo', { name: wsName(task.assignee) }) + (assignee ? ', ' + wsStateText(assignee) : '') : t('or_unassigned'),
      waiting.size ? t('or_waitingFor', { names: titles([...waiting]) }) : null, task.gate === 'human' && task.status !== 'done' ? t('or_gateChip') : null].filter(Boolean).join('. '));
  }

  // One tab stop for the whole board.
  function roving() {
    const all = STATUSES.flatMap((s) => grid[s] || []);
    const current = all.includes(focusId) ? focusId : grid[column]?.[0] || all[0];
    for (const [id, node] of cards) {
      const stop = id === current ? '0' : '-1';
      if (node.main.getAttribute('tabindex') !== stop) {
        node.main.tabIndex = id === current ? 0 : -1;
        node.menu.tabIndex = id === current ? 0 : -1;
      }
    }
  }

  function onKey(e) {
    const main = e.target.closest?.('.or-task-main');
    if (!main || e.ctrlKey || e.metaKey || e.altKey) return;
    const id = main.parentElement.dataset.task;
    const task = tasks.get(id);
    if (!task) return;
    const at = grid[task.status].indexOf(id);
    const focus = (next) => { if (next) { column = tasks.get(next).status; render(); cards.get(next).main.focus(); } };
    if (e.shiftKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      if (!atLeast('editor')) return;
      const next = neighbourStatus(task.status, e.key === 'ArrowLeft' ? -1 : 1);
      if (next) move(id, next);
    } else if (e.key === 'F10' && e.shiftKey) cardMenu(id, cards.get(id).menu);
    else if (e.shiftKey) return;
    else if (e.key === 'ArrowDown') focus(grid[task.status][at + 1]);
    else if (e.key === 'ArrowUp') focus(grid[task.status][at - 1]);
    else if (e.key === 'Home') focus(grid[task.status][0]);
    else if (e.key === 'End') focus(grid[task.status][grid[task.status].length - 1]);
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      const step = e.key === 'ArrowLeft' ? -1 : 1;
      let s = neighbourStatus(task.status, step);
      while (s && !grid[s].length) s = neighbourStatus(s, step);
      if (s) focus(grid[s][Math.min(at, grid[s].length - 1)]);
    } else if (e.key === 'Delete' && atLeast('editor')) removeTask(task);
    else if (e.key === 'm' || e.key === 'ContextMenu') cardMenu(id, cards.get(id).menu);
    else return;
    e.preventDefault();
  }
  columns.addEventListener('keydown', onKey);

  // ---- drag (mouse and pen; a finger scrolls, and moves cards from their menu) ----
  function startDrag(e, id, el) {
    if (!atLeast('editor') || e.button !== 0 || e.pointerType === 'touch' || e.target.closest('.or-task-menu, .or-task-review')) return;
    const origin = { x: e.clientX, y: e.clientY };
    const box = el.getBoundingClientRect();
    let ghost = null;
    let over = null;
    const columnAt = (x, y) => document.elementFromPoint(x, y)?.closest?.('.or-col, .or-switch .seg');
    const statusOf = (node) => (node ? node.dataset.status || STATUSES.find((s) => switches[s].b === node) : null);
    const moveGhost = (ev) => {
      if (!ghost) {
        if (Math.hypot(ev.clientX - origin.x, ev.clientY - origin.y) < 5) return;
        ghost = el.cloneNode(true);
        ghost.classList.add('or-ghost');
        ghost.style.width = box.width + 'px';
        document.body.append(ghost);
        el.classList.add('is-dragged');
        document.body.classList.add('dragging', 'dragging-tab');
        drag = id;
      }
      ghost.style.left = ev.clientX - (origin.x - box.left) + 'px';
      ghost.style.top = ev.clientY - (origin.y - box.top) + 'px';
      const next = columnAt(ev.clientX, ev.clientY);
      const target = next && columns.parentElement.contains(next) ? next : null;
      if (target !== over) {
        over?.classList.remove('is-over');
        over = target;
        over?.classList.add('is-over');
      }
    };
    const end = (ev, cancelled) => {
      window.removeEventListener('pointermove', moveGhost);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', cancel);
      window.removeEventListener('keydown', escape, true);
      if (!ghost) return;
      ghost.remove();
      el.classList.remove('is-dragged');
      over?.classList.remove('is-over');
      document.body.classList.remove('dragging', 'dragging-tab');
      drag = null;
      suppressClick = true;
      setTimeout(() => { suppressClick = false; }, 0);
      const target = cancelled ? null : statusOf(over);
      if (target) move(id, target);
      else render();
    };
    const up = (ev) => end(ev, false);
    const cancel = (ev) => end(ev, true);
    const escape = (ev) => { if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); end(ev, true); } };
    window.addEventListener('pointermove', moveGhost);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
    window.addEventListener('keydown', escape, true);
  }

  // ---- painting ----
  function render() {
    const list = store.projects();
    const sig = JSON.stringify(list.map((p) => [p.id, p.name]));
    if (projects.dataset.sig !== sig) {
      projects.dataset.sig = sig;
      projects.replaceChildren(...list.map((p) => option(p.id, p.name, p.id === projectId)));
    }
    const project = store.project(projectId);
    const all = projectTasks(projectId);
    const state = loadState.tasks;
    let blocked = null;
    if (!project && store.data.loaded.projects) blocked = [t('or_projectGone'), 'empty', []];
    else if (!state.loaded && state.error) blocked = [state.error.message, 'error', [button(t('git_retry'), () => loadTasks())]];
    else if (!state.loaded) blocked = [t('git_loading'), 'loading', []];
    else if (!all.length) blocked = [t('or_boardEmpty'), 'empty', [button(t('or_newTask'), () => openEditor(null), { kind: 'primary', icon: 'plus', needs: 'editor' })]];
    fill.hidden = !blocked;
    if (blocked) {
      const key = blocked[0] + blocked[1];
      if (fill.dataset.sig !== key) {
        fill.dataset.sig = key;
        fill.replaceChildren(stateBlock(blocked[0], { kind: blocked[1], actions: blocked[2] }));
      }
    }
    columns.hidden = switcher.hidden = keys.hidden = !!blocked;
    create.disabled = !project || !state.loaded;
    filter.hidden = !all.length;
    banner.hidden = !(state.loaded && (state.error || !store.data.online));
    setText(banner, t('or_stale'));
    if (drag) return; // nothing moves under the pointer while a card is held

    const query = filter.value.trim().toLowerCase();
    const byColumn = columnsOf(all, (task) => !query || task.title.toLowerCase().includes(query)
      || (task.assignee && wsName(task.assignee).toLowerCase().includes(query)));
    const focused = columns.contains(document.activeElement) ? document.activeElement : null;
    const alive = new Set(all.map((x) => x.id));
    for (const [id, node] of cards) if (!alive.has(id) || !byColumn[tasks.get(id).status].some((x) => x.id === id)) { node.el.remove(); cards.delete(id); }
    grid = {};
    for (const s of STATUSES) {
      const col = cols[s];
      grid[s] = byColumn[s].map((x) => x.id);
      let cursor = col.list.firstChild;
      for (const task of byColumn[s]) {
        let node = cards.get(task.id);
        if (!node) cards.set(task.id, node = createCard(task.id));
        updateCard(node, task);
        if (node.el === cursor) cursor = cursor.nextSibling;
        else col.list.insertBefore(node.el, cursor);
      }
      setText(col.count, byColumn[s].length || '');
      setText(switches[s].count, byColumn[s].length || '');
      col.none.hidden = byColumn[s].length > 0;
      setText(col.none, query ? t('noMatches') : t('or_emptyColumn_' + s));
      col.el.classList.toggle('is-current', s === column);
      col.el.classList.toggle('needs', s === 'review' && byColumn[s].length > 0);
      setAttr(switches[s].b, 'aria-pressed', String(s === column));
      switches[s].b.classList.toggle('needs', s === 'review' && byColumn[s].length > 0);
    }
    if (focused?.isConnected && document.activeElement !== focused) focused.focus({ preventScroll: true });
    roving();
  }

  function takeIntent() {
    const intent = intents.get(projectId);
    if (!intent || !isShown(root)) return;
    if (!loadState.tasks.loaded) return;
    intents.delete(projectId);
    if (intent.create) openEditor(null);
    else if (intent.task && tasks.has(intent.task)) {
      column = tasks.get(intent.task).status;
      render();
      openEditor(intent.task);
    } else if (intent.task) toast(t('or_taskDeleted'), 'error');
  }

  const offs = [
    on('tasks', () => { render(); editor?.refresh(); takeIntent(); }),
    store.on('workspaces', () => { render(); editor?.refresh(); }),
    store.on('sessions', render),
    store.on('projects', render),
    store.on('online', render),
  ];
  const view = { takeIntent };
  views.add(view);
  render();
  takeIntent();
  if (!loadState.tasks.loaded) loadTasks();

  return {
    destroy() {
      views.delete(view);
      offs.forEach((off) => off());
    },
  };
}
