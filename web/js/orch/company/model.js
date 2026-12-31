// What the company views work out from what the server says. No DOM: tested under node.

export const PRIORITIES = ['high', 'normal', 'low'];
export const LIVE = ['held', 'starting', 'thinking', 'proposed', 'running'];
export const isLive = (cycle) => LIVE.includes(cycle?.status);

/** The items of the plan that wait for the user. */
export const proposed = (company) => (company?.cycle?.status === 'proposed' ? company.cycle.items.filter((i) => i.state === 'proposed') : []);

/** How many things wait for the user: the plan counts once. */
export const waitingFor = (company) => (proposed(company).length ? 1 : 0) + company.objectives.filter((o) => o.claimed && o.status === 'open').length
  + company.departments.reduce((n, d) => n + d.open.filter((m) => m.status === 'review' || m.leadGone).length, 0);

/** The state of the whole company in one word. */
export function pulse(company) {
  if (company.state !== 'running') return company.killedAt ? 'killed' : 'paused';
  if (proposed(company).length) return 'waiting';
  const status = company.cycle?.status;
  if (status === 'held') return 'held';
  if (status === 'starting' || status === 'thinking') return 'thinking';
  return company.budget.active ? 'working' : 'idle';
}

/** What holds the company back now: of the cycle, or of what is left of its plan. No repeats. */
export function holding(company) {
  const cycle = company.cycle;
  const all = !cycle ? [] : cycle.status === 'held' ? cycle.brakes : isLive(cycle) ? cycle.items.filter((i) => i.state === 'waiting').flatMap((i) => i.hold || []) : [];
  const seen = new Set();
  return all.filter((b) => {
    const key = [b.code, b.params?.service, b.params?.limit].join();
    return !seen.has(key) && seen.add(key);
  });
}

export function meterTone(row) {
  if (row.reached || (row.max !== null && row.pct !== null && row.pct > row.max)) return 'over';
  return row.max !== null && row.pct !== null && row.pct > row.max * 0.85 ? 'near' : 'ok';
}

const rank = { open: 0, achieved: 1, dropped: 2 };
export const sortObjectives = (list) => [...list].sort((a, b) => rank[a.status] - rank[b.status] || PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority) || a.createdAt - b.createdAt);

/** Move an id one place in a list; the same list when it cannot go further. */
export function moved(ids, id, step) {
  const at = ids.indexOf(id);
  const to = at + step;
  if (at < 0 || to < 0 || to >= ids.length) return ids;
  const out = [...ids];
  out.splice(at, 1);
  out.splice(to, 0, id);
  return out;
}

/** The body of POST /companies/plan/decide for a draft { order, dropped: Set, notes }. */
export const decision = (company, draft) => ({
  id: company.id, cycle: company.cycle.id,
  approve: draft.order.filter((id) => !draft.dropped.has(id)),
  veto: draft.order.filter((id) => draft.dropped.has(id)).map((id) => ({ id, note: (draft.notes[id] || '').trim() })),
});

/** The same draft for a plan that has changed meanwhile: what is new comes last, what is gone goes. */
export function rebase(draft, company) {
  const ids = proposed(company).map((i) => i.id);
  if (!draft || draft.cycle !== company.cycle.id) return { cycle: company.cycle.id, order: ids, dropped: new Set(), notes: {} };
  return { ...draft, order: draft.order.filter((id) => ids.includes(id)).concat(ids.filter((id) => !draft.order.includes(id))) };
}

// ---- the rhythm: a few usual ones, or a cron expression ----

/** A trigger as the form shows it: { kind: daily|weekdays|weekly|hours|manual|cron, time, day, hours, cron, tz } */
export function rhythmOf(trigger) {
  const out = { kind: 'daily', time: '09:00', day: 1, hours: 4, cron: '0 9 * * *', tz: trigger?.tz || '' };
  if (!trigger) return out;
  if (trigger.type === 'manual') return { ...out, kind: 'manual' };
  if (trigger.type === 'interval') return { ...out, kind: 'hours', hours: Math.max(1, Math.round(trigger.minutes / 60)) };
  out.cron = trigger.cron;
  const m = /^(\d{1,2}) (\d{1,2}) \* \* (\*|1-5|[0-7])$/.exec(trigger.cron || '');
  if (!m) return { ...out, kind: 'cron' };
  out.time = m[2].padStart(2, '0') + ':' + m[1].padStart(2, '0');
  if (m[3] === '*') return out;
  if (m[3] === '1-5') return { ...out, kind: 'weekdays' };
  return { ...out, kind: 'weekly', day: Number(m[3]) % 7 };
}

