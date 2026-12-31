'use strict';
// What a company is made of, and what of it may be saved: the company itself, its departments
// (each one a crew with a remit), its objectives and its limits. See docs/companies.md.
const { newId, oneLine, HIDDEN } = require('../common');
const { cleanTrigger } = require('../../automations/model');
const { zoneFormat, localZone } = require('../../automations/cron');

const MAX_COMPANIES = 20;
const MAX_DEPARTMENTS = 10;
const MAX_PROJECTS = 30;
const MAX_OBJECTIVES = 40;
const AUTONOMY = ['proposes', 'acts'];
const PRIORITIES = ['high', 'normal', 'low'];
const STATUSES = ['open', 'achieved', 'dropped'];
const AFTER_RESET = ['hold', 'chief'];
const MIN_INTERVAL = 60; // minutes between two cycles: each one costs a chief

// default, min, max
const LIMITS = { missionsPerCycle: [2, 1, 10], missionsPerDay: [4, 1, 50], maxAgents: [3, 1, 12], chiefMinutes: [45, 5, 240] };
// Percent of a usage window above which nothing new starts, for every AI service; one that is
// named in `services` has its own, or null: the user accepts working without looking at it.
const CEILING = { window: 70, weekly: 80 };
const QUIET = { from: '23:00', to: '07:00' };
const RHYTHM = { type: 'schedule', cron: '0 9 * * *' };
const DIGEST = { type: 'schedule', cron: '0 9 * * 1' };

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

