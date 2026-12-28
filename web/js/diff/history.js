// Commit history (paged) and one commit's message, files and diffs.

import { copyText, h, icon, iconButton, relativeTime } from './dom.js';
import { failureText, readFailure } from './failures.js';
import { createFileList } from './list.js';
import { compareEntries, visibleRows } from './tree.js';

export function createHistory(store, { onOpenFile, onSelectFile, lang }) {
  const tr = (key, vars = {}) => store.ctx.t(key, vars).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m));
  let detailFor = null;
  let renderedSig = '';

  const list = h('ul', { class: 'ch-log', 'aria-label': tr('git_viewHistory') });
  const sentinel = h('li', { class: 'ch-log-more muted', 'aria-live': 'polite' });
  const logView = h('div', { class: 'ch-log-view' }, list);
  const detail = h('div', { class: 'ch-commit-view', hidden: true });
  const el = h('div', { class: 'ch-history' }, logView, detail);

  const files = createFileList({
    t: (key, vars) => store.ctx.t(key, vars),
    label: tr('git_commitFileList'),
    onSelect: (row) => onSelectFile(store.targetFor(row.entry, detailFor)),
    onOpen: (row, how) => onOpenFile(store.targetFor(row.entry, detailFor), how),
    onAction: () => {},
    onMenu: (row, targets, x, y) => {
      if (row.type !== 'file') return;
      store.ctx.ui.menu([
        { label: tr('git_openDiff'), icon: 'eye', action: () => onOpenFile(store.targetFor(row.entry, detailFor), {}) },
        { label: tr('git_openNewTab'), icon: 'plus', action: () => onOpenFile(store.targetFor(row.entry, detailFor), { pinned: true }) },
        { label: tr('git_copyPath'), icon: 'copy', action: () => copy(row.entry.path) },
      ], x, y);
    },
    onToggle: (key, open) => { store.setCollapsed(key, !open); renderFiles(); },
  });

  async function copy(text) {
    const ok = await copyText(text);
    store.ctx.ui.toast(ok ? tr('git_copied') : tr('git_copyFailed'), ok ? 'info' : 'error');
  }

  const observer = new IntersectionObserver((entries) => {
    if (!entries.some((e) => e.isIntersecting)) return;
    const { log } = store.state;
    if (!log.done && !log.loading && log.items.length) store.loadLog();
  }, { root: logView, rootMargin: '200px' });

  function refName(ref) {
    return ref.replace(/^HEAD -> /, '').replace(/^refs\/(heads|remotes|tags)\//, '').replace(/^tag: /, '');
  }

  function row(commit, unpushed) {
    const refs = (commit.refs || []).filter((r) => r !== 'HEAD' && !/\/HEAD$/.test(r)).slice(0, 4);
    const chips = refs.map((r) => h('span', { class: 'ch-ref' + (/^tag: |^refs\/tags\//.test(r) ? ' tag' : ''), text: refName(r) }));
    const meta = h('span', { class: 'ch-log-meta' },
      h('span', { class: 'ch-log-author', text: commit.author }),
      h('span', { text: relativeTime(commit.ts, lang()) }),
      h('span', { class: 'ch-sha', text: commit.sha.slice(0, 7) }),
      unpushed ? h('span', { class: 'ch-unpushed', text: tr('git_unpushed') }) : null);
    const main = h('button', { type: 'button', class: 'ch-log-row', 'data-sha': commit.sha, tabindex: '-1', onclick: () => open(commit.sha) },
      h('span', { class: 'ch-log-title' },
        (commit.parents || []).length > 1 ? h('span', { class: 'ch-ref merge', text: tr('git_mergeCommit') }) : null,
        h('span', { class: 'ch-log-subject', text: commit.subject }), ...chips),
      meta);
    return h('li', {}, main);
  }

  function renderLog() {
    const { items, done, loading, error } = store.state.log;
    const status = store.state.status;
    const sig = JSON.stringify([items.map((c) => [c.sha, c.refs]), done, loading, error, status?.mergeBase, status?.upstream, status?.ahead]);
    if (sig === renderedSig) return;
    renderedSig = sig;
    const focused = list.contains(document.activeElement) ? document.activeElement.dataset.sha : null;
    // Scrolled down: new commits arriving on top must not move what is being read.
    const top = logView.getBoundingClientRect().top;
    const first = logView.scrollTop > 0 ? [...list.querySelectorAll('.ch-log-row')].find((b) => b.getBoundingClientRect().bottom > top) : null;
    const anchor = first && { sha: first.dataset.sha, y: first.getBoundingClientRect().top };
    const upstreamAt = status?.upstream ? items.findIndex((c) => (c.refs || []).some((r) => refName(r) === status.upstream)) : -1;
    const unpushedCount = !status?.upstream ? 0 : upstreamAt >= 0 ? upstreamAt : status.ahead;
    const nodes = [];
    items.forEach((commit, i) => {
      if (commit.sha === status?.mergeBase && i > 0 && store.baseRef()) {
        nodes.push(h('li', { class: 'ch-log-divider', text: tr('git_inBase', { base: store.baseRef() }) }));
      }
      nodes.push(row(commit, i < unpushedCount));
    });
    if (error) {
      sentinel.replaceChildren(h('span', { text: error + ' ' }), h('button', { type: 'button', class: 'btn', text: tr('git_retry'), onclick: () => store.loadLog() }));
    } else {
      sentinel.textContent = loading ? tr('git_loading') : !items.length ? tr('git_noCommits') : done ? '' : tr('git_loading');
    }
    list.replaceChildren(...nodes, sentinel);
    const again = anchor && list.querySelector('.ch-log-row[data-sha="' + anchor.sha + '"]');
    if (again) logView.scrollTop += again.getBoundingClientRect().top - anchor.y;
    observer.disconnect();
    if (!done && !error) observer.observe(sentinel);
    const buttons = [...list.querySelectorAll('.ch-log-row')];
    const tab = buttons.find((b) => b.dataset.sha === focused) || buttons[0];
    if (tab) tab.tabIndex = 0;
    if (focused) tab?.focus({ preventScroll: true });
  }

  list.addEventListener('keydown', (e) => {
    const buttons = [...list.querySelectorAll('.ch-log-row')];
    const at = buttons.indexOf(document.activeElement);
    if (at < 0 || e.altKey || e.ctrlKey || e.metaKey) return;
    const to = e.key === 'ArrowDown' ? at + 1 : e.key === 'ArrowUp' ? at - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? buttons.length - 1 : null;
    if (to === null) return;
    e.preventDefault();
    e.stopPropagation();
    const next = buttons[Math.max(0, Math.min(buttons.length - 1, to))];
    for (const b of buttons) b.tabIndex = -1;
    next.tabIndex = 0;
    next.focus({ preventScroll: true });
    next.scrollIntoView({ block: 'nearest' });
  });

  async function open(sha) {
    store.state.commitSha = sha;
    detailFor = sha;
    logView.hidden = true;
    detail.hidden = false;
    const back = h('button', { type: 'button', class: 'ch-back', onclick: () => close() }, icon('left'), h('span', { text: tr('git_viewHistory') }));
    detail.replaceChildren(back, h('p', { class: 'muted pad', text: tr('git_loading') }));
    back.focus();
    let data;
    try {
      data = await store.commitDetail(sha);
    } catch (e) {
      if (detailFor !== sha) return;
      detail.replaceChildren(back, h('p', { class: 'ch-failure-text pad', role: 'alert', text: failureText(readFailure('log', e), (key) => store.ctx.t(key)) }),
        h('button', { type: 'button', class: 'btn', text: tr('git_retry'), onclick: () => open(sha) }));
      return;
    }
    if (detailFor !== sha) return;
    const when = new Date((data.ts < 1e12 ? data.ts * 1000 : data.ts));
    const head = h('div', { class: 'ch-commit-head' },
      h('h3', { class: 'ch-commit-subject', text: data.subject }),
      data.body?.trim() ? h('pre', { class: 'ch-commit-body', tabindex: '0', text: data.body.trim() }) : null,
      h('p', { class: 'ch-commit-meta' },
        h('span', { text: data.author, title: data.email || '' }),
        h('time', { datetime: when.toISOString(), title: when.toLocaleString(lang()), text: relativeTime(data.ts, lang()) }),
        h('span', { class: 'ch-sha', text: data.sha.slice(0, 7) }),
        iconButton('copy', tr('git_copySha'), () => copy(data.sha), 'ch-mini')));
    const totals = (data.files || []).reduce((n, f) => ({ add: n.add + (f.insertions || 0), del: n.del + (f.deletions || 0) }), { add: 0, del: 0 });
    const summary = h('p', { class: 'ch-summary' },
      h('span', { text: tr((data.files || []).length === 1 ? 'git_files1' : 'git_files', { n: (data.files || []).length }) }),
      h('span', { class: 'ch-add', text: '+' + totals.add }),
      h('span', { class: 'ch-del', text: '−' + totals.del }));
    detail.replaceChildren(back, head, summary, files.el);
    renderFiles();
    files.focus();
  }

  function renderFiles() {
    const data = detailFor && store.state.details.get(detailFor);
    if (!data) return;
    const rows = visibleRows({ compare: compareEntries(data.files) }, { mode: store.prefs.get('mode'), collapsed: store.state.collapsed, order: ['compare'], headers: false });
    const current = store.state.current;
    files.render(rows, { current: current?.scope === 'commit:' + detailFor ? 'f:compare:' + current.path : null });
  }

  function close() {
    const sha = detailFor;
    detailFor = null;
    store.state.commitSha = null;
    detail.hidden = true;
    detail.replaceChildren();
    logView.hidden = false;
    list.querySelector('.ch-log-row[data-sha="' + sha + '"]')?.focus({ preventScroll: true });
  }

  detail.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !e.defaultPrevented) {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  });

  return {
    el,
    update() {
      if (detailFor) renderFiles();
      else renderLog();
    },
    activate() {
      if (!store.state.log.items.length || store.state.log.stale) store.refreshLog();
      renderLog();
    },
    focus() {
      (detailFor ? detail.querySelector('button') : list.querySelector('.ch-log-row[tabindex="0"]'))?.focus();
    },
    destroy() {
      observer.disconnect();
    },
  };
}
