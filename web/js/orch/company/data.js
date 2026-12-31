// The companies of agents, kept current by the server's events (docs/companies.md).
import { get, post } from '../../core/api.js';
import { subscribe } from '../../core/live.js';
import * as store from '../../core/store.js';
import { createEmitter } from '../../core/emitter.js';

const events = createEmitter();
export const on = events.on; // 'companies' (id or nothing)

export const companies = new Map();
export const status = { state: 'loading', error: null };
export const sorted = () => [...companies.values()].sort((a, b) => a.createdAt - b.createdAt);

export function put(company) {
  companies.set(company.id, company);
  events.emit('companies', company.id);
  return company;
}

export async function load() {
  try {
    const list = await get('companies');
    companies.clear();
    for (const c of list) companies.set(c.id, c);
    status.state = 'ready';
  } catch (e) {
    if (status.state !== 'ready') { status.state = 'error'; status.error = e; }
  }
  events.emit('companies');
}

let catalogue = null;
/** { templates, defaults } for the form. */
export function loadCatalogue() {
  catalogue ||= get('companies/templates').catch((e) => { catalogue = null; throw e; });
  return catalogue;
}

export const cyclesOf = (id) => get('companies/cycles', { id, limit: 40 });
export const preview = (body) => post('companies/preview', body, { timeout: 15000 });
/** Any change; the server answers with the company as it is now. */
export const act = async (path, body) => put(await post(path, body, { timeout: 90000 }));
export async function remove(id) {
  await post('companies/delete', { id });
  companies.delete(id);
  events.emit('companies');
}

let started = false;
export function start() {
  if (started) return;
  started = true;
  subscribe('company', put);
  subscribe('company-removed', (d) => { if (companies.delete(d.id)) events.emit('companies'); });
  let live = document.documentElement.dataset.live;
  new MutationObserver(() => {
    const next = document.documentElement.dataset.live;
    if (next !== live && next === 'events') load();
    live = next;
  }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-live'] });
  setInterval(() => { if (!document.hidden && document.documentElement.dataset.live !== 'events') load(); }, 10000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });
  store.on('online', () => { if (store.data.online) load(); });
  load();
}
