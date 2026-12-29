// Pull request view inside the changes panel: header, next step, checks with expandable job logs,
// reviews & threads, send-to-agent actions, sticky merge control, and all empty/error states.

import {
  checkDisplayName,
  checkDuration,
  extractCheckLogs,
  nextStep,
  safeWebUrl,
  unresolvedCommentCount,
} from '../forge/model.js';
import { copyText, h, icon, isShown, relativeTime, setLabel } from './dom.js';
import { failureBlock } from './commit.js';
import { readFailure } from './failures.js';
import { recoveryHandlers } from './recover.js';
import { openSendDialog } from './prsend.js';
import { createPrMerge } from './prmerge.js';

const POLL_PENDING_MS = 20_000;
const RATE_LIMIT_PAUSE_MS = 60_000;
const GH_INSTALL_URL = 'https://cli.github.com';

const STATE_CHIP = {
  open: 'git_prOpen',
  merged: 'git_prMerged',
  closed: 'git_prClosed',
};

const REVIEW_STATE_LABEL = {
  approved: 'git_prApproved',
  changes_requested: 'git_prChangesRequested',
  commented: 'git_prCommented',
  dismissed: 'git_prDismissed',
};

const DECISION_LABEL = {
  approved: 'git_prApproved',
  changes_requested: 'git_prChangesRequested',
  review_required: 'git_prReviewRequired',
};

const lang = () => document.documentElement.lang || undefined;

function timeNode(iso, labelText) {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const abs = new Intl.DateTimeFormat(lang(), { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(ms));
  return h('time', { datetime: new Date(ms).toISOString(), title: abs, text: labelText || relativeTime(ms, lang()) });
}

function listKeyboard(listEl, onOpen) {
  listEl.addEventListener('keydown', (e) => {
    const items = [...listEl.querySelectorAll('[data-row-focus="1"]')];
    const i = items.indexOf(document.activeElement);
    if (i < 0) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); items[(i + 1) % items.length]?.focus(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); items[(i - 1 + items.length) % items.length]?.focus(); }
    else if (e.key === 'Home') { e.preventDefault(); items[0]?.focus(); }
    else if (e.key === 'End') { e.preventDefault(); items[items.length - 1]?.focus(); }
    else if (e.key === 'ArrowRight') {
      const btn = items[i];
      if (btn.getAttribute('aria-expanded') === 'false') { e.preventDefault(); btn.click(); }
    } else if (e.key === 'ArrowLeft') {
      const btn = items[i];
      if (btn.getAttribute('aria-expanded') === 'true') { e.preventDefault(); btn.click(); }
    } else if ((e.key === 'o' || e.key === 'O') && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const href = items[i].dataset.url;
      if (href) { e.preventDefault(); onOpen?.(href); }
    }
  });
}

