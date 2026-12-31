'use strict';
/*
 * Companies: the layer above crews. A company has departments (each one a crew), standing
 * objectives, and a chief: the lead of one more crew, who is started once per cycle to decide
 * what each department does next. The chief only writes a plan. The server starts what is on it,
 * as ordinary missions, and only while no brake holds (brakes.js).
 *
 * A cycle is an entry that says what the chief saw, what it assigned, what it left and why:
 *   held       a brake keeps the chief from starting; looked at again until it lets go
 *   starting   the chief's workspace is being asked for
 *   thinking   the chief is at work on the plan
 *   proposed   items of the plan wait for the user
 *   running    decided; items may still wait for a brake
 *   closed | failed | cancelled (kill switch) | skipped (its time passed with the server down)
 *
 * One company does one thing at a time (pump), and every step is written down before it is
 * taken, so that a restart neither loses a cycle nor runs it twice (reconcile).
 */
const { newId, clip, oneLine, refuser } = require('../common');
const { createClock } = require('../../shared/clock');
const { nextDue } = require('../../automations/model');
const { createModel, DEFAULTS, MAX_COMPANIES, MAX_OBJECTIVES, PRIORITIES } = require('./model');
const { createBrakes } = require('./brakes');
const briefing = require('./briefing');
const reports = require('./report');

const LIVE = ['held', 'starting', 'thinking', 'proposed', 'running'];
const ENDED = ['done', 'failed', 'stopped'];
const KEEP_CYCLES = 40;
const FULL_CYCLES = 6;           // older ones keep their plan with the briefs cut
const KEEP_DIGESTS = 8;
const MAX_NOTES = 20;
const TICK_MS = 10000;
const TIDY_MS = 2 * 60 * 1000;   // the chief's workspace is archived this long after its cycle
const MAX_BRIEF = 6000;
const WEEK = 7 * 24 * 60 * 60 * 1000;

