// A project's checks: define them, run them in one of its workspaces, follow their output,
// cancel, look back. Results come with whether they are still about the code as it is now.
import { h, iconButton, reconcile, setAttr, setClass, setText } from '../core/dom.js';
import * as store from '../core/store.js';
import { post } from '../core/api.js';
import { t } from '../i18n/index.js';
import { askDialog, createDialog, dialogHead, openDialog } from '../ui/dialog.js';
import { openMenu } from '../ui/menu.js';
import { keyLabel } from '../core/platform.js';
import { checkState, failedStatus } from './model.js';
import { checksSupported, configOf, loadConfig, loadStatus, onChecks, statusOf } from './checkstate.js';
import { button, errorText, failToast, getJson, readyWorkspaces, stateBlock, timeEl, took, unsupported, whenFull, whileShown, wsName } from './ui.js';

const WHEN = ['manual', 'onStop', 'beforeDone'];

export const triggerText = (trigger) => t('in_trigger_' + trigger);

// The words and tone of a result, as far as they are known.
function describe(state) {
  const { status, current } = state;
  const word = t('in_check_' + status);
  const stale = status !== 'never' && status !== 'queued' && status !== 'running' && (current === false || current === null);
  const extra = current === false ? t('in_codeChanged') : current === null && stale ? t('in_freshUnknown') : '';
  const kind = status === 'running' || status === 'queued' ? 'running' : stale || status === 'never' ? 'stale' : failedStatus(status) ? 'bad' : 'good';
  return { word, extra, kind };
}

function runMeta(run) {
  const parts = [];
  if (run.canceled) parts.push(t('in_canceled'));
  else if (run.exitCode !== null && run.exitCode !== undefined && run.status !== 'passed') parts.push(t('in_exit', { n: run.exitCode }));
  else if (run.signal) parts.push(run.signal);
  if (run.error) parts.push(run.error);
  if (run.durationMs !== null && run.durationMs !== undefined && run.status !== 'queued') parts.push(took(run.durationMs));
  if (run.trigger) parts.push(triggerText(run.trigger));
  return parts.join(' · ');
}