export function triggerOf(r) {
  if (r.kind === 'manual') return { type: 'manual' };
  if (r.kind === 'hours') return { type: 'interval', minutes: Number(r.hours) * 60 };
  const [hour, minute] = String(r.time || '09:00').split(':').map(Number);
  const cron = r.kind === 'cron' ? r.cron.trim() : `${minute} ${hour} * * ${r.kind === 'weekdays' ? '1-5' : r.kind === 'weekly' ? r.day : '*'}`;
  return { type: 'schedule', cron, ...(r.tz ? { tz: r.tz } : {}) };
}

// ---- the form ----

/** What a new company starts from. `template` may be null; `say(key, fallback)` translates its texts. */
export function draftFrom(template, defaults, { projects = [], say = (key, text) => text } = {}) {
  const T = template && 'or_cot_' + template.id.replace(/-/g, '_') + '_';
  return {
    id: null, template: template?.id || null, name: template ? say(T + 'name', template.name) : '', purpose: template ? say(T + 'purpose', template.purpose) : '', projects,
    crews: template ? template.crews.map((c) => ({ ...structuredClone(c), name: c.key === template.chief ? say('or_cot_direction', c.name) : say(T + c.key, c.name), description: c.key === template.chief ? say('or_cot_direction_d', c.description) : say(T + c.key + '_r', c.description) })) : [],
    chief: template ? template.chief : '',
    departments: template ? template.departments.map((d) => ({ crew: d.crew, name: say(T + d.crew, d.name), remit: say(T + d.crew + '_r', d.remit) })) : [],
    objectives: template ? template.objectives.map((o, i) => ({ title: say(T + 'o' + i, o.title), result: say(T + 'o' + i + '_m', o.result), priority: o.priority, department: o.department })) : [],
    ...settingsOf(null, defaults),
  };
}

function settingsOf(company, defaults) {
  const from = company || defaults;
  return {
    autonomy: from.autonomy, gate: from.gate, telegram: from.telegram, afterReset: from.afterReset, limits: { ...from.limits },
    ceilings: structuredClone(from.ceilings), quiet: from.quiet ? { ...from.quiet } : null, lastQuiet: from.quiet ? { ...from.quiet } : { ...defaults.quiet },
    rhythm: rhythmOf(company ? company.rhythm.trigger : defaults.rhythm), digest: company ? !!company.digest : true, digestAt: rhythmOf(company?.digest?.trigger || defaults.digest),
  };
}

export const draftOf = (company, defaults) => ({
  id: company.id, template: null, name: company.name, purpose: company.purpose, projects: [...company.projects], crews: [], chief: company.chief.crew,
  departments: company.departments.map((d) => ({ id: d.id, crew: d.crew, name: d.name, remit: d.remit })), objectives: [], ...settingsOf(company, defaults),
});

/** The request of a draft: { path, body }. */
export function requestOf(d) {
  const shared = {
    name: d.name, purpose: d.purpose, projects: d.projects, autonomy: d.autonomy, gate: d.gate, telegram: d.telegram, afterReset: d.afterReset,
    limits: Object.fromEntries(Object.entries(d.limits).map(([k, v]) => [k, Number(v)])),
    ceilings: { all: { window: Number(d.ceilings.all.window), weekly: Number(d.ceilings.all.weekly) }, services: d.ceilings.services },
    quiet: d.quiet, rhythm: triggerOf(d.rhythm), digest: d.digest ? triggerOf(d.digestAt) : null,
  };
  const departments = d.departments.map(({ id, crew, name, remit }) => ({ ...(id ? { id } : {}), crew, name, remit }));
  if (d.id) return { path: 'companies/update', body: { id: d.id, ...shared, departments, chief: { crew: d.chief } } };
  const used = new Set([d.chief, ...departments.map((x) => x.crew)]);
  return {
    path: 'companies/setup',
    body: {
      crews: d.crews.filter((c) => used.has(c.key)),
      company: { ...shared, departments, chief: d.chief, objectives: d.objectives.map((o) => ({ ...o, department: departments.findIndex((x) => x.crew === o.department) })) },
    },
  };
}

/** The agents that would work, once each: [{ agent, model }]. `known`: the crews that exist. */
export function agentsOf(d, known) {
  const seen = new Map();
  for (const ref of [d.chief, ...d.departments.map((x) => x.crew)]) {
    const crew = d.crews.find((c) => c.key === ref) || known.get(ref);
    for (const m of crew?.members || []) seen.set(m.agent + ' ' + (m.model || ''), { agent: m.agent, model: m.model || null });
  }
  return [...seen.values()];
}

/** Everyone in the new crews on one agent. */
export function runOn(d, agent, model) {
  for (const c of d.crews) for (const m of c.members) { m.agent = agent; m.model = model || null; }
}
