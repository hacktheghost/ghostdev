// Details of the selected workspace (or of the focused loose session): where it lives,
// its changes, your note, its terminals and what you can do with it.
import { h, icon, iconButton, reconcile, setAttr, setClass, setText } from '../core/dom.js';
import * as store from '../core/store.js';
import { ago, clock, shortPath } from '../core/format.js';
import { t } from '../i18n/index.js';
import { copyWithToast } from '../ui/clipboard.js';
import { machineName } from '../machines/index.js';
import * as wb from '../workbench/index.js';
import { contextPct, looseName, stateName, stateText, terminalLabel } from '../sessions/labels.js';
import { killSession, peek, renameSessionDialog } from '../sessions/actions.js';
import { archive, remove, rename, restore, setNote, terminalMenu } from '../workspaces/actions.js';
import { inlineInput } from '../ui/inline.js';

const NOTE_DELAY = 800;

function fact(label, kind) {
  const value = h('span', { class: 'fact-value' + (kind ? ' ' + kind : '') });
  const copy = iconButton('copy', t('copy'), () => copyWithToast(value.dataset.copy || value.textContent), 'fact-copy');
  const row = h('div', { class: 'fact' }, h('dt', { text: label }), h('dd', {}, value, copy));
  return {
    row,
    set(text, copyValue, title) {
      row.hidden = !text;
      setText(value, text);
      value.dataset.copy = copyValue || '';
      setAttr(value, 'title', title || null);
      copy.hidden = copyValue === false;
    },
  };
}

