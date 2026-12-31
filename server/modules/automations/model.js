'use strict';
// What an automation may contain, and when a trigger fires next.
const { parseCron, nextRun, zoneFormat, localZone, CronError } = require('./cron');

const MAX_PROMPT = 64 * 1024;
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/[\]@-]{0,100}$/;
const AGENT_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const PERMISSIONS = ['manual', 'auto', 'yolo'];
const EVENTS = ['workspace-ready', 'workspace-archived', 'notice'];
const LEVELS = ['info', 'attention', 'error'];
const MIN_INTERVAL = 5;
const FORGE_EVENTS = ['pr-opened', 'check-failed', 'review-comment', 'issue-labeled'];
const MIN_POLL = 2; // minutes: each poll is one to a dozen API requests
const DEFAULT_POLL = 5;
const MAX_POLL = 24 * 60;
const WEBHOOK_AUTH = ['signature', 'token'];
const MAX_HOOK_EVENTS = 20;
const MAX_INTERVAL = 366 * 24 * 60;

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const empty = (v) => v === undefined || v === null || v === '';

// `fail(field, message, code, params)` returns the error to throw.
function cleanTrigger(input, fail) {
  if (!isObject(input)) throw fail('trigger', 'trigger is required', 'trigger.required');
  if (input.type === 'manual') return { type: 'manual' };
  if (input.type === 'interval') {
    const minutes = input.minutes;
    if (!Number.isInteger(minutes) || minutes < MIN_INTERVAL || minutes > MAX_INTERVAL) {
      throw fail('trigger.minutes', `minutes must be a whole number from ${MIN_INTERVAL} to ${MAX_INTERVAL}`,
        'interval.range', { min: MIN_INTERVAL, max: MAX_INTERVAL });
    }
    return { type: 'interval', minutes };
  }
  if (input.type === 'schedule') {
    const trigger = { type: 'schedule', cron: input.cron };
    let field = 'trigger.cron';
    try {
      const spec = parseCron(input.cron);
      trigger.cron = input.cron.trim().split(/\s+/).join(' ');
      field = 'trigger.tz';
      if (!empty(input.tz)) { zoneFormat(input.tz); trigger.tz = input.tz; }
      field = 'trigger.cron';
      if (nextRun(spec, Date.now(), trigger.tz) === null) throw new CronError('never runs', 'cron.never');
    } catch (e) {
      if (e instanceof CronError) throw fail(field, e.message, e.code, e.params);
      throw e;
    }
    return trigger;
  }
  if (input.type === 'event') {
    if (!EVENTS.includes(input.on)) throw fail('trigger.on', `on must be one of ${EVENTS.join(', ')}`, 'event.on', { values: EVENTS });
    const trigger = { type: 'event', on: input.on };
    if (empty(input.filter)) return trigger;
    if (!isObject(input.filter)) throw fail('trigger.filter', 'filter must be an object', 'filter.object');
    const allowed = input.on === 'notice' ? ['project', 'agent', 'contains', 'level'] : ['project', 'agent', 'contains'];
    const filter = {};
    for (const [key, value] of Object.entries(input.filter)) {
      if (!allowed.includes(key)) {
        throw fail('trigger.filter', `unknown filter "${key.slice(0, 40)}" (use ${allowed.join(', ')})`,
          'filter.unknown', { filter: key.slice(0, 40), allowed });
      }
      if (empty(value)) continue;
      if (typeof value !== 'string' || value.length > 200) {
        throw fail('trigger.filter', `filter ${key} must be text of at most 200 characters`, 'filter.text', { filter: key, max: 200 });
      }
      if (key === 'level' && !LEVELS.includes(value)) {
        throw fail('trigger.filter', `level must be one of ${LEVELS.join(', ')}`, 'filter.level', { values: LEVELS });
      }
      filter[key] = value;
    }
    if (Object.keys(filter).length) trigger.filter = filter;
    return trigger;
  }
  if (input.type === 'forge') {
    if (!FORGE_EVENTS.includes(input.on)) throw fail('trigger.on', `on must be one of ${FORGE_EVENTS.join(', ')}`, 'forge.on', { values: FORGE_EVENTS });
    const minutes = empty(input.minutes) ? DEFAULT_POLL : input.minutes;
    if (!Number.isInteger(minutes) || minutes < MIN_POLL || minutes > MAX_POLL) {
      throw fail('trigger.minutes', `minutes must be a whole number from ${MIN_POLL} to ${MAX_POLL}`, 'interval.range', { min: MIN_POLL, max: MAX_POLL });
    }
    const trigger = { type: 'forge', on: input.on, minutes };
    if (input.on === 'issue-labeled') {
      const label = typeof input.label === 'string' ? input.label.trim() : '';
      // It becomes part of a search expression: no quotes, nothing that could end it.
      if (!label || label.length > 50 || CONTROL_RE.test(label) || /["\\]/.test(label)) {
        throw fail('trigger.label', 'label is required (at most 50 characters, without quotes)', 'forge.label', { max: 50 });
      }
      trigger.label = label;
    }
    return trigger;
  }
  if (input.type === 'webhook') {
    const auth = empty(input.auth) ? 'signature' : input.auth;
    if (!WEBHOOK_AUTH.includes(auth)) throw fail('trigger.auth', `auth must be one of ${WEBHOOK_AUTH.join(', ')}`, 'webhook.auth', { values: WEBHOOK_AUTH });
    const trigger = { type: 'webhook', auth };
    if (empty(input.events)) return trigger;
    const events = input.events;
    if (!Array.isArray(events) || events.length > MAX_HOOK_EVENTS || events.some((name) => typeof name !== 'string' || !/^[a-z][a-z0-9_.-]{0,49}$/.test(name))) {
      throw fail('trigger.events', `events must be at most ${MAX_HOOK_EVENTS} event names`, 'webhook.events', { max: MAX_HOOK_EVENTS });
    }
    if (events.length) trigger.events = [...new Set(events)];
    return trigger;
  }
  throw fail('trigger.type', 'trigger type must be schedule, interval, manual, event, forge or webhook', 'trigger.type');
}

function wholeNumber(value, fallback, max, field, fail) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw fail(field, `${field} must be a whole number from 1 to ${max}`, 'number.range', { min: 1, max });
  }
  return value;
}