export function checksView(root, projectId, { preferred } = {}) {
  let selected = null;
  let wanted = preferred;
  let dead = false;
  const open = new Map(); // check id -> { view: 'output' | 'history', run }

  const project = () => store.project(projectId);
  const title = h('h2', { class: 'in-h' });
  const add = button(t('in_addCheck'), () => edit(null), { icon: 'plus', needs: 'owner' });
  const head = h('header', { class: 'in-head' }, h('div', { class: 'in-title' }, title), h('div', { class: 'in-actions' }, add));
  const pick = h('select', { 'aria-label': t('in_runIn'), onchange: () => choose(pick.value) });
  const all = button(t('in_runAll'), () => run(null), { icon: 'refresh', needs: 'editor' });
  const bar = h('div', { class: 'in-bar' }, h('label', { class: 'in-pick' }, h('span', { class: 'muted', text: t('in_runIn') }), pick), h('span', { class: 'spacer' }), all);
  const list = h('ul', { class: 'in-checks', 'aria-label': t('in_checks') });
  const feedback = h('input', { type: 'checkbox', onchange: () => setFeedback(feedback.checked) });
  const setting = h('label', { class: 'check-row in-feedback' }, feedback,
    h('span', {}, h('span', { text: t('in_feedback') }), h('small', { class: 'muted', text: t('in_feedbackHint') })));
  const where = h('p', { class: 'muted in-where', text: t('in_runsOnServer') });
  const body = h('div', { class: 'in-body', tabindex: '0', role: 'region', 'aria-label': t('in_checks') }, bar, list, setting, where);
  const state = h('div', { class: 'in-fill', hidden: true });
  root.classList.add('in-checksview');
  root.append(head, state, body);
  body.hidden = true;

  function choose(id) {
    selected = id || null;
    open.clear();
    render();
    if (selected) loadStatus(selected).catch(failToast);
  }

  async function setFeedback(on) {
    try {
      await post('checks/settings', { project: projectId, feedback: on });
      await loadConfig(projectId);
    } catch (e) {
      feedback.checked = !on;
      failToast(e);
    }
  }

  async function run(check) {
    if (!selected) return;
    try {
      if (check) open.set(check.id, { view: 'output', run: null });
      await post('checks/run', check ? { ws: selected, id: check.id } : { ws: selected });
      await loadStatus(selected);
    } catch (e) { failToast(e); }
  }

  async function cancel(runId) {
    try {
      await post('checks/cancel', { ws: selected, run: runId });
    } catch (e) { failToast(e); }
    loadStatus(selected).catch(() => {});
  }

  async function remove(check) {
    const ok = await askDialog({ title: t('in_deleteCheck', { name: check.name }), body: t('in_deleteCheckBody'), okLabel: t('del'), danger: true });
    if (!ok) return;
    try {
      await post('checks/delete', { project: projectId, id: check.id });
      await loadConfig(projectId);
    } catch (e) { failToast(e); }
  }

  // ---- the editor ----

  function edit(check) {
    const name = h('input', { type: 'text', id: 'in-check-name', maxlength: '40', autocomplete: 'off', spellcheck: 'false' });
    const command = h('textarea', { id: 'in-check-command', rows: '4', maxlength: '4096', spellcheck: 'false', class: 'in-mono' });
    const timeout = h('input', { type: 'text', id: 'in-check-timeout', inputmode: 'numeric', size: '6' });
    const whenSel = h('select', { id: 'in-check-when' }, WHEN.map((w) => h('option', { value: w, text: t('in_when_' + w) })));
    const required = h('input', { type: 'checkbox' });
    name.value = check?.name || '';
    command.value = check?.command || '';
    timeout.value = String(check?.timeoutSec ?? 300);
    whenSel.value = check?.when || 'manual';
    required.checked = !!check?.required;
    const error = h('p', { class: 'in-formerror', role: 'alert', hidden: true });
    const save = h('button', { type: 'submit', class: 'btn primary', text: t('in_save') });
    const field = (label, control, hint) => h('label', { class: 'in-field', for: control.id }, h('span', { class: 'field-label', text: label }), control, hint ? h('small', { class: 'muted' }, hint) : null);
    const form = h('form', { class: 'in-form' },
      field(t('in_name'), name),
      field(t('in_command'), command, [t('in_commandHint') + ' ', h('span', { class: 'keys-hint', text: t('in_commandKeys', { keys: keyLabel('Mod+Enter') }) })]),
      field(t('in_when'), whenSel),
      field(t('in_timeout'), timeout, t('in_timeoutHint')),
      h('label', { class: 'check-row' }, required, h('span', {}, h('span', { text: t('in_required') }), h('small', { class: 'muted', text: t('in_requiredHint') }))),
      error,
      h('div', { class: 'ask-actions' }, button(t('cancel'), () => dialog.close()), save));
    const title = check ? t('in_editCheck') : t('in_addCheck');
    const dialog = createDialog('modal in-dialog');
    dialog.append(dialogHead(title, dialog, 'in-check-title'), form);
    dialog.setAttribute('aria-labelledby', 'in-check-title');
    command.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); form.requestSubmit(); }
    });
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      save.disabled = true;
      error.hidden = true;
      for (const el of [name, command, timeout]) el.removeAttribute('aria-invalid');
      const seconds = /^\s*\d+\s*$/.test(timeout.value) ? Number(timeout.value) : NaN;
      try {
        await post('checks/save', {
          project: projectId, id: check?.id, name: name.value, command: command.value,
          timeoutSec: Number.isNaN(seconds) ? timeout.value : seconds, when: whenSel.value, required: required.checked,
        });
        dialog.close();
        await loadConfig(projectId);
      } catch (err) {
        save.disabled = false;
        setText(error, errorText(err));
        error.hidden = false;
        const bad = { name, command, timeoutSec: timeout }[err.field || (err.code === 'check.duplicate' ? 'name' : '')];
        if (bad) { bad.setAttribute('aria-invalid', 'true'); bad.focus(); }
      }
    });
    openDialog(dialog);
    name.focus();
  }

  // ---- the list ----

  function showRun(check, runId) {
    open.set(check.id, { view: 'output', run: runId });
    render();
  }

  function toggle(check, view) {
    const current = open.get(check.id);
    if (current?.view === view) open.delete(check.id);
    else open.set(check.id, { view, run: null });
    render();
  }

  function createCheck(check) {
    const badge = h('span', { class: 'in-result' });
    const extra = h('span', { class: 'in-stale', hidden: true });
    const name = h('span', { class: 'in-check-name' });
    const required = h('span', { class: 'chip', text: t('in_requiredChip'), hidden: true });
    const whenText = h('span', { class: 'muted in-check-when' });
    const command = h('code', { class: 'in-command' });
    const meta = h('p', { class: 'in-runmeta muted' });
    const runBtn = button(t('in_run'), () => run(node.check), { kind: 'in-small', needs: 'editor' });
    const stopBtn = button(t('cancel'), () => cancel(node.pending), { kind: 'in-small danger', needs: 'editor' });
    const outputBtn = button(t('in_output'), () => toggle(node.check, 'output'), { kind: 'in-small toggle' });
    const historyBtn = button(t('in_history'), () => toggle(node.check, 'history'), { kind: 'in-small toggle' });
    const menu = iconButton('dots', t('in_checkMenu', { name: check.name }), () => openMenu([
      { label: t('in_editEllipsis'), icon: 'edit', action: () => edit(node.check) },
      { label: t('del'), icon: 'trash', danger: true, action: () => remove(node.check) },
    ], menu));
    menu.setAttribute('aria-haspopup', 'menu');
    menu.dataset.needs = 'owner';
    const outputNotes = h('div', { class: 'in-outnotes' });
    const pre = h('pre', { tabindex: '0' });
    const output = h('div', { class: 'in-output', hidden: true }, outputNotes, pre);
    const history = h('ul', { class: 'in-history', hidden: true });
    const el = h('li', { class: 'in-check' },
      h('div', { class: 'in-check-head' }, h('div', { class: 'in-check-title' }, badge, name, required, extra), menu),
      h('div', { class: 'in-check-def' }, command, whenText),
      h('div', { class: 'in-check-foot' }, meta, h('span', { class: 'spacer' }), outputBtn, historyBtn, stopBtn, runBtn),
      output, history);
    const node = { el, check, badge, extra, name, required, whenText, command, meta, runBtn, stopBtn, outputBtn, historyBtn, menu, output, outputNotes, pre, history, pending: null, historyFor: null, outputFor: null };
    return node;
  }

  function updateCheck(node, check) {
    node.check = check;
    const result = statusOf(selected)?.checks.find((c) => c.id === check.id) || null;
    const state = result ? checkState(result) : null;
    const said = state ? describe(state) : null;
    setText(node.name, check.name);
    setText(node.command, check.command);
    setAttr(node.command, 'title', check.command);
    setText(node.whenText, t('in_when_' + check.when));
    node.required.hidden = !check.required;
    setAttr(node.menu, 'aria-label', t('in_checkMenu', { name: check.name }));
    setAttr(node.menu, 'title', t('in_checkMenu', { name: check.name }));
    node.badge.hidden = !said;
    node.extra.hidden = !said?.extra;
    if (said) {
      setText(node.badge, said.word);
      setClass(node.badge, 'in-result is-' + said.kind);
      setText(node.extra, said.extra);
    }
    node.pending = result?.pending?.id || null;
    const running = state?.status === 'running';
    const run_ = state?.run;
    setAttr(node.meta, 'data-since', running && run_?.startedAt ? run_.startedAt : null);
    if (running && run_?.startedAt) setText(node.meta, took(Date.now() - run_.startedAt));
    else if (run_ && state.status !== 'queued') {
      node.meta.replaceChildren(...[runMeta(run_), run_.endedAt ? timeEl(run_.endedAt) : null].filter(Boolean).flatMap((x, i) => (i ? [' · ', x] : [x])));
    } else setText(node.meta, result ? '' : selected ? t('loading') : '');
    node.runBtn.hidden = !!node.pending;
    node.runBtn.disabled = !selected;
    setAttr(node.runBtn, 'aria-label', t('in_runNamed', { name: check.name }));
    node.stopBtn.hidden = !node.pending;
    setAttr(node.stopBtn, 'aria-label', t('in_cancelNamed', { name: check.name }));
    const view = open.get(check.id);
    node.outputBtn.hidden = !run_;
    node.historyBtn.hidden = !selected;
    node.outputBtn.setAttribute('aria-pressed', String(view?.view === 'output'));
    node.historyBtn.setAttribute('aria-pressed', String(view?.view === 'history'));
    renderOutput(node, view, state);
    renderHistory(node, view);
  }

  function renderOutput(node, view, state) {
    const show = view?.view === 'output';
    node.output.hidden = !show;
    if (!show) { node.outputFor = null; return; }
    const picked = view.run;
    if (!picked) {
      node.outputFor = null;
      paintOutput(node, state?.run, false);
      return;
    }
    if (node.outputFor === picked) return;
    node.outputFor = picked;
    node.pre.hidden = true;
    node.outputNotes.replaceChildren(h('p', { class: 'muted', text: t('loading') }));
    getJson('checks/run', { ws: selected, id: picked })
      .then((r) => { if (!dead && node.outputFor === picked) paintOutput(node, r, true); })
      .catch((e) => { if (!dead && node.outputFor === picked) node.outputNotes.replaceChildren(h('p', { class: 'in-error', text: errorText(e) })); });
  }

  // The end of the output stays in view unless the user scrolled up in it.
  function paintOutput(node, r, old) {
    const follow = node.pre.hidden || node.pre.scrollHeight - node.pre.scrollTop - node.pre.clientHeight < 8;
    const text = r?.outputTail || '';
    const running = r && (r.status === 'running' || r.status === 'queued');
    const notes = [];
    if (old) notes.push(t('in_outputOf', { time: whenFull(r.queuedAt || r.startedAt) }));
    if (r?.truncated) notes.push(t('in_truncated'));
    if (!text) notes.push(t(running ? 'in_noOutputYet' : 'in_noOutput'));
    node.outputNotes.replaceChildren(...notes.map((line) => h('p', { class: 'muted', text: line })));
    setAttr(node.pre, 'aria-label', t('in_outputNamed', { name: node.check.name }));
    setText(node.pre, text);
    node.pre.hidden = !text;
    if (follow) node.pre.scrollTop = node.pre.scrollHeight;
  }

  function renderHistory(node, view) {
    const show = view?.view === 'history';
    node.history.hidden = !show;
    if (!show) { node.historyFor = null; return; }
    const key = selected + ' ' + node.check.id + ' ' + (statusOf(selected)?.checks.find((c) => c.id === node.check.id)?.last?.id || '') + (node.pending || '');
    if (node.historyFor === key) return;
    node.historyFor = key;
    getJson('checks/runs', { ws: selected, check: node.check.id, limit: 20 }).then((runs) => {
      if (dead || node.historyFor !== key) return;
      if (!runs.length) { node.history.replaceChildren(h('li', { class: 'muted', text: t('in_noRuns') })); return; }
      node.history.replaceChildren(...runs.map((r) => {
        const said = describe({ status: r.status, current: true });
        return h('li', {}, h('button', { type: 'button', class: 'in-run', onclick: () => showRun(node.check, r.id) },
          h('span', { class: 'in-result is-' + (r.canceled ? 'stale' : said.kind), text: r.canceled ? t('in_canceled') : said.word }),
          timeEl(r.queuedAt),
          h('span', { class: 'muted', text: runMeta({ ...r, canceled: false }) })));
      }));
    }).catch((e) => { if (!dead) node.history.replaceChildren(h('li', { class: 'in-error', text: errorText(e) })); });
  }

  function renderPicker() {
    const workspaces = readyWorkspaces(projectId);
    const current = workspaces.some((w) => w.id === selected) ? selected : null;
    if (!current) {
      const next = workspaces.find((w) => w.id === wanted)?.id || workspaces[0]?.id || null;
      if (next !== selected) {
        selected = next;
        open.clear();
        if (next && configOf(projectId)?.checks.length) loadStatus(next).catch(failToast);
      }
    }
    const signature = workspaces.map((w) => w.id + ':' + w.name).join('|');
    if (pick.dataset.signature !== signature) {
      pick.dataset.signature = signature;
      pick.replaceChildren(...workspaces.map((w) => h('option', { value: w.id, text: w.name })));
    }
    pick.value = selected || '';
    pick.disabled = !workspaces.length;
    return workspaces.length;
  }

  function render() {
    if (dead) return;
    const config = configOf(projectId);
    setText(title, project()?.name ? t('in_checksOf', { name: project().name }) : t('in_checks'));
    if (!project()) {
      body.hidden = true;
      state.hidden = false;
      state.replaceChildren(stateBlock(t('in_projectGone')));
      return;
    }
    if (!config) return;
    state.hidden = true;
    body.hidden = false;
    const workspaces = renderPicker();
    const has = config.checks.length > 0;
    bar.hidden = !has;
    all.disabled = !selected;
    if (!has) {
      list.replaceChildren(h('li', { class: 'in-state' }, h('p', { text: t('in_noChecks') }), h('p', { class: 'muted', text: t('in_noChecksHint') }),
        h('div', { class: 'in-state-actions' }, button(t('in_addCheck'), () => edit(null), { kind: 'primary', icon: 'plus', needs: 'owner' }))));
      list.dataset.empty = '1';
    } else {
      if (list.dataset.empty) { list.replaceChildren(); delete list.dataset.empty; }
      reconcile(list, config.checks, (c) => c.id, createCheck, updateCheck);
    }
    add.hidden = !has;
    setting.hidden = !has;
    feedback.checked = !!config.feedback;
    where.textContent = has && !workspaces ? t('in_noWorkspaceToRun') : t('in_runsOnServer');
  }

  function failLoad(e) {
    if (dead) return;
    body.hidden = true;
    state.hidden = false;
    state.replaceChildren(unsupported(e) ? stateBlock(t('in_unsupported')) : stateBlock(errorText(e), { kind: 'error', actions: [button(t('retry'), load)] }));
  }

  function load() {
    state.hidden = false;
    body.hidden = true;
    state.replaceChildren(stateBlock(t('loading'), { kind: 'loading' }));
    if (!checksSupported()) return failLoad({ status: 404 });
    loadConfig(projectId).then(() => {
      render();
      if (selected && configOf(projectId)?.checks.length) loadStatus(selected).catch(failToast);
    }).catch(failLoad);
    return undefined;
  }

  const offChecks = onChecks(() => render());
  const offWorkspaces = store.on('workspaces', () => render());
  const offProjects = store.on('projects', () => render());
  // Output of a run in progress, while it is being watched.
  const stopOutput = whileShown(root, 1200, async () => {
    for (const [checkId, view] of open) {
      if (view.view !== 'output' || view.run) continue;
      const pending = statusOf(selected)?.checks.find((c) => c.id === checkId)?.pending;
      if (!pending || pending.status !== 'running') continue;
      const live = await getJson('checks/run', { ws: selected, id: pending.id });
      const current = statusOf(selected)?.checks.find((c) => c.id === checkId);
      if (current?.pending?.id === live.id) {
        current.pending = live;
        render();
      }
    }
  });
  const stopClock = whileShown(root, 1000, () => {
    for (const el of root.querySelectorAll('[data-since]')) setText(el, took(Date.now() - Number(el.dataset.since)));
  });
  // Results can go stale without an event: look again while the view is watched.
  const stopFresh = whileShown(root, 15000, () => (selected && configOf(projectId)?.checks.length ? loadStatus(selected).catch(() => {}) : null));

  load();
  return {
    // Asked again for another workspace of the same project.
    select(wsId) {
      wanted = wsId;
      if (wsId && readyWorkspaces(projectId).some((w) => w.id === wsId) && wsId !== selected) choose(wsId);
    },
    workspaceName: () => wsName(selected),
    destroy() {
      dead = true;
      offChecks();
      offWorkspaces();
      offProjects();
      stopOutput();
      stopClock();
      stopFresh();
    },
  };
}