export function createPrView(store, { onCreatePr, onOpenDiffLine, onOpenConflicts } = {}) {
  const tr = (key, vars = {}) => store.ctx.t(key, vars).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m));
  const el = h('div', { class: 'ch-pr-view' });
  const scroll = h('div', { class: 'ch-pr-scroll' });
  const merge = createPrMerge(store, {
    onOpenConflicts,
    onRefresh: () => store.loadPr({ fresh: true }),
  });
  el.append(scroll, merge.el);

  let active = false;
  let pollTimer = null;
  let rateLimitedUntil = 0;
  let loadingTimer = null;
  let showLoading = false;

  // Ephemeral UI state preserved across refreshes.
  const expandedChecks = new Set(); // index of failing check -> open
  let checkLogs = null; // Map(index -> text) loaded on demand
  let checkLogsSha = '';
  let checkLogsLoading = false;
  let passedOpen = false;
  const expandedReviews = new Set();
  const expandedThreads = new Set();
  let resolvedOpen = false;

  let preparingChecks = false;
  let preparingChecksSlow = false;
  let preparingComments = false;
  let checksSendError = null;
  let commentsSendError = null;
  let checksSent = null; // { time, items, sig }
  let commentsSent = null; // { time, items, sig }

  let lastNextStepText = '';
  const nextStepBanner = h('div', { class: 'in-banner ch-pr-next', role: 'status' });

  const providerName = () => store.state.forge?.name || 'GitHub';
  const baseBranch = () => String(store.baseRef() || '').replace(/^(?:refs\/remotes\/)?origin\//, '');
  const offline = () => document.documentElement.dataset.live === 'offline';

  function copyCommand(cmd) {
    copyText(cmd).then((ok) => {
      store.ctx.ui.toast(tr(ok ? 'git_copied' : 'git_copyFailed'), ok ? 'info' : 'error');
    });
  }

  function schedulePendingPoll() {
    clearTimeout(pollTimer);
    pollTimer = null;
    if (!active || document.hidden || !isShown(el)) return;
    const pr = store.state.pr;
    if (!pr || !(pr.checks?.pending > 0)) return;
    const wait = Math.max(POLL_PENDING_MS, rateLimitedUntil - Date.now());
    pollTimer = setTimeout(() => {
      pollTimer = null;
      if (active && !document.hidden && isShown(el) && Date.now() >= rateLimitedUntil) {
        store.loadPr({ fresh: true });
      }
    }, wait);
  }

  function onVisibility() {
    if (!document.hidden && active) schedulePendingPoll();
  }
  document.addEventListener('visibilitychange', onVisibility);

  async function ensureCheckLogs(pr) {
    const sha = pr.headSha || String(pr.number);
    if (checkLogs && checkLogsSha === sha) return;
    if (checkLogsLoading) return;
    checkLogsLoading = true;
    render();
    try {
      const res = await store.ctx.api.get('git/pr/prompt/checks', { ws: store.id });
      checkLogs = extractCheckLogs(res.text, res.checks || []);
      checkLogsSha = sha;
    } catch (e) {
      checkLogs = new Map();
      checkLogsSha = sha;
    }
    checkLogsLoading = false;
    render();
  }

  async function sendChecks() {
    if (preparingChecks) return;
    preparingChecks = true;
    preparingChecksSlow = false;
    checksSendError = null;
    const slowTimer = setTimeout(() => { preparingChecksSlow = true; render(); }, 2000);
    render();
    try {
      const prompt = await store.ctx.api.get('git/pr/prompt/checks', { ws: store.id });
      clearTimeout(slowTimer);
      preparingChecks = false;
      preparingChecksSlow = false;
      if (prompt.count === 0) {
        store.ctx.ui.toast(tr(prompt.pending > 0 ? 'git_prStillRunning' : 'git_prNoFailures'), 'info');
        store.loadPr({ fresh: true });
        render();
        return;
      }
      const pr = store.state.pr;
      const sig = JSON.stringify(pr?.checks?.items?.filter((c) => c.state === 'failing').map((c) => [c.name, c.conclusion]));
      // Also warm the per-check log cache from this response.
      if (pr) {
        checkLogs = extractCheckLogs(prompt.text, prompt.checks || []);
        checkLogsSha = pr.headSha || String(pr.number);
      }
      render();
      await openSendDialog(store, {
        kind: 'checks',
        prompt,
        pr,
        onSent: ({ time, items }) => {
          checksSent = { time, items, sig };
          render();
        },
      });
    } catch (e) {
      clearTimeout(slowTimer);
      preparingChecks = false;
      preparingChecksSlow = false;
      const f = readFailure('pr', e);
      f.message = e?.code === 'forge.auth' ? tr('git_prSignedOut') : (e?.error || e?.message || String(e));
      if (e?.code === 'forge.auth') f.flags.auth = true;
      f.retry = () => sendChecks();
      checksSendError = f;
      render();
    }
  }

  async function sendComments() {
    if (preparingComments) return;
    preparingComments = true;
    commentsSendError = null;
    render();
    try {
      const prompt = await store.ctx.api.get('git/pr/prompt/comments', { ws: store.id });
      preparingComments = false;
      if (prompt.count === 0) {
        store.ctx.ui.toast(tr('git_prNoComments'), 'info');
        store.loadPr({ fresh: true });
        render();
        return;
      }
      const pr = store.state.pr;
      const sig = String(unresolvedCommentCount(pr, store.state.prThreads));
      render();
      await openSendDialog(store, {
        kind: 'comments',
        prompt,
        pr,
        onSent: ({ time, items }) => {
          commentsSent = { time, items, sig };
          render();
        },
      });
    } catch (e) {
      preparingComments = false;
      const f = readFailure('pr', e);
      f.message = e?.code === 'forge.auth' ? tr('git_prSignedOut') : (e?.error || e?.message || String(e));
      if (e?.code === 'forge.auth') f.flags.auth = true;
      f.retry = () => sendComments();
      commentsSendError = f;
      render();
    }
  }

  function statePanel(text, { detail = '', actions = [] } = {}) {
    return h('div', { class: 'in-state ch-pr-state', role: 'status' },
      h('p', { text }),
      detail ? h('p', { class: 'muted', text: detail }) : null,
      actions.length ? h('div', { class: 'in-state-actions' }, ...actions) : null);
  }

  function renderHeader(pr) {
    const url = safeWebUrl(pr.url);
    const chipKey = pr.draft ? 'git_prDraftState' : (STATE_CHIP[pr.state] || 'git_prOpen');
    const chipCls = 'chip' + (pr.state === 'merged' ? ' is-merged' : pr.state === 'closed' ? ' is-closed' : '');
    const openBtn = url
      ? h('a', { class: 'iconbtn ch-pr-ext', href: url, target: '_blank', rel: 'noopener noreferrer', 'aria-label': tr('git_prOpenOn', { provider: providerName() }), title: tr('git_prOpenOn', { provider: providerName() }) }, icon('external'))
      : null;
    const updated = pr.updatedAt ? timeNode(pr.updatedAt, tr('git_prUpdated', { time: relativeTime(Date.parse(pr.updatedAt), lang()) })) : null;
    return h('header', { class: 'ch-pr-header' },
      h('div', { class: 'ch-pr-title-row' },
        h('h3', { class: 'ch-pr-title', title: pr.title || '', text: pr.title || ('#' + pr.number) }),
        openBtn),
      h('div', { class: 'ch-pr-meta' },
        h('span', { class: chipCls, text: tr(chipKey) }),
        pr.crossRepository ? h('span', { class: 'chip', text: tr('git_prFork') }) : null,
        h('span', { class: 'ch-pr-branches ch-mono', text: `${pr.head || ''} → ${pr.base || ''}` }),
        pr.author ? h('span', { class: 'muted', text: pr.author }) : null,
        updated ? h('span', { class: 'muted' }, updated) : null));
  }

  function renderNextStep(pr, threads) {
    const step = nextStep(pr, threads, { providerName: providerName() });
    if (!step) return null;
    const line1 = tr(step.key, step.vars);
    const line2 = step.second ? tr('git_prThen', { next: tr(step.second.key, step.second.vars).replace(/^[A-ZÁÉÍÓÚ]/, (c) => c.toLowerCase()) }) : '';
    const combined = line1 + '\n' + line2;
    nextStepBanner.className = 'in-banner ch-pr-next' + (step.rail === 'calm' ? ' is-calm' : step.rail === 'danger' ? ' is-bad' : step.rail === 'accent' ? ' is-ready' : step.rail === 'none' ? ' is-plain' : '');
    if (combined !== lastNextStepText) {
      lastNextStepText = combined;
      nextStepBanner.replaceChildren(
        h('p', { class: 'ch-pr-next-main', text: line1 }),
        line2 ? h('p', { class: 'ch-pr-next-sub muted', text: line2 }) : null);
    }
    return nextStepBanner;
  }

  function checkMark(state) {
    if (state === 'failing') return h('span', { class: 'ch-pr-mark is-fail' }, icon('x'), h('span', { class: 'ch-offscreen', text: tr('git_prStateFail') }));
    if (state === 'pending') return h('span', { class: 'ch-pr-mark is-pending' }, h('span', { class: 'ch-pr-spinner', 'aria-hidden': 'true' }), h('span', { class: 'ch-offscreen', text: tr('git_prStatePending') }));
    return h('span', { class: 'ch-pr-mark is-pass' }, icon('check'), h('span', { class: 'ch-offscreen', text: tr('git_prStatePass') }));
  }

  function renderCheckRow(check, failIdx, pr) {
    const name = checkDisplayName(check);
    const statusWord = check.conclusion || check.status || '';
    const dur = checkDuration(check.startedAt, check.completedAt);
    const url = safeWebUrl(check.url);
    const expandable = check.state === 'failing' && !!check.job;
    const isOpen = expandable && expandedChecks.has(failIdx);

    const accessible = [check.state, name, statusWord, dur].filter(Boolean).join(', ');
    const openLink = url
      ? h('a', { class: 'iconbtn ch-mini ch-pr-row-ext', href: url, target: '_blank', rel: 'noopener noreferrer', 'aria-label': tr('git_prOpenOn', { provider: providerName() }), title: tr('git_prOpenOn', { provider: providerName() }), onclick: (e) => e.stopPropagation() }, icon('external'))
      : null;

    const mainContent = [
      checkMark(check.state),
      h('span', { class: 'ch-pr-check-name', title: name, text: name }),
      h('span', { class: 'ch-pr-check-sub' },
        statusWord ? h('span', { class: 'ch-pr-check-status muted', text: statusWord }) : null,
        dur ? h('span', { class: 'ch-pr-check-dur muted', text: dur }) : null),
    ];

    let rowHead;
    if (expandable) {
      rowHead = h('div', { class: 'ch-pr-check-row' },
        h('button', {
          type: 'button',
          class: 'ch-pr-check-btn',
          'data-row-focus': '1',
          'data-url': url || '',
          'aria-expanded': String(isOpen),
          'aria-label': accessible,
          onclick: () => {
            if (expandedChecks.has(failIdx)) expandedChecks.delete(failIdx);
            else {
              expandedChecks.add(failIdx);
              ensureCheckLogs(pr);
            }
            render();
          },
        }, ...mainContent, icon(isOpen ? 'down' : 'right', 'ch-pr-twisty')),
        openLink);
    } else {
      rowHead = h('div', { class: 'ch-pr-check-row is-static', tabindex: '0', 'data-row-focus': '1', 'data-url': url || '', 'aria-label': accessible },
        ...mainContent, openLink);
    }

    let logBox = null;
    if (isOpen) {
      const sha = pr.headSha || String(pr.number);
      if (checkLogsLoading && checkLogsSha !== sha) {
        logBox = h('p', { class: 'ch-pr-log-state muted', text: tr('git_loading') });
      } else {
        const text = checkLogs?.get(failIdx);
        logBox = text
          ? h('pre', { class: 'ch-pr-log', tabindex: '0', 'aria-label': tr('git_prLogOf', { name }), text })
          : h('p', { class: 'ch-pr-log-state muted', text: tr('git_prNoLog', { provider: providerName() }) });
      }
    }

    return h('li', { class: 'ch-pr-check-item' }, rowHead, logBox);
  }

  function renderChecksSection(pr) {
    const checks = pr.checks || { passing: 0, failing: 0, pending: 0, total: 0, items: [] };
    const headId = 'ch-pr-checks-h-' + store.id;
    const isOffline = offline();
    const failSig = JSON.stringify((checks.items || []).filter((c) => c.state === 'failing').map((c) => [c.name, c.conclusion]));
    if (checksSent && checksSent.sig !== failSig) checksSent = null;

    const sendBtn = checks.failing > 0
      ? h('button', {
        type: 'button',
        class: 'btn rv-send ch-pr-action',
        disabled: preparingChecks || isOffline,
        onclick: () => sendChecks(),
        text: preparingChecks ? tr('git_prPreparing') : tr('git_prSendChecks'),
      })
      : null;

    const section = h('section', { class: 'ch-pr-section', 'aria-labelledby': headId },
      h('div', { class: 'ch-pr-sec-head' },
        h('h4', { id: headId, text: tr('git_prChecks') }),
        sendBtn));

    if (preparingChecks && preparingChecksSlow) {
      section.append(h('p', { class: 'ch-pr-sub-note muted', role: 'status', text: tr('git_prReadingLogs') }));
    }
    if (checksSendError) {
      section.append(failureBlock(tr, checksSendError, {
        handlers: recoveryHandlers(store),
        onDismiss: () => { checksSendError = null; render(); },
      }));
    }
    if (checksSent) {
      section.append(h('p', { class: 'ch-sent muted', text: tr('git_prSentLine', { time: checksSent.time, items: checksSent.items }) }));
    }

    if (!checks.total) {
      section.append(h('p', { class: 'ch-pr-empty muted', text: tr('git_prNoChecks') }));
      return section;
    }

    section.append(h('p', {
      class: 'ch-pr-counts muted',
      text: tr('git_prChecksCounts', { failing: checks.failing || 0, pending: checks.pending || 0, passing: checks.passing || 0 }),
    }));

    const items = checks.items || [];
    const activeItems = items.filter((c) => c.state !== 'passing');
    const passingItems = items.filter((c) => c.state === 'passing');
    const list = h('ul', { class: 'ch-pr-list' });
    listKeyboard(list, (href) => window.open(href, '_blank', 'noopener,noreferrer'));

    let failIdx = 0;
    for (const c of activeItems) {
      const idx = c.state === 'failing' ? failIdx++ : -1;
      list.append(renderCheckRow(c, idx, pr));
    }
    if (activeItems.length) section.append(list);

    if (passingItems.length) {
      const toggle = h('button', {
        type: 'button',
        class: 'ch-pr-fold',
        'aria-expanded': String(passedOpen),
        onclick: () => { passedOpen = !passedOpen; render(); },
      }, icon(passedOpen ? 'down' : 'right'), h('span', { text: tr(passingItems.length === 1 ? 'git_prPassed1' : 'git_prPassed', { n: passingItems.length }) }));
      section.append(toggle);
      if (passedOpen) {
        const passList = h('ul', { class: 'ch-pr-list ch-pr-list-pass' });
        listKeyboard(passList, (href) => window.open(href, '_blank', 'noopener,noreferrer'));
        for (const c of passingItems) passList.append(renderCheckRow(c, -1, pr));
        section.append(passList);
      }
    }

    if (checks.truncated) {
      section.append(h('p', { class: 'ch-pr-sub-note muted', text: tr('git_prChecksCut', { n: items.length || 200 }) }));
    }
    return section;
  }

  function renderThreadItem(thread) {
    const isOpen = expandedThreads.has(thread.id);
    const where = thread.path ? `${thread.path}${thread.line ? ':' + thread.line : ''}` : tr('git_prGeneral');
    const first = thread.comments?.[0];
    const url = safeWebUrl(thread.url || first?.url);
    const openLink = url
      ? h('a', { class: 'iconbtn ch-mini ch-pr-row-ext', href: url, target: '_blank', rel: 'noopener noreferrer', 'aria-label': tr('git_prOpenOn', { provider: providerName() }), title: tr('git_prOpenOn', { provider: providerName() }), onclick: (e) => e.stopPropagation() }, icon('external'))
      : null;

    const btn = h('button', {
      type: 'button',
      class: 'ch-pr-thread-btn',
      'data-row-focus': '1',
      'data-url': url || '',
      'aria-expanded': String(isOpen),
      onclick: () => {
        if (expandedThreads.has(thread.id)) expandedThreads.delete(thread.id);
        else expandedThreads.add(thread.id);
        render();
      },
    },
    h('span', { class: 'ch-pr-thread-where' },
      h('bdi', { class: 'ch-mono', text: where }),
      first?.author ? h('span', { class: 'muted', text: first.author }) : null,
      thread.outdated ? h('span', { class: 'chip warn', text: tr('git_prOutdated') }) : null),
    first?.body ? h('span', { class: 'ch-pr-thread-preview', text: first.body }) : null);

    const row = h('div', { class: 'ch-pr-thread-head' }, btn, openLink);
    let expanded = null;
    if (isOpen) {
      const comments = (thread.comments || []).map((c) => h('div', { class: 'ch-pr-thread-comment' },
        h('div', { class: 'ch-pr-thread-cmeta muted' },
          h('strong', { text: c.author || '' }),
          c.at ? timeNode(c.at) : null),
        h('p', { class: 'ch-pr-thread-cbody', text: c.body || '' })));
      const showDiffBtn = !thread.outdated && thread.path && onOpenDiffLine
        ? h('button', { type: 'button', class: 'ch-link', text: tr('git_prShowInDiff'), onclick: () => onOpenDiffLine(thread.path, thread.line) })
        : null;
      expanded = h('div', { class: 'ch-pr-thread-body' }, ...comments, showDiffBtn);
    }

    return h('li', { class: 'ch-pr-thread' + (thread.resolved ? ' is-resolved' : '') }, row, expanded);
  }

  function renderReviewSection(pr, threads, partial) {
    const headId = 'ch-pr-review-h-' + store.id;
    const isOffline = offline();
    const commentCount = unresolvedCommentCount(pr, threads);
    if (commentsSent && commentsSent.sig !== String(commentCount)) commentsSent = null;

    const sendBtn = commentCount > 0
      ? h('button', {
        type: 'button',
        class: 'btn rv-send ch-pr-action',
        disabled: preparingComments || isOffline,
        onclick: () => sendComments(),
        text: preparingComments ? tr('git_prPreparing') : tr(commentCount === 1 ? 'git_prSendComments1' : 'git_prSendComments', { n: commentCount }),
      })
      : null;

    const section = h('section', { class: 'ch-pr-section', 'aria-labelledby': headId },
      h('div', { class: 'ch-pr-sec-head' },
        h('h4', { id: headId, text: tr('git_prReview') }),
        sendBtn));

    if (commentsSendError) {
      section.append(failureBlock(tr, commentsSendError, {
        handlers: recoveryHandlers(store),
        onDismiss: () => { commentsSendError = null; render(); },
      }));
    }
    if (commentsSent) {
      section.append(h('p', { class: 'ch-sent muted', text: tr('git_prSentLine', { time: commentsSent.time, items: commentsSent.items }) }));
    }

    if (pr.review && DECISION_LABEL[pr.review]) {
      section.append(h('p', { class: 'ch-pr-decision' + (pr.review === 'changes_requested' ? ' is-warn' : pr.review === 'approved' ? ' is-good' : ''), text: tr(DECISION_LABEL[pr.review]) }));
    }

    const reviews = pr.reviews || [];
    for (let i = 0; i < reviews.length; i += 1) {
      const r = reviews[i];
      const key = `${r.author}:${r.at || i}`;
      const isOpen = expandedReviews.has(key);
      const bodyText = String(r.body || '').trim();
      const longBody = bodyText.length > 160 || bodyText.split('\n').length > 3;
      section.append(h('div', { class: 'ch-pr-reviewer' },
        h('div', { class: 'ch-pr-reviewer-meta' },
          h('strong', { text: r.author || '' }),
          h('span', { class: 'muted', text: tr(REVIEW_STATE_LABEL[r.state] || 'git_prCommented') }),
          r.at ? h('span', { class: 'muted' }, timeNode(r.at)) : null),
        bodyText ? h('p', { class: 'ch-pr-reviewer-body' + (isOpen ? ' is-open' : ''), text: bodyText }) : null,
        longBody ? h('button', {
          type: 'button',
          class: 'ch-link',
          text: tr(isOpen ? 'git_prShowLess' : 'git_prShowMore'),
          onclick: () => {
            if (isOpen) expandedReviews.delete(key);
            else expandedReviews.add(key);
            render();
          },
        }) : null));
    }

    const threadsFailed = (partial || []).some((p) => p.part === 'threads');
    if (threadsFailed) {
      section.append(h('p', { class: 'ch-pr-partial' },
        h('span', { class: 'muted', text: tr('git_prThreadsFailed') }),
        h('button', { type: 'button', class: 'ch-link', text: tr('git_retry'), onclick: () => store.loadPr({ fresh: true }) })));
    } else if (threads?.items?.length) {
      const openThreads = threads.items.filter((t) => !t.resolved);
      const resolvedThreads = threads.items.filter((t) => t.resolved);
      if (openThreads.length) {
        section.append(h('p', { class: 'ch-pr-threads-label muted', text: tr(openThreads.length === 1 ? 'git_prUnresolved1' : 'git_prUnresolved', { n: openThreads.length }) }));
        const list = h('ul', { class: 'ch-pr-list ch-pr-threads' });
        listKeyboard(list, (href) => window.open(href, '_blank', 'noopener,noreferrer'));
        for (const t of openThreads) list.append(renderThreadItem(t));
        section.append(list);
      }
      if (resolvedThreads.length) {
        const toggle = h('button', {
          type: 'button',
          class: 'ch-pr-fold',
          'aria-expanded': String(resolvedOpen),
          onclick: () => { resolvedOpen = !resolvedOpen; render(); },
        }, icon(resolvedOpen ? 'down' : 'right'), h('span', { text: tr(resolvedThreads.length === 1 ? 'git_prResolved1' : 'git_prResolved', { n: resolvedThreads.length }) }));
        section.append(toggle);
        if (resolvedOpen) {
          const list = h('ul', { class: 'ch-pr-list ch-pr-threads' });
          listKeyboard(list, (href) => window.open(href, '_blank', 'noopener,noreferrer'));
          for (const t of resolvedThreads) list.append(renderThreadItem(t));
          section.append(list);
        }
      }
    }

    if (!reviews.length && !threads?.items?.length && !threadsFailed && !pr.review) {
      section.append(h('p', { class: 'ch-pr-empty muted', text: tr('git_prNoReviews') }));
    }

    return section;
  }

  function render() {
    const forge = store.state.forge;
    const pr = store.state.pr;
    const threads = store.state.prThreads;
    const partial = store.state.prPartial;
    const err = store.state.prError;
    const loading = store.state.prLoading;

    if (loading && pr === undefined) {
      if (!loadingTimer && !showLoading) {
        loadingTimer = setTimeout(() => { loadingTimer = null; showLoading = true; render(); }, 300);
      }
    } else {
      clearTimeout(loadingTimer);
      loadingTimer = null;
      showLoading = false;
    }

    if (err?.code === 'forge.rateLimited') {
      rateLimitedUntil = Math.max(rateLimitedUntil, Date.now() + RATE_LIMIT_PAUSE_MS);
    }

    // CLI missing
    if ((forge && forge.provider && forge.available === false) || err?.code === 'forge.cliMissing') {
      merge.el.hidden = true;
      scroll.replaceChildren(statePanel(tr('git_prCliMissing'), {
        detail: tr('git_prCliNote'),
        actions: [
          h('a', { class: 'btn primary', href: GH_INSTALL_URL, target: '_blank', rel: 'noopener noreferrer', text: tr('git_prInstallGh') }),
          h('button', { type: 'button', class: 'btn', text: tr('git_retry'), onclick: () => { store.loadForge({ fresh: true }); store.loadPr({ fresh: true }); } }),
        ],
      }));
      return;
    }

    // Not signed in
    if ((forge && forge.signedIn === false) || err?.code === 'forge.auth') {
      merge.el.hidden = true;
      const actions = [
        h('button', { type: 'button', class: 'btn primary', text: tr('git_prCopyGhLogin'), onclick: () => copyCommand('gh auth login') }),
      ];
      if (typeof store.ctx.showTerminal === 'function') {
        actions.push(h('button', { type: 'button', class: 'btn', text: tr('git_prOpenTerminal'), onclick: () => store.ctx.showTerminal() }));
      }
      actions.push(h('button', { type: 'button', class: 'btn', text: tr('git_retry'), onclick: () => { store.loadForge({ fresh: true }); store.loadPr({ fresh: true }); } }));
      scroll.replaceChildren(statePanel(tr('git_prSignedOut'), { actions }));
      return;
    }

    // Initial loading before any PR or error arrived
    if (pr === undefined && !err) {
      merge.el.hidden = true;
      scroll.replaceChildren(showLoading ? h('p', { class: 'ch-pr-loading muted', text: tr('git_loading') }) : h('div'));
      return;
    }

    const parts = [];

    // Rate limited banner or generic error banner above previous content (dimmed)
    let dimmed = false;
    if (err) {
      if (err.code === 'forge.rateLimited') {
        parts.push(h('div', { class: 'in-banner ch-pr-rate', role: 'status', text: tr('git_eRateLimited', { provider: providerName() }) }));
      } else {
        const f = readFailure('pr', err);
        f.message = err.error || err.message || String(err);
        f.retry = () => store.loadPr({ fresh: true });
        parts.push(failureBlock(tr, f, { handlers: recoveryHandlers(store), onDismiss: () => { store.state.prError = null; render(); } }));
        dimmed = !!pr;
      }
    }

    if (!pr) {
      merge.el.hidden = true;
      if (!err) {
        const branch = store.state.status?.branch;
        const base = baseBranch();
        const onBase = !branch || (base && branch === base);
        parts.push(statePanel(onBase ? tr('git_prNoneBase', { base: base || 'main' }) : tr('git_prNone'), {
          actions: onBase || !onCreatePr ? [] : [
            h('button', { type: 'button', class: 'btn primary', disabled: offline(), text: tr('git_prCreate'), onclick: () => onCreatePr() }),
          ],
        }));
      }
      scroll.replaceChildren(...parts);
      return;
    }

    const content = h('div', { class: 'ch-pr-content' + (dimmed ? ' is-dimmed' : '') },
      renderHeader(pr),
      renderNextStep(pr, threads),
      renderChecksSection(pr),
      renderReviewSection(pr, threads, partial));
    parts.push(content);
    scroll.replaceChildren(...parts);
    merge.update();
    schedulePendingPoll();
  }

  return {
    el,
    activate() {
      active = true;
      if (!store.state.forge) store.loadForge();
      if (store.state.pr === undefined && !store.state.prLoading) store.loadPr();
      render();
      schedulePendingPoll();
    },
    deactivate() {
      active = false;
      clearTimeout(pollTimer);
      pollTimer = null;
    },
    update() {
      if (active) render();
    },
    destroy() {
      active = false;
      clearTimeout(pollTimer);
      clearTimeout(loadingTimer);
      document.removeEventListener('visibilitychange', onVisibility);
      merge.destroy();
    },
  };
}
