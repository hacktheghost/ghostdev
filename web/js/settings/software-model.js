// What the interface says about the programs ghostdev installs (GET /software). No DOM: tested
// with node. Texts come as { key, vars } for i18n.
import { causeText, findingText } from './setup-model.js';

const READY = new Set(['in', 'saved', 'key']);

export const working = (job) => !!job && ['queued', 'running'].includes(job.state);
export const itemOf = (state, id) => state?.items.find((i) => i.id === id) || null;
export const jobOf = (state, id) => state?.jobs.find((j) => j.id === id) || null;

/** The state with one job replaced, as the event `software` brings it. */
export function withJob(state, job) {
  const jobs = state.jobs.filter((j) => j.id !== job.id);
  const old = state.jobs.find((j) => j.id === job.id);
  // Events may come out of order around a new request for the same program.
  if (old && old.key !== job.key && old.queuedAt > job.queuedAt) return state;
  // It is there from this moment; the whole of the row follows when the server has looked again.
  const items = job.state !== 'done' ? state.items : state.items.map((i) => (i.id !== job.id ? i
    : { ...i, available: true, version: job.to || i.version, problem: null, update: !!i.latest && i.update && i.latest !== job.to, ...(job.method === 'managed' ? { mine: true, by: 'ghostdev' } : {}) }));
  return { ...state, items, jobs: [...jobs, job].sort((a, b) => a.queuedAt - b.queuedAt) };
}

const mb = (bytes) => (bytes < 1e7 ? (bytes / 1e6).toFixed(1) : String(Math.round(bytes / 1e6)));
export const amount = (step) => (!step.received ? null : step.state === 'done' ? { key: 'sw_got', vars: { done: mb(step.total || step.received) } } : step.total ? { key: 'sw_of', vars: { done: mb(Math.min(step.received, step.total)), total: mb(step.total) } } : { key: 'sw_got', vars: { done: mb(step.received) } });

/**
 * The steps to draw: { id, state, amount, value }. value: 0..1, null when it cannot be told.
 * Signing in is the last one of an agent's first installation, and it is the user's.
 */
export function stepsOf(job, { signIn = false } = {}) {
  const steps = job.steps.map((s) => ({ id: s.id, state: s.state, amount: s.state === 'waiting' ? null : amount(s), value: s.state === 'running' && s.total ? Math.min(1, s.received / s.total) : null }));
  if (signIn && job.kind === 'agent' && job.action === 'install') steps.push({ id: 'signin', state: job.state === 'done' ? 'next' : 'waiting', amount: null, value: null });
  return steps;
}
export const waitText = (wait) => ({ key: 'sw_w_' + (['busy', 'machine', 'other'].includes(wait.code) ? wait.code : 'machine'), vars: wait.params || {} });

export const titleOf = (job) => ({
  key: job.state === 'failed' ? { install: 'sw_failInstall', update: 'sw_failUpdate', rollback: 'sw_failBack' }[job.action] : { install: 'sw_installing', update: 'sw_updating', rollback: 'sw_goingBack' }[job.action],
  vars: { name: job.name },
});

/** How a finished job ended, in one sentence. */
export function endText(job) {
  const vars = { name: job.name, version: job.to || '', from: job.from || '' };
  if (job.action === 'rollback') return { key: 'sw_doneBack', vars };
  if (job.from && job.from !== job.to) return { key: 'sw_doneUpdate', vars };
  return { key: job.action === 'update' ? 'sw_doneSame' : 'sw_doneInstall', vars };
}

/** Why it failed: the causes of an installation in a terminal, and none of them talks of one. */
export function whyText(cause, params, has) {
  const said = causeText(cause, params, has);
  return said.key === 'as_c_unknown' ? { key: 'sw_unknown', vars: {} } : said;
}

/** What can be done after a failure, the first that may help in front; a terminal is the last. */
export function waysOut(job) {
  const retry = { way: job.method, again: true };
  const others = job.action === 'rollback' ? [] : job.others.map((way) => ({ way, again: false }));
  const same = ['network', 'http', 'checksum', 'busy', 'noSpace', 'killed', 'timeout', 'unpack', 'cancelled'].includes(job.cause);
  return [...(same ? [retry, ...others] : [...others, retry]), ...(job.kind === 'agent' && job.action !== 'rollback' ? [{ way: 'terminal', again: false }] : [])];
}

/** The sentence of the one confirmation. `t` for the parts that are words. */
export function consentText(plan, t, has) {
  const size = plan.size ? Math.max(1, Math.round(plan.size / 1e6)) : 0;
  const by = has('sw_b_' + plan.by) ? t('sw_b_' + plan.by) : plan.by || '';
  const base = { name: plan.name, from: plan.from || '', where: plan.where || t('sw_itsFolder'), by };
  if (plan.method === 'own') return { key: 'sw_consent_own', vars: base };
  if (plan.method === 'script') return { key: 'sw_consent_script', vars: base };
  return { key: 'sw_consent_managed', vars: { ...base, what: `${plan.name}${plan.version ? ' ' + plan.version : ''}`, size: size ? t('sw_size', { mb: size }) : '' } };
}
export const blockText = (block) => findingText(block);

/** How many programs have a version the user could want: what the badge counts. */
export const updatesOf = (state) => (state ? state.items.filter((i) => i.available && i.update && !i.skipped && !i.selfUpdates && !working(jobOf(state, i.id))) : []);

/**
 * A row of the Agents screen: { state, action, newer, skipped }. state: 'absent', 'broken', 'ok'.
 * action: the button, or null: 'install', 'repair', 'update'.
 */
export function rowOf(item) {
  if (!item) return { state: null, action: null, newer: null, skipped: null };
  if (!item.available) return { state: 'absent', action: item.superseded ? null : 'install', newer: null, skipped: null };
  if (item.problem) return { state: 'broken', action: 'repair', newer: null, skipped: null };
  const newer = item.update && !item.skipped ? item.latest : null;
  return { state: 'ok', action: newer && !item.selfUpdates ? 'update' : null, newer, skipped: item.update && item.skipped ? item.latest : null };
}

/** 'in', 'out', 'unknown' or null when there is nothing to sign in to. */
export function signedIn(account) {
  if (!account?.accounts?.length) return null;
  const state = (account.accounts.find((a) => a.active) || account.accounts[0]).state;
  return READY.has(state) ? 'in' : state === 'out' ? 'out' : 'unknown';
}

/** A line of the history: { key, vars, ok }. */
export function historyText(entry) {
  const vars = { name: entry.name, from: entry.from || '', to: entry.to || '' };
  if (!entry.ok) return { key: 'sw_h_failed', vars, ok: false };
  const action = entry.action === 'update' && !entry.from ? 'install' : entry.action;
  return { key: 'sw_h_' + action, vars, ok: true };
}

/** A notice of the scheduled updates, or null. */
export function noticeOf(notice, { t, has }) {
  const p = notice.params || {};
  if (notice.code === 'software.updated') return { title: t('sw_n_updated', p), body: [p.from ? t('sw_nb_updated', p) : '', p.older ? t('sw_running', { count: p.older }) : ''].filter(Boolean).join(' ') || p.to };
  if (notice.code !== 'software.updateFailed') return null;
  const why = whyText(p.cause, p.causeParams, has);
  return { title: t('sw_n_updateFailed', p), body: [t(why.key, why.vars), p.from ? t('sw_kept', { version: p.from }) : ''].filter(Boolean).join(' ') };
}
