'use strict';
// Crews ("offices"): the teams the user defines. Storage, validation and CRUD.
const { newId, oneLine, HIDDEN } = require('./common');
const { templates } = require('./templates');

const MAX_CREWS = 50;
const MAX_MEMBERS = 12;
const MAX_PROJECTS = 100;
const RESERVED = ['human', 'all', 'crew'];
const PERMISSIONS = ['manual', 'auto', 'yolo'];
const LIMITS = { maxActive: [4, 1, 12], maxDepth: [1, 1, 2], maxSpawnsPerMission: [8, 0, 40] }; // default, min, max

// Closing agents that are no longer in use (release.js), in minutes; null: never, 0: at once.
const RELEASE = Object.freeze({ after: 10, leadAfter: 30, archiveHelpers: true, archiveMembers: false });
const RELEASE_MAX = 1440;

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

// ctx: { app, roles, busy(crewId) -> mission ids still open, usedBy(crewId) -> names of the companies
//        it is a department of, changed(crew), link(source, crew) -> the files a crew came from }
function createCrews(ctx) {
  const { app, roles } = ctx;
  const { HttpError } = app;
  const crews = new Map((app.store.get('crews') || []).map((c) => [c.id, c]));
  const persist = () => app.store.set('crews', [...crews.values()]);
  // Crews saved before there was a `release` have the default.
  const releaseOf = (c) => Object.assign({}, RELEASE, c && c.release);
  const view = (c) => Object.assign(structuredClone(c), { release: releaseOf(c) });

  const bad = (code, field, message, params = {}) => new HttpError(400, message, { field, code, params });

  function text(value, field, max, { required = false, line = false } = {}) {
    if (value === undefined || value === null) value = '';
    if (typeof value !== 'string') throw bad('crew.text', field, `${field} must be text`);
    const out = line ? oneLine(value) : value.replace(/\r\n?/g, '\n').replace(HIDDEN, '').trim();
    if (required && !out) throw bad('crew.required', field, `${field} is required`);
    if (Array.from(out).length > max) throw bad('crew.tooLong', field, `${field} is too long (${max} characters at most)`, { max });
    return out;
  }
  function flag(value, field, fallback) {
    if (value === undefined || value === null) return fallback;
    if (typeof value !== 'boolean') throw bad('crew.boolean', field, `${field} must be true or false`);
    return value;
  }

  // The catalogue's name for a role, numbered when another member already has it.
  function defaultName(role, taken) {
    const base = roles.title(role).slice(0, 36);
    let name = base;
    for (let i = 2; taken.some((t) => t.toLowerCase() === name.toLowerCase()); i++) name = `${base} ${i}`;
    return name;
  }

  // `role` is a catalogue id (which fills what is not given) or free text.
  async function member(input, i, known, taken) {
    const at = `members.${i}`;
    if (!isObject(input)) throw bad('crew.member', at, 'each member must be an object');
    const role = text(input.role, `${at}.role`, 60, { required: true, line: true });
    const catalogued = roles.get(role);
    const name = text(input.name, `${at}.name`, 40, { line: true }) || (catalogued ? defaultName(role, taken) : '');
    if (!name) throw bad('crew.required', `${at}.name`, `${at}.name is required`);
    if (RESERVED.includes(name.toLowerCase())) throw bad('crew.nameReserved', `${at}.name`, `a member cannot be called "${name}"`, { name });
    const agent = text(input.agent, `${at}.agent`, 40, { required: true, line: true });
    const model = text(input.model, `${at}.model`, 101, { line: true }) || null;
    const permission = input.permission || null;
    if (permission && !PERMISSIONS.includes(permission)) {
      throw bad('crew.permission', `${at}.permission`, 'permission must be manual, auto or yolo', { values: PERMISSIONS });
    }
    // A member is started with its briefing as the first prompt.
    try { await app.agents.check(agent, { prompt: 'x', model, permission }); } catch (e) {
      throw bad('crew.agent', `${at}.agent`, `${name}: ${e.message}`, { agent, message: e.message });
    }
    return {
      id: known.has(input.id) ? input.id : newId(),
      name, role, agent, model, permission,
      instructions: text(input.instructions, `${at}.instructions`, 8000) || (catalogued ? catalogued.instructions : ''),
      avatar: text(input.avatar, `${at}.avatar`, 2000, { line: true }) || (catalogued ? role : ''),
      canSpawn: flag(input.canSpawn, `${at}.canSpawn`, !!(catalogued && catalogued.canSpawn)),
      lead: flag(input.lead, `${at}.lead`, false)
    };
  }

  async function members(value, known) {
    if (!Array.isArray(value) || !value.length || value.length > MAX_MEMBERS) {
      throw bad('crew.members', 'members', `a crew has 1 to ${MAX_MEMBERS} members`, { max: MAX_MEMBERS });
    }
    const out = [];
    const ids = new Set();
    for (let i = 0; i < value.length; i++) {
      const m = await member(value[i], i, known, value.map((v) => (v && typeof v.name === 'string' ? v.name.trim() : '')).concat(out.map((o) => o.name)));
      if (out.some((o) => o.name.toLowerCase() === m.name.toLowerCase())) {
        throw bad('crew.nameTaken', `members.${i}.name`, `two members are called "${m.name}"`, { name: m.name });
      }
      if (ids.has(m.id)) m.id = newId();
      ids.add(m.id);
      out.push(m);
    }
    if (out.filter((m) => m.lead).length !== 1) throw bad('crew.lead', 'members', 'a crew has exactly one lead');
    return out;
  }

  function projects(value) {
    if (value === 'all') return 'all';
    // An empty list would be a crew nothing can be assigned to.
    if (!Array.isArray(value) || !value.length || value.length > MAX_PROJECTS) throw bad('crew.projects', 'projects', 'projects must be "all" or a list of project ids');
    for (const id of value) {
      if (typeof id !== 'string' || !app.projects.get(id)) throw bad('crew.project', 'projects', 'no such project', { project: String(id).slice(0, 40) });
    }
    return [...new Set(value)];
  }

  function limits(value, current) {
    if (value !== undefined && value !== null && !isObject(value)) throw bad('crew.limits', 'limits', 'limits must be an object');
    const out = {};
    for (const [key, [fallback, min, max]] of Object.entries(LIMITS)) {
      const given = value ? value[key] : undefined;
      const n = given === undefined || given === null ? (current ? current[key] : fallback) : given;
      if (!Number.isInteger(n) || n < min || n > max) throw bad('crew.range', `limits.${key}`, `limits.${key} must be a number from ${min} to ${max}`, { min, max });
      out[key] = n;
    }
    return out;
  }

  function release(value, current) {
    if (value !== undefined && value !== null && !isObject(value)) throw bad('crew.release', 'release', 'release must be an object');
    const out = Object.assign({}, RELEASE, current);
    for (const key of ['after', 'leadAfter']) {
      const n = value ? value[key] : undefined;
      if (n === undefined) continue;
      if (n !== null && (!Number.isInteger(n) || n < 0 || n > RELEASE_MAX)) {
        throw bad('crew.range', `release.${key}`, `release.${key} must be a number of minutes from 0 to ${RELEASE_MAX}, or null for never`, { min: 0, max: RELEASE_MAX });
      }
      out[key] = n;
    }
    for (const key of ['archiveHelpers', 'archiveMembers']) out[key] = flag(value ? value[key] : undefined, `release.${key}`, out[key]);
    return out;
  }

  function find(id) {
    const crew = typeof id === 'string' ? crews.get(id) : null;
    if (!crew) throw new HttpError(404, 'no such crew', { code: 'crew.notFound', params: {} });
    return crew;
  }

  // Only the given fields change.
  async function fields(body, current) {
    const known = new Set(current ? current.members.map((m) => m.id) : []);
    const pick = (key, build) => (current && body[key] === undefined ? current[key] : build(body[key]));
    const next = {
      name: pick('name', (v) => text(v, 'name', 60, { required: true, line: true })),
      description: pick('description', (v) => text(v, 'description', 1000)),
      projects: pick('projects', (v) => projects(v === undefined ? 'all' : v)),
      members: current && body.members === undefined ? current.members : await members(body.members, known),
      limits: limits(body.limits, current && current.limits),
      release: release(body.release, current && current.release),
      approveSpawns: flag(body.approveSpawns, 'approveSpawns', current ? current.approveSpawns : false),
      autoAllowCrewCommands: flag(body.autoAllowCrewCommands, 'autoAllowCrewCommands', current ? current.autoAllowCrewCommands !== false : true),
      paused: flag(body.paused, 'paused', current ? current.paused : false)
    };
    // The agent files it was imported from (agent-files.js), of the members that are left.
    const source = body.source === undefined ? (current && current.source) || null : body.source && ctx.link ? await ctx.link(body.source, next) : null;
    const linked = source ? source.files.filter((f) => next.members.some((m) => m.id === f.member)) : [];
    next.source = linked.length ? Object.assign({}, source, { files: linked }) : null;
    return next;
  }

  function save(crew) {
    crews.set(crew.id, crew);
    persist();
    app.events.emit('crew', view(crew));
    ctx.changed(crew);
    return view(crew);
  }

  return {
    find,
    peek: (id) => crews.get(id) || null,
    view, releaseOf,
    list: () => [...crews.values()].sort((a, b) => a.createdAt - b.createdAt).map(view),
    templates: () => templates(roles),
    roles: () => roles.all(),
    // What `body` would be saved as, or why not. Nothing is saved.
    check: (body) => fields(body, null),

    async create(body) {
      const next = await fields(body, null);
      if (crews.size >= MAX_CREWS) throw new HttpError(409, `there are already ${MAX_CREWS} crews`, { code: 'crew.tooMany', params: { max: MAX_CREWS } });
      const now = Date.now();
      return save(Object.assign({ id: newId() }, next, { createdAt: now, updatedAt: now }));
    },

    async update(body) {
      const current = find(body.id);
      const next = await fields(body, current);
      find(body.id); // may have been deleted while the agents were checked
      return save(Object.assign({ id: current.id }, next, { createdAt: current.createdAt, updatedAt: Date.now() }));
    },

    remove(body) {
      const crew = find(body.id);
      const open = ctx.busy(crew.id);
      if (open.length) {
        throw new HttpError(409, 'the crew is on a mission: stop it first', { code: 'crew.busy', params: { missions: open }, missions: open });
      }
      const companies = ctx.usedBy(crew.id);
      if (companies.length) {
        throw new HttpError(409, `the crew works for the company "${companies[0]}": take it out of the company first`, { code: 'crew.inCompany', params: { name: companies[0] } });
      }
      crews.delete(crew.id);
      persist();
      app.events.emit('crew-removed', { id: crew.id });
      return { ok: true };
    },

    // A crew whose last project is removed keeps an empty list: it says so where it is shown,
    // and the assign dialog offers to add a project to it.
    dropProject(project) {
      for (const crew of crews.values()) {
        if (crew.projects === 'all' || !crew.projects.includes(project)) continue;
        save(Object.assign(crew, { projects: crew.projects.filter((id) => id !== project), updatedAt: Date.now() }));
      }
    }
  };
}

module.exports = { createCrews, RELEASE };