function workspaceView(ws, ctx) {
  const nameEl = h('h3', { class: 'info-name' });
  const renameButton = iconButton('rename', t('rename'), () => inlineInput(nameEl, store.workspace(ws.id).name, t('workspaceName'), (next) => { if (next) rename(ws.id, next); }));
  const stateDot = h('span', { class: 'dot' });
  const stateLabel = h('span', {});
  const error = h('pre', { class: 'state-error', hidden: true });

  const facts = { path: fact(t('folderPath'), 'code'), branch: fact(t('branchName'), 'code'), base: fact(t('baseBranch'), 'code'), machine: fact(t('mc_machine')), project: fact(t('project')), agent: fact(t('agent')), created: fact(t('created')), active: fact(t('lastActive')) };
  const changeText = h('span', { class: 'change-text' });
  const review = h('button', { type: 'button', class: 'btn', text: t('reviewChanges'), onclick: () => ctx().showPanel?.('changes') });
  const changes = h('section', { class: 'info-changes' }, h('h4', { text: t('changes') }), h('div', { class: 'change-line' }, changeText, review));

  const note = h('textarea', { class: 'note-input', rows: '4', spellcheck: 'true', 'aria-label': t('note'), placeholder: t('notePlaceholder') });
  const noteState = h('span', { class: 'note-state', role: 'status' });
  let timer = null;
  let dirty = false;
  const save = async () => {
    clearTimeout(timer);
    if (!dirty) return;
    dirty = false;
    const value = note.value;
    setText(noteState, t('saving'));
    setText(noteState, await setNote(ws.id, value) ? t('noteSaved') : t('noteNotSaved'));
  };
  note.addEventListener('input', () => {
    dirty = true;
    setText(noteState, '');
    clearTimeout(timer);
    timer = setTimeout(save, NOTE_DELAY);
  });
  note.addEventListener('blur', save);

  const list = h('ul', { class: 'term-list' });
  const newTerminal = h('button', { 'data-needs': 'editor', type: 'button', class: 'btn', 'aria-haspopup': 'menu', onclick: () => terminalMenu(ws.id, newTerminal) }, icon('plus'), h('span', { text: t('newTerminal') }));
  const archiveButton = h('button', { 'data-needs': 'editor', type: 'button', class: 'btn', onclick: () => archive(ws.id) }, icon('archive'), h('span', { text: t('archiveWorkspace') }));
  const restoreButton = h('button', { 'data-needs': 'editor', type: 'button', class: 'btn', onclick: () => restore(ws.id) }, icon('restore'), h('span', { text: t('restore') }));
  const deleteButton = h('button', { 'data-needs': 'editor', type: 'button', class: 'btn danger', onclick: () => remove(ws.id) }, icon('trash'), h('span', { text: t(ws.loose ? 'killSession' : ws.kind && ws.kind !== 'worktree' ? 'forgetWorkspace' : 'deleteWorkspace') }));

  const el = h('div', { class: 'info' },
    h('div', { class: 'info-head' }, nameEl, renameButton),
    h('p', { class: 'info-state' }, stateDot, stateLabel),
    error,
    h('dl', { class: 'facts' }, Object.values(facts).map((f) => f.row)),
    changes,
    h('section', {}, h('div', { class: 'section-head' }, h('h4', { text: t('note') }), noteState), note),
    h('section', {}, h('div', { class: 'section-head' }, h('h4', { text: t('terminals') }), newTerminal), list),
    h('div', { class: 'info-actions' }, archiveButton, restoreButton, deleteButton));

  const createTerm = (s) => {
    const dot = h('span', { class: 'dot' });
    const name = h('span', { class: 'term-name' });
    const state = h('span', { class: 'term-state' });
    const detail = h('span', { class: 'term-detail' });
    const main = h('button', { type: 'button', class: 'term-main', onclick: () => wb.openSession(s.name) }, dot, h('span', { class: 'term-text' }, name, state, detail));
    const peekButton = iconButton('eye', t('peek'), () => peek(s.name));
    const killButton = iconButton('trash', t('killSession'), () => killSession(s.name), 'danger');
    return { el: h('li', { class: 'term' }, main, peekButton, killButton), dot, name, state, detail, main, peekButton, killButton };
  };
  const updateTerm = (node, s) => {
    const label = terminalLabel(s.name, s);
    setClass(node.el, 'term st-' + store.sessionStatus(s));
    setClass(node.dot, 'dot st-' + store.sessionStatus(s));
    setText(node.name, label);
    const pct = contextPct(s);
    setText(node.state, [stateText(s), pct !== null ? t('contextShort', { pct }) : null].filter(Boolean).join(' · '));
    setText(node.detail, s.detail || '');
    // A permission request is a command; anything else the agent says is prose.
    setClass(node.detail, 'term-detail' + (s.state === 'perms' ? ' code' : ''));
    node.detail.hidden = !s.detail;
    setAttr(node.peekButton, 'aria-label', t('peek') + ': ' + label);
    setAttr(node.killButton, 'aria-label', t('killSession') + ': ' + label);
  };

  function update() {
    const w = store.workspace(ws.id);
    if (!w) return;
    const sessions = store.sessionsOf(w.id);
    const state = store.workspaceState(w, sessions);
    if (nameEl.isConnected) setText(nameEl, w.name);
    setClass(stateDot, 'dot st-' + state);
    setText(stateLabel, state === 'idle' ? t('noTerminalsShort') : ['creating', 'error', 'archived'].includes(state) ? t('ws_' + state) : stateName(state, sessions.find((s) => store.sessionStatus(s) === state)));
    error.hidden = !w.error;
    setText(error, w.error || '');
    const project = store.project(w.projectId);
    facts.path.set(shortPath(w.path, 5), w.path, w.path);
    facts.branch.set(w.branch, w.branch);
    facts.base.set(w.base, w.base);
    facts.machine.set(machineName(w.id), false);
    facts.project.set(project?.name, false, project?.path);
    facts.agent.set(w.agent ? store.agentName(w.agent) : null, false);
    facts.created.set(w.created ? clock(w.created) : null, false);
    facts.active.set(w.lastActive ? ago(w.lastActive) : null, false);
    const git = w.git;
    setText(changeText, !git ? t('noGitData') : !git.changed ? t('noChanges') : t(git.changed === 1 ? 'oneFileChanged' : 'filesChanged', { n: git.changed }));
    if (git?.changed) {
      changeText.append(h('span', { class: 'add', text: ' +' + (git.insertions || 0) }), h('span', { class: 'del', text: ' −' + (git.deletions || 0) }));
    }
    if (git && (git.ahead || git.behind)) changeText.append(h('span', { class: 'muted', text: ' · ' + [git.ahead && '↑' + git.ahead, git.behind && '↓' + git.behind].filter(Boolean).join(' ') }));
    review.hidden = !ctx().showPanel || w.kind === 'dir';
    // Archived, failed and plain-folder workspaces have nothing to count.
    changes.hidden = w.status !== 'ready' || (!git && w.kind === 'dir');
    if (!dirty && document.activeElement !== note && note.value !== (w.note || '')) note.value = w.note || '';
    reconcile(list, sessions, (s) => s.name, createTerm, updateTerm);
    newTerminal.disabled = w.status !== 'ready';
    archiveButton.hidden = !!ws.loose || w.status !== 'ready';
    restoreButton.hidden = w.status !== 'archived';
  }

  return { el, update, flush: save };
}

