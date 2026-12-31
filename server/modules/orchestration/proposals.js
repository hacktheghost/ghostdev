'use strict';
/*
 * Crews and companies that agents propose. A proposal creates nothing: it is a form an agent
 * filled in, and only the Owner sends it. What an agent may not decide for itself (a permission
 * mode looser than its own session has, limits above the defaults, an agent other than its own that
 * costs money or that the user wrote) is taken out of the form and shown next to it as
 * "asked for, not granted". Threat model: docs/SECURITY.md.
 */
const P = require('path');
const { newId, oneLine, clip, refuser } = require('./common');
const { templates: companyTemplates } = require('./company/templates');
const { createModel, DEFAULTS, PRIORITIES } = require('./company/model');
const { inside, realpathSoft } = require('../../lib/paths');

const DAY = 24 * 3600 * 1000;
const PENDING_PER_WORKSPACE = 3, PENDING = 20, PER_HOUR = 6;
const KEEP = 200, KEEP_MS = 30 * DAY, EXPIRE_MS = 14 * DAY;
const MAX_WHY = 2000, MAX_NOTE = 2000;
const RANK = { manual: 1, auto: 2, yolo: 3 };
const LIMITS = { maxActive: 4, maxDepth: 1, maxSpawnsPerMission: 8 };

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

