// The steps of one session as the server gives them: the first page, what changed since a
// cursor, pages of history, and one step's detail. One store per mounted chat.
import { get } from '../core/api.js';
import { subscribe } from '../core/live.js';
import { createEmitter } from '../core/emitter.js';
import { MAX_STEPS, PAGE, loadFailure, lowestSeq, mergeSteps, trimSteps } from './model.js';

const WAIT_RETRY_MS = 2000;

export function createChatStore(session, { startedAt = () => 0 } = {}) {
  const events = createEmitter();
  const state = {
    status: 'loading', // loading | ready | waiting | none | gone | error
    error: null,
    stale: false,      // an update failed: what is shown may be behind
    steps: [],
    cursor: null,
    more: false,       // older steps exist on the server
    first: 1,
    total: 0,
    pending: [],
    usage: null,
    meta: {},
    lines: null,
    agent: null,
    reset: false,      // the conversation was replaced (after /clear)
    following: true,   // the newest steps are loaded; false after trimming them to read back
    missed: 0,         // steps that arrived while not following
    loadingEarlier: false,
  };
  const details = new Map(); // id -> { rev, promise }
  let dead = false;
  let tries = 0;
  let timer = null;
  let updating = false;
  let again = false;
  const emit = (what) => { if (!dead) events.emit('change', what); };

  function take(data) {
    state.cursor = data.cursor ?? state.cursor;
    state.total = data.total ?? state.total;
    state.first = data.first ?? state.first;
    state.pending = data.pending || [];
    state.usage = data.usage || state.usage;
    state.meta = data.meta || state.meta;
    state.lines = data.transcript?.lines || state.lines;
    state.agent = data.agent || state.agent;
  }

  async function load() {
    clearTimeout(timer);
    let data;
    try {
      data = await get('chat/steps', { s: session, limit: PAGE }, { timeout: 30000 });
    } catch (e) {
      if (dead) return;
      const kind = loadFailure(e, { startedAt: startedAt(), tries });
      // What is already on screen stays, marked as possibly behind.
      if (kind === 'error' && state.steps.length) { state.stale = true; state.error = e; return emit('error'); }
      state.status = kind;
      state.error = e;
      if (kind === 'waiting') { tries += 1; timer = setTimeout(load, WAIT_RETRY_MS); }
      return emit('status');
    }
    if (dead) return;
    tries = 0;
    take(data);
    state.steps = mergeSteps([], data.steps);
    state.more = !!data.more;
    state.status = 'ready';
    state.error = null;
    state.stale = false;
    state.following = true;
    state.missed = 0;
    emit('replace');
  }

  // What is new or changed since the cursor. One request at a time; an event that arrives
  // meanwhile asks once more afterwards.
  async function update() {
    if (dead) return;
    if (state.status !== 'ready') { if (state.status !== 'loading') load(); return; }
    if (updating) { again = true; return; }
    updating = true;
    try {
      let more = true;
      for (let guard = 0; more && guard < 60 && !dead; guard++) {
        const data = await get('chat/steps', { s: session, after: state.cursor, limit: 500 }, { timeout: 30000 });
        if (dead) return;
        if (data.reset) {
          take(data);
          state.steps = mergeSteps([], data.steps);
          state.more = !!data.more;
          state.reset = true;
          state.following = true;
          state.missed = 0;
          details.clear();
          emit('replace');
          more = false;
          continue;
        }
        const pending = state.pending;
        take(data);
        if (state.following) {
          const merged = trimSteps(mergeSteps(state.steps, data.steps), MAX_STEPS, 'newest');
          if (merged.dropped) state.more = true;
          state.steps = merged.steps;
        } else {
          // Reading back: steps already loaded are refreshed, new ones are only counted.
          const have = new Set(state.steps.map((s) => s.id));
          state.steps = mergeSteps(state.steps, data.steps.filter((s) => have.has(s.id)));
          state.missed += data.steps.filter((s) => !have.has(s.id)).length;
        }
        more = !!data.more;
        state.stale = false;
        if (data.steps.length || JSON.stringify(pending) !== JSON.stringify(state.pending)) emit('update');
      }
    } catch (e) {
      if (dead) return;
      const kind = loadFailure(e);
      if (kind === 'error') { state.stale = true; state.error = e; emit('error'); } else { state.status = kind; state.error = e; emit('status'); }
    } finally {
      updating = false;
      if (again && !dead) { again = false; update(); }
    }
  }

  /** A page of history in front of what is loaded. Past the bound, the newest steps go. */
  async function loadEarlier() {
    const before = lowestSeq(state.steps);
    if (dead || state.loadingEarlier || !state.more || before === null || state.status !== 'ready') return false;
    state.loadingEarlier = true;
    emit('paging');
    try {
      const data = await get('chat/steps', { s: session, before, limit: PAGE }, { timeout: 30000 });
      if (dead) return false;
      const merged = trimSteps(mergeSteps(state.steps, data.steps), MAX_STEPS, 'oldest');
      if (merged.dropped) state.following = false;
      state.steps = merged.steps;
      state.more = !!data.more && data.steps.length > 0;
      state.first = data.first ?? state.first;
      state.loadingEarlier = false;
      emit('earlier');
      return true;
    } catch (e) {
      state.loadingEarlier = false;
      if (!dead) { state.stale = true; state.error = e; emit('error'); }
      return false;
    }
  }

  /** One step in full, asked once per version of the step. */
  function detail(step, max) {
    const key = step.id + (max ? ':' + max : '');
    const cached = details.get(key);
    if (cached && cached.rev === step.rev) return cached.promise;
    const promise = get('chat/step', { s: session, id: step.id, max }, { timeout: 30000 }).then((full) => full.detail || {});
    details.set(key, { rev: step.rev, promise });
    promise.catch(() => { if (details.get(key)?.promise === promise) details.delete(key); });
    return promise;
  }

  const off = subscribe('chat', (event) => { if (event?.s === session) update(); });
  load();

  return {
    state,
    on: (fn) => events.on('change', fn),
    update,
    retry: () => { state.status = state.steps.length ? 'ready' : 'loading'; if (state.steps.length) update(); else { emit('status'); load(); } },
    reload: () => load(),
    loadEarlier,
    detail,
    destroy() { dead = true; clearTimeout(timer); off(); },
  };
}
