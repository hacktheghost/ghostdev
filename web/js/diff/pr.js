// The pull request line: what exists for this branch, or a dialog to create one.

import { failureBlock } from './commit.js';
import { h, icon, openModal } from './dom.js';
import { recoveryHandlers } from './recover.js';
import { isPublished, joinMessage, splitCommitMessage } from './state.js';

const STATE_LABEL = { OPEN: 'git_prOpen', MERGED: 'git_prMerged', CLOSED: 'git_prClosed' };

const webUrl = (url) => (/^https?:\/\//i.test(url || '') ? url : null);

export function createPrRow(store) {
  const tr = (key, vars = {}) => store.ctx.t(key, vars).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m));
  const count = (key, n) => tr(n === 1 ? key + '1' : key, { n });
  const el = h('div', { class: 'ch-pr', hidden: true });
  let rendered = '';

  const baseBranch = () => String(store.baseRef() || '').replace(/^(?:refs\/remotes\/)?origin\//, '');

  function update() {
    const status = store.state.status;
    const pr = store.state.pr;
    // `github`: the repository has a GitHub remote and the GitHub CLI is installed.
    const eligible = !!status?.branch && status.github !== false && status.branch !== baseBranch() && !status.operation;
    if (eligible && pr === undefined && !store.state.prLoading) store.loadPr();
    // "Not asked yet" and "no pull request" differ, but both serialise to null.
    const sig = JSON.stringify([eligible, pr === undefined ? 'unknown' : pr, status?.branch, store.state.busy === 'pr']);
    if (sig === rendered) return;
    rendered = sig;
    if (!eligible || pr === undefined || pr?.available === false) { el.hidden = true; el.replaceChildren(); return; }
    el.hidden = false;
    if (!pr) {
      el.replaceChildren(h('button', { type: 'button', class: 'ch-link', onclick: () => createDialog() }, icon('branch'), h('span', { text: tr('git_prCreate') })));
      return;
    }
    const checks = pr.checks;
    const parts = [h('span', { class: 'ch-pr-number', text: 'PR #' + pr.number }),
      h('span', { class: 'chip', text: tr(pr.isDraft ? 'git_prDraftState' : STATE_LABEL[String(pr.state || 'OPEN').toUpperCase()] || 'git_prOpen') })];
    if (checks) {
      if (checks.failing) parts.push(h('span', { class: 'ch-check-fail', text: count('git_prChecksFail', checks.failing) }));
      else if (checks.pending) parts.push(h('span', { class: 'ch-check-run', text: count('git_prChecksRun', checks.pending) }));
      else if (checks.passing) parts.push(h('span', { class: 'ch-check-ok', text: count('git_prChecksOk', checks.passing) }));
    }
    parts.push(h('span', { class: 'spacer' }));
    if (webUrl(pr.url)) {
      parts.push(h('a', { class: 'ch-link', href: pr.url, target: '_blank', rel: 'noopener noreferrer', title: pr.title || pr.url }, h('span', { text: tr('git_open') }), icon('external')));
    }
    el.replaceChildren(...parts);
  }

  // Title and description from the commits the branch adds to its base.
  async function prefill() {
    const status = store.state.status;
    const page = await store.ctx.api.get('git/log', { ws: store.id, limit: 30 });
    const cut = page.findIndex((c) => c.sha === status.mergeBase);
    const commits = cut < 0 ? page.slice(0, status.ahead || 1) : page.slice(0, cut);
    if (commits.length === 1) {
      const detail = await store.commitDetail(commits[0].sha);
      return { title: detail.subject, body: detail.body?.trim() || '' };
    }
    const words = status.branch.replace(/^.*\//, '').replace(/[-_]+/g, ' ').trim();
    return {
      title: words.charAt(0).toUpperCase() + words.slice(1),
      body: commits.filter((c) => (c.parents || []).length < 2).reverse().map((c) => '- ' + c.subject).join('\n'),
    };
  }

  async function createDialog() {
    let defaults = { title: '', body: '' };
    try { defaults = await prefill(); } catch (e) { /* the fields stay empty */ }
    const status = store.state.status;
    const title = h('input', { type: 'text', class: 'ch-input', value: defaults.title, required: true });
    const body = h('textarea', { class: 'ch-input ch-pr-body', rows: '7' });
    body.value = defaults.body;
    const base = h('input', { type: 'text', class: 'ch-input ch-mono', value: baseBranch(), spellcheck: 'false', autocapitalize: 'off' });
    const draft = h('input', { type: 'checkbox' });
    const error = h('div', { hidden: true });
    // The server pushes before creating the pull request when the remote is behind.
    const needsPush = !isPublished(status) || status.ahead > 0;
    const submit = h('button', { type: 'submit', class: 'btn primary', text: tr('git_prCreate') });

    openModal(tr('git_prCreate'), (close) => {
      const form = h('form', { class: 'ask ch-pr-form' },
        h('h2', { text: tr('git_prCreate') }),
        h('label', { class: 'ch-field' }, h('span', { text: tr('git_prTitle') }), title),
        h('label', { class: 'ch-field' }, h('span', { text: tr('git_prBody') }), body),
        h('div', { class: 'ch-field-row' },
          h('label', { class: 'ch-field' }, h('span', { text: tr('git_prBase') }), base),
          h('label', { class: 'ch-check' }, draft, h('span', { text: tr('git_prDraft') }))),
        needsPush ? h('p', { class: 'muted', text: tr('git_prPushFirst', { branch: status.branch }) }) : null,
        error,
        h('div', { class: 'ask-actions' }, h('button', { type: 'button', class: 'btn', text: tr('git_cancel'), onclick: () => close() }), submit));
      const fail = (failure) => {
        const block = failureBlock(tr, failure, { handlers: recoveryHandlers(store), onDismiss: () => { error.hidden = true; } });
        const url = webUrl(failure.url);
        if (url) block.querySelector('.ch-failure-text').after(h('a', { class: 'ch-link', href: url, target: '_blank', rel: 'noopener noreferrer', text: url }));
        error.replaceChildren(block);
        error.hidden = false;
        submit.disabled = false;
        submit.textContent = tr('git_prCreate');
      };
      form.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); form.requestSubmit(); }
      });
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (!title.value.trim()) { title.focus(); return; }
        submit.disabled = true;
        submit.textContent = tr('git_prCreating');
        error.hidden = true;
        const message = splitCommitMessage(joinMessage(title.value, body.value));
        const outcome = await store.actions.createPr({ title: message.subject, body: message.body, base: base.value.trim() || baseBranch(), draft: draft.checked });
        store.state.failure = null;
        if (!outcome.ok) {
          fail(outcome.failure);
          return;
        }
        const created = outcome.value;
        store.state.pr = { number: created.number, url: created.url, state: 'OPEN', isDraft: draft.checked, title: message.subject };
        update();
        store.ctx.ui.toast(tr('git_prCreated', { n: created.number }), 'info');
        close();
        store.loadPr();
      });
      return form;
    }, { className: 'ch-dialog-wide' });
    title.focus();
  }

  return { el, update };
}