// The stored fields of an automation from a request body, on top of `old` when updating.
// Omitted fields keep their value; null clears an optional one.
function cleanAutomation(body, old, fail) {
  const pick = (key, fallback) => (body[key] !== undefined ? body[key] : old ? old[key] : fallback);

  const name = String(typeof pick('name') === 'string' ? pick('name') : '').replace(/\s+/g, ' ').trim();
  if (!name || name.length > 60 || CONTROL_RE.test(name)) throw fail('name', 'name is required (at most 60 characters)', 'name.invalid', { max: 60 });
  const project = pick('project');
  if (typeof project !== 'string' || !project) throw fail('project', 'project is required', 'project.required');
  const agent = pick('agent');
  if (typeof agent !== 'string' || !AGENT_RE.test(agent)) throw fail('agent', 'agent is required', 'agent.required');
  if (agent === 'shell') throw fail('agent', 'a plain shell takes no prompt; choose an agent', 'agent.shell');
  const prompt = pick('prompt');
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.includes('\0') || Buffer.byteLength(prompt) > MAX_PROMPT) {
    throw fail('prompt', 'prompt is required (64 KB at most)', 'prompt.invalid', { maxBytes: MAX_PROMPT });
  }
  const model = pick('model', null);
  if (!empty(model) && (typeof model !== 'string' || !MODEL_RE.test(model))) throw fail('model', 'invalid model name', 'model.invalid');
  const base = pick('base', null);
  if (!empty(base) && (typeof base !== 'string' || base.length > 200 || base.startsWith('-') || CONTROL_RE.test(base))) {
    throw fail('base', 'invalid base ref', 'base.invalid');
  }
  const permission = pick('permission', null);
  if (!empty(permission) && !PERMISSIONS.includes(permission)) {
    throw fail('permission', 'permission must be manual, auto or yolo', 'permission.invalid', { values: PERMISSIONS });
  }
  const enabled = pick('enabled', true);
  if (typeof enabled !== 'boolean') throw fail('enabled', 'enabled must be true or false', 'enabled.invalid');

  const limits = pick('limits', {}) || {};
  if (!isObject(limits)) throw fail('limits', 'limits must be an object', 'limits.object');
  const previous = (old && old.limits) || { maxConcurrent: 1, maxPerDay: 10 };

  return {
    name, enabled, project, agent, prompt,
    model: model || null,
    base: base || null,
    permission: permission || null,
    trigger: body.trigger !== undefined || !old ? cleanTrigger(body.trigger, fail) : old.trigger,
    limits: {
      maxConcurrent: wholeNumber(limits.maxConcurrent, previous.maxConcurrent, 10, 'limits.maxConcurrent', fail),
      maxPerDay: wholeNumber(limits.maxPerDay, previous.maxPerDay, 100, 'limits.maxPerDay', fail)
    }
  };
}

// The first time after `after` at which a timed trigger is due; null for the others.
function nextDue(trigger, after) {
  if (trigger.type === 'interval') return after + trigger.minutes * 60000;
  if (trigger.type === 'schedule') return nextRun(parseCron(trigger.cron), after, trigger.tz);
  return null;
}

// "YYYY-MM-DD HH:mm" on the clock of the trigger's zone, for workspace names and messages.
function stamp(time, tz) {
  const format = zoneFormat(tz || localZone());
  const p = {};
  for (const { type, value } of format.formatToParts(time)) p[type] = value.padStart(2, '0');
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

module.exports = { cleanAutomation, cleanTrigger, nextDue, stamp, MAX_PROMPT, EVENTS, FORGE_EVENTS };
