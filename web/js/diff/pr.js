// The pull request footer line: a compact summary button that opens the pull request view,
// or a button to create a pull request when the branch has none.

import { prTabSummary, safeWebUrl } from '../forge/model.js';
import { failureBlock } from './commit.js';
import { h, icon, openModal } from './dom.js';
import { recoveryHandlers } from './recover.js';
import { isPublished, joinMessage, splitCommitMessage } from './state.js';

const STATE_LABEL = { open: 'git_prOpen', merged: 'git_prMerged', closed: 'git_prClosed' };

export function createPrRow(store, { onOpenView } = {}) {
  const tr = (key, vars = {}) => store.ctx.t(key, vars).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m));
  const el = h('div', { class: 'ch-pr', hidden: true });
  let rendered = '';

  const baseBranch = () => String(store.baseRef() || '').replace(/^(?:refs\/remotes\/)?origin\//, '');

  function update() {
    const status = store.state.status;
    const forge = store.state.forge;
    const pr = store.state.pr;
    const hasForge = forge ? !!forge.provider : status?.github !== false;
    const eligible = !!status?.branch && hasForge && status.branch !== baseBranch() && !status.operation;
    if (eligible && pr === undefined && !store.state.prLoading && !store.state.prError && forge?.available !== false) {
      store.loadPr();
    }
    const sig = JSON.stringify([eligible, forge?.provider, forge?.available, forge?.signedIn, pr === undefined ? 'unknown' : pr, status?.branch, store.state.busy === 'pr']);
    if (sig === rendered) return;
    rendered = sig;
    if (!eligible || pr === undefined || forge?.available === false || forge?.signedIn === false) {
      el.hidden = true;
      el.replaceChildren();
      return;
    }
    el.hidden = false;
    if (!pr) {
      el.replaceChildren(h('button', { type: 'button', class: 'ch-link', onclick: () => createDialog() }, icon('branch'), h('span', { text: tr('git_prCreate') })));
      return;
    }
    const summary = prTabSummary(pr);
    const stateKey = pr.draft ? 'git_prDraftState' : (STATE_LABEL[String(pr.state || 'open').toLowerCase()] || 'git_prOpen');
    const summaryParts = [
      h('span', { class: 'ch-pr-number', text: '#' + pr.number }),
      h('span', { class: 'chip', text: tr(stateKey) }),
    ];
    if (summary && ['fail', 'pending', 'pass'].includes(summary.mark)) {
      const cls = summary.mark === 'fail' ? 'ch-check-fail' : summary.mark === 'pending' ? 'ch-check-run' : 'ch-check-ok';
      summaryParts.push(h('span', { class: cls, text: tr(summary.key, summary.vars) }));
    }
    const openBtn = h('button', { type: 'button', class: 'ch-pr-summary-btn', onclick: () => onOpenView?.() }, ...summaryParts);
    const url = safeWebUrl(pr.url);
    const ext = url
      ? h('a', { class: 'ch-link ch-pr-ext-link', href: url, target: '_blank', rel: 'noopener noreferrer', title: pr.title || pr.url }, h('span', { text: tr('git_open') }), icon('external'))
      : null;
    el.replaceChildren(openBtn, h('span', { class: 'spacer' }), ...(ext ? [ext] : []));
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
        const url = safeWebUrl(failure.url);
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
        store.applyPrUpdate({
          number: created.number,
          url: created.url,
          state: 'open',
          draft: draft.checked,
          title: message.subject,
          head: status.branch,
          base: base.value.trim() || baseBranch(),
          checks: { passing: 0, failing: 0, pending: 0, total: 0, truncated: false, items: [] },
          reviews: [],
        });
        update();
        store.ctx.ui.toast(tr('git_prCreated', { n: created.number }), 'info');
        close();
        store.loadPr({ fresh: true });
      });
      return form;
    }, { className: 'ch-dialog-wide' });
    title.focus();
  }

  return { el, update, openCreateDialog: createDialog };
}
