// The commit area: message fields, amend, generated messages, the state-dependent main button
// and errors (including hook output).

import { keyLabel } from '../core/platform.js';
import { debounce, h, icon, setLabel } from './dom.js';
import { ACTION_LABELS, explainFailure, failureText, readFailure } from './failures.js';
import { recoveryHandlers } from './recover.js';
import { SUBJECT_GUIDE, isCommit, joinMessage, primaryAction, splitCommitMessage } from './state.js';
import { errorText } from './store.js';

const FAILURE_TITLE = { commit: 'git_commitFailed', push: 'git_pushFailed', pull: 'git_pullFailed', fetch: 'git_fetchFailed', continue: 'git_continueFailed', abort: 'git_abortFailed', update: 'git_updateFailed' };

// A failed git command: what failed, why, what can be done next, and the raw output on demand.
export function failureBlock(t, failure, { handlers = {}, onDismiss } = {}) {
  const next = explainFailure(failure).actions.filter((id) => handlers[id]).map((id) => h('button', {
    type: 'button', class: 'btn', 'data-action': id, text: t(ACTION_LABELS[id]), onclick: () => handlers[id](failure),
  }));
  const detail = [failure.message !== failure.raw && !failure.hook ? failure.raw : '', failure.output].filter(Boolean).join('\n\n');
  return h('div', { class: 'ch-failure', role: 'alert' },
    h('p', { class: 'ch-failure-title', text: t(FAILURE_TITLE[failure.action] || 'git_actionFailed') }),
    h('p', { class: 'ch-failure-text', text: failure.message }),
    detail ? h('details', { open: failure.hook }, h('summary', { text: t(failure.hook ? 'git_hookOutput' : 'git_output') }), h('pre', { tabindex: '0', text: detail })) : null,
    h('div', { class: 'ch-failure-actions' }, ...next, h('button', { type: 'button', class: 'btn ch-dismiss', text: t('git_dismiss'), onclick: onDismiss })));
}

