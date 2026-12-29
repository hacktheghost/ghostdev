// Reading pane for a selected issue or pull request, and the "Start workspace" action.
// Uses the shared safe markdown renderer (no raw HTML, no external image loads).

import { h, icon } from '../core/dom.js';
import { get } from '../core/api.js';
import * as store from '../core/store.js';
import { lang, t } from '../i18n/index.js';
import { openExternal } from '../core/external.js';
import { render as renderMarkdown } from '../chat/markdown.js';
import { copyWithToast } from '../ui/clipboard.js';
import { toast } from '../ui/toast.js';
import { relativeTime } from '../diff/dom.js';
import * as wb from '../workbench/index.js';
import { openNewWorkspace } from '../workspaces/new-dialog.js';
import {
  findExistingWorkspace,
  labelColor,
  prTabSummary,
  prWorkspaceAction,
  safeWebUrl,
} from './model.js';

const DECISION_KEY = {
  approved: 'git_prApproved',
  changes_requested: 'git_prChangesRequested',
  review_required: 'git_prReviewRequired',
};

function timeEl(iso, textOverride) {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const abs = new Intl.DateTimeFormat(lang(), { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(ms));
  return h('time', { datetime: new Date(ms).toISOString(), title: abs, text: textOverride || relativeTime(ms, lang()) });
}

function labelChip(lb) {
  const dot = h('span', { class: 'fg-label-dot', 'aria-hidden': 'true' });
  const color = labelColor(lb.color);
  if (color) dot.style.backgroundColor = color;
  return h('span', { class: 'fg-label' }, dot, h('span', { class: 'fg-label-name', text: lb.name }));
}

function stateChip(item, kind) {
  if (kind === 'prs') {
    if (item.draft) return h('span', { class: 'chip', text: t('git_prDraftState') });
    if (item.state === 'merged') return h('span', { class: 'chip is-merged', text: t('git_prMerged') });
    if (item.state === 'closed') return h('span', { class: 'chip is-closed', text: t('git_prClosed') });
    return h('span', { class: 'chip', text: t('git_prOpen') });
  }
  if (item.state === 'closed') {
    const key = item.stateReason === 'not_planned' ? 'fg_closedNotPlanned' : item.stateReason === 'completed' ? 'fg_closedCompleted' : 'fg_stateClosed';
    return h('span', { class: 'chip is-closed', text: t(key) });
  }
  return h('span', { class: 'chip', text: t('fg_stateOpen') });
}

export function createForgeDetail({ onBack }) {
  const el = h('div', { class: 'fg-detail' });
  let reqId = 0;
  let current = null; // { projectId, kind, item, providerName }
  let emptyKind = 'issues';
  let loaded = null; // full issue or PR status object
  let prSeed = null; // GET /git/pr/workspace result
  let loadError = null;
  let loading = false;
  let preparing = false;
  const expandedComments = new Set();

  const mdOpts = { openLink: (url) => openExternal(url) };

  function renderMarkdownBox(text, cls = 'fg-md') {
    const box = h('div', { class: cls });
    box.append(...renderMarkdown(text || '', mdOpts));
    return box;
  }

  async function startFromIssue(projectId, item) {
    if (preparing) return;
    preparing = true;
    render();
    try {
      const seed = await get('git/issue/workspace', { project: projectId, id: item.id || String(item.number) }, { timeout: 20000 });
      preparing = false;
      render();
      openNewWorkspace({
        projectId,
        source: seed.source,
        name: seed.create?.name || '',
        branch: seed.create?.branch || '',
        base: seed.create?.base || '',
        prompt: seed.create?.prompt || '',
        promptTruncated: !!seed.promptTruncated,
        author: loaded?.author || item.author || '',
      });
    } catch (e) {
      preparing = false;
      render();
      toast(e?.error || e?.message || String(e), 'error');
    }
  }

  async function startFromPr(projectId, item) {
    if (preparing) return;
    preparing = true;
    render();
    try {
      const seed = prSeed || await get('git/pr/workspace', { project: projectId, number: item.number }, { timeout: 20000 });
      prSeed = seed;
      preparing = false;
      render();
      const plan = prWorkspaceAction(seed, store.workspaces(), projectId);
      if (!plan) return;
      if (plan.kind === 'open') {
        wb.select(plan.workspace.id);
        return;
      }
      if (plan.kind === 'blocked') return;
      openNewWorkspace({
        projectId,
        source: seed.source,
        name: plan.create?.name || '',
        branch: plan.create?.branch || '',
        base: plan.create?.base || '',
        prompt: plan.create?.prompt || '',
        promptTruncated: !!seed.promptTruncated,
        author: loaded?.author || item.author || '',
        fetch: plan.create?.fetch,
        start: plan.create?.start,
        upstream: plan.create?.upstream,
        reuseBranch: plan.create?.reuseBranch,
        prNoteKey: plan.noteKey,
      });
    } catch (e) {
      preparing = false;
      render();
      toast(e?.error || e?.message || String(e), 'error');
    }
  }

  function render() {
    if (!current) {
      el.replaceChildren(h('div', { class: 'in-state fg-empty-detail' },
        h('p', { class: 'muted', text: t(emptyKind === 'prs' ? 'fg_choosePr' : 'fg_choose') })));
      return;
    }

    const { projectId, kind, item, providerName } = current;
    const data = loaded || item;
    const key = kind === 'prs' ? '#' + data.number : (data.key || '#' + data.number);
    const url = safeWebUrl(data.url);
    const titleId = 'fg-detail-title';

    const existing = findExistingWorkspace(data, kind, store.workspaces(), projectId);
    const prPlan = kind === 'prs' && prSeed ? prWorkspaceAction(prSeed, store.workspaces(), projectId) : null;
    const openWs = prPlan?.kind === 'open' ? prPlan.workspace : existing;
    const blocked = prPlan?.kind === 'blocked' ? prPlan : null;
    const reasonId = 'fg-start-reason';
    const isOffline = document.documentElement.dataset.live === 'offline';

    const startBtn = openWs
      ? h('button', { type: 'button', class: 'btn primary fg-start-btn', text: t('fg_openWorkspace'), onclick: () => wb.select(openWs.id) })
      : h('button', {
        type: 'button',
        class: 'btn primary fg-start-btn',
        text: preparing ? t('git_prPreparing') : t('fg_start'),
        disabled: preparing || isOffline,
        'aria-disabled': blocked ? 'true' : null,
        'aria-describedby': blocked ? reasonId : null,
        onclick: () => {
          if (blocked || preparing || isOffline) return;
          if (kind === 'prs') startFromPr(projectId, data);
          else startFromIssue(projectId, data);
        },
      });

    const backBar = h('div', { class: 'fg-detail-bar' },
      h('button', { type: 'button', class: 'btn fg-back', onclick: () => onBack?.() }, icon('left'), h('span', { text: t(kind === 'prs' ? 'fg_backPrs' : 'fg_back') })),
      h('span', { class: 'spacer' }),
      url ? h('a', { class: 'iconbtn', href: url, target: '_blank', rel: 'noopener noreferrer', 'aria-label': t('git_prOpenOn', { provider: providerName }), title: t('git_prOpenOn', { provider: providerName }) }, icon('link')) : null,
      url ? h('button', { type: 'button', class: 'iconbtn', 'aria-label': t('fg_copyLink'), title: t('fg_copyLink'), onclick: () => copyWithToast(url) }, icon('copy')) : null);

    const actions = h('div', { class: 'fg-detail-actions' },
      startBtn,
      url ? h('a', { class: 'btn fg-ext-btn', href: url, target: '_blank', rel: 'noopener noreferrer', text: t('git_prOpenOn', { provider: providerName }) }) : null,
      url ? h('button', { type: 'button', class: 'btn fg-copy-btn', text: t('fg_copyLink'), onclick: () => copyWithToast(url) }) : null);

    const blockedLine = blocked
      ? h('p', { id: reasonId, class: 'fg-blocked-reason muted', text: blocked.key ? t(blocked.key, blocked.vars) : blocked.raw })
      : null;

    const metaParts = [stateChip(data, kind)];
    if (data.author) {
      const when = data.createdAt || data.updatedAt;
      metaParts.push(h('span', { class: 'muted' }, when
        ? timeEl(when, t(data.createdAt ? 'fg_opened' : 'fg_updated', { author: data.author, time: relativeTime(Date.parse(when), lang()) }))
        : data.author));
    }
    if (kind === 'issues' && typeof data.commentsTotal === 'number') {
      metaParts.push(h('span', { class: 'muted', text: t(data.commentsTotal === 1 ? 'fg_commentsCount1' : 'fg_commentsCount', { n: data.commentsTotal }) }));
    }
    if (kind === 'prs' && data.head && data.base) {
      metaParts.push(h('span', { class: 'mono muted', text: `${data.head} → ${data.base}` }));
    }
    if (kind === 'prs' && data.crossRepository) {
      metaParts.push(h('span', { class: 'chip', text: t('git_prFork') }));
    }

    const labelsRow = (data.labels?.length || data.assignees?.length)
      ? h('div', { class: 'fg-detail-tags' },
        ...(data.labels || []).map(labelChip),
        data.assignees?.length ? h('span', { class: 'muted fg-assignees', text: t('fg_assignedTo', { names: data.assignees.join(', ') }) }) : null)
      : null;

    let prSummaryLine = null;
    if (kind === 'prs' && loaded) {
      const sum = prTabSummary(loaded);
      const bits = [];
      if (sum && ['fail', 'pending', 'pass'].includes(sum.mark)) {
        const glyph = sum.mark === 'fail' ? '✕ ' : sum.mark === 'pending' ? '◌ ' : '✓ ';
        bits.push(h('span', { class: sum.mark === 'fail' ? 'fg-bad' : sum.mark === 'pass' ? 'fg-good' : 'muted', text: glyph + t(sum.key, sum.vars) }));
      }
      if (loaded.review && DECISION_KEY[loaded.review]) {
        bits.push(h('span', { class: loaded.review === 'changes_requested' ? 'fg-warn' : 'muted', text: t(DECISION_KEY[loaded.review]) }));
      }
      if (bits.length) prSummaryLine = h('p', { class: 'fg-pr-summary' }, ...bits);
    }

    const bodyNodes = [];
    if (loadError) {
      const msg = loadError.status === 404 ? t('fg_gone', { key }) : (loadError.error || loadError.message || String(loadError));
      bodyNodes.push(h('div', { class: 'in-state is-error', role: 'alert' },
        h('p', { text: msg }),
        h('button', { type: 'button', class: 'btn', text: t('git_retry'), onclick: () => select(current) })));
    } else if (loading && !loaded) {
      bodyNodes.push(h('p', { class: 'fg-loading muted', text: t('git_loading') }));
    } else if (loaded) {
      const bodyText = String(loaded.body || '').trim();
      bodyNodes.push(bodyText ? renderMarkdownBox(bodyText) : h('p', { class: 'muted', text: t('fg_noDescription') }));
      if (loaded.bodyTruncated) {
        bodyNodes.push(h('p', { class: 'fg-body-cut muted' },
          h('span', { text: t('fg_bodyCut') }),
          url ? h('a', { class: 'ch-link', href: url, target: '_blank', rel: 'noopener noreferrer', text: t('git_prOpenOn', { provider: providerName }) }) : null));
      }
      if (kind === 'issues' && loaded.comments?.length) {
        const shown = loaded.comments.length;
        const total = loaded.commentsTotal || shown;
        const headText = total > shown ? t('fg_commentsNewest', { shown, total }) : t('fg_comments');
        const list = h('ul', { class: 'fg-comments' });
        for (let i = 0; i < loaded.comments.length; i += 1) {
          const c = loaded.comments[i];
          const cid = `${key}:${i}`;
          const isOpen = expandedComments.has(cid);
          const long = String(c.body || '').length > 600 || String(c.body || '').split('\n').length > 12;
          list.append(h('li', { class: 'fg-comment' },
            h('div', { class: 'fg-comment-meta muted' },
              h('strong', { text: c.author || '' }),
              c.at ? timeEl(c.at) : null),
            renderMarkdownBox(c.body || '', 'fg-md fg-comment-body' + (long && !isOpen ? ' is-clamped' : '')),
            long ? h('button', {
              type: 'button',
              class: 'ch-link',
              text: t(isOpen ? 'fg_showLess' : 'fg_showMore'),
              onclick: () => {
                if (isOpen) expandedComments.delete(cid);
                else expandedComments.add(cid);
                render();
              },
            }) : null));
        }
        bodyNodes.push(h('section', { class: 'fg-comments-sec' }, h('h3', { text: headText }), list));
      }
    }

    const article = h('article', { class: 'fg-article', 'aria-labelledby': titleId },
      h('header', { class: 'fg-article-head' },
        h('h2', { id: titleId, class: 'fg-article-title', tabindex: '-1' },
          h('span', { class: 'fg-key mono', text: key }), ' ', h('span', { text: data.title || '' })),
        h('div', { class: 'fg-article-meta' }, ...metaParts),
        labelsRow,
        prSummaryLine,
        actions,
        blockedLine),
      h('div', { class: 'fg-article-body' }, ...bodyNodes));

    const stickyFoot = h('div', { class: 'fg-sticky-foot' },
      openWs
        ? h('button', { type: 'button', class: 'btn primary wide', text: t('fg_openWorkspace'), onclick: () => wb.select(openWs.id) })
        : h('button', {
          type: 'button',
          class: 'btn primary wide',
          text: preparing ? t('git_prPreparing') : t('fg_start'),
          disabled: preparing || isOffline,
          'aria-disabled': blocked ? 'true' : null,
          onclick: () => {
            if (blocked || preparing || isOffline) return;
            if (kind === 'prs') startFromPr(projectId, data);
            else startFromIssue(projectId, data);
          },
        }));

    el.replaceChildren(backBar, h('div', { class: 'fg-detail-scroll' }, article), stickyFoot);
  }

  async function select(next, { focusTitle = false } = {}) {
    current = next;
    loaded = null;
    prSeed = null;
    loadError = null;
    preparing = false;
    expandedComments.clear();
    if (!next) {
      loading = false;
      render();
      return;
    }
    const id = ++reqId;
    loading = true;
    render();
    if (focusTitle) el.querySelector('#fg-detail-title')?.focus({ preventScroll: true });
    try {
      if (next.kind === 'prs') {
        const [statusRes, seedRes] = await Promise.all([
          get('git/pr/status', { project: next.projectId, number: next.item.number }, { timeout: 20000 }),
          get('git/pr/workspace', { project: next.projectId, number: next.item.number }, { timeout: 20000 }).catch(() => null),
        ]);
        if (id !== reqId) return;
        loaded = statusRes?.pr || next.item;
        prSeed = seedRes;
      } else {
        const res = await get('git/issue', { project: next.projectId, id: next.item.id || String(next.item.number) }, { timeout: 20000 });
        if (id !== reqId) return;
        loaded = res?.issue || next.item;
      }
      loadError = null;
    } catch (e) {
      if (id !== reqId) return;
      loadError = e;
    }
    loading = false;
    render();
  }

  function triggerStart() {
    if (!current || preparing) return;
    const { projectId, kind, item } = current;
    const data = loaded || item;
    const existing = findExistingWorkspace(data, kind, store.workspaces(), projectId);
    if (existing) { wb.select(existing.id); return; }
    if (kind === 'prs') startFromPr(projectId, data);
    else startFromIssue(projectId, data);
  }

  render();

  return {
    el,
    select,
    setKind(kind) {
      emptyKind = kind === 'prs' ? 'prs' : 'issues';
      if (!current) render();
    },
    triggerStart,
    refresh() { render(); },
    focusTitle() { el.querySelector('#fg-detail-title')?.focus({ preventScroll: true }); },
  };
}