// ctx: { app, crews, missions, companies(), roles, valid, tell, files }
function createProposals({ app, crews, missions, companies, roles, valid, tell, files }) {
  const { HttpError } = app;
  const refuse = refuser(HttpError);
  const all = () => app.store.get('crewProposals') || [];
  const save = (list) => app.store.set('crewProposals', list);
  const changed = (p) => app.events.emit('crew-proposal', { id: p.id, state: p.state });
  const patch = (id, fields) => {
    save(all().map((p) => (p.id === id ? Object.assign({}, p, fields) : p)));
    const p = all().find((x) => x.id === id);
    changed(p);
    return p;
  };

  function sweep() {
    const now = Date.now();
    for (const p of all()) if (p.state === 'pending' && p.expires <= now) patch(p.id, { state: 'expired', decidedAt: now });
    const kept = all().filter((p) => p.state === 'pending' || now - p.decidedAt < KEEP_MS).slice(-KEEP);
    if (kept.length !== all().length) save(kept);
  }

  // The project a folder is in: a workspace opened on a plain folder has none of its own, though the
  // folder may well be a project, or be made one later.
  const projectAt = (folder) => (folder ? app.projects.list().filter((p) => inside(realpathSoft(p.path), realpathSoft(folder))).sort((a, b) => b.path.length - a.path.length)[0] : null) || null;
  const projectIdOf = (p) => p.project || (projectAt(p.folder) || {}).id || null;

  // Who asks, and for which project. Only the assistant, which belongs to none, may name one.
  function proposer({ workspaceId, session, role }, body) {
    const ws = app.workspaces.get(workspaceId);
    let project = app.projects.get(ws.projectId);
    if (!project && role === 'assistant' && typeof body.project === 'string') {
      const named = app.projects.list().filter((p) => p.id === body.project || p.name === body.project);
      if (named.length !== 1) throw refuse(404, 'project.notFound', 'no such project (or several of that name: use its id)', { field: 'project' });
      project = named[0];
    }
    const folder = app.workspaces.path(ws.id);
    if (!project && role !== 'assistant') project = projectAt(folder);
    // Without one it is filed all the same: the user adds the folder as a project when they read it.
    if (!project && role === 'assistant') throw refuse(409, 'proposal.noProject', 'say for which project: --project NAME', { noProject: true });
    if (!project) project = { id: null, name: P.basename(folder), path: folder };
    const record = app.sessions.memory(session) || {};
    return { ws, session, project, agent: record.agent || ws.agent, permission: RANK[record.permission] ? record.permission : 'manual' };
  }

  // Takes out what is more than the proposer has. Returns the crew as it would be created now.
  function hold(crew, who, asked, at = '') {
    const members = crew.members.map((m, i) => {
      const out = Object.assign({}, m);
      const field = `${at}members.${i}`;
      const want = (key, granted) => { asked.push({ field: `${field}.${key}`, member: m.name, asked: m[key], granted }); out[key] = granted; };
      if (RANK[m.permission] > RANK[who.permission]) want('permission', null);
      if (m.agent !== who.agent) {
        const def = app.agents.get(m.agent) || {};
        // One of the user's own commands, or one that spends on an API key.
        if (!def.builtin || def.modelProvider) { want('agent', who.agent); out.model = null; if (m.model) asked[asked.length - 1].model = m.model; }
      }
      return out;
    });
    const limits = Object.assign({}, crew.limits);
    for (const [key, most] of Object.entries(LIMITS)) {
      if (limits[key] > most) { asked.push({ field: `${at}limits.${key}`, member: null, asked: limits[key], granted: most }); limits[key] = most; }
    }
    return Object.assign({}, crew, { members, limits });
  }

  // The members of a request, with what an agent usually leaves out.
  function membersOf(value, who, lead) {
    if (!Array.isArray(value) || !value.length) throw refuse(400, 'proposal.members', 'say who is in it: members, a template, or files to import', { field: 'members' });
    const list = value.map((m) => (isObject(m) ? {
      name: m.name, role: m.role || m.name, agent: m.agent || who.agent, model: m.model, permission: m.permission,
      instructions: m.instructions || m.briefing, canSpawn: m.canSpawn, avatar: m.avatar, lead: m.lead === true
    } : m));
    const named = lead ? list.findIndex((m) => isObject(m) && String(m.name).toLowerCase() === String(lead).toLowerCase()) : -1;
    if (lead && named < 0) throw refuse(400, 'import.noLead', `nobody is called "${clip(oneLine(lead), 40)}"`, { field: 'lead' }, { name: clip(oneLine(lead), 40) });
    if (named >= 0) list.forEach((m, i) => { m.lead = i === named; });
    else if (!list.some((m) => isObject(m) && m.lead)) {
      const found = list.findIndex((m) => isObject(m) && (m.role === 'lead' || /\blead(er)?\b/i.test(`${m.name} ${m.role}`)));
      if (isObject(list[Math.max(0, found)])) list[Math.max(0, found)].lead = true;
    }
    return list;
  }

  const plain = (crew) => ({
    name: crew.name, description: crew.description, limits: crew.limits,
    members: crew.members.map(({ name, role, agent, model, permission, instructions, avatar, canSpawn, lead }) => ({ name, role, agent, model, permission, instructions, avatar, canSpawn, lead }))
  });
  // The same checks as creating it: what is wrong is told to the agent, not to the user later.
  const checked = async (crew, project) => plain(await crews.check({ name: crew.name, description: crew.description, members: crew.members, limits: crew.limits, projects: project.id ? [project.id] : 'all' }));

  async function crewFrom(body, who, asked) {
    let base = {}, source = null;
    const notes = [];
    if (body.template) {
      const t = crews.templates().find((x) => x.id === body.template);
      if (!t) throw refuse(404, 'proposal.template', `no template "${clip(oneLine(body.template), 40)}" (see: ghostdev crew templates)`, { field: 'template' });
      base = Object.assign({}, t, { members: t.members.map((m) => Object.assign({}, m, { agent: who.agent })), limits: Object.fromEntries(Object.entries(t.limits).map(([k, v]) => [k, Math.min(v, LIMITS[k])])) });
    }
    if (body.from !== undefined && body.from !== null && body.from !== '') {
      const paths = [].concat(body.from);
      if (paths.length > 60 || !paths.every((p) => typeof p === 'string' && p)) throw refuse(400, 'import.paths', 'from is a path, or a list of them', { field: 'from' });
      const read = await files.toCrew(paths, [who.project.path, app.workspaces.path(who.ws.id)], { lead: body.lead, fallback: who.agent });
      base = { name: `${clip(who.project.name, 50)} crew`, members: read.members };
      source = read.source;
      notes.push(...read.notes, ...read.skipped.map((s) => ({ member: null, code: 'skipped', params: s })));
    }
    if (body.members !== undefined && body.members !== null && (!source || body.members.length)) base.members = membersOf(body.members, who, body.lead);
    else if (!base.members) membersOf(null, who);
    const crew = await checked({ name: body.name || base.name, description: body.purpose || body.description || base.description, members: base.members, limits: body.limits || base.limits }, who.project);
    return { crew: hold(crew, who, asked), source, notes };
  }

  function missionOf(value) {
    if (value === undefined || value === null || value === '') return null;
    const m = typeof value === 'string' ? { title: value } : value;
    if (!isObject(m)) throw refuse(400, 'proposal.mission', 'mission is an object with a title and a body', { field: 'mission' });
    return { title: valid.title(m.title, 'title', 200), body: valid.text(m.body, 'body', { max: 8000 }) };
  }

  // -> what a company is set up from in the interface: { name, purpose, crews, chief, departments, objectives }
  async function companyFrom(body, who, asked) {
    const chief = Object.assign({}, companyTemplates(roles)[0].crews[0]);
    const wanted = isObject(body.chief) ? body.chief : {};
    chief.members = chief.members.map((m) => Object.assign({}, m, { agent: wanted.agent || who.agent, model: wanted.model || null }));
    if (!Array.isArray(body.departments) || !body.departments.length || body.departments.length > 11) throw refuse(400, 'company.departments', 'a company has 1 to 11 departments', { field: 'departments' }, { max: 11 });
    const made = [], departments = [];
    for (const [i, d] of [null, ...body.departments].entries()) {
      if (i && !isObject(d)) throw refuse(400, 'company.departments', 'each department must be an object', { field: `departments.${i - 1}` }, { max: 11 });
      const key = i ? `d${i}` : chief.key;
      const crew = i ? { name: d.name, description: d.remit, members: membersOf(d.members, who, d.lead), limits: d.limits || companyTemplates(roles)[0].crews[0].limits } : chief;
      try { made.push(Object.assign({ key }, hold(await checked(crew, who.project), who, asked, `crews.${i}.`))); } catch (e) {
        if (i && e.extra && e.extra.field) e.extra.field = `departments.${i - 1}.${e.extra.field}`;
        throw e;
      }
      if (i) departments.push({ crew: key, name: d.name, remit: d.remit });
    }
    // Checked as if its crews existed already.
    const place = who.project.id ? app : { HttpError, projects: { get: () => who.project } };
    const model = createModel({ app: place, crews: { peek: (id) => { const c = made.find((x) => x.key === id); return c && { id: c.key, name: c.name, projects: 'all' }; } } });
    const shape = model.company({ name: body.name, purpose: body.purpose, projects: [who.project.id || 'later'], departments, chief: { crew: chief.key } }, null);
    if (body.objectives !== undefined && !Array.isArray(body.objectives)) throw refuse(400, 'company.objectives', 'objectives must be a list', { field: 'objectives' });
    const objectives = (body.objectives || []).slice(0, 40).map((o, i) => {
      const at = `objectives.${i}`;
      if (!isObject(o)) throw refuse(400, 'company.objectives', 'each objective must be an object', { field: at });
      const d = departments.find((x) => x.name === o.department || x.crew === o.department) || (departments.length === 1 ? departments[0] : null);
      if (!d) throw refuse(400, 'company.department', `objective ${i + 1} names no department: ${departments.map((x) => x.name).join(', ')}`, { field: `${at}.department` });
      try {
        const { title, result, priority } = model.objective({ title: o.title, result: o.result || o.measure || o.title, priority: PRIORITIES.includes(o.priority) ? o.priority : 'normal', department: 'x' }, null, { departments: [{ id: 'x' }] });
        return { title, result, priority, department: d.crew };
      } catch (e) { if (e.extra && e.extra.field) e.extra.field = `${at}.${e.extra.field}`; throw e; }
    });
    return { name: shape.name, purpose: shape.purpose, crews: made, chief: chief.key, departments: shape.departments.map(({ crew, name, remit }) => ({ crew, name, remit })), objectives };
  }

  // ---- the agent's side ----------------------------------------------------------------------

  const working = new Set(); // workspaces with a proposal being checked: two at once would pass the limits
  async function propose(kind, agent, body) {
    if (!isObject(body)) throw refuse(400, 'proposal.body', 'a proposal is an object');
    const who = proposer(agent, body);
    const id = who.ws.id;
    if (working.has(id)) throw refuse(429, 'proposal.busy', 'the proposal before this one is still being read');
    working.add(id);
    try {
      sweep();
      const lately = all().filter((p) => p.ws === id).flatMap((p) => p.times || []).filter((t) => Date.now() - t < 3600 * 1000);
      if (lately.length >= PER_HOUR) throw refuse(429, 'proposal.often', `this workspace has proposed ${PER_HOUR} times within the hour: wait for the user`, {}, { max: PER_HOUR });
      const asked = [];
      const why = valid.text(body.why, 'why', { max: MAX_WHY });
      const made = kind === 'crew' ? await crewFrom(body, who, asked) : { company: await companyFrom(body, who, asked) };
      const name = kind === 'crew' ? made.crew.name : made.company.name;
      const mission = kind === 'crew' ? missionOf(body.mission) : null;
      const pending = all().filter((p) => p.state === 'pending');
      const same = pending.find((p) => p.ws === id && p.kind === kind && p.name.toLowerCase() === name.toLowerCase());
      if (!same) {
        if (pending.filter((p) => p.ws === id).length >= PENDING_PER_WORKSPACE) throw refuse(429, 'proposal.tooMany', `${PENDING_PER_WORKSPACE} proposals of this workspace wait for the user already`, {}, { max: PENDING_PER_WORKSPACE });
        if (pending.length >= PENDING) throw refuse(429, 'proposal.tooMany', `${PENDING} proposals wait for the user already`, {}, { max: PENDING });
      }
      const now = Date.now();
      const p = {
        id: same ? same.id : newId(), version: same ? same.version + 1 : 1, kind, name, state: 'pending', ws: id, wsName: who.ws.name, session: who.session, agent: who.agent,
        permission: who.permission, project: who.project.id, folder: who.project.id ? null : who.project.path, why, crew: made.crew || null, company: made.company || null, mission,
        source: made.source || null, notes: made.notes || [], asked, at: now, expires: now + EXPIRE_MS, decidedAt: null, note: '', made: null,
        times: [...((same && same.times) || []), now].slice(-PER_HOUR)
      };
      save([...all().filter((x) => x.id !== p.id), p]);
      changed(p);
      app.notify({ level: 'attention', workspaceId: id, session: who.session, title: who.ws.name, body: `Proposes a ${kind}: ${clip(name, 60)}`,
        code: `proposal.${kind}`, params: { id: p.id, session: who.session, workspace: who.ws.name, name: clip(name, 60) } });
      return agentView(p);
    } finally { working.delete(id); }
  }

  const agentView = (p) => ({
    id: p.id, kind: p.kind, name: p.name, state: p.state, version: p.version, at: p.at, expires: p.expires, note: p.note || '', made: p.made,
    members: p.crew ? p.crew.members.map((m) => ({ name: m.name, role: m.role, agent: m.agent, model: m.model, lead: m.lead })) : null,
    departments: p.company ? p.company.departments.map((d) => d.name) : null,
    asked: p.asked.map(({ field, member, asked, granted }) => ({ field, member, asked, granted })), notes: p.notes,
    next: p.state === 'pending' ? 'Nothing is created yet. Tell the user it waits for them in Crews, and end your turn: a [ghostdev] line brings the answer.' : ''
  });

  async function templates(agent, id) {
    const record = app.sessions.memory(agent.session) || {};
    if (id) {
      const t = crews.templates().find((x) => x.id === id);
      if (!t) throw refuse(404, 'proposal.template', `no template "${clip(oneLine(id), 40)}"`);
      return t;
    }
    return {
      templates: crews.templates().map((t) => ({ id: t.id, name: t.name, description: t.description, members: t.members.map((m) => ({ name: m.name, role: m.role })) })),
      roles: roles.all().roles.map((r) => ({ id: r.id, title: roles.title(r.id), summary: roles.summary(r.id) })),
      agents: (await app.agents.list()).filter((a) => a.available && a.id !== 'shell' && a.promptArg !== 'none')
        .map((a) => ({ id: a.id, name: a.name, model: !!a.modelArg, permissions: Object.keys(a.permissionModes || {}), granted: a.id === record.agent || (!!a.builtin && !a.modelProvider) })),
      granted: { permission: RANK[record.permission] ? record.permission : 'manual', limits: LIMITS }
    };
  }

  // ---- the user's side -----------------------------------------------------------------------

  function pendingOf(id, version) {
    sweep();
    const p = all().find((x) => x.id === id);
    if (!p) throw refuse(404, 'proposal.notFound', 'no such proposal');
    if (p.state !== 'pending') throw refuse(409, 'proposal.decided', `this proposal is already ${p.state}`, { state: p.state }, { state: p.state });
    // Nobody accepts something else than what they read.
    if (version !== undefined && version !== p.version) throw refuse(409, 'proposal.changed', 'the agent changed this proposal meanwhile: read it again', { version: p.version });
    return p;
  }

  const deciding = new Set();
  async function accept({ id, version, crew, company, assign, mission }) {
    if (!Number.isInteger(version)) throw refuse(400, 'proposal.changed', 'say which version you read', { field: 'version' });
    const p = pendingOf(id, version);
    const project = projectIdOf(p);
    if (!project) throw refuse(409, 'proposal.noProject', 'its folder is not a project yet: add it first', { noProject: true });
    if (deciding.has(id)) throw refuse(409, 'proposal.decided', 'this proposal is being accepted', {}, { state: 'accepted' });
    deciding.add(id);
    try {
      const out = { crew: null, company: null, mission: null, missionError: null };
      if (p.kind === 'company') {
        out.company = await companies().setup(company || {
          crews: p.company.crews,
          company: { name: p.company.name, purpose: p.company.purpose, projects: [project], autonomy: 'proposes', limits: DEFAULTS.limits, chief: p.company.chief, departments: p.company.departments,
            objectives: p.company.objectives.map((o) => Object.assign({}, o, { department: p.company.departments.findIndex((d) => d.crew === o.department) })) }
        });
      } else {
        const wanted = assign ? missionOf(mission === undefined ? p.mission : mission) : null;
        if (assign && !wanted) throw refuse(400, 'field.required', 'the mission needs a title', { field: 'title' }, { field: 'title' });
        out.crew = await crews.create(Object.assign({ projects: [project], source: p.source }, crew || p.crew));
        if (wanted) {
          // The crew stays when its first mission cannot start: that is said, and can be tried again.
          try { out.mission = await missions.assign(Object.assign({ crew: out.crew.id, project, gate: isObject(mission) ? mission.gate : undefined, base: isObject(mission) ? mission.base : undefined }, wanted)); }
          catch (e) { if (!(e instanceof HttpError)) throw e; out.missionError = Object.assign({ message: e.message }, e.extra); }
        }
      }
      const made = out.crew || out.company;
      patch(p.id, { state: 'accepted', decidedAt: Date.now(), made: { kind: p.kind, id: made.id, name: made.name, mission: out.mission ? out.mission.id : null } });
      tell('human', p.ws, p.kind === 'company'
        ? `Your proposal was accepted: the company "${clip(made.name, 60)}" exists, paused. The user starts it. There is nothing for you to do for it.`
        : `Your proposal was accepted: the crew "${clip(made.name, 60)}" exists${out.mission ? `, and its lead has begun the mission "${clip(out.mission.title, 80)}"` : ''}. ${out.mission ? 'Do not do that work yourself.' : 'The user gives it missions in Crews.'}`,
      out.mission ? 'proposal.acceptedMission' : 'proposal.accepted', { proposal: p.id, name: made.name, title: out.mission ? out.mission.title : '' });
      return Object.assign(out, { proposal: userView(all().find((x) => x.id === p.id)) });
    } finally { deciding.delete(id); }
  }

  function decline({ id, note }) {
    const p = pendingOf(id);
    if (deciding.has(id)) throw refuse(409, 'proposal.decided', 'this proposal is being accepted', {}, { state: 'accepted' });
    const said = valid.text(note, 'note', { max: MAX_NOTE });
    const out = patch(p.id, { state: 'declined', decidedAt: Date.now(), note: said });
    tell('human', p.ws, `Your proposal "${clip(p.name, 60)}" was declined.${said ? ` The user says: ${said}` : ' No reason was given: ask before you propose again.'}`,
      said ? 'proposal.declinedNote' : 'proposal.declined', { proposal: p.id, name: p.name, note: said });
    return userView(out);
  }

  const userView = (p) => { const { times, session, ...rest } = p; return Object.assign(rest, { project: projectIdOf(p), workspaceGone: !app.workspaces.get(p.ws) }); };

  // A project that is gone takes its proposals along.
  app.events.on('project-removed', ({ id }) => { const kept = all().filter((p) => p.project !== id); if (kept.length !== all().length) { save(kept); app.events.emit('crew-proposal', { id: null, state: 'removed' }); } });

  return {
    propose, templates, accept, decline,
    ofAgent: ({ workspaceId }, id) => {
      sweep();
      const own = all().filter((p) => p.ws === workspaceId);
      if (!id) return own.map(agentView).reverse();
      const p = own.find((x) => x.id === id);
      if (!p) throw refuse(404, 'proposal.notFound', 'no such proposal of this workspace');
      return [agentView(p)];
    },
    list: () => { sweep(); return all().map(userView).reverse(); }
  };
}

module.exports = { createProposals, LIMITS };
