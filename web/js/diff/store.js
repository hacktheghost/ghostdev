// One store per workspace, shared by the panel and every diff tab: git status, comparison with
// the base branch, history, pull request, view state, review notes and the git actions.

import { failureText, readFailure } from './failures.js';
import { formatNotes } from './notes.js';
import { compareEntries, fileSequence, groupStatus } from './tree.js';
import { isPublished } from './state.js';

export const errorText = (e) => (e && (e.error || e.message)) || String(e);

const stores = new Map();
const POLL_MS = 15_000;

export function storeFor(ctx) {
  const id = ctx.workspace.id;
  let store = stores.get(id);
  if (!store) { store = createStore(ctx); stores.set(id, store); }
  else store.bind(ctx);
  return store;
}

export function existingStore(id) {
  return stores.get(id) || null;
}

// `wrap: null` = not chosen: phones wrap, wider screens scroll.
const PREFS = { mode: 'tree', layout: 'unified', wrap: null, hideWs: false, syntax: true, palette: 'default', hintSeen: false, notesOpen: false, imageMode: 'side', svgPicture: true };

function createStore(firstCtx) {
  let ctx = firstCtx;
  let workspace = firstCtx.workspace;
  const ws = workspace.id;
  const listeners = new Set();
  let offs = [];
  let timer = null;
  let soonTimer = null;
  let inflight = null;
  let queued = false;
  let cost = 0;
  let wantFresh = false; // the next status must not come from the server's short-lived cache
  let eventSeen = false; // the next status is read because something happened
  let away = false; // the window or tab lost focus since the last read
  let deferred = null; // the file list as it was when the file being annotated left it
  const holds = new Set();
  let sessionSig = '';
  let chain = Promise.resolve();
  let compareRunning = null;

  // A failed request with its translated explanation as `message`.
  const failed = (action, e) => {
    const failure = readFailure(action, e);
    failure.message = failureText(failure, (key) => ctx.t(key));
    return failure;
  };

  const read = (key, fallback) => {
    const value = ctx.settings.get(key);
    return value === undefined || value === null ? fallback : value;
  };
  const write = (key, value) => ctx.settings.set(key, value);

  const state = {
    status: null,
    statusSig: '',
    error: null,
    loading: false,
    compare: null,
    compareSig: '',
    compareError: null,
    log: { items: [], done: false, loading: false, error: null, stale: false },
    details: new Map(),
    forge: null,
    forgeLoading: false,
    pr: undefined,
    prThreads: null,
    prPartial: [],
    prError: null,
    prLoading: false,
    ai: undefined,
    busy: null,
    failure: null,
    view: 'changes',
    commitSha: null,
    current: null,
    selection: new Set(),
    focus: null,
    anchor: null,
    filter: '',
    collapsed: new Set(read('changes.collapsed.' + ws, [])),
    notes: read('changes.notes.' + ws, []),
    sendNotice: null, // { text, error }: how the last attempt to send notes went
    fetchedAt: read('changes.fetched.' + ws, 0),
  };

  function emit(kind, detail) {
    for (const entry of [...listeners]) {
      if (!listeners.has(entry)) continue;
      try { entry.fn(kind, detail); } catch (e) { console.error(e); }
    }
  }

  // ---- preferences (shared by every workspace) ----
  const prefs = {
    get: (key) => read('changes.' + key, PREFS[key]),
    set(key, value) {
      write('changes.' + key, value);
      emit('prefs', key);
    },
  };

  // ---- loading ----
  function subscribe(fn, visible = () => true) {
    const entry = { fn, visible };
    listeners.add(entry);
    if (listeners.size === 1) start();
    return () => {
      listeners.delete(entry);
      if (!listeners.size) stop();
    };
  }

  function start() {
    offs = [
      ctx.events.on('git', (data) => { if (!data || !data.ws || data.ws === ws) soon(); }),
      ctx.events.on('workspace', (data) => {
        if (data?.id !== ws) return;
        workspace = { ...workspace, ...data };
        soon();
      }),
      // An agent finishing a turn is when files have most likely changed.
      ctx.events.on('sessions', (list) => {
        const sig = (Array.isArray(list) ? list : []).filter((s) => s.workspaceId === ws).map((s) => s.name + ':' + s.state).join(',');
        if (sig !== sessionSig) { sessionSig = sig; soon(); }
      }),
    ];
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('blur', onBlur);
    window.addEventListener('focus', onFocus);
    refresh();
  }

  function stop() {
    for (const off of offs) if (typeof off === 'function') off();
    offs = [];
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('blur', onBlur);
    window.removeEventListener('focus', onFocus);
    clearTimeout(timer);
    clearTimeout(soonTimer);
    soonTimer = null;
  }

  // Back from another window or tab: what was read before may be long out of date.
  function resume() {
    away = false;
    wantFresh = true;
    soon();
  }
  function onVisibility() {
    if (document.hidden) away = true;
    else resume();
  }
  // Focus moving into the terminal's frame blurs the window without leaving the page.
  function onBlur() {
    setTimeout(() => { if (!document.hasFocus()) away = true; }, 0);
  }
  function onFocus() {
    if (away) resume();
  }

  // Events can arrive every second while an agent works: one read per burst, never starved.
  function soon() {
    eventSeen = true;
    if (document.hidden || soonTimer) return;
    soonTimer = setTimeout(() => { soonTimer = null; refresh(); }, 120);
  }

  // Only a safety net, the server announces changes. Slow repositories wait longer.
  function schedule() {
    clearTimeout(timer);
    if (!listeners.size) return;
    timer = setTimeout(() => {
      const focused = !document.hidden && document.hasFocus();
      if (!focused) away = true;
      if (!focused || ![...listeners].some((l) => l.visible())) { schedule(); return; }
      if (away) { away = false; wantFresh = true; }
      refresh();
    }, Math.min(60_000, Math.max(POLL_MS, cost * 50)));
  }

  function refresh() {
    if (inflight) { queued = true; return inflight; }
    clearTimeout(timer);
    inflight = load().finally(() => {
      inflight = null;
      if (queued) { queued = false; refresh(); }
      else schedule();
    });
    return inflight;
  }

  // Resolves once a status at least as new as this call has arrived.
  async function fresh() {
    await refresh();
    if (inflight) await inflight;
  }

  async function load() {
    const t0 = performance.now();
    const how = { fresh: wantFresh, event: eventSeen };
    wantFresh = false;
    eventSeen = false;
    if (!state.status) { state.loading = true; emit('loading'); }
    try {
      const status = await ctx.api.get('git/status', how.fresh ? { ws, fresh: 1 } : { ws });
      const sig = JSON.stringify(status);
      const changed = sig !== state.statusSig || !!state.error;
      const before = state.current ? deferred || (changed ? sequence(state.current) : null) : null;
      state.statusSig = sig;
      state.status = status;
      state.error = null;
      state.loading = false;
      if (changed) {
        state.log.stale = true;
        pruneSelection();
      }
      emit(changed ? 'status' : 'tick', how);
      if (before) reconcileCurrent(before);
    } catch (e) {
      state.loading = false;
      const failure = failed('status', e);
      const changed = state.error?.message !== failure.message;
      state.error = failure;
      if (changed) emit('status');
    }
    cost = performance.now() - t0;
  }

  // The refresh the user asked for: nothing cached will do.
  function reload() {
    wantFresh = true;
    refresh();
    if (state.view === 'compare') loadCompare({ fresh: true });
    if (state.view === 'history') refreshLog({ fresh: true });
    if (state.view === 'pr') {
      if (!state.forge || !state.forge.available || state.forge.signedIn === false) loadForge({ fresh: true });
      loadPr({ fresh: true });
    }
    emit('reload');
  }

  const baseRef = () => state.status?.base || workspace.base || ctx.project?.defaultBase || null;

  // ---- groups and file order ----
  let groupsFor = null;
  let groupsCache = null;
  function groups() {
    if (groupsFor !== state.status) {
      groupsFor = state.status;
      groupsCache = groupStatus(state.status?.files || [], { collapsed: state.status?.truncated });
    }
    return groupsCache;
  }

  const commitDetail = async (sha) => {
    if (state.details.has(sha)) return state.details.get(sha);
    const detail = await ctx.api.get('git/commit', { ws, sha });
    state.details.set(sha, detail);
    return detail;
  };

  function targetFor(entry, sha) {
    const scope = entry.group === 'staged' ? 'staged'
      : entry.group === 'changes' ? 'unstaged'
        : entry.group === 'untracked' ? 'untracked'
          : entry.group === 'conflicts' ? 'conflict'
            : sha ? 'commit:' + sha : 'base';
    return { scope, path: entry.path, origPath: entry.origPath, kind: entry.kind };
  }

  // The list the given target belongs to, in on-screen order.
  function sequence(target) {
    const mode = prefs.get('mode');
    const filter = state.filter;
    if (target?.scope.startsWith('commit:')) {
      const sha = target.scope.slice(7);
      const detail = state.details.get(sha);
      return fileSequence({ compare: compareEntries(detail?.files) }, { mode, order: ['compare'] }).map((e) => targetFor(e, sha));
    }
    if (target?.scope === 'base') {
      return fileSequence({ compare: compareEntries(state.compare?.files) }, { mode, order: ['compare'], filter }).map((e) => targetFor(e));
    }
    return fileSequence(groups(), { mode, filter }).map((e) => targetFor(e));
  }

  function findTarget(scope, path) {
    if (scope === 'base') {
      const f = state.compare?.files?.find((x) => x.path === path);
      return f ? targetFor(compareEntries([f])[0]) : null;
    }
    const map = { staged: 'staged', unstaged: 'changes', untracked: 'untracked', conflict: 'conflicts' };
    const entry = groups()[map[scope]]?.find((e) => e.path === path);
    return entry ? targetFor(entry) : null;
  }

  const sameTarget = (a, b) => !!a && !!b && a.scope === b.scope && a.path === b.path;

  function setCurrent(target, how = {}) {
    if (sameTarget(state.current, target) && !how.force) return;
    deferred = null;
    state.current = target;
    emit('current', how);
  }

  // After staging, committing or discarding, the file on screen may no longer be in its list:
  // move on to the next one of the same list, else follow the file to its new one.
  function reconcileCurrent(before) {
    const current = state.current;
    if (!current || current.scope === 'base' || current.scope.startsWith('commit:')) return;
    if (findTarget(current.scope, current.path)) { deferred = null; return; }
    // Someone is writing a note on it: stay until they are done.
    if (held(current)) { deferred = before; return; }
    deferred = null;
    const at = before.findIndex((x) => sameTarget(x, current));
    const after = at >= 0 ? before.slice(at + 1).find((x) => x.scope === current.scope && findTarget(x.scope, x.path)) : null;
    const moved = ['staged', 'unstaged', 'untracked', 'conflict'].map((scope) => findTarget(scope, current.path)).find(Boolean);
    const earlier = at > 0 ? before.slice(0, at).reverse().find((x) => x.scope === current.scope && findTarget(x.scope, x.path)) : null;
    const next = after ? findTarget(after.scope, after.path) : moved || (earlier ? findTarget(earlier.scope, earlier.path) : null);
    setCurrent(next, { from: 'status' });
  }

  // A view registers which file it must not be moved away from (a note half written).
  const held = (target) => [...holds].some((fn) => sameTarget(fn(), target));
  function hold(fn) {
    holds.add(fn);
    return () => holds.delete(fn);
  }
  function release() {
    if (!deferred || !state.current || held(state.current)) return;
    reconcileCurrent(deferred);
  }

  function pruneSelection() {
    if (!state.status) return;
    const g = groups();
    const alive = new Set();
    for (const [name, list] of Object.entries(g)) for (const e of list) alive.add('f:' + name + ':' + e.path);
    for (const key of state.selection) if (key.startsWith('f:') && !key.startsWith('f:compare:') && !alive.has(key)) state.selection.delete(key);
  }

  // ---- comparison with the base branch ----
  async function loadCompare({ fresh = false } = {}) {
    const base = baseRef();
    if (!base) { state.compare = null; state.compareError = 'nobase'; emit('compare'); return null; }
    if (compareRunning) return fresh ? compareRunning.then(() => loadCompare({ fresh })) : compareRunning;
    compareRunning = (async () => {
      try {
        // Without a path this endpoint lists every file of the branch since its merge base.
        const data = await ctx.api.get('git/diff', fresh ? { ws, base, fresh: 1 } : { ws, base });
        const sig = JSON.stringify(data);
        const changed = sig !== state.compareSig || !!state.compareError;
        state.compareSig = sig;
        state.compare = data;
        state.compareError = null;
        if (changed) emit('compare');
      } catch (e) {
        state.compareError = failed('compare', e).message;
        emit('compare');
      }
    })().finally(() => { compareRunning = null; });
    return compareRunning;
  }

  // ---- history ----
  async function loadLog() {
    if (state.log.loading) return;
    state.log.loading = true;
    emit('log');
    try {
      const page = await ctx.api.get('git/log', { ws, limit: 50, skip: state.log.items.length });
      const seen = new Set(state.log.items.map((c) => c.sha));
      state.log.items.push(...page.filter((c) => !seen.has(c.sha)));
      state.log.done = page.length < 50;
      state.log.error = null;
    } catch (e) {
      state.log.error = failed('log', e).message;
    }
    state.log.loading = false;
    emit('log');
  }

  // New commits appear without losing how far the user had scrolled.
  async function refreshLog({ fresh = false } = {}) {
    state.log.stale = false;
    if (state.log.loading) return;
    if (!state.log.items.length) { await loadLog(); return; }
    const limit = Math.min(500, Math.max(50, state.log.items.length));
    try {
      const page = await ctx.api.get('git/log', { ws, limit, skip: 0, ...(fresh ? { fresh: 1 } : {}) });
      if (JSON.stringify(page) === JSON.stringify(state.log.items)) return;
      state.log.items = page;
      state.log.done = page.length < limit;
      state.log.error = null;
      emit('log');
    } catch (e) {
      state.log.error = failed('log', e).message;
      emit('log');
    }
  }

  // ---- forge, pull request and message generation ----
  async function loadForge({ fresh = false } = {}) {
    if (state.forgeLoading) return state.forge;
    state.forgeLoading = true;
    try {
      state.forge = await ctx.api.get('git/forge', { ws, session: 1, ...(fresh ? { fresh: 1 } : {}) });
    } catch (e) {
      if (!state.forge) state.forge = { provider: null, name: null, cli: null, available: false, capabilities: [] };
    }
    state.forgeLoading = false;
    emit('forge');
    return state.forge;
  }

  async function loadPr({ fresh = false } = {}) {
    if (state.prLoading && !fresh) return;
    state.prLoading = true;
    emit('pr');
    try {
      const data = await ctx.api.get('git/pr/status', { ws, ...(fresh ? { fresh: 1 } : {}) });
      if (data && typeof data === 'object' && 'pr' in data) {
        state.pr = data.pr ?? null;
        state.prThreads = data.threads ?? null;
        state.prPartial = Array.isArray(data.partial) ? data.partial : [];
        state.prError = null;
        if (data.provider && (!state.forge || !state.forge.provider)) {
          state.forge = { ...(state.forge || {}), provider: data.provider, available: true };
          emit('forge');
        }
      } else {
        state.pr = null;
        state.prThreads = null;
        state.prPartial = [];
        state.prError = null;
      }
    } catch (e) {
      state.prError = e;
      if (e?.code === 'forge.cliMissing') {
        state.forge = { ...(state.forge || {}), provider: state.forge?.provider || 'github', available: false };
        emit('forge');
      } else if (e?.code === 'forge.auth') {
        state.forge = { ...(state.forge || {}), provider: state.forge?.provider || 'github', available: true, signedIn: false };
        emit('forge');
      }
    }
    state.prLoading = false;
    emit('pr');
  }

  function applyPrUpdate(pr) {
    state.pr = pr;
    state.prError = null;
    emit('pr');
  }

  async function checkAi() {
    if (state.ai !== undefined) return;
    state.ai = false;
    try {
      const agents = await ctx.api.get('agents');
      state.ai = (agents || []).some((a) => a.id === 'claude' && a.available !== false);
    } catch (e) {
      state.ai = false;
    }
    emit('ai');
  }

  // ---- diffs and files ----
  // `force` raises the server's size limits, for a diff the user asked to load anyway.
  function diff(target, { context = 3, ignoreSpace = false, fresh = false, force = false } = {}) {
    const query = { ws, path: target.path, context };
    if (fresh) query.fresh = 1;
    if (target.scope === 'base') query.base = baseRef();
    else if (target.scope.startsWith('commit:')) query.commit = target.scope.slice(7);
    else query.staged = target.scope === 'staged' ? 1 : 0;
    if (ignoreSpace) query.w = 1;
    if (force) query.force = 1;
    return ctx.api.get('git/diff', query);
  }

  // A conflicted file as the blocks of a three-way merge (docs/api.md).
  const conflict = (path) => ctx.api.get('git/conflict', { ws, path });

  async function file(path, ref) {
    const query = ref ? { ws, path, ref } : { ws, path };
    const url = typeof ctx.api.url === 'function' ? ctx.api.url('git/file', query) : 'api/git/file?' + new URLSearchParams(query);
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) {
      const data = await res.json().catch(() => null);
      throw Object.assign(new Error(data?.error || 'HTTP ' + res.status), { status: res.status });
    }
    return res;
  }

  // ---- git actions ----
  // Mutations run one after another so quick clicks cannot race each other in the index.
  function act(name, request, { inline = false } = {}) {
    const run = async () => {
      state.busy = name;
      state.failure = null;
      emit('busy');
      let outcome;
      try {
        outcome = { ok: true, value: await request() };
      } catch (e) {
        const failure = failed(name, e);
        failure.retry = () => act(name, request, { inline });
        if (inline) state.failure = failure;
        else ctx.ui.toast(failure.message, 'error');
        outcome = { ok: false, failure };
      }
      await fresh();
      state.busy = null;
      // The diff on screen may predate the file: have it read again.
      if (outcome.failure?.flags.stale) emit('stale');
      emit('busy');
      return outcome;
    };
    const next = chain.then(run, run);
    chain = next.catch(() => {});
    return next;
  }

  const post = (path, body) => ctx.api.post(path, { ws, ...body });

  const actions = {
    stage: (paths) => act('stage', () => post('git/stage', { paths })),
    stageAll: () => act('stage', () => post('git/stage', { all: true })),
    unstage: (paths) => act('unstage', () => post('git/unstage', { paths })),
    unstageAll: () => act('unstage', () => post('git/unstage', { all: true })),
    discard: (paths) => act('discard', () => post('git/discard', { paths })),
    // Writes the resolved text of a conflicted file and stages it.
    resolve: (path, content) => act('resolve', () => post('git/resolve', { path, content })),
    // `lines` (indexes into the hunk) stages or unstages only part of it.
    hunk: (kind, path, hunk, { context, lines } = {}) => act(kind + '-hunk', () => post('git/' + kind + '-hunk', {
      path, hunk: hunk.header, id: hunk.id, context, ...(lines ? { lines } : {}),
    })),
    // Throws away unstaged changes. The diff view explains a refusal itself.
    discardHunk: (path, hunk, { context, lines } = {}) => act('discard-hunk', () => post('git/discard-hunk', {
      path, hunk: hunk.header, id: hunk.id, context, ...(lines ? { lines } : {}),
    }), { inline: true }),
    commit: (message, { amend = false, noVerify = false } = {}) => act('commit', () => post('git/commit', { message, amend, ...(noVerify ? { noVerify: true } : {}) }), { inline: true }),
    push: async ({ force = false, publish = false } = {}) => {
      const outcome = await act('push', () => post('git/push', { ...(force ? { forceWithLease: true } : {}), ...(publish || !isPublished(state.status) ? { setUpstream: true } : {}) }), { inline: true });
      if (outcome.ok && (state.forge?.provider || state.pr !== undefined)) loadPr({ fresh: true });
      return outcome;
    },
    pull: ({ rebase = false } = {}) => act('pull', () => post('git/pull', { rebase }), { inline: true }),
    fetch: async () => {
      const outcome = await act('fetch', () => post('git/fetch', {}), { inline: true });
      if (outcome.ok) {
        state.fetchedAt = Date.now();
        write('changes.fetched.' + ws, state.fetchedAt);
        emit('busy');
      }
      return outcome;
    },
    abort: () => act('abort', () => post('git/abort', {}), { inline: true }),
    continue: () => act('continue', () => post('git/continue', {}), { inline: true }),
    updateFromBase: async (mode) => {
      const outcome = await act('update', () => post('git/merge-base-update', { mode }), { inline: true });
      if (outcome.ok && outcome.value?.upToDate) ctx.ui.toast(ctx.t('git_alreadyUpToDate').replace('{base}', baseRef()), 'info');
      return outcome;
    },
    createPr: (body) => act('pr', () => post('git/pr/create', body), { inline: true }),
    generate: () => post('git/ai/commit-message', {}),
  };

  // ---- review notes ----
  const labels = () => ({
    intro: ctx.t('rv_intro'),
    removed: ctx.t('rv_removed'),
    commit: ctx.t('rv_inCommit'),
  });

  let noticeTimer = null;
  function saveNotes(how) {
    write('changes.notes.' + ws, state.notes);
    emit('notes', how);
  }

  const notes = {
    all: () => state.notes,
    unsent: () => state.notes.filter((n) => !n.sent),
    forTarget: (target) => state.notes.filter((n) => n.path === target.path && (n.commit ? target.scope === 'commit:' + n.commit : !target.scope.startsWith('commit:'))),
    add(note) {
      state.sendNotice = null;
      const full = { id: Math.random().toString(36).slice(2, 10), created: Date.now(), sent: null, ...note };
      state.notes = [...state.notes, full];
      saveNotes();
      return full;
    },
    update(id, patch) {
      state.notes = state.notes.map((n) => (n.id === id ? { ...n, ...patch } : n));
      saveNotes();
    },
    // Where the note's lines are now; remembered so the message quotes current line numbers.
    place(id, at) {
      const note = state.notes.find((n) => n.id === id);
      if (!note || (note.at?.start === at.start && note.at?.end === at.end && note.at?.state === at.state)) return;
      note.at = at;
      write('changes.notes.' + ws, state.notes);
      emit('notes', 'place');
    },
    remove(id) {
      state.sendNotice = null;
      state.notes = state.notes.filter((n) => n.id !== id);
      saveNotes();
    },
    clear(predicate = () => true) {
      state.sendNotice = null;
      state.notes = state.notes.filter((n) => !predicate(n));
      saveNotes();
    },
    message(list) {
      return formatNotes(list.map((n) => (n.at && n.at.state !== 'away' && n.at.state !== 'outdated' ? { ...n, start: n.at.start, end: n.at.end } : n)), labels());
    },
    async send(ids) {
      const list = state.notes.filter((n) => (ids ? ids.includes(n.id) : !n.sent));
      if (!list.length) return null;
      const text = notes.message(list);
      // Said next to the button that was pressed: a popup would cover what comes next.
      const tell = (notice) => {
        clearTimeout(noticeTimer);
        state.sendNotice = notice;
        emit('notes', 'place');
      };
      tell(null);
      try {
        await ctx.sendToAgent(text, { enter: false });
      } catch (e) {
        tell({ text: ctx.t('rv_sendFailed').replace('{error}', errorText(e)), error: true });
        return null;
      }
      const sentAt = Date.now();
      const sent = new Set(list.map((n) => n.id));
      state.notes = state.notes.map((n) => (sent.has(n.id) ? { ...n, sent: sentAt } : n));
      state.sendNotice = { text: ctx.t(list.length === 1 ? 'rv_sentToast1' : 'rv_sentToast').replace('{n}', list.length), error: false };
      noticeTimer = setTimeout(() => { state.sendNotice = null; emit('notes', 'place'); }, 12_000);
      saveNotes();
      return text;
    },
  };

  function setCollapsed(key, collapsed) {
    if (collapsed) state.collapsed.add(key);
    else state.collapsed.delete(key);
    write('changes.collapsed.' + ws, [...state.collapsed].slice(-200));
  }

  return {
    id: ws,
    state,
    prefs,
    notes,
    actions,
    subscribe,
    emit,
    refresh,
    fresh,
    reload,
    hold,
    release,
    groups,
    targetFor,
    sequence,
    findTarget,
    sameTarget,
    setCurrent,
    setCollapsed,
    loadCompare,
    loadLog,
    refreshLog,
    loadForge,
    loadPr,
    applyPrUpdate,
    checkAi,
    commitDetail,
    diff,
    conflict,
    file,
    baseRef,
    bind(next) {
      ctx = next;
      workspace = { ...workspace, ...next.workspace };
    },
    get ctx() { return ctx; },
    get workspace() { return workspace; },
  };
}
