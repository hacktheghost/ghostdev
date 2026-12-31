// Merge control and confirmation dialog for the pull request view.
// Uses the changes panel's split button (.ch-primary-row + .ch-caret) and confirms once before merging.

import { archive } from '../workspaces/actions.js';
import { mergeControlState, mergeErrorInfo, safeWebUrl, shortSha } from '../forge/model.js';
import { copyText, h, icon, openModal, setLabel } from './dom.js';

const METHOD_KEYS = {
  squash: 'git_prSquash',
  merge: 'git_prMergeCommit',
  rebase: 'git_prRebase',
};

const METHOD_SHORT = {
  squash: 'squash',
  merge: 'merge',
  rebase: 'rebase',
};

export function createPrMerge(store, { onOpenConflicts, onRefresh } = {}) {
  const tr = (key, vars = {}) => store.ctx.t(key, vars).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m));
  const el = h('section', { class: 'ch-pr-merge', 'aria-labelledby': 'ch-pr-merge-h-' + store.id });
  const heading = h('h4', { id: 'ch-pr-merge-h-' + store.id, class: 'ch-offscreen', text: tr('git_prMerge') });
  const body = h('div', { class: 'ch-pr-merge-body' });
  el.append(heading, body);

  let autoChecked = false;
  let queued = false;
  let disablingAuto = false;
  let unknownPolls = 0;
  let unknownTimer = null;
  let renderedSig = '';

  const projectId = () => store.workspace.projectId || store.id;
  const methodKey = () => 'mergeMethod.' + projectId();
  const disallowedKey = () => 'mergeDisallowed.' + projectId();

  function allowedMethods() {
    const fromForge = store.state.forge?.mergeMethods;
    const base = Array.isArray(fromForge) && fromForge.length ? fromForge : ['squash', 'merge', 'rebase'];
    const denied = store.ctx.settings.get(disallowedKey()) || [];
    const filtered = base.filter((m) => !denied.includes(m));
    return filtered.length ? filtered : base;
  }

  function currentMethod() {
    const allowed = allowedMethods();
    const saved = store.ctx.settings.get(methodKey());
    if (saved && allowed.includes(saved)) return saved;
    return allowed.includes('squash') ? 'squash' : allowed[0];
  }

  function setMethod(m) {
    store.ctx.settings.set(methodKey(), m);
    renderedSig = '';
    update();
  }

  function disallowMethod(m) {
    const denied = [...new Set([...(store.ctx.settings.get(disallowedKey()) || []), m])];
    store.ctx.settings.set(disallowedKey(), denied);
    renderedSig = '';
    update();
  }

  const providerName = () => store.state.forge?.name || 'GitHub';
  const offline = () => document.documentElement.dataset.live === 'offline';

  function stopUnknownPoll() {
    clearTimeout(unknownTimer);
    unknownTimer = null;
  }

  function scheduleUnknownPoll() {
    if (unknownTimer || unknownPolls >= 5) return;
    unknownTimer = setTimeout(() => {
      unknownTimer = null;
      unknownPolls += 1;
      store.loadPr({ fresh: true });
    }, 2000);
  }

  function openMethodMenu(anchor) {
    const allowed = allowedMethods();
    const chosen = currentMethod();
    const box = anchor.getBoundingClientRect();
    anchor.setAttribute('aria-expanded', 'true');
    store.ctx.ui.menu(
      allowed.map((m) => ({
        label: tr(METHOD_KEYS[m] || 'git_prMerge'),
        checked: m === chosen,
        action: () => setMethod(m),
      })),
      box.right - 220,
      box.top - 4,
    );
    // Reset aria-expanded when the menu closes on next interaction.
    setTimeout(() => anchor.setAttribute('aria-expanded', 'false'), 200);
  }

  async function disableAutoMerge() {
    if (disablingAuto) return;
    disablingAuto = true;
    renderedSig = '';
    update();
    try {
      const res = await store.ctx.api.post('git/pr/auto-merge/disable', { ws: store.id });
      if (res?.pr) store.applyPrUpdate(res.pr);
      else await store.loadPr({ fresh: true });
    } catch (e) {
      store.ctx.ui.toast(e?.error || e?.message || String(e), 'error');
    }
    disablingAuto = false;
    renderedSig = '';
    update();
  }

  function openConfirmDialog(pr, { auto = false, method = currentMethod() } = {}) {
    const title = tr(auto ? 'git_prConfirmAutoTitle' : 'git_prConfirmTitle', { n: pr.number });
    const methodLabel = tr(METHOD_KEYS[method] || 'git_prMerge');
    const archiveBox = h('input', { type: 'checkbox' });
    const archiveLabel = auto ? null : h('label', { class: 'ch-check' }, archiveBox, h('span', { text: tr('git_prArchiveAfter') }));
    const errorHost = h('div', { class: 'ch-pr-merge-err', hidden: true });
    const cancelBtn = h('button', { type: 'button', class: 'btn', text: tr('git_cancel') });
    const okBtn = h('button', { type: 'submit', class: 'btn primary', text: tr(auto ? 'git_prTurnOnAuto' : 'git_prMerge') });
    let running = false;

    const modal = openModal(title, (close) => {
      cancelBtn.addEventListener('click', () => { if (!running) close(); });

      const showError = (err) => {
        const info = mergeErrorInfo(err, { base: pr.base || '', providerName: providerName() });
        const msg = info.key ? tr(info.key, info.vars) : info.raw;
        const actions = [];
        if (info.action === 'refresh') {
          actions.push(h('button', { type: 'button', class: 'btn', text: tr('git_refresh'), onclick: () => { close(); onRefresh?.(); } }));
        } else if (info.action === 'conflicts') {
          actions.push(h('button', { type: 'button', class: 'btn', text: tr('git_aShowConflicts'), onclick: () => { close(); onOpenConflicts?.(); } }));
        } else if (info.action === 'auto' && !auto) {
          actions.push(h('button', { type: 'button', class: 'btn primary', text: tr('git_prTurnOnAuto'), onclick: () => { close(); openConfirmDialog(pr, { auto: true, method }); } }));
        } else if (info.action === 'method') {
          disallowMethod(method);
          actions.push(h('button', { type: 'button', class: 'btn', text: tr('git_prMethod'), onclick: () => { close(); const caret = el.querySelector('.ch-caret'); if (caret) openMethodMenu(caret); } }));
        } else if (info.action === 'settings' && pr.repo) {
          const settingsUrl = safeWebUrl(`https://${pr.repo.host}/${pr.repo.owner}/${pr.repo.name}/settings`);
          if (settingsUrl) {
            actions.push(h('a', { class: 'btn', href: settingsUrl, target: '_blank', rel: 'noopener noreferrer', text: tr('git_prOpenOn', { provider: providerName() }) }));
          }
        } else if (info.action === 'auth') {
          actions.push(h('button', { type: 'button', class: 'btn', text: tr('git_prCopyGhLogin'), onclick: async () => {
            const ok = await copyText('gh auth login');
            store.ctx.ui.toast(tr(ok ? 'git_copied' : 'git_copyFailed'), ok ? 'info' : 'error');
          } }));
          if (typeof store.ctx.showTerminal === 'function') {
            actions.push(h('button', { type: 'button', class: 'btn', text: tr('git_aTerminal'), onclick: () => { close(); store.ctx.showTerminal(); } }));
          }
        } else if (info.action === 'checkAgain') {
          actions.push(h('button', { type: 'button', class: 'btn', text: tr('git_prCheckAgain'), onclick: () => { close(); onRefresh?.(); } }));
        }
        errorHost.replaceChildren(h('div', { class: 'ch-failure', role: 'alert' },
          h('p', { class: 'ch-failure-text', text: msg }),
          actions.length ? h('div', { class: 'ch-failure-actions' }, ...actions) : null));
        errorHost.hidden = false;
      };

      const form = h('form', { class: 'ask' },
        h('h2', { text: title }),
        h('p', { text: tr('git_prConfirmText', { method: methodLabel, head: pr.head || '', base: pr.base || '' }) }),
        pr.headSha ? h('p', { class: 'muted ch-mono', text: tr('git_prConfirmHead', { sha: shortSha(pr.headSha) }) }) : null,
        archiveLabel,
        h('p', { class: 'muted', text: tr('git_prBranchKept', { provider: providerName() }) }),
        errorHost,
        h('div', { class: 'ask-actions' }, cancelBtn, okBtn));

      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (running) return;
        running = true;
        okBtn.disabled = true;
        cancelBtn.disabled = true;
        okBtn.textContent = tr('git_prMerging');
        errorHost.hidden = true;
        try {
          const payload = { ws: store.id, method, ...(auto ? { auto: true } : {}), ...(pr.headSha ? { sha: pr.headSha } : {}) };
          const res = await store.ctx.api.post('git/pr/merge', payload);
          queued = !!res.queued;
          autoChecked = false;
          if (res.pr) store.applyPrUpdate(res.pr);
          else await store.loadPr({ fresh: true });
          close(res);
          if (res.merged) {
            store.ctx.ui.toast(tr('git_prMergedToast', { n: pr.number, base: pr.base || '' }), 'info');
            if (archiveBox.checked) archive(store.id);
            else requestAnimationFrame(() => el.querySelector('button')?.focus({ preventScroll: true }));
          }
        } catch (err) {
          running = false;
          okBtn.disabled = false;
          cancelBtn.disabled = false;
          okBtn.textContent = tr(auto ? 'git_prTurnOnAuto' : 'git_prMerge');
          showError(err);
        }
      });

      return form;
    }, { small: true });

    // Focus starts on Cancel (merging cannot be undone from the app).
    cancelBtn.focus();
    return modal.done;
  }

  function update() {
    const pr = store.state.pr;
    if (!pr) {
      stopUnknownPoll();
      el.hidden = true;
      return;
    }
    el.hidden = false;
    const status = store.state.status;
    const state = mergeControlState(pr, { autoChecked, queued, status });
    if (state.mode === 'unknown') scheduleUnknownPoll();
    else { stopUnknownPoll(); unknownPolls = 0; }

    const method = currentMethod();
    const isOffline = offline();
    const sig = JSON.stringify([
      state, method, autoChecked, disablingAuto, isOffline, unknownPolls >= 5,
      pr.number, pr.base, pr.headSha, pr.autoMerge, pr.url, store.state.busy,
    ]);
    if (sig === renderedSig) return;
    renderedSig = sig;

    const nodes = [];

    // Local warnings (unpushed commits, uncommitted files)
    for (const w of state.warnings) {
      nodes.push(h('p', { class: 'ch-pr-merge-warn' },
        h('span', { text: tr(w.key, w.vars) }),
        w.push ? h('button', { type: 'button', class: 'ch-link', text: tr('git_pushAction'), disabled: !!store.state.busy || isOffline, onclick: () => store.actions.push() }) : null));
    }

    if (state.mode === 'merged') {
      nodes.push(
        h('p', { class: 'ch-pr-merge-line', text: tr('git_prNextMerged', { base: pr.base || '' }) }),
        h('div', { class: 'ch-pr-merge-actions' },
          h('button', { type: 'button', class: 'btn', text: tr('git_prArchive'), onclick: () => archive(store.id) }),
          h('button', { type: 'button', class: 'btn', text: tr('git_prFetchBase', { base: pr.base || '' }), disabled: !!store.state.busy, onclick: () => store.actions.fetch() })));
      body.replaceChildren(...nodes);
      return;
    }

    if (state.mode === 'closed') {
      nodes.push(h('p', { class: 'ch-pr-merge-line muted', text: tr('git_prNextClosed') }));
      body.replaceChildren(...nodes);
      return;
    }

    if (state.mode === 'autoOn') {
      const m = pr.autoMerge?.method || method;
      const by = pr.autoMerge?.by || '';
      nodes.push(
        h('button', { type: 'button', class: 'btn wide', text: tr('git_prAutoOff'), disabled: disablingAuto || isOffline, onclick: () => disableAutoMerge() }),
        h('p', { class: 'ch-pr-merge-line muted', text: tr('git_prAutoOn', { method: METHOD_SHORT[m] || m, by }) }));
      body.replaceChildren(...nodes);
      return;
    }

    if (state.mode === 'conflicts') {
      nodes.push(
        h('button', { type: 'button', class: 'btn wide', text: tr('git_prResolve'), disabled: !!store.state.busy, onclick: async () => {
          await store.actions.updateFromBase('merge');
          onOpenConflicts?.();
        } }),
        h('p', { class: 'ch-pr-merge-line ch-pr-warn-note', text: tr('git_prConflictsLine', { base: pr.base || '' }) }));
      body.replaceChildren(...nodes);
      return;
    }

    if (state.mode === 'behind') {
      nodes.push(
        h('button', { type: 'button', class: 'btn wide', text: tr('git_prUpdate', { base: pr.base || '' }), disabled: !!store.state.busy, onclick: () => store.actions.updateFromBase('merge') }),
        h('p', { class: 'ch-pr-merge-line muted', text: tr('git_prBehindLine', { base: pr.base || '' }) }));
      body.replaceChildren(...nodes);
      return;
    }

    const hintId = 'ch-pr-merge-hint-' + store.id;
    const descId = 'ch-pr-merge-desc-' + store.id;

    if (state.showCheckbox && store.state.forge?.capabilities?.includes('autoMerge') !== false) {
      const box = h('input', { type: 'checkbox', 'aria-describedby': state.suggestAuto ? hintId : null });
      box.checked = autoChecked;
      box.disabled = isOffline;
      box.addEventListener('change', () => {
        autoChecked = box.checked;
        renderedSig = '';
        update();
      });
      nodes.push(h('label', { class: 'ch-check ch-pr-auto-check' }, box, h('span', { text: tr('git_prAuto') })));
      if (state.suggestAuto) nodes.push(h('p', { id: hintId, class: 'ch-pr-merge-hint muted', text: tr('git_prAutoHint') }));
    }

    const label = state.mode === 'unknown' ? tr('git_prChecking')
      : state.mode === 'queued' ? tr('git_prQueued')
        : autoChecked && state.showCheckbox ? tr('git_prAutoButton', { method: METHOD_SHORT[method] || method })
          : tr(METHOD_KEYS[method] || 'git_prMerge');

    const disabled = state.buttonDisabled || isOffline;
    const primaryBtn = h('button', {
      type: 'button',
      class: 'btn ch-primary' + (!disabled ? ' primary' : ''),
      'aria-disabled': disabled ? 'true' : null,
      'aria-describedby': descId,
      onclick: () => {
        if (disabled) return;
        openConfirmDialog(pr, { auto: autoChecked && state.showCheckbox, method });
      },
    }, h('span', { text: label }));

    const caretBtn = h('button', {
      type: 'button',
      class: 'btn ch-caret' + (!disabled ? ' primary' : ''),
      hidden: !state.showCaret,
      disabled: isOffline,
      'aria-haspopup': 'menu',
      'aria-expanded': 'false',
      onclick: () => openMethodMenu(caretBtn),
    }, icon('down'));
    setLabel(caretBtn, tr('git_prMethod'));

    nodes.push(h('div', { class: 'ch-primary-row' }, primaryBtn, caretBtn));

    // Explanatory line under the button
    if (state.mode === 'draft') {
      const url = safeWebUrl(pr.url);
      nodes.push(h('p', { id: descId, class: 'ch-pr-merge-line muted' },
        h('span', { text: tr('git_prDraftLine', { provider: providerName() }) }),
        url ? h('a', { class: 'ch-link', href: url, target: '_blank', rel: 'noopener noreferrer', text: tr('git_prOpenOn', { provider: providerName() }) }) : null));
    } else if (state.mode === 'unknown') {
      nodes.push(h('p', { id: descId, class: 'ch-pr-merge-line muted' },
        unknownPolls >= 5
          ? h('button', { type: 'button', class: 'ch-link', text: tr('git_prCheckAgain'), onclick: () => { unknownPolls = 0; onRefresh?.(); } })
          : h('span', { text: tr('git_prNextUnknown') })));
    } else if (state.mode === 'queued') {
      nodes.push(h('p', { id: descId, class: 'ch-pr-merge-line muted', text: tr('git_prQueued') }));
    } else if (state.unstable) {
      nodes.push(h('p', { id: descId, class: 'ch-pr-merge-line muted', text: tr('git_prUnstable') }));
    } else if (state.reasons.length) {
      const listText = state.reasons.map((r) => tr(r.key, r.vars)).join(', ');
      nodes.push(h('p', { id: descId, class: 'ch-pr-merge-line muted', text: state.mode === 'pending' ? listText + '.' : tr('git_prBlocked', { reasons: listText }) }));
    }

    body.replaceChildren(...nodes);
  }

  return {
    el,
    update,
    destroy() {
      stopUnknownPoll();
    },
  };
}