// ctx: { app, crews, missions, messages, roles, conclude(ws, text), kickQueue(), unused(ws, about) };
// options (tests): now, limitsOf
//
// `unused` is the one place that hears that an agent of a company is no longer in use, with
// about = { role: 'chief' | 'member', company, mission, why }. What becomes of it is decided there
// (crew-api.js); it may be told more than once.
function createCompanies(ctx, options = {}) {
  const { app, crews, missions, messages, roles } = ctx;
  const { HttpError } = app;
  const refuse = refuser(HttpError);
  const now = options.now || Date.now;
  const number = (key, fallback) => (Number(app.cfg.env[key]) > 0 ? Number(app.cfg.env[key]) : fallback);
  const tidyMs = number('GHOSTDEV_COMPANY_TIDY_MS', TIDY_MS);
  const model = createModel({ app, crews });
  const brakes = createBrakes({
    now,
    limitsOf: options.limitsOf || ((agent, name) => app.models.limits(agent, name)),
    touch: () => app.usage.touch(),
    budgetOf: options.budgetOf || ((agent) => (app.providers ? app.providers.budget(agent) : null)),
    room: (agent) => app.machine.admit({ kind: 'company', agent })
  });

  const companies = new Map((app.store.get('companies') || []).map((c) => [c.id, c]));
  const cycles = new Map(Object.entries(app.store.get('companyCycles') || {})); // company -> entries, oldest first
  let stopped = false, pumping = null, again = false, soon = null;
  const dirty = new Set(); // companies to announce

  function persist() {
    app.store.set('companies', [...companies.values()]);
    app.store.set('companyCycles', Object.fromEntries(cycles));
  }
  const find = (id) => {
    const c = typeof id === 'string' ? companies.get(id) : null;
    if (!c) throw refuse(404, 'company.notFound', 'no such company');
    return c;
  };
  const entries = (c) => cycles.get(c.id) || [];
  const current = (c) => { const last = entries(c)[entries(c).length - 1]; return last && LIVE.includes(last.status) ? last : null; };
  const chiefOf = (c) => { const crew = crews.peek(c.chief.crew); return crew ? { crew, lead: crew.members.find((m) => m.lead) } : null; };
  const department = (c, id) => c.departments.find((d) => d.id === id) || null;
  const objective = (c, id) => c.objectives.find((o) => o.id === id) || null;
  const projectName = (id) => { const p = app.projects.get(id); return p ? p.name : 'a removed project'; };
  const projectsOf = (c, crew) => c.projects.filter((id) => app.projects.get(id) && (!crew || crew.projects === 'all' || crew.projects.includes(id)));
  const autonomyOf = (c, item) => { const o = objective(c, item.objective); return (o && o.autonomy) || c.autonomy; };

  // ---- what is going on ---------------------------------------------------------

  const ofCompany = (c) => missions.all().filter((m) => m.company && m.company.id === c.id);
  // Of a department: every mission its crew has in the company's projects, the user's own too.
  const ofDepartment = (c, d) => missions.all().filter((m) => m.crew === d.crew && c.projects.includes(m.project) && !(m.company && (m.company.chief || (m.company.id === c.id && m.company.department !== d.id))));
  const openOf = (c, d) => ofDepartment(c, d).filter(missions.isOpen);
  // Everything after the previous cycle that got as far as a plan.
  function sinceOf(c, cyc) {
    const before = entries(c).filter((e) => e !== cyc && e.plannedAt && e.plannedAt < cyc.at);
    return before.length ? before[before.length - 1].plannedAt : c.createdAt;
  }
  const ended = (c, d, since) => ofDepartment(c, d).filter((m) => ENDED.includes(m.status) && m.updatedAt > since);
  const everybody = (c) => {
    const chief = chiefOf(c);
    return (chief ? [chief.lead] : []).concat(c.departments.flatMap((d) => (crews.peek(d.crew) || { members: [] }).members));
  };
  const active = (c) => missions.activeAgents(null, c.id);

  function stateOf(c, d) {
    const crew = crews.peek(d.crew);
    if (!crew) return 'gone';
    const open = openOf(c, d);
    if (open.some((m) => m.leadGone)) return 'blocked';
    if (open.some((m) => m.status === 'review')) return 'review';
    if (open.length) return 'working';
    return crew.paused ? 'paused' : 'idle';
  }

  const brief = (m) => ({ id: m.id, title: m.title, status: m.status, leadGone: !!m.leadGone, project: m.project, updatedAt: m.updatedAt });
  function view(c) {
    const chief = chiefOf(c);
    const now24 = brakes.startsToday(c);
    const list = entries(c);
    return structuredClone({
      id: c.id, name: c.name, purpose: c.purpose, projects: c.projects, state: c.state, killedAt: c.killedAt || null, autonomy: c.autonomy, gate: c.gate,
      telegram: c.telegram, afterReset: c.afterReset, limits: c.limits, ceilings: c.ceilings, quiet: c.quiet,
      rhythm: { trigger: c.rhythm.trigger, nextRun: c.state === 'running' ? c.rhythm.nextRun || null : null },
      digest: c.digest ? { trigger: c.digest.trigger, nextRun: c.state === 'running' ? c.digest.nextRun || null : null } : null,
      chief: { crew: c.chief.crew, crewName: chief ? chief.crew.name : null, name: chief ? chief.lead.name : null, role: chief ? chief.lead.role : null, avatar: chief ? chief.lead.avatar : '' },
      departments: c.departments.map((d) => {
        const crew = crews.peek(d.crew);
        return Object.assign({}, d, { crewName: crew ? crew.name : null, state: stateOf(c, d), open: openOf(c, d).map(brief), people: crew ? crew.members.map((m) => ({ id: m.id, name: m.name, role: m.role, avatar: m.avatar, lead: m.lead })) : [] });
      }),
      objectives: c.objectives, notes: c.notes.filter((n) => !n.cycle),
      cycle: list[list.length - 1] || null, reports: { last: ([...list].reverse().find((e) => e.report) || { report: null }).report, digest: c.digests[c.digests.length - 1] || null },
      budget: { startedToday: now24.length, active: active(c), meters: brakes.meters(c, everybody(c)) },
      createdAt: c.createdAt, updatedAt: c.updatedAt
    });
  }

  // Announced a moment later, once for everything that changed together.
  function announce(c) {
    dirty.add(c.id);
    if (dirty.size === 1) {
      setTimeout(() => {
        const ids = [...dirty];
        dirty.clear();
        if (!stopped) for (const id of ids) if (companies.has(id)) app.events.emit('company', view(companies.get(id)));
      }, 60).unref();
    }
  }
  function touch(c) {
    c.updatedAt = now();
    persist();
    announce(c);
  }

  // ---- the user's company -------------------------------------------------------

  function wheel(c, kind, trigger) {
    return { company: c.id, kind, trigger, nextRun: null };
  }
  function setRhythm(c, body) {
    for (const [key, fallback] of [['rhythm', DEFAULTS.rhythm], ['digest', DEFAULTS.digest]]) {
      if (body[key] === undefined && c[key] !== undefined) continue;
      if (key === 'digest' && body.digest === null) { c.digest = null; continue; }
      const trigger = body[key] === undefined ? Object.assign({}, fallback) : model.trigger(body[key], key);
      if (c[key] && JSON.stringify(c[key].trigger) === JSON.stringify(trigger)) continue;
      c[key] = wheel(c, key, trigger);
      clock.reset(c[key]);
    }
  }
  const newObjective = (fields) => Object.assign({ id: newId() }, fields, { missions: [], notes: [], claimed: null, createdAt: now(), updatedAt: now() });

  function create(body) {
    if (companies.size >= MAX_COMPANIES) throw refuse(409, 'company.tooMany', `there are already ${MAX_COMPANIES} companies`, {}, { max: MAX_COMPANIES });
    const fields = model.company(body, null);
    const c = Object.assign({ id: newId() }, fields, {
      state: 'paused', killedAt: null, objectives: [], notes: [], digests: [], starts: [], seq: 0, createdAt: now(), updatedAt: now()
    });
    setRhythm(c, body);
    if (body.objectives !== undefined) {
      if (!Array.isArray(body.objectives) || body.objectives.length > MAX_OBJECTIVES) throw model.bad('company.objectives', 'objectives', `at most ${MAX_OBJECTIVES} objectives`, { max: MAX_OBJECTIVES });
      c.objectives = body.objectives.map((o, i) => {
        // By position too: a department of a new company has no id yet.
        const input = Object.assign({}, o, Number.isInteger(o && o.department) && c.departments[o.department] ? { department: c.departments[o.department].id } : {});
        try { return newObjective(model.objective(input, null, c)); } catch (e) {
          if (e.extra && e.extra.field) e.extra.field = `objectives.${i}.${e.extra.field}`;
          throw e;
        }
      });
    }
    companies.set(c.id, c);
    cycles.set(c.id, []);
    touch(c);
    return view(c);
  }

  // The crews and the company in one go; when something is refused, nothing is left behind.
  // crews: [{ key, ...as /crews/create }]; departments and chief name a key, or a crew that exists.
  async function setup(body) {
    const wanted = Array.isArray(body.crews) ? body.crews : [];
    if (wanted.length > 12) throw model.bad('company.departments', 'crews', 'too many crews', { max: 12 });
    if (companies.size >= MAX_COMPANIES) throw refuse(409, 'company.tooMany', `there are already ${MAX_COMPANIES} companies`, {}, { max: MAX_COMPANIES });
    const input = body.company && typeof body.company === 'object' ? body.company : {};
    const made = new Map();
    try {
      for (let i = 0; i < wanted.length; i++) {
        const { key, ...crew } = wanted[i] && typeof wanted[i] === 'object' ? wanted[i] : {};
        if (typeof key !== 'string' || !key || made.has(key)) throw model.bad('company.crew', `crews.${i}`, 'each new crew needs a key of its own');
        try { made.set(key, (await crews.create(Object.assign({}, crew, { projects: input.projects }))).id); } catch (e) {
          if (e.extra && e.extra.field) e.extra.field = `crews.${i}.${e.extra.field}`;
          throw e;
        }
      }
      const crewId = (ref) => made.get(ref) || ref;
      const departments = Array.isArray(input.departments) ? input.departments.map((d) => Object.assign({}, d, { crew: crewId(d && d.crew) })) : input.departments;
      return create(Object.assign({}, input, { departments, chief: { crew: crewId(typeof input.chief === 'string' ? input.chief : input.chief && input.chief.crew) } }));
    } catch (e) {
      for (const id of made.values()) { try { crews.remove({ id }); } catch (x) { /* somebody gave it a mission meanwhile */ } }
      throw e;
    }
  }

  function update(body) {
    const c = find(body.id);
    const fields = model.company(body, c);
    const gone = c.departments.filter((d) => !fields.departments.some((x) => x.id === d.id)).map((d) => d.id);
    const kept = c.objectives.find((o) => gone.includes(o.department) && o.status === 'open');
    if (kept) throw refuse(409, 'company.departmentUsed', `the objective "${kept.title}" belongs to a department you removed: give it to another one first`, { field: 'departments' }, { title: kept.title });
    const next = Object.assign({}, c);
    setRhythm(next, body); // throws before anything is changed
    Object.assign(c, fields, { rhythm: next.rhythm, digest: next.digest });
    touch(c);
    clock.arm();
    kick();
    return view(c);
  }

  function remove(body) {
    const c = find(body.id);
    const open = ofCompany(c).filter(missions.isOpen).map((m) => m.id);
    if (open.length || (current(c) && current(c).status === 'starting')) throw refuse(409, 'company.busy', 'the company still has open missions: stop everything first', { missions: open }, { missions: open });
    companies.delete(c.id);
    cycles.delete(c.id);
    persist();
    app.events.emit('company-removed', { id: c.id });
    return { ok: true };
  }

  function saveObjective(body) {
    const c = find(body.company);
    const old = body.id === undefined || body.id === null ? null : objective(c, body.id);
    if (body.id && !old) throw refuse(404, 'company.noObjective', 'no such objective');
    if (!old && c.objectives.length >= MAX_OBJECTIVES) throw refuse(409, 'company.objectives', `at most ${MAX_OBJECTIVES} objectives`, {}, { max: MAX_OBJECTIVES });
    const fields = model.objective(body, old, c);
    if (!old) c.objectives.push(newObjective(fields));
    else {
      Object.assign(old, fields, { updatedAt: now() });
      // The user's word settles what the chief said.
      if (body.status !== undefined || body.claimed === null) old.claimed = null;
      if (fields.status === 'achieved' && fields.progress === null) old.progress = 100;
    }
    touch(c);
    return view(c);
  }

  function removeObjective(body) {
    const c = find(body.company);
    if (!objective(c, body.id)) throw refuse(404, 'company.noObjective', 'no such objective');
    c.objectives = c.objectives.filter((o) => o.id !== body.id);
    touch(c);
    return view(c);
  }

  // ---- pause, resume, kill ----------------------------------------------------------

  function pause(body) {
    const c = find(body.id);
    c.state = 'paused';
    touch(c);
    kick();
    return view(c);
  }

  function resume(body) {
    const c = find(body.id);
    if (!projectsOf(c).length) throw refuse(409, 'company.noProject', 'the company has no project left: give it one first');
    if (c.state !== 'running') {
      Object.assign(c, { state: 'running', killedAt: null });
      for (const w of [c.rhythm, c.digest]) if (w) clock.reset(w);
    }
    touch(c);
    clock.arm();
    kick();
    ctx.kickQueue();
    return view(c);
  }

  // Pause it, drop the plan and end the agents of every mission it has open.
  async function kill(body) {
    const c = find(body.id);
    Object.assign(c, { state: 'paused', killedAt: now() });
    const cyc = current(c);
    if (cyc) {
      for (const i of cyc.items) if (['proposed', 'waiting', 'starting'].includes(i.state)) Object.assign(i, { state: 'dropped', note: 'stopped by the user', hold: [] });
      Object.assign(cyc, { status: 'cancelled', closedAt: now(), brakes: [] });
      setBrakes(cyc, []);
    }
    const open = ofCompany(c).filter((m) => missions.isOpen(m) && m.lead);
    touch(c);
    // A chief that has handed in its plan is still there for a while.
    const idle = entries(c).filter((e) => e.ws && !e.tidied && !open.some((m) => m.lead === e.ws)).map((e) => [missions.peek(e.mission), e.ws]).filter(([m]) => m);
    await Promise.all(open.map((m) => missions.kill(m)).concat(idle.map(([m, ws]) => missions.endAgents(m, [ws]))));
    touch(c);
    return Object.assign(view(c), { stopped: open.map((m) => m.id) });
  }

  // ---- cycles ----------------------------------------------------------------------

  function add(c, source, fields = {}) {
    const cyc = Object.assign({
      id: newId(), n: ++c.seq, source, status: 'held', at: now(), startedAt: null, plannedAt: null, closedAt: null, brakes: [], heldBy: [],
      mission: null, ws: null, saw: null, items: [], left: [], progress: [], summary: '', reason: null, skipped: 0, report: null
    }, fields);
    const list = entries(c).concat(cyc).slice(-KEEP_CYCLES);
    for (const old of list.slice(0, -FULL_CYCLES)) for (const i of old.items) i.brief = clip(i.brief, 300);
    cycles.set(c.id, list);
    return cyc;
  }

  // The time has come, or the user asks. A plan that waits for the user, or a chief at work,
  // is not overtaken by the next slot: that one is counted and left out.
  function open(c, source) {
    const cyc = current(c);
    if (cyc && cyc.status !== 'running') {
      cyc.skipped += 1;
      touch(c);
      return null;
    }
    if (cyc) close(c, cyc);
    const next = add(c, source);
    touch(c);
    kick();
    return next;
  }

  function close(c, cyc) {
    for (const i of cyc.items) if (['proposed', 'waiting'].includes(i.state)) Object.assign(i, { state: 'dropped', note: 'not started before the next cycle' });
    Object.assign(cyc, { status: 'closed', closedAt: now(), brakes: [] });
    setBrakes(cyc, []);
  }

  async function runNow(body) {
    const c = find(body.id);
    if (c.state !== 'running') throw refuse(409, 'company.paused', 'the company is paused: resume it first', { paused: true });
    const cyc = current(c);
    if (cyc && cyc.status === 'proposed') throw refuse(409, 'company.planWaits', 'a plan is waiting for your answer: approve it or drop its items first', { cycle: cyc.id });
    if (cyc && cyc.status !== 'running') {
      if (cyc.status !== 'held') throw refuse(409, 'company.cycleOpen', 'a cycle is under way', { cycle: cyc.id });
    } else open(c, 'manual');
    await pump();
    return view(c);
  }

  // The brakes on a cycle or an item: kept with the time they began and ended.
  function setBrakes(cyc, list) {
    const same = (a, b) => a.code === b.code && a.params.service === b.params.service && a.params.limit === b.params.limit;
    for (const h of cyc.heldBy) if (!h.until && !list.some((b) => same(b, h))) h.until = now();
    for (const b of list) if (!cyc.heldBy.some((h) => !h.until && same(b, h))) cyc.heldBy.push(Object.assign({ at: now(), until: null }, b));
    cyc.heldBy = cyc.heldBy.slice(-20);
  }

  function fail(c, cyc, code, message, params = {}) {
    for (const i of cyc.items) if (['proposed', 'waiting'].includes(i.state)) Object.assign(i, { state: 'dropped', note: message });
    Object.assign(cyc, { status: 'failed', closedAt: now(), reason: { code, message, params }, brakes: [] });
    setBrakes(cyc, []);
    app.notify({
      level: 'error', title: `${c.name}: cycle ${cyc.n} failed`, body: message, code: 'company.failed',
      params: Object.assign({}, params, { company: c.id, cycle: cyc.id, name: c.name, n: cyc.n, reason: code, message })
    });
    touch(c);
  }

  // What the chief is shown, and what the entry keeps of it.
  function facts(c, cyc) {
    const since = sinceOf(c, cyc);
    const before = entries(c)[entries(c).indexOf(cyc) - 1];
    const today = brakes.startsToday(c).length;
    const nameOf = (id) => (department(c, id) || { name: 'a removed department' }).name;
    const rank = (o) => PRIORITIES.indexOf(o.priority);
    return {
      company: { name: c.name, purpose: c.purpose, projects: projectsOf(c).map(projectName) }, cycle: { n: cyc.n }, autonomy: c.autonomy,
      objectives: c.objectives.filter((o) => o.status === 'open').sort((a, b) => rank(a) - rank(b)).map((o) => ({
        id: o.id, title: o.title, result: o.result, priority: o.priority, department: nameOf(o.department), progress: o.progress, claimed: !!o.claimed,
        note: o.notes.length ? o.notes[o.notes.length - 1].text : '', missions: o.missions.length
      })),
      departments: c.departments.map((d) => {
        const crew = crews.peek(d.crew);
        return {
          id: d.id, name: d.name, remit: d.remit, crewGone: !crew, paused: !!crew && crew.paused, projects: crew ? projectsOf(c, crew).map(projectName) : [],
          people: crew ? crew.members.map((m) => `${m.name} (${roles.title(m.role)})`) : [],
          open: openOf(c, d).map(brief), since: ended(c, d, since).map((m) => Object.assign(brief(m), { summary: clip(m.summary || '', 500) }))
        };
      }),
      budget: {
        missionsPerCycle: c.limits.missionsPerCycle, missionsPerDay: c.limits.missionsPerDay, leftToday: Math.max(0, c.limits.missionsPerDay - today),
        maxAgents: c.limits.maxAgents, active: active(c), meters: brakes.meters(c, everybody(c))
      },
      left: before ? before.items.filter((i) => ['dropped', 'vetoed', 'failed'].includes(i.state)).map((i) => ({ title: i.title, department: nameOf(i.department), why: i.state === 'vetoed' ? `your user dropped it${i.note ? `: "${i.note}"` : ''}` : i.note || i.state })) : [],
      notes: c.notes.filter((n) => !n.cycle || n.cycle === cyc.id).map((n) => n.text),
      plan: cyc.items.map((i) => ({ id: i.id, department: nameOf(i.department), title: i.title, state: i.state }))
    };
  }
  const usageRows = (meters) => meters.flatMap((m) => m.rows.filter((r) => r.pct !== null).map((r) => ({ service: m.service, name: m.name, label: r.label, bucket: r.bucket, model: r.model, windowMins: r.windowMins, weekly: r.weekly, pct: r.pct })));

  async function startChief(c, cyc) {
    const chief = chiefOf(c);
    const project = projectsOf(c, chief.crew)[0];
    if (!project) return fail(c, cyc, 'chief.noProject', 'the crew of the chief works on none of the company\'s projects');
    const seen = facts(c, cyc);
    cyc.saw = {
      since: sinceOf(c, cyc), objectives: seen.objectives.length, departments: seen.departments.map((d) => ({ id: d.id, open: d.open.map((m) => m.id), done: d.since.filter((m) => m.status === 'done').map((m) => m.id), failed: d.since.filter((m) => m.status !== 'done').map((m) => m.id) })),
      leftToday: seen.budget.leftToday, active: seen.budget.active, usage: usageRows(seen.budget.meters)
    };
    Object.assign(cyc, { status: 'starting', startedAt: now(), brakes: [] });
    setBrakes(cyc, []);
    touch(c);
    let started;
    try {
      started = await app.machine.as({ kind: 'company' }, () => missions.assign({ crew: chief.crew.id, project, title: `${clip(c.name, 60)}: cycle ${cyc.n}`, body: 'Decide what each department of the company does next.', gate: 'none' },
        { id: c.id, cycle: cyc.id, chief: true }));
    } catch (e) {
      if (cyc.status !== 'starting') return;
      const code = e.extra && e.extra.code;
      if (waits(code)) {
        Object.assign(cyc, { status: 'held', brakes: [{ code, message: e.message, params: e.extra.params || {} }] });
        setBrakes(cyc, cyc.brakes);
        return touch(c);
      }
      return fail(c, cyc, 'chief.start', `the chief could not be started: ${clip(e.message, 300)}`, { message: clip(e.message, 300) });
    }
    Object.assign(cyc, { mission: started.id, ws: started.lead });
    for (const n of c.notes) if (!n.cycle) n.cycle = cyc.id;
    if (cyc.status !== 'starting') await missions.kill(missions.peek(started.id)); // the kill switch, meanwhile
    else cyc.status = 'thinking';
    touch(c);
  }

  // Refused at the last moment by something that passes: it is tried again, not failed.
  const waits = (code) => code === 'crew.paused' || code === 'provider.capDay' || code === 'provider.capMonth' || /^(crew\.limit|machine)\./.test(code || '');

  // The chief is done with the plan: what may start by itself waits for its turn, the rest for
  // the user.
  function settle(c, cyc) {
    const first = !cyc.plannedAt;
    cyc.plannedAt = cyc.plannedAt || now();
    for (const i of cyc.items) if (i.state === 'proposed' && autonomyOf(c, i) === 'acts') i.state = 'waiting';
    for (const d of c.departments) {
      if (!cyc.items.some((i) => i.department === d.id && i.state !== 'dropped') && !cyc.left.some((l) => l.department === d.id)) cyc.left.push({ department: d.id, why: '', by: 'server' });
    }
    cyc.left = cyc.left.filter((l) => l.by !== 'server' || !cyc.items.some((i) => i.department === l.department && i.state !== 'dropped'));
    const waiting = cyc.items.filter((i) => i.state === 'proposed');
    cyc.status = waiting.length ? 'proposed' : 'running';
    if (waiting.length && first) {
      const params = { company: c.id, cycle: cyc.id, name: c.name, n: cyc.n, count: waiting.length };
      app.notify({ level: 'attention', title: `${c.name}: approve the plan of cycle ${cyc.n}`, body: clip(waiting.map((i) => i.title).join(' · '), 300), code: 'company.plan', params });
      telegram(c, `${c.name}: the plan of cycle ${cyc.n} waits for your approval\n${waiting.map((i) => `- ${i.title} (${(department(c, i.department) || {}).name})`).join('\n')}${cyc.summary ? `\n\nThe chief's words:\n${cyc.summary}` : ''}`);
    }
    touch(c);
  }

  // Start what is decided and nothing holds, in the order of the plan.
  async function startItems(c, cyc) {
    let changed = false;
    for (const i of [...cyc.items]) {
      if (i.state !== 'waiting' || stopped || !LIVE.includes(cyc.status)) continue;
      const d = department(c, i.department);
      const crew = d && crews.peek(d.crew);
      const holds = brakes.mission(c, { crew, open: d ? openOf(c, d).map((m) => m.id) : [], active: active(c), despite: i.despite });
      if (holds.length) {
        if (JSON.stringify(holds) !== JSON.stringify(i.hold)) { i.hold = holds; changed = true; }
        continue;
      }
      changed = true;
      Object.assign(i, { state: 'starting', hold: [] });
      persist();
      let started = null;
      try {
        started = await app.machine.as({ kind: 'company' }, () => missions.assign({ crew: crew.id, project: i.project, title: i.title, body: i.brief, gate: c.gate },
          { id: c.id, cycle: cyc.id, item: i.id, objective: i.objective, department: d.id, approved: i.approved === true }));
      } catch (e) {
        const code = e.extra && e.extra.code;
        if (i.state !== 'starting') continue; // the kill switch, meanwhile
        if (waits(code)) Object.assign(i, { state: 'waiting', hold: [{ code, message: e.message, params: e.extra.params || {} }] });
        else Object.assign(i, { state: 'failed', note: clip(e.message, 300) });
        continue;
      }
      const killed = i.state !== 'starting'; // the kill switch, meanwhile
      begun(c, i, started.id);
      if (killed) await missions.kill(missions.peek(started.id));
      persist();
    }
    if (changed) {
      setBrakes(cyc, cyc.items.filter((i) => i.state === 'waiting').flatMap((i) => i.hold || []));
      touch(c);
    }
  }
  function begun(c, i, mission) {
    Object.assign(i, { state: 'started', mission, startedAt: now(), hold: [] });
    c.starts = brakes.startsToday(c).concat(now());
    const o = objective(c, i.objective);
    if (o && !o.missions.includes(mission)) { o.missions = o.missions.concat(mission).slice(-100); o.updatedAt = now(); }
  }

  async function step(c) {
    const cyc = current(c);
    if (!cyc) return;
    if (cyc.status === 'held') {
      const chief = chiefOf(c);
      const holds = chief ? brakes.cycle(c, chief.lead) : [{ code: 'crew.gone', message: 'the crew of the chief was deleted', params: {} }];
      if (!holds.length) return startChief(c, cyc);
      if (JSON.stringify(holds) === JSON.stringify(cyc.brakes)) return;
      const first = !cyc.heldBy.length;
      cyc.brakes = holds;
      setBrakes(cyc, holds);
      if (first && holds.some((b) => !['quiet', 'company.paused'].includes(b.code))) {
        app.notify({
          level: 'info', title: `${c.name}: cycle ${cyc.n} is held back`, body: holds.map((b) => b.message).join('; '), code: 'company.held',
          params: { company: c.id, cycle: cyc.id, name: c.name, n: cyc.n, brakes: holds.map(({ code, params }) => ({ code, params })) }
        });
      }
      return touch(c);
    }
    if (cyc.status === 'thinking') {
      const m = missions.peek(cyc.mission);
      const late = now() - cyc.startedAt > c.limits.chiefMinutes * 60000;
      if (m && m.status === 'done') {
        cyc.summary = cyc.summary || clip(m.summary || '', 4000);
        settle(c, cyc);
      } else if (!m || !missions.isOpen(m)) return fail(c, cyc, 'chief.stopped', 'the mission of the chief ended without a plan');
      else if (m.leadGone || late) {
        const why = m.leadGone ? ['chief.ended', 'the chief\'s session ended without a plan'] : ['chief.late', `the chief gave no plan in ${c.limits.chiefMinutes} minutes`, { minutes: c.limits.chiefMinutes }];
        fail(c, cyc, ...why);
        return missions.kill(m);
      } else return;
    }
    if (cyc.status === 'proposed' || cyc.status === 'running') {
      await startItems(c, cyc);
      if (cyc.status !== 'running' || stopped) return;
      if (!cyc.report) await report(c, cyc);
      if (!cyc.items.some((i) => i.state === 'waiting') && cyc.status === 'running') {
        close(c, cyc);
        touch(c);
      }
    }
  }

  // Everything one company does runs here, one step at a time.
  function pump() {
    if (stopped) return Promise.resolve();
    if (pumping) { again = true; return pumping.then(() => pumping || undefined); }
    pumping = (async () => {
      do {
        again = false;
        for (const c of [...companies.values()]) {
          if (stopped) return;
          try { if (companies.has(c.id)) await step(c); } catch (e) { console.error(`[companies] ${c.name}: ${e.stack || e.message}`); }
        }
      } while (again && !stopped);
    })().finally(() => { pumping = null; });
    return pumping;
  }
  function kick() {
    if (stopped || soon) return;
    soon = setTimeout(() => { soon = null; pump(); }, 40).unref();
  }

  // ---- the user and the plan ---------------------------------------------------------

  // approve: ids in the order they should start; veto: ids or { id, note }; order: ids, without
  // deciding anything. Items that are not named stay as they are.
  async function decide(body) {
    const c = find(body.id);
    const cyc = current(c);
    if (!cyc || cyc.id !== body.cycle || !['proposed', 'running'].includes(cyc.status)) throw refuse(409, 'company.noPlan', 'that plan is not open any more', { plan: false });
    const lists = ['approve', 'veto', 'order'].map((key) => {
      const v = body[key] === undefined ? [] : body[key];
      if (!Array.isArray(v) || v.length > 50) throw model.bad('company.plan', key, `${key} must be a list of plan items`);
      return v;
    });
    const [approve, veto, order] = lists.map((l) => l.map((x) => {
      const id = x && typeof x === 'object' ? x.id : x;
      const item = cyc.items.find((i) => i.id === id);
      if (!item) throw refuse(404, 'company.noItem', 'no such item in this plan');
      return { item, note: x && typeof x === 'object' ? model.text(x.note, 'note', 500, { line: true }) : '' };
    }));
    for (const { item } of approve) if (item.state !== 'proposed') throw refuse(409, 'company.itemState', `"${item.title}" is already ${item.state}`, {}, { title: item.title, state: item.state });
    for (const { item } of veto) if (!['proposed', 'waiting'].includes(item.state)) throw refuse(409, 'company.itemState', `"${item.title}" is already ${item.state}`, {}, { title: item.title, state: item.state });
    if (approve.some((a) => veto.some((v) => v.item === a.item))) throw model.bad('company.plan', 'veto', 'an item is both approved and dropped');
    const first = (order.length ? order : approve).map((x) => x.item);
    cyc.items = [...new Set(first)].concat(cyc.items.filter((i) => !first.includes(i)));
    for (const { item } of approve) Object.assign(item, { state: 'waiting', approved: true, decidedAt: now() });
    for (const { item, note } of veto) Object.assign(item, { state: 'vetoed', note, decidedAt: now(), hold: [] });
    if (cyc.status === 'proposed' && !cyc.items.some((i) => i.state === 'proposed')) cyc.status = 'running';
    touch(c);
    await pump();
    return view(c);
  }

  // A word for the chief: now, when it is at work or its plan is still open; else at the start
  // of the next cycle.
  function tell(body) {
    const c = find(body.id);
    const text = model.text(body.text, 'text', 2000, { required: true });
    const cyc = current(c);
    const ws = cyc && ['thinking', 'proposed'].includes(cyc.status) && cyc.ws ? app.workspaces.get(cyc.ws) : null;
    const live = !!ws && ws.status === 'ready';
    if (live) messages.send('human', { to: ws.id, project: ws.projectId, recipients: [ws.id], mission: cyc.mission }, text);
    c.notes = c.notes.concat({ at: now(), text, cycle: live ? cyc.id : null }).slice(-MAX_NOTES);
    touch(c);
    return Object.assign(view(c), { delivered: live ? 'now' : 'next' });
  }

  // ---- reports ----------------------------------------------------------------------

  const names = (c) => ({ department: (id) => (department(c, id) || { name: 'a removed department' }).name, chief: (chiefOf(c) || { lead: { name: 'chief' } }).lead.name });
  function telegram(c, text) {
    if (!c.telegram) return;
    app.telegram.send({ text, label: c.name, key: `company:${c.id}` }).then((r) => {
      if (!r.queued && !['not_available', 'notify.botDown', 'notify.noPrivateChats', 'notify.disabled'].includes(r.reason)) console.error(`[companies] Telegram: ${r.reason}`);
    });
  }

  function needsOf(c, open) {
    const mine = open.filter((m) => m.company && m.company.id === c.id);
    const asked = new Set(messages.list({ limit: 500 }).filter((m) => m.recipients.some((r) => r.id === 'human' && !r.readAt)).map((m) => m.from));
    return [
      ...open.filter((m) => m.status === 'review').map((m) => ({ kind: 'review', mission: m.id, title: m.title, message: `review the result of mission ${m.id} "${m.title}"` })),
      ...mine.flatMap((m) => m.delegations.filter((d) => d.state === 'pending').map((d) => ({ kind: 'approval', mission: m.id, title: d.title, message: `allow or refuse a delegation in mission ${m.id}: "${d.title}"` }))),
      ...open.filter((m) => m.leadGone).map((m) => ({ kind: 'lead', mission: m.id, title: m.title, message: `the lead of mission ${m.id} stopped: resume it or stop the mission` })),
      ...mine.filter((m) => m.agents.some((a) => asked.has(a.ws))).map((m) => ({ kind: 'question', mission: m.id, title: m.title, message: `an agent of mission ${m.id} "${m.title}" asked you something` })),
      ...c.objectives.filter((o) => o.claimed && o.status === 'open').map((o) => ({ kind: 'objective', objective: o.id, title: o.title, message: `confirm that the objective "${o.title}" is achieved` }))
    ];
  }

  async function assemble(c, kind, since, cyc) {
    const list = [...new Set(c.departments.flatMap((d) => ofDepartment(c, d)).concat(ofCompany(c).filter((m) => !m.company.chief)))];
    const recent = list.filter((m) => m.updatedAt > since);
    const open = list.filter(missions.isOpen);
    const inWindow = entries(c).filter((e) => e.at >= since || e === cyc);
    const worked = recent.concat(ofCompany(c).filter((m) => m.company.chief && m.updatedAt > since));
    let sessions = [];
    try { sessions = await app.sessions.list(); } catch (e) { /* the cost stays unknown */ }
    const costs = sessions.filter((s) => worked.some((m) => m.agents.some((a) => a.ws === s.workspaceId))).map((s) => s.usage && s.usage.costUsd).filter((x) => typeof x === 'number');
    return reports.build({
      kind, at: now(), since, missions: recent, open, items: kind === 'cycle' ? cyc.items : inWindow.flatMap((e) => e.items), needs: needsOf(c, open), words: kind === 'cycle' ? cyc.summary : '',
      spend: {
        missions: c.starts.filter((t) => t >= (kind === 'cycle' ? cyc.at : since)).length, agents: worked.reduce((n, m) => n + m.agents.length, 0),
        costUsd: costs.length ? costs.reduce((a, b) => a + b, 0) : null, usage: usageRows(brakes.meters(c, everybody(c))), before: kind === 'cycle' && cyc.saw ? cyc.saw.usage : []
      }
    });
  }

  function publish(c, r, { code, title, params }) {
    const counts = { done: r.moved.length, blocked: r.blocked.length, started: r.started.length, waiting: r.waiting.length, needs: r.needs.length };
    app.notify({
      level: 'info', title, body: `${counts.done} done, ${counts.blocked} blocked, ${counts.started} started, ${counts.waiting} held back; ${counts.needs} need you`,
      code, params: Object.assign({ company: c.id, name: c.name }, params, counts)
    });
    telegram(c, reports.toText(r, { title, names: names(c) }));
  }

  async function report(c, cyc) {
    const r = await assemble(c, 'cycle', cyc.saw ? cyc.saw.since : sinceOf(c, cyc), cyc);
    if (cyc.report || !LIVE.includes(cyc.status)) return;
    cyc.report = Object.assign(r, { cycle: cyc.id, n: cyc.n });
    publish(c, r, { code: 'company.report', title: `${c.name}: report of cycle ${cyc.n}`, params: { cycle: cyc.id, n: cyc.n } });
    touch(c);
  }

  // No agent writes it, so it costs nothing.
  async function digest(c) {
    const last = c.digests[c.digests.length - 1];
    const since = last ? last.at : Math.max(c.createdAt, now() - WEEK);
    const r = await assemble(c, 'week', since, null);
    const seen = entries(c).filter((e) => e.at >= since);
    r.cycles = { total: seen.length, held: seen.filter((e) => e.heldBy.length).length, failed: seen.filter((e) => e.status === 'failed').length };
    r.objectives = c.objectives.filter((o) => o.status === 'open' || o.updatedAt >= since).map((o) => ({ id: o.id, title: o.title, status: o.status, progress: o.progress, missions: o.missions.length }));
    // A plan item started weeks ago is not this week's, whatever its cycle says.
    c.digests = c.digests.concat(r).slice(-KEEP_DIGESTS);
    publish(c, r, { code: 'company.digest', title: `${c.name}: the week`, params: {} });
    touch(c);
  }

  // The last report as text, for the command line.
  function reportText(id) {
    const c = find(id);
    const cyc = [...entries(c)].reverse().find((e) => e.report);
    return { company: c.id, report: cyc ? structuredClone(cyc.report) : null, text: cyc ? reports.toText(cyc.report, { title: `${c.name}: report of cycle ${cyc.n}`, names: names(c) }) : 'no report yet' };
  }

  // ---- the chief ---------------------------------------------------------------------
  // The token says who calls. Only the lead of the chief's own mission gets here, and only while
  // its plan is open; nothing it can say starts, stops or changes anything outside the plan.

  function chair(ws) {
    for (const c of companies.values()) {
      const cyc = current(c);
      if (cyc && cyc.ws === ws && ['thinking', 'proposed'].includes(cyc.status)) return { c, cyc };
    }
    const was = [...cycles.values()].some((list) => list.some((e) => e.ws === ws));
    throw was ? refuse(409, 'company.cycleOver', 'this cycle is over: end your turn', { over: true })
      : refuse(403, 'company.notChief', 'only the chief of a company may do this, during its cycle', { chief: false });
  }
  function named(list, ref, what, code) {
    const key = oneLine(ref || '').toLowerCase();
    const found = list.find((x) => x.id === key) || list.find((x) => x.name.toLowerCase() === key);
    if (!found) throw refuse(404, code, `no ${what} "${clip(key, 60)}". There are: ${list.map((x) => x.name).join(', ')}`, {}, { name: clip(key, 60) });
    return found;
  }

  const agent = {
    brief(ws) {
      const { c, cyc } = chair(ws);
      const b = facts(c, cyc);
      return { company: c.id, cycle: cyc.n, status: cyc.status, facts: b, text: briefing.facts(b).join('\n') };
    },

    assign(ws, body) {
      const { c, cyc } = chair(ws);
      const d = named(c.departments, body.department, 'department', 'company.noDepartment');
      const crew = crews.peek(d.crew);
      if (!crew) throw refuse(409, 'crew.gone', `the crew of ${d.name} was deleted`, {});
      const o = objective(c, typeof body.objective === 'string' ? body.objective.trim() : '');
      if (!o || o.status !== 'open') throw refuse(404, 'company.noObjective', `name an open objective with --objective: ${c.objectives.filter((x) => x.status === 'open').map((x) => `${x.id} "${clip(x.title, 50)}"`).join(', ') || 'there are none, so there is nothing to assign'}`);
      const text = model.text(body.brief, 'brief', MAX_BRIEF, { required: true });
      const title = model.text(body.title, 'title', 160, { line: true }) || clip(oneLine(text), 80);
      const despite = model.text(body.despite, 'despite', 400, { line: true });
      const possible = projectsOf(c, crew).map((id) => ({ id, name: projectName(id) }));
      if (!possible.length) throw refuse(409, 'crew.notInProject', `${d.name} works on none of the company's projects`, {});
      if (!body.project && possible.length > 1) throw refuse(400, 'company.whichProject', `say in which project with --project: ${possible.map((p) => p.name).join(', ')}`, { field: 'project' });
      const project = body.project ? named(possible, body.project, 'project of that department', 'project.unknown') : possible[0];
      const planned = cyc.items.filter((i) => !['dropped', 'vetoed'].includes(i.state));
      if (planned.length >= c.limits.missionsPerCycle) {
        throw refuse(409, 'company.limit.cycle', `limit reached: ${c.limits.missionsPerCycle} mission(s) per cycle. Drop one that matters less (ghostdev company drop <item>), or leave it for the next cycle`, { limit: 'cycle' }, { max: c.limits.missionsPerCycle });
      }
      if (planned.some((i) => oneLine(i.brief).toLowerCase() === oneLine(text).toLowerCase())) throw refuse(409, 'company.duplicate', 'that brief is already in the plan', { duplicate: true });
      const busy = openOf(c, d).map((m) => m.id).concat(planned.filter((i) => i.department === d.id && i.state !== 'started').map((i) => i.id));
      if (busy.length && !despite) {
        throw refuse(409, 'company.departmentBusy', `${d.name} already has open work (${busy.join(', ')}). Leave it, or say why it must have more: --despite "<why>"`, { busy }, { name: d.name });
      }
      const item = {
        id: newId(), department: d.id, objective: o.id, project: project.id, title, brief: text, despite, state: 'proposed', approved: false, note: '', hold: [],
        mission: null, at: now()
      };
      cyc.items.push(item);
      cyc.left = cyc.left.filter((l) => l.department !== d.id);
      touch(c);
      return { item: item.id, title, department: d.name, waitsForUser: autonomyOf(c, item) !== 'acts', left: c.limits.missionsPerCycle - planned.length - 1 };
    },

    skip(ws, body) {
      const { c, cyc } = chair(ws);
      const d = named(c.departments, body.department, 'department', 'company.noDepartment');
      const why = model.text(body.why, 'why', 400, { line: true, required: true });
      cyc.left = cyc.left.filter((l) => l.department !== d.id).concat({ department: d.id, why, by: 'chief' });
      touch(c);
      return { department: d.name, why };
    },

    drop(ws, body) {
      const { c, cyc } = chair(ws);
      const item = cyc.items.find((i) => i.id === body.item);
      if (!item) throw refuse(404, 'company.noItem', 'no such item in your plan (see: ghostdev company)');
      if (item.state !== 'proposed') throw refuse(409, 'company.itemState', `that item is already ${item.state}`, {}, { title: item.title, state: item.state });
      cyc.items = cyc.items.filter((i) => i !== item);
      touch(c);
      kick();
      return { item: item.id, title: item.title };
    },

    progress(ws, body) {
      const { c, cyc } = chair(ws);
      const o = objective(c, body.objective);
      if (!o || o.status !== 'open') throw refuse(404, 'company.noObjective', 'no such open objective (see: ghostdev company)');
      const text = model.text(body.text, 'text', 600, { line: true, required: true });
      let percent = null;
      if (body.percent !== undefined && body.percent !== null) {
        percent = Number(body.percent);
        if (!Number.isInteger(percent) || percent < 0 || percent > 100) throw model.bad('company.range', 'percent', 'percent must be a whole number from 0 to 100', { min: 0, max: 100 });
      }
      o.notes = o.notes.concat({ at: now(), cycle: cyc.id, n: cyc.n, text, percent }).slice(-20);
      if (percent !== null) o.progress = percent;
      // The chief may say so; that it is achieved is the user's word.
      if (body.achieved === true) o.claimed = { at: now(), cycle: cyc.id, n: cyc.n, text };
      o.updatedAt = now();
      cyc.progress.push({ objective: o.id, text, percent, claimed: body.achieved === true });
      touch(c);
      return { objective: o.id, title: o.title, progress: o.progress, claimed: !!o.claimed };
    },

    async submit(ws, body) {
      const { c, cyc } = chair(ws);
      cyc.summary = model.text(body.text, 'text', 4000, { required: true });
      if (cyc.status === 'thinking') ctx.conclude(ws, cyc.summary); // step() goes on from there
      else settle(c, cyc);
      await pump();
      return {
        cycle: cyc.n, status: cyc.status,
        items: cyc.items.map((i) => ({ id: i.id, title: i.title, department: names(c).department(i.department), state: i.state, held: (i.hold || []).map((b) => b.message) }))
      };
    }
  };
  const isChief = (ws) => missions.all().some((m) => m.company && m.company.chief && (m.lead === ws || m.agents.some((a) => a.ws === ws)));

  // ---- for the missions --------------------------------------------------------------

  const forMissions = {
    cap: (id) => { const c = companies.get(id); return c ? { id, max: c.limits.maxAgents } : null; },
    // The name and the number of the cycle, for the workspaces of its agents (missions.js originOf).
    label(origin) {
      const c = companies.get(origin.id);
      const cyc = c && entries(c).find((e) => e.id === origin.cycle);
      return { name: c ? c.name : null, n: cyc ? cyc.n : null };
    },
    // Why no further agent of this mission may start now. The chief has its own crew to ask.
    brake(m, spec) {
      const c = companies.get(m.company.id);
      const found = c && spec ? brakes.agent(c, spec)[0] : null;
      return found ? { code: found.code, message: `the company holds it back: ${found.message}. It starts by itself when that ends` } : null;
    },
    briefing(m, self, resumed) {
      const c = companies.get(m.company.id);
      const cyc = c && entries(c).find((e) => e.id === m.company.cycle);
      return cyc ? briefing.chief(facts(c, cyc), self, resumed) : null;
    },
    origin(m) {
      const c = companies.get(m.company.id);
      return c && !m.company.chief ? briefing.origin({ company: c.name, chief: names(c).chief, approved: !!m.company.approved, objective: objective(c, m.company.objective) }) : null;
    }
  };

  // ---- time, and what happens elsewhere --------------------------------------------------

  const clock = createClock({
    name: 'companies', now, tickMs: number('GHOSTDEV_COMPANY_TICK_MS', TICK_MS),
    items: () => [...companies.values()].flatMap((c) => [c.rhythm, c.digest].filter(Boolean)),
    active: (w) => { const c = companies.get(w.company); return !!c && c.state === 'running'; },
    save: persist,
    // The chief's model provider is cheaper later today, and the user prefers that.
    defer(w, at) {
      const chief = w.kind === 'rhythm' && app.providers ? chiefOf(companies.get(w.company)) : null;
      return chief ? app.providers.deferUntil(chief.lead.agent, at) : null;
    },
    changed: (w) => { const c = companies.get(w.company); if (c) announce(c); },
    due(w, source) {
      const c = companies.get(w.company);
      if (w.kind === 'digest') digest(c).catch((e) => console.error(`[companies] digest: ${e.message}`));
      else open(c, source);
    },
    missed(w, source, at) {
      const c = companies.get(w.company);
      if (w.kind === 'digest') return digest(c).catch((e) => console.error(`[companies] digest: ${e.message}`));
      if (current(c)) return undefined; // what was under way goes on instead
      add(c, source, { status: 'skipped', closedAt: now(), reason: { code: 'company.missed', message: 'it was due while the server was not running', params: { due: at } } });
      return touch(c);
    },
    each() {
      if ([...companies.values()].some(current)) kick();
      // Delegations that a brake held: nothing else tells when quiet hours end.
      if (missions.all().some((m) => m.company && missions.isOpen(m) && m.delegations.some((d) => d.state === 'queued'))) ctx.kickQueue();
      tidy();
    }
  });

  // The chief of a cycle that is over, a while after it.
  function tidy() {
    for (const c of companies.values()) {
      for (const cyc of entries(c)) {
        if (!cyc.ws || cyc.tidied || LIVE.includes(cyc.status) || now() - cyc.closedAt < tidyMs) continue;
        cyc.tidied = true;
        persist();
        ctx.unused(cyc.ws, { role: 'chief', company: c.id, mission: cyc.mission, why: 'cycle.closed' });
      }
    }
  }

  function reconcile() {
    for (const c of companies.values()) {
      // Chiefs from before a workspace said who made it, whose mission is no longer listed.
      for (const cyc of entries(c)) {
        if (cyc.ws) app.workspaces.setOrigin(cyc.ws, { mission: cyc.mission || null, title: null, crew: c.chief.crew, crewName: null, name: names(c).chief, role: 'chief', company: { id: c.id, cycle: cyc.id, name: c.name, n: cyc.n } });
      }
      for (const old of entries(c)) {
        if (LIVE.includes(old.status)) continue;
        for (const i of old.items.filter((x) => x.state === 'starting')) {
          const m = ofCompany(c).find((x) => x.company.item === i.id && x.lead);
          if (m) begun(c, i, m.id);
          else Object.assign(i, { state: 'dropped', note: 'the server stopped before it started' });
        }
      }
      const cyc = current(c);
      if (!cyc) continue;
      const started = (match) => ofCompany(c).find((m) => m.company.cycle === cyc.id && m.lead && match(m.company));
      if (cyc.status === 'starting') {
        const m = started((o) => o.chief);
        if (m) Object.assign(cyc, { status: 'thinking', mission: m.id, ws: m.lead });
        else cyc.status = 'held'; // nobody was started: from the beginning
      }
      for (const i of cyc.items.filter((x) => x.state === 'starting')) {
        const m = started((o) => o.item === i.id);
        if (m) begun(c, i, m.id);
        else i.state = 'waiting';
      }
    }
    persist();
  }

  app.events.on('mission', (m) => {
    if (m.company && !m.company.chief && m.status === 'done') for (const a of m.members) if (a.ws) ctx.unused(a.ws, { role: 'member', company: m.company.id, mission: m.id, why: 'mission.done' });
    for (const c of companies.values()) {
      if ((m.company && m.company.id === c.id) || c.departments.some((d) => d.crew === m.crew)) { announce(c); kick(); }
    }
  });
  app.events.on('mission-removed', () => { for (const c of companies.values()) announce(c); });
  app.events.on('usage', () => {
    for (const c of companies.values()) announce(c);
    if ([...companies.values()].some(current)) kick();
    if (companies.size) ctx.kickQueue();
  });
  app.events.on('crew', (crew) => {
    for (const c of companies.values()) if (c.chief.crew === crew.id || c.departments.some((d) => d.crew === crew.id)) { announce(c); kick(); }
  });
  app.events.on('project-removed', ({ id }) => {
    for (const c of companies.values()) {
      if (!c.projects.includes(id)) continue;
      c.projects = c.projects.filter((p) => p !== id);
      if (!c.projects.length) c.state = 'paused';
      touch(c);
    }
  });
  app.events.on('shutdown', () => {
    stopped = true;
    clock.close();
    clearTimeout(soon);
  });

  if (app.access) app.access.provide('company', (id, view) => { const c = companies.get(id); return !!c && c.projects.length > 0 && c.projects.every(view.project); });
  app.quietFinish.add((ws) => isChief(ws));
  app.unattended.add((ws) => isChief(ws));
  app.agents.allowCommands((ws) => {
    const m = missions.all().find((x) => x.company && x.company.chief && missions.isOpen(x) && missions.entryOf(x, ws));
    const crew = m && crews.peek(m.crew);
    return crew && crew.autoAllowCrewCommands !== false ? ['company'] : null;
  });

  return {
    list: () => [...companies.values()].sort((a, b) => a.createdAt - b.createdAt).map(view),
    get: (id) => view(find(id)),
    cycles: (id, limit) => structuredClone(entries(find(id)).slice(-Math.max(1, Math.min(KEEP_CYCLES, Number(limit) || 20))).reverse()),
    digests: (id) => structuredClone([...find(id).digests].reverse()),
    // For the form, before anything is saved: the first cycles a rhythm would give (`trigger`), and
    // what the usage of these agents says under these ceilings (`agents`: [{ agent, model }]).
    preview(body) {
      const next = [];
      if (body.trigger !== undefined) {
        const trigger = model.trigger(body.trigger, 'rhythm');
        for (let at = now(); next.length < 3;) { at = nextDue(trigger, at); if (at === null) break; next.push(at); }
      }
      if (body.agents === undefined) return { next, meters: [] };
      if (!Array.isArray(body.agents) || body.agents.length > 40 || !body.agents.every((a) => a && typeof a.agent === 'string' && (a.model === undefined || a.model === null || typeof a.model === 'string'))) {
        throw model.bad('company.choice', 'agents', 'agents must be a list of { agent, model }');
      }
      return { next, meters: structuredClone(brakes.meters({ ceilings: model.ceilings(body.ceilings || {}, { all: DEFAULTS.ceilings.all, services: {} }) }, body.agents)) };
    },
    reportText, create, setup, update, remove, pause, resume, kill, runNow, decide, tell, saveObjective, removeObjective, agent, forMissions, digest: (id) => digest(find(id)),
    uses: (crew) => [...companies.values()].filter((c) => c.chief.crew === crew || c.departments.some((d) => d.crew === crew)).map((c) => c.name),
    pump, tick: clock.tick,
    start() {
      reconcile();
      clock.arm();
      kick();
    }
  };
}

module.exports = { createCompanies };