// ctx: { app, crews }
function createModel({ app, crews }) {
  const { HttpError } = app;
  const bad = (code, field, message, params = {}) => new HttpError(400, message, { field, code, params });

  function text(value, field, max, { required = false, line = false } = {}) {
    if (value === undefined || value === null) value = '';
    if (typeof value !== 'string') throw bad('company.text', field, `${field} must be text`);
    const out = line ? oneLine(value) : value.replace(/\r\n?/g, '\n').replace(HIDDEN, '').trim();
    if (required && !out) throw bad('company.required', field, `${field} is required`);
    if (Array.from(out).length > max) throw bad('company.tooLong', field, `${field} is too long (${max} characters at most)`, { max });
    return out;
  }
  function flag(value, field) {
    if (typeof value !== 'boolean') throw bad('company.boolean', field, `${field} must be true or false`);
    return value;
  }
  function choice(value, field, values) {
    if (!values.includes(value)) throw bad('company.choice', field, `${field} must be one of ${values.join(', ')}`, { values });
    return value;
  }
  function whole(value, field, min, max) {
    if (!Number.isInteger(value) || value < min || value > max) throw bad('company.range', field, `${field} must be a whole number from ${min} to ${max}`, { min, max });
    return value;
  }

  function projects(value) {
    if (!Array.isArray(value) || !value.length || value.length > MAX_PROJECTS) throw bad('company.projects', 'projects', 'choose at least one project the company works on');
    for (const id of value) if (typeof id !== 'string' || !app.projects.get(id)) throw bad('company.project', 'projects', 'no such project', { project: String(id).slice(0, 40) });
    return [...new Set(value)];
  }

  // A crew that can work on at least one project of the company.
  function crewFor(id, field, own) {
    const crew = typeof id === 'string' ? crews.peek(id) : null;
    if (!crew) throw bad('company.crew', field, 'no such crew');
    if (crew.projects !== 'all' && !crew.projects.some((p) => own.includes(p))) {
      throw bad('company.crewProjects', field, `the crew "${crew.name}" works on none of the company's projects`, { crew: crew.name });
    }
    return crew;
  }

  function departments(value, own, known) {
    if (!Array.isArray(value) || !value.length || value.length > MAX_DEPARTMENTS) throw bad('company.departments', 'departments', `a company has 1 to ${MAX_DEPARTMENTS} departments`, { max: MAX_DEPARTMENTS });
    const out = [];
    value.forEach((d, i) => {
      const at = `departments.${i}`;
      if (!isObject(d)) throw bad('company.departments', at, 'each department must be an object', { max: MAX_DEPARTMENTS });
      const crew = crewFor(d.crew, `${at}.crew`, own);
      const name = text(d.name, `${at}.name`, 40, { line: true }) || Array.from(crew.name).slice(0, 40).join('');
      if (out.some((o) => o.crew === crew.id)) throw bad('company.crewTwice', `${at}.crew`, `the crew "${crew.name}" already is a department`, { crew: crew.name });
      if (out.some((o) => o.name.toLowerCase() === name.toLowerCase())) throw bad('company.nameTaken', `${at}.name`, `two departments are called "${name}"`, { name });
      out.push({ id: known.has(d.id) && !out.some((o) => o.id === d.id) ? d.id : newId(), crew: crew.id, name, remit: text(d.remit, `${at}.remit`, 300, { line: true, required: true }) });
    });
    return out;
  }

  function trigger(value, field) {
    const fail = (name, message, code, params) => bad(code || 'company.rhythm', name.replace(/^trigger/, field), message, params);
    const t = cleanTrigger(value, fail);
    if (!['schedule', 'interval', 'manual'].includes(t.type)) throw bad('company.rhythm', field, 'the rhythm is a schedule, an interval or manual');
    if (t.type === 'interval' && t.minutes < MIN_INTERVAL) throw bad('company.interval', `${field}.minutes`, `a company runs a cycle every ${MIN_INTERVAL} minutes at most`, { min: MIN_INTERVAL });
    return t;
  }

  const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;
  function quiet(value) {
    if (value === null) return null;
    if (!isObject(value) || !CLOCK.test(value.from) || !CLOCK.test(value.to) || value.from === value.to) throw bad('company.quiet', 'quiet', 'quiet hours are two times of day, such as 23:00 and 07:00');
    const out = { from: value.from, to: value.to };
    if (value.tz) {
      try { zoneFormat(value.tz); } catch (e) { throw bad(e.code || 'tz.invalid', 'quiet.tz', e.message, e.params); }
      out.tz = value.tz;
    }
    return out;
  }

  const percents = (value, field) => {
    if (!isObject(value)) throw bad('company.ceiling', field, 'a ceiling is two percentages: window and weekly');
    return { window: whole(value.window, `${field}.window`, 1, 100), weekly: whole(value.weekly, `${field}.weekly`, 1, 100) };
  };
  function ceilings(value, current) {
    if (!isObject(value)) throw bad('company.ceiling', 'ceilings', 'ceilings must be an object');
    const services = {};
    if (value.services !== undefined && !isObject(value.services)) throw bad('company.ceiling', 'ceilings.services', 'services must be an object');
    const own = Object.entries(value.services === undefined ? current.services : value.services);
    if (own.length > 40) throw bad('company.ceiling', 'ceilings.services', 'too many services');
    for (const [id, c] of own) {
      if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(id)) throw bad('company.ceiling', 'ceilings.services', 'unknown service');
      services[id] = c === null ? null : percents(c, `ceilings.services.${id}`);
    }
    return { all: value.all === undefined ? current.all : percents(value.all, 'ceilings.all'), services };
  }

  function limits(value, current) {
    if (value !== undefined && !isObject(value)) throw bad('company.limits', 'limits', 'limits must be an object');
    const out = {};
    for (const [key, [fallback, min, max]] of Object.entries(LIMITS)) {
      const given = value && value[key];
      out[key] = given === undefined || given === null ? (current ? current[key] : fallback) : whole(given, `limits.${key}`, min, max);
    }
    return out;
  }

  // The fields of a company from a request, on top of `old` when updating. Whether it runs is
  // not among them: only /companies/resume and /companies/pause say that.
  function company(body, old) {
    const pick = (key, build, fallback) => (body[key] === undefined ? (old ? old[key] : build(fallback)) : build(body[key]));
    const own = pick('projects', projects);
    // Checked again when the projects change: a crew may be left with none of them.
    const known = new Set(old ? old.departments.map((d) => d.id) : []);
    const list = body.departments === undefined && old ? old.departments : body.departments;
    const chief = body.chief === undefined && old ? old.chief : body.chief;
    return {
      name: pick('name', (v) => text(v, 'name', 60, { required: true, line: true })),
      purpose: pick('purpose', (v) => text(v, 'purpose', 2000)),
      projects: own,
      departments: departments(list, own, known),
      chief: { crew: crewFor(isObject(chief) ? chief.crew : null, 'chief.crew', own).id },
      autonomy: pick('autonomy', (v) => choice(v, 'autonomy', AUTONOMY), 'proposes'),
      gate: pick('gate', (v) => choice(v, 'gate', ['none', 'human']), 'none'),
      telegram: pick('telegram', (v) => flag(v, 'telegram'), true),
      afterReset: pick('afterReset', (v) => choice(v, 'afterReset', AFTER_RESET), 'hold'),
      limits: limits(body.limits, old && old.limits),
      ceilings: pick('ceilings', (v) => ceilings(v, old ? old.ceilings : { all: Object.assign({}, CEILING), services: {} }), { all: Object.assign({}, CEILING), services: {} }),
      quiet: pick('quiet', quiet, Object.assign({}, QUIET))
    };
  }

  // An objective, on top of `old`. `c` is its company.
  function objective(body, old, c) {
    const pick = (key, build, fallback) => (body[key] === undefined ? (old ? old[key] : build(fallback)) : build(body[key]));
    const out = {
      title: pick('title', (v) => text(v, 'title', 160, { required: true, line: true })),
      result: pick('result', (v) => text(v, 'result', 600, { required: true })),
      priority: pick('priority', (v) => choice(v, 'priority', PRIORITIES), 'normal'),
      department: pick('department', (v) => {
        if (!c.departments.some((d) => d.id === v)) throw bad('company.department', 'department', 'choose the department the objective belongs to');
        return v;
      }),
      autonomy: pick('autonomy', (v) => (v === null || v === '' || v === undefined ? null : choice(v, 'autonomy', AUTONOMY)), null),
      status: pick('status', (v) => choice(v, 'status', STATUSES), 'open'),
      progress: pick('progress', (v) => (v === null || v === undefined ? null : whole(v, 'progress', 0, 100)), null)
    };
    return out;
  }

  return { bad, text, trigger, ceilings, company, objective };
}

// Is it quiet at `at`? Hours that pass midnight end the next morning.
function isQuiet(quiet, at) {
  if (!quiet) return false;
  const p = {};
  for (const { type, value } of zoneFormat(quiet.tz || localZone()).formatToParts(at)) p[type] = value;
  const now = Number(p.hour) % 24 * 60 + Number(p.minute);
  const minutes = (s) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3));
  const from = minutes(quiet.from), to = minutes(quiet.to);
  return from < to ? now >= from && now < to : now >= from || now < to;
}

const DEFAULTS = {
  autonomy: 'proposes', gate: 'none', telegram: true, afterReset: 'hold', ceilings: { all: CEILING, services: {} }, quiet: QUIET, rhythm: RHYTHM, digest: DIGEST,
  limits: Object.fromEntries(Object.entries(LIMITS).map(([k, v]) => [k, v[0]])),
  ranges: Object.fromEntries(Object.entries(LIMITS).map(([k, v]) => [k, { min: v[1], max: v[2] }])), minInterval: MIN_INTERVAL
};

module.exports = { createModel, isQuiet, DEFAULTS, MAX_COMPANIES, MAX_OBJECTIVES, PRIORITIES };
