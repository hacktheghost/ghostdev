// What the server knows about artifacts, for every view of them.
import { get } from '../core/api.js';
import { createEmitter } from '../core/emitter.js';
import { readStore, writeStore } from '../core/settings.js';
import { isNew, markSeen, ofWorkspace } from './model.js';

const SEEN = 'ghost.dev.artifactsSeen';
const changes = createEmitter();
export const onChange = (fn) => changes.on('change', fn);
export const state = { list: [], links: { enabled: false, locked: false, origin: null }, loaded: false, error: null };

let seen = readStore(SEEN, {}) || {};
let busy = null, again = false;

export function load() {
  if (busy) { again = true; return busy; }
  busy = get('artifacts', null, { timeout: 15000 })
    .then((r) => Object.assign(state, { list: r.artifacts, links: r.links, loaded: true, error: null }), (e) => { state.error = e; })
    .finally(() => {
      busy = null;
      changes.emit('change');
      if (again) { again = false; load(); }
    });
  return busy;
}

export const find = (id) => state.list.find((a) => a.id === id) || null;
export const fresh = (a) => isNew(a, seen);
export const freshCount = (ws) => ofWorkspace(state.list, ws).filter(fresh).length;
export function look(a, n) {
  if (!fresh(a) || (seen[a.id] || 0) >= n) return;
  seen = markSeen(seen, state.list, a.id, n);
  writeStore(SEEN, seen);
  changes.emit('change');
}

// An artifact some other part of the app wants shown (a notice): the panel takes it when it draws.
let wanted = null;
export function want(id) { wanted = id; changes.emit('change'); }
export function takeWanted(ws) {
  const a = wanted && find(wanted);
  if (!a || a.workspaceId !== ws) return null;
  wanted = null;
  return a.id;
}