function sessionView() {
  const nameEl = h('h3', { class: 'info-name' });
  const renameButton = iconButton('rename', t('rename'), () => renameSessionDialog(current));
  const dot = h('span', { class: 'dot' });
  const label = h('span', {});
  const facts = { session: fact(t('tmuxSession'), 'code'), folder: fact(t('folderPath'), 'code'), command: fact(t('command'), 'code'), active: fact(t('lastActive')), context: fact(t('context')) };
  const peekButton = h('button', { type: 'button', class: 'btn', onclick: () => peek(current) }, icon('eye'), h('span', { text: t('peek') }));
  const killButton = h('button', { 'data-needs': 'editor', type: 'button', class: 'btn danger', onclick: () => killSession(current) }, icon('trash'), h('span', { text: t('killSession') }));
  const hint = h('p', { class: 'muted', text: t('infoSessionsHint') });
  const details = h('div', {},
    h('div', { class: 'info-head' }, nameEl, renameButton),
    h('p', { class: 'info-state' }, dot, label),
    h('dl', { class: 'facts' }, Object.values(facts).map((f) => f.row)),
    h('div', { class: 'info-actions' }, peekButton, killButton));
  const el = h('div', { class: 'info' }, details, hint);
  let current = null;

  function update() {
    current = wb.activeSession();
    details.hidden = !current;
    hint.hidden = !!current;
    if (!current) return;
    const info = store.session(current);
    setText(nameEl, looseName(current));
    setClass(dot, 'dot st-' + store.sessionStatus(info));
    setText(label, info ? stateText(info) : t('st_unknown'));
    facts.session.set(current, current);
    facts.folder.set(info?.cwd ? shortPath(info.cwd, 5) : null, info?.cwd, info?.cwd);
    facts.command.set(info?.cmd, false);
    facts.active.set(info?.activity ? ago(info.activity * 1000) : null, false);
    const pct = contextPct(info);
    facts.context.set(pct !== null ? pct + '%' + (info.usage.model ? ' · ' + info.usage.model : '') : null, false);
  }
  return { el, update, flush: () => {} };
}

function mount(container, firstCtx) {
  let ctx = firstCtx;
  let view = null;
  let key = null;

  function render() {
    const ws = ctx.workspace;
    const next = ws ? 'ws:' + ws.id : 'sessions';
    if (next !== key) {
      view?.flush();
      key = next;
      view = ws ? workspaceView(ws, () => ctx) : sessionView();
      container.replaceChildren(view.el);
    }
    view.update();
  }

  const offs = [store.on('sessions', render), store.on('workspaces', render), store.on('projects', render), wb.onWorkbench('focus', render)];
  const tick = setInterval(() => { if (!document.hidden) view?.update(); }, 30000);
  render();
  return {
    update(next) { ctx = next; render(); },
    shown: render,
    destroy() {
      view?.flush();
      offs.forEach((off) => off());
      clearInterval(tick);
    },
  };
}

export default {
  id: 'info',
  title: (tr) => tr('info'),
  icon: 'i-info',
  where: 'right',
  badge: () => null,
  mount,
};
