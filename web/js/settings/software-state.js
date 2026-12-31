// GET /software as it changes: the programs ghostdev installs, and what is being installed now.
// The server pushes each step; without an event stream it is asked for while something goes on.
import { get, post } from '../core/api.js';
import { createEmitter } from '../core/emitter.js';
import { refresh, subscribe } from '../core/live.js';
import { isOwner } from '../core/role.js';
import * as store from '../core/store.js';
import { addStrings, has, t } from '../i18n/index.js';
import { noticeOpeners, noticeTexts, renderInbox } from '../topbar/inbox.js';
import { failTexts, toast } from '../ui/toast.js';
import strings from './software-i18n.js';
import './setup-state.js'; // the strings of causes and findings
import { endText, jobOf, noticeOf, titleOf, withJob, working } from './software-model.js';

addStrings(strings);
failTexts.push((e) => {
  const key = String(e?.code || '').startsWith('software.') ? 'sw_e_' + e.code.slice(9) : '';
  return key && has(key) ? t(key, e.params || {}) : null;
});
noticeTexts.push((n) => noticeOf(n, { t, has }));
noticeOpeners.push((n) => {
  if (!/^software\./.test(n.code || '')) return false;
  import('./agents.js').then((m) => m.openAgents());
  return true;
});

const bus = createEmitter();
let state = null, timer = null, asking = null, askAgain = false;
const watched = new Map(); // id -> how many views show its job: they say how it ended
const ends = new Set();

export const software = () => state;
export const onSoftware = (fn) => bus.on('state', fn);

function set(next) {
  const before = state;
  state = next;
  for (const job of state.jobs) {
    if (working(job) || ends.has(job.key)) continue;
    ends.add(job.key);
    if (before && working(jobOf(before, job.id))) ended(job);
  }
  bus.emit('state', state);
  clearTimeout(timer);
  if (state.jobs.some(working)) timer = setTimeout(loadSoftware, document.documentElement.dataset.live === 'events' ? 15000 : 1200);
}

// Installed, updated or gone: every list of agents is told, and whoever looks elsewhere too.
async function ended(job) {
  if (!watched.get(job.id) && job.by === 'user' && job.state !== 'cancelled') {
    const said = job.state === 'done' ? endText(job) : titleOf(job);
    toast(t(said.key, said.vars), job.state === 'done' ? 'info' : 'error');
  }
  if (job.state !== 'done') return;
  try { store.setAgents(await get('agents')); } catch (e) { /* the next time the list is opened */ }
  refresh('agents');
}

/** Reads it again; one question at a time. Resolves the state, or null when it cannot be read. */
export function loadSoftware({ refresh: again = false } = {}) {
  if (!isOwner()) return Promise.resolve(null);
  if (asking) { askAgain = true; return asking; }
  asking = get('software', again ? { refresh: 1 } : null, { timeout: 60000 }).then((v) => { set(v); return v; }, () => state).finally(() => {
    asking = null;
    if (askAgain) { askAgain = false; loadSoftware(); }
  });
  return asking;
}

/** A change to the settings, or an order: answers with the server's word, and the state follows. */
export async function order(path, body = {}, opts = { timeout: 60000 }) {
  const answer = await post('software/' + path, body, opts);
  if (answer?.items) set(answer);
  else if (answer?.job && state) set(withJob(state, answer.job));
  else await loadSoftware();
  return answer;
}

/** While a view shows this program's job, its end is not said a second time. Returns the way out. */
export function watching(id) {
  watched.set(id, (watched.get(id) || 0) + 1);
  return () => watched.set(id, watched.get(id) - 1);
}

subscribe('software', (e) => { if (e?.job && state) set(withJob(state, e.job)); else loadSoftware(); });

export function initSoftware() {
  if (!isOwner()) return;
  loadSoftware().then(() => renderInbox());
}
