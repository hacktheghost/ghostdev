// Create or edit a task, in place beside the board. Updates that arrive while the user types
// are merged field by field: their text is never replaced, and the newer value is offered.
import { completeAnyway, isCheckRefusal } from './checkgate.js';
import { canGoToCrew } from './crews/board-link.js';
import { h, iconButton, setAttr, setText } from '../core/dom.js';
import * as store from '../core/store.js';
import { t } from '../i18n/index.js';
import { askDialog } from '../ui/dialog.js';
import { fail, toast } from '../ui/toast.js';
import { changeTask, createTask, tasks, projectTasks } from './data.js';
import { LIMITS, changedFields, mergeEdit, wouldCycle } from './model.js';
import { button, field, isSubmitKey, option, when, wsName } from './ui.js';

const FIELDS = ['title', 'body', 'status', 'assignee', 'gate', 'dependsOn'];
const snapshot = (task) => ({
  title: task?.title || '',
  body: task?.body || '',
  status: task?.status || 'todo',
  assignee: task?.assignee || '',
  gate: task?.gate || 'none',
  dependsOn: [...(task?.dependsOn || [])].sort(),
});

// api: { approve(task), reject(task), remove(task), closed() }
export function createEditor(projectId, taskId, api) {
  let task = taskId ? tasks.get(taskId) : null;
  let base = snapshot(task);
  let version = task?.version ?? null;
  let saving = false;
  const clashes = new Set();

  const heading = h('h3', { text: taskId ? t('or_task') : t('or_newTask') });
  const close = iconButton('x', t('close'), () => requestClose());
  const notice = h('p', { class: 'or-banner is-warn', role: 'status', hidden: true });
  const title = h('input', { type: 'text', id: 'or-task-title', maxlength: String(LIMITS.title), autocomplete: 'off' });
  const body = h('textarea', { id: 'or-task-body', rows: '7', maxlength: String(LIMITS.body), spellcheck: 'true' });
  const status = h('select', { id: 'or-task-status' }, ['todo', 'doing', 'blocked', 'review', 'done'].map((s) => option(s, t('or_st_' + s))));
  const assignee = h('select', { id: 'or-task-assignee' });
  const gate = h('input', { type: 'checkbox', id: 'or-task-gate' });
  const depFilter = h('input', { type: 'search', class: 'or-dep-filter', placeholder: t('or_filterTasks'), 'aria-label': t('or_filterTasks') });
  const depList = h('ul', { class: 'or-dep-list' });
  const depNote = h('p', { class: 'field-hint' });
  const result = h('pre', { class: 'or-result' });
  const resultLabel = h('span', { class: 'field-label' });
  const resultBox = h('div', { class: 'field-block', hidden: true }, resultLabel, result);
  const facts = h('p', { class: 'field-hint' });
  const error = h('p', { class: 'form-error', role: 'alert', hidden: true });
  const submit = h('button', { type: 'submit', class: 'btn primary', 'data-needs': 'editor', text: taskId ? t('save') : t('or_createTask') });
  const remove = button(t('del'), () => api.remove(tasks.get(taskId)), { kind: 'danger', needs: 'editor' });
  const approve = button(t('or_approve'), () => act(api.approve), { icon: 'check', kind: 'primary', needs: 'editor' });
  const reject = button(t('or_sendBack'), () => act(api.reject), { icon: 'restore', needs: 'editor' });
  const review = h('div', { class: 'or-review-actions', hidden: true }, approve, reject);
  const toCrew = button(t('or_crAssignToCrew'), () => api.crew(tasks.get(taskId)), { icon: 'or-crew', needs: 'owner' });
  const chosen = new Set(base.dependsOn);

  // One row per field: the control and, after a clash, what the newer version says.
  const rows = {};
  const wrap = (name, node) => {
    const theirs = h('div', { class: 'or-theirs', hidden: true });
    rows[name] = theirs;
    return h('div', { class: 'or-field', dataset: { field: name } }, node, theirs);
  };

  const form = h('form', { class: 'form', novalidate: true },
    h('div', { class: 'form-body' },
      notice,
      review,
      wrap('title', field(t('or_title'), title)),
      wrap('body', field(t('or_details'), body)),
      h('div', { class: 'field-row' },
        wrap('status', field(t('or_status'), status)),
        wrap('assignee', field(t('or_assignee'), assignee))),
      wrap('gate', h('label', { class: 'or-check' }, gate, h('span', { text: t('or_gate') }))),
      wrap('dependsOn', h('fieldset', { class: 'or-fieldset or-deps' }, h('legend', { class: 'field-label', text: t('or_dependsOn') }), depFilter, depList, depNote)),
      resultBox, facts, error,
      h('div', { class: 'or-review-actions' }, toCrew)),
    h('div', { class: 'form-actions' }, taskId ? remove : null, h('span', { class: 'spacer' }), button(t('cancel'), () => requestClose()), submit));
  status.closest('.or-field').hidden = !taskId;
  const el = h('aside', { class: 'or-drawer', 'aria-label': taskId ? t('or_editTask') : t('or_newTask') },
    h('header', { class: 'or-drawer-head' }, heading, close), form);

  const read = () => ({
    title: title.value.trim(), body: body.value.trim(), status: status.value,
    assignee: assignee.value, gate: gate.checked ? 'human' : 'none', dependsOn: [...chosen].sort(),
  });

  function fillAssignees(value) {
    const list = store.workspaces().filter((w) => w.projectId === projectId && w.status !== 'archived' && !store.isTemp(w.id));
    const options = [['', t('or_unassigned')], ...list.map((w) => [w.id, w.name])];
    if (value && !list.some((w) => w.id === value)) options.push([value, wsName(value)]);
    const sig = JSON.stringify(options);
    if (assignee.dataset.sig !== sig) {
      assignee.dataset.sig = sig;
      assignee.replaceChildren(...options.map(([id, label]) => option(id, label)));
    }
    assignee.value = value || '';
  }

  function write(values, only) {
    const set = (name, control, value) => {
      if (only && !only.includes(name)) return;
      if (control.value !== value) control.value = value;
    };
    set('title', title, values.title);
    set('body', body, values.body);
    set('status', status, values.status);
    if (!only || only.includes('assignee')) fillAssignees(values.assignee);
    if (!only || only.includes('gate')) gate.checked = values.gate === 'human';
    if (!only || only.includes('dependsOn')) {
      chosen.clear();
      for (const id of values.dependsOn) chosen.add(id);
      renderDeps();
    }
  }

  function renderDeps() {
    const others = projectTasks(projectId).filter((x) => x.id !== taskId).sort((a, b) => a.createdAt - b.createdAt);
    const query = depFilter.value.trim().toLowerCase();
    depFilter.hidden = others.length <= 8;
    const focused = depList.contains(document.activeElement) ? document.activeElement.value : null;
    const shown = others.filter((x) => chosen.has(x.id) || !query || x.title.toLowerCase().includes(query));
    // Chosen first, so what the task waits for is visible without scrolling.
    shown.sort((a, b) => Number(base.dependsOn.includes(b.id)) - Number(base.dependsOn.includes(a.id)));
    depList.replaceChildren(...shown.map((x) => {
      const loop = wouldCycle(tasks, taskId, x.id);
      const box = h('input', { type: 'checkbox', value: x.id });
      box.checked = chosen.has(x.id);
      box.disabled = loop || (!box.checked && chosen.size >= LIMITS.deps);
      box.addEventListener('change', () => {
        if (box.checked) chosen.add(x.id);
        else chosen.delete(x.id);
        renderDeps();
      });
      return h('li', {}, h('label', { class: 'or-check' + (loop ? ' is-off' : '') }, box,
        h('span', { class: 'or-dep-title', text: x.title }),
        h('span', { class: 'chip' + (x.status === 'done' ? '' : ' warn'), text: loop ? t('or_wouldCycle') : t('or_st_' + x.status) })));
    }));
    if (focused) depList.querySelector(`input[value="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
    depList.hidden = !shown.length;
    setText(depNote, others.length ? '' : t('or_noOtherTasks'));
    depNote.hidden = !!others.length;
  }

  function describe(name, value) {
    if (name === 'status') return t('or_st_' + value);
    if (name === 'assignee') return value ? wsName(value) : t('or_unassigned');
    if (name === 'gate') return value === 'human' ? t('or_gateOn') : t('or_gateOff');
    if (name === 'dependsOn') return value.map((id) => tasks.get(id)?.title || id).join(', ') || t('or_none');
    return value || t('or_empty');
  }

  function showClashes(theirs) {
    for (const name of FIELDS) {
      const node = rows[name];
      node.hidden = !clashes.has(name);
      if (node.hidden) continue;
      node.replaceChildren(
        h('span', { class: 'or-theirs-label', text: t('or_newerValue') }),
        h('span', { class: 'or-theirs-value', text: describe(name, theirs[name]) }),
        button(t('or_useNewer'), () => {
          write(theirs, [name]);
          clashes.delete(name);
          showClashes(theirs);
          if (!clashes.size) notice.hidden = true;
        }, { kind: 'or-mini' }));
    }
  }

  function side() {
    const current = task;
    review.hidden = !current || current.status !== 'review';
    resultBox.hidden = !current?.result;
    toCrew.hidden = !canGoToCrew(current);
    if (current?.result) {
      setText(resultLabel, current.status === 'blocked' ? t('or_blockedWhy') : t('or_result'));
      setText(result, current.result);
    }
    setText(facts, current ? t('or_createdBy', { name: wsName(current.createdBy), time: when(current.createdAt) })
      + (current.approvedAt ? ' · ' + t('or_approvedAt', { time: when(current.approvedAt) }) : '') : '');
  }

  // A newer version of this task arrived, by event or in a refusal.
  function refreshTask() {
    renderDeps();
    if (!taskId) { fillAssignees(assignee.value); return; }
    const next = tasks.get(taskId);
    if (!next) {
      notice.hidden = false;
      setText(notice, t('or_taskDeleted'));
      submit.disabled = true;
      return;
    }
    if (next.version <= version) { task = next; side(); fillAssignees(assignee.value); return; }
    const theirs = snapshot(next);
    const mine = read();
    const merged = mergeEdit(base, mine, theirs, FIELDS);
    const dirty = changedFields(base, mine, FIELDS).length > 0;
    write(merged.values, FIELDS.filter((f) => JSON.stringify(merged.values[f]) !== JSON.stringify(mine[f])));
    for (const name of merged.clashes) clashes.add(name);
    task = next;
    base = theirs;
    version = next.version;
    side();
    showClashes(theirs);
    if (dirty) {
      notice.hidden = false;
      setText(notice, clashes.size ? t('or_mergedClash') : t('or_mergedKept'));
    }
  }

  const isDirty = () => (taskId ? changedFields(base, read(), FIELDS).length > 0 : !!(title.value.trim() || body.value.trim() || chosen.size));

  async function mayClose() {
    if (!isDirty()) return true;
    return !!(await askDialog({ title: t('or_discardTitle'), body: t('or_discardBody'), okLabel: t('or_discard'), danger: true }));
  }
  async function requestClose() {
    if (await mayClose()) api.closed();
  }

  async function act(fn) {
    approve.disabled = reject.disabled = true;
    await fn(tasks.get(taskId));
    approve.disabled = reject.disabled = false;
  }

  function showError(message, control) {
    setText(error, message);
    error.hidden = false;
    for (const x of form.querySelectorAll('[aria-invalid]')) x.removeAttribute('aria-invalid');
    if (control) { setAttr(control, 'aria-invalid', 'true'); control.focus(); }
    else error.scrollIntoView({ block: 'nearest' });
  }

  function explain(e) {
    if (e.cycle) return showError(t('or_cycle'), depList.querySelector('input'));
    if (e.gate) return showError(t('or_gateRefusal'), status);
    if (e.dependencies) return showError(t('or_waitingFor', { names: e.dependencies.map((id) => tasks.get(id)?.title || id).join(', ') }), status);
    if (e.conflict) return showError(t('or_conflict'), null);
    if (e.limit) return showError(t('or_boardFull'), null);
    if (e.archived) return showError(t('or_assigneeArchived'), assignee);
    return showError(e.message, { title, body, gate, dependsOn: depList.querySelector('input'), assignee, status }[e.field] || null);
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (saving) return;
    const values = read();
    error.hidden = true;
    if (!values.title) return showError(t('or_needTitle'), title);
    saving = true;
    submit.disabled = true;
    setText(submit, t('saving'));
    try {
      if (!taskId) {
        const created = await createTask({ project: projectId, title: values.title, body: values.body, gate: values.gate, dependsOn: values.dependsOn, assignee: values.assignee || undefined });
        toast(t('or_taskCreated'));
        api.closed(created.id);
      } else {
        const fields = changedFields(base, values, FIELDS);
        if (!fields.length) { api.closed(taskId); return undefined; }
        const patch = Object.fromEntries(fields.map((f) => [f, f === 'assignee' ? values.assignee || null : values[f]]));
        const sent = { version };
        const outcome = await changeTask('tasks/update', taskId, patch, { version: sent.version });
        if (outcome.ok) api.closed(taskId);
        else if (isCheckRefusal(outcome.error)) {
          const forced = await completeAnyway(outcome.error, tasks.get(taskId), patch);
          if (forced?.ok) api.closed(taskId);
          else if (forced?.error) explain(forced.error);
        } else if (outcome.error) {
          refreshTask();
          explain(outcome.error);
        }
      }
    } catch (err) {
      if (err.status) explain(err);
      else fail(err);
    } finally {
      saving = false;
      submit.disabled = !!taskId && !tasks.has(taskId);
      setText(submit, taskId ? t('save') : t('or_createTask'));
    }
    return undefined;
  });
  form.addEventListener('keydown', (e) => { if (isSubmitKey(e)) { e.preventDefault(); form.requestSubmit(); } });
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !e.defaultPrevented) { e.preventDefault(); e.stopPropagation(); requestClose(); }
  });
  depFilter.addEventListener('input', renderDeps);
  depFilter.addEventListener('keydown', (e) => { if (e.key === 'Enter') e.preventDefault(); });

  write(base);
  side();

  return {
    el, id: taskId, mayClose, refresh: refreshTask,
    focus: () => (taskId ? heading : title).focus({ preventScroll: true }),
    init() {
      heading.tabIndex = -1;
    },
  };
}