export function createCommitBox(store) {
  const tr = (key, vars = {}) => store.ctx.t(key, vars).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m));
  const count = (key, n) => tr(n === 1 ? key + '1' : key, { n });
  const draftKey = 'changes.draft.' + store.id;
  const saved = store.ctx.settings.get(draftKey) || {};
  let amend = false;
  let beforeAmend = null;
  let generating = false;
  let lastCommit = {};
  // What just happened, said next to the button: a popup would cover the next step.
  let done = '';
  let wrong = false;
  let doneTimer = null;
  function report(text, { error = false } = {}) {
    done = text;
    wrong = error;
    subject.setAttribute('aria-invalid', String(error));
    clearTimeout(doneTimer);
    doneTimer = setTimeout(() => { done = ''; wrong = false; update(); }, 8000);
    update();
  }

  const subject = h('input', { type: 'text', class: 'ch-subject', placeholder: tr('git_subject'), 'aria-label': tr('git_subject'), autocomplete: 'off', spellcheck: 'true', value: saved.subject || '' });
  const counter = h('span', { class: 'ch-counter', 'aria-hidden': 'true' });
  const counterNote = h('span', { class: 'ch-offscreen', role: 'status' });
  const bodyField = h('textarea', { class: 'ch-body-field', rows: '2', placeholder: tr('git_body'), 'aria-label': tr('git_body') });
  bodyField.value = saved.body || '';
  const amendBox = h('input', { type: 'checkbox' });
  const amendLabel = h('label', { class: 'ch-check' }, amendBox, h('span', { text: tr('git_amend') }));
  const generate = h('button', { type: 'button', class: 'btn ch-generate', onclick: () => runGenerate() });
  const fields = h('div', { class: 'ch-fields' },
    h('div', { class: 'ch-subject-wrap' }, subject, counter, counterNote),
    bodyField);
  const options = h('div', { class: 'ch-commit-options' }, amendLabel, h('span', { class: 'spacer' }), generate);
  const failure = h('div', { class: 'ch-failure-host' });
  const primary = h('button', { type: 'button', class: 'btn primary ch-primary', onclick: () => runPrimary() });
  const caret = h('button', { type: 'button', class: 'btn primary ch-caret', onclick: () => openMore() }, icon('down'));
  const buttons = h('div', { class: 'ch-primary-row' }, primary, caret);
  const statusLine = h('p', { class: 'ch-status-line muted', role: 'status' });
  const el = h('div', { class: 'ch-commit' }, failure, fields, options, statusLine, buttons);

  const persist = debounce(() => {
    if (!amend) store.ctx.settings.set(draftKey, { subject: subject.value, body: bodyField.value });
  }, 300);

  function grow() {
    bodyField.style.height = 'auto';
    const max = 160;
    bodyField.style.height = Math.min(max, bodyField.scrollHeight + 2) + 'px';
  }

  let overLimit = false;
  function updateCounter() {
    const n = [...subject.value].length;
    counter.textContent = n ? n + '/' + SUBJECT_GUIDE : '';
    const over = n > SUBJECT_GUIDE;
    counter.classList.toggle('over', over);
    if (over !== overLimit) counterNote.textContent = over ? tr('git_subjectLong') : '';
    overLimit = over;
  }

  function setMessage(message) {
    subject.value = message.subject;
    bodyField.value = message.body;
    updateCounter();
    grow();
    persist();
  }

  subject.addEventListener('input', () => { updateCounter(); persist(); done = ''; wrong = false; subject.removeAttribute('aria-invalid'); update(); });
  bodyField.addEventListener('input', () => { grow(); persist(); });
  for (const field of [subject, bodyField]) {
    field.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        e.stopPropagation();
        if (isCommit(current())) runPrimary();
      } else if (e.key === 'Enter' && field === subject && !e.isComposing) {
        e.preventDefault();
        bodyField.focus();
      } else if (!e.altKey && !e.ctrlKey && !e.metaKey) {
        // Typing must not trigger the panel's single-letter shortcuts.
        e.stopPropagation();
      }
    });
  }

  amendBox.addEventListener('change', async () => {
    amend = amendBox.checked;
    if (!amend) {
      setMessage(beforeAmend || { subject: '', body: '' });
      beforeAmend = null;
      update();
      return;
    }
    const before = { subject: subject.value, body: bodyField.value };
    beforeAmend = before;
    update();
    try {
      const [last] = await store.ctx.api.get('git/log', { ws: store.id, limit: 1 });
      if (!amend || !last) return;
      const detail = await store.commitDetail(last.sha);
      // Typed meanwhile: theirs wins over the old message.
      if (!amend || subject.value !== before.subject || bodyField.value !== before.body) return;
      setMessage({ subject: detail.subject || last.subject, body: detail.body || '' });
    } catch (e) {
      store.ctx.ui.toast(errorText(e), 'error');
    }
    update();
  });

  async function runGenerate() {
    if (generating) return;
    generating = true;
    update();
    let message;
    try {
      const reply = await store.actions.generate();
      message = reply.message;
      if (reply.truncated) store.ctx.ui.toast(tr('git_aiTruncated'), 'info');
    } catch (e) {
      const failure = readFailure('generate', e);
      // Without the CLI on the server the button has nothing to offer.
      if (explainFailure(failure).key === 'git_eAiMissing') store.state.ai = false;
      store.ctx.ui.toast(failureText(failure, (key) => store.ctx.t(key)), 'error');
    }
    generating = false;
    update();
    if (!message) return;
    const next = splitCommitMessage(message);
    // Never replace what was typed (before or while waiting) without asking.
    if (subject.value.trim() || bodyField.value.trim()) {
      const ok = await store.ctx.ui.confirm({ title: tr('git_replaceTitle'), body: next.subject, okLabel: tr('git_replace') });
      if (!ok) return;
    }
    setMessage(next);
    update();
    subject.focus();
  }

  const current = () => primaryAction(store.state.status, { amend });

  function clearDraft() {
    setMessage({ subject: '', body: '' });
    store.ctx.settings.set(draftKey, { subject: '', body: '' });
  }

  async function commit({ noVerify = false, push = false } = {}) {
    const action = current();
    const message = joinMessage(subject.value, bodyField.value);
    const sent = { subject: subject.value, body: bodyField.value };
    if (!subject.value.trim() && !action.merge) {
      subject.focus();
      report(tr('git_needSummary'), { error: true });
      return;
    }
    if (action.id === 'stage-commit') {
      const staged = await store.actions.stageAll();
      if (!staged.ok) return;
    }
    const outcome = await store.actions.commit(message, { amend: action.id === 'amend', noVerify });
    lastCommit = { noVerify, push };
    if (!outcome.ok) return;
    const sha = String(outcome.value?.commit || '').slice(0, 7);
    // Anything typed while the commit ran is the next message, not this one.
    if (subject.value === sent.subject && bodyField.value === sent.body) clearDraft();
    amend = false;
    amendBox.checked = false;
    beforeAmend = null;
    report(tr('git_committed', { sha }));
    if (push) await runPush();
  }

  async function runPush({ force = false, publish = false } = {}) {
    const outcome = await store.actions.push({ force, publish });
    if (!outcome.ok) return;
    const result = outcome.value || {};
    report(result.setUpstream ? tr('git_published', { branch: result.branch }) : tr('git_pushed'));
  }

  async function runPull(rebase) {
    const outcome = await store.actions.pull({ rebase });
    if (outcome.ok) report(tr('git_pulled'));
  }

  async function forcePush() {
    const ok = await store.ctx.ui.confirm({ title: tr('git_forceTitle', { branch: store.state.status.branch }), body: tr('git_forceBody'), okLabel: tr('git_forcePush'), danger: true });
    if (ok) runPush({ force: true });
  }

  function syncItems() {
    return [
      { label: tr('git_pullRebase'), icon: 'down', action: () => runPull(true) },
      { label: tr('git_pullMerge'), icon: 'down', action: () => runPull(false) },
      '-',
      { label: tr('git_forcePush'), icon: 'up', danger: true, action: () => forcePush() },
    ];
  }

  function runPrimary() {
    const action = current();
    if (isCommit(action)) commit();
    else if (action.id === 'push' || action.id === 'publish') runPush();
    else if (action.id === 'pull') runPull(false);
    else if (action.id === 'sync') {
      const box = primary.getBoundingClientRect();
      store.ctx.ui.menu(syncItems(), box.left, box.top - 4);
    }
  }

  function openMore() {
    const box = caret.getBoundingClientRect();
    const action = current();
    const items = isCommit(action)
      ? [{ label: tr('git_commitPush'), icon: 'up', action: () => commit({ push: true }) }]
      : syncItems();
    store.ctx.ui.menu(items, box.right - 220, box.top - 4);
  }

  function primaryLabel(action) {
    const busy = store.state.busy;
    if (busy === 'commit' || (busy === 'stage' && action.id === 'stage-commit')) return tr('git_committing');
    if (busy === 'push') return tr('git_pushing');
    if (busy === 'pull') return tr('git_pulling');
    switch (action.id) {
      case 'commit': return action.merge ? tr('git_commitMerge') : count('git_commitFiles', action.count);
      case 'stage-commit': return tr('git_stageAllCommit');
      case 'amend': return tr('git_amendCommit');
      case 'publish': return tr('git_publish');
      case 'push': return count('git_push', action.count);
      case 'pull': return count('git_pull', action.count);
      case 'sync': return tr('git_sync', { ahead: action.ahead, behind: action.behind });
      case 'conflicts': return tr('git_conflictsFirst');
      case 'operation': return tr('git_continueAbove');
      default: return '';
    }
  }

  let shownFailure = null;
  function renderFailure() {
    const latest = store.state.failure;
    const f = latest && ['commit', 'push', 'pull'].includes(latest.action) ? latest : null;
    // Rebuilding on every refresh would drop the focus and reopen the output being read.
    if (f === shownFailure) return;
    shownFailure = f;
    if (!f) { failure.replaceChildren(); return; }
    const handlers = recoveryHandlers(store, {
      noVerify: async () => {
        if (await store.ctx.ui.confirm({ title: tr('git_skipHooks'), body: tr('git_skipHooksBody'), okLabel: tr('git_skipHooks'), danger: true })) commit({ ...lastCommit, noVerify: true });
      },
      publish: () => runPush({ publish: true }),
      pullRebase: () => runPull(true),
      pullMerge: () => runPull(false),
      ...(f.action === 'commit' ? { retry: () => commit(lastCommit) } : f.action === 'push' ? { retry: () => runPush() } : {}),
    });
    failure.replaceChildren(failureBlock(tr, f, { handlers, onDismiss: () => { store.state.failure = null; update(); } }));
  }

  function update() {
    const status = store.state.status;
    el.hidden = !status;
    if (!status) return;
    const action = current();
    const committing = isCommit(action) || action.id === 'conflicts' || action.id === 'operation';
    const typed = !!(subject.value.trim() || bodyField.value.trim());
    const showFields = committing || typed || amend;
    fields.hidden = !showFields;
    options.hidden = !(showFields || status.branch) || action.id === 'operation';
    // On a phone the box stays small until it is being written in (see the CSS).
    el.classList.toggle('ch-filled', !!bodyField.value.trim() || amend || generating);
    const busy = !!store.state.busy || generating;

    generate.hidden = !store.state.ai || !showFields;
    const staged = (status.files || []).some((f) => f.staged && !f.conflicted);
    generate.disabled = busy || !staged;
    generate.textContent = generating ? tr('git_generating') : tr('git_generate');
    generate.setAttribute('aria-busy', String(generating));
    setLabel(generate, staged ? tr('git_generate') : tr('git_generateNeedsStaged'));
    amendBox.disabled = busy || !!status.operation;

    const label = primaryLabel(action);
    primary.textContent = label;
    const inert = action.id === 'conflicts' || action.id === 'operation' || action.id === 'clean' || action.id === 'none';
    buttons.hidden = !label;
    primary.disabled = inert || busy;
    primary.classList.toggle('primary', !inert);
    caret.hidden = !(isCommit(action) && action.id !== 'amend') && action.id !== 'sync';
    caret.disabled = busy;
    setLabel(caret, tr('git_commitOptions'));
    primary.title = isCommit(action) ? `${label} (${keyLabel('Mod+Enter')})` : label;

    const idle = action.id !== 'clean' ? '' : action.noRemote ? tr('git_noRemote') : status.upstream ? tr('git_upToDate', { upstream: status.upstream }) : '';
    const line = done || idle;
    statusLine.hidden = !line;
    if (statusLine.textContent !== line) statusLine.textContent = line;
    statusLine.classList.toggle('muted', !done);
    statusLine.classList.toggle('ch-done', !!done && !wrong);
    statusLine.classList.toggle('ch-wrong', wrong);
    renderFailure();
  }

  updateCounter();
  requestAnimationFrame(grow);

  return {
    el,
    update,
    focus() {
      if (!fields.hidden) subject.focus();
      else primary.focus();
    },
    // After a language change.
    relabel() {
      subject.placeholder = tr('git_subject');
      bodyField.placeholder = tr('git_body');
    },
  };
}
