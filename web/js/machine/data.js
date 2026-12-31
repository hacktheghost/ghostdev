// The guard's summary (in the bar) and the whole machine (in the panel), as the server sends them.
import { get, post } from '../core/api.js';
import { bus, subscribe } from '../core/live.js';
import { createEmitter } from '../core/emitter.js';
import { isOwner } from '../core/role.js';

const events = createEmitter();
export const on = events.on; // 'summary', 'view'
export const data = { summary: null, view: null, incidents: null };

export async function readSummary() {
  if (!isOwner()) return;
  try { data.summary = await get('machine/summary', null, { timeout: 8000 }); } catch (e) { return; } // an older server has none
  events.emit('summary');
}
export function setView(view) {
  data.view = view;
  data.summary = view;
  events.emit('view');
  events.emit('summary');
}
export const readView = async () => setView(await get('machine', null, { timeout: 15000 }));
export async function readIncidents() {
  data.incidents = (await get('machine/incidents', null, { timeout: 15000 })).incidents;
  events.emit('view');
}
// Whatever changes something answers with nothing the panel needs: it reads it all again.
export async function act(path, body) {
  const answer = await post(path, body);
  await readView().catch(() => {});
  return answer;
}
export async function configure(change) { setView(await post('machine/settings', change)); }

export function start() {
  subscribe('machine', (summary) => { data.summary = summary; events.emit('summary'); });
  bus.on('stream-open', readSummary);
  readSummary();
  // Without a live stream nothing says when it changes.
  setInterval(() => { if (!document.hidden && document.documentElement.dataset.live !== 'events') readSummary(); }, 15000);
}
