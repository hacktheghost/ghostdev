'use strict';
// Each project's checks and settings, set by the user through the API only (never read from the
// repository: they are commands that run on this machine).
const crypto = require('crypto');

const WHEN = ['manual', 'onStop', 'beforeDone'];
const MAX_CHECKS = 20;
const MAX_COMMAND = 4096;
const NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,39}$/u;
const DEFAULT_TIMEOUT = 300;
const MAX_TIMEOUT = 3600;

function createConfig(app) {
  const { HttpError } = app;
  const bad = (field, message, params = {}) => new HttpError(400, message, { field, code: `check.${field}`, params });
  const all = () => app.store.get('projects') || {};
  const of = (project) => Object.assign({ feedback: false, checks: [] }, all()[project]);

  function change(project, fn) {
    app.store.update('projects', (map = {}) => {
      map[project] = Object.assign({ feedback: false, checks: [] }, map[project]);
      fn(map[project]);
      return map;
    });
    app.events.emit('checks', { project });
  }

  function clean(body, old) {
    const pick = (key, fallback) => (body[key] !== undefined ? body[key] : old ? old[key] : fallback);
    const name = String(pick('name', '')).trim();
    const command = pick('command', '');
    const timeoutSec = pick('timeoutSec', DEFAULT_TIMEOUT);
    const when = pick('when', 'manual');
    const required = pick('required', false);
    if (!NAME_RE.test(name)) throw bad('name', 'a check needs a name of 1 to 40 letters, digits, spaces, ".", "_" or "-"');
    if (typeof command !== 'string' || !command.trim() || command.length > MAX_COMMAND || command.includes('\0')) {
      throw bad('command', `command must be a shell command of at most ${MAX_COMMAND} characters`, { max: MAX_COMMAND });
    }
    if (!Number.isInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > MAX_TIMEOUT) {
      throw bad('timeoutSec', `timeoutSec must be from 1 to ${MAX_TIMEOUT}`, { min: 1, max: MAX_TIMEOUT });
    }
    if (!WHEN.includes(when)) throw bad('when', `when must be one of ${WHEN.join(', ')}`, { values: WHEN });
    if (typeof required !== 'boolean') throw bad('required', 'required must be true or false');
    return { name, command, timeoutSec, when, required };
  }

  return {
    of,
    projects: () => Object.keys(all()),
    find(project, { id, name }) {
      const found = of(project).checks.find((c) => (id ? c.id === id : c.name === name));
      if (!found) throw new HttpError(404, 'no such check', { code: 'check.notFound', params: { id: id || null, name: name || null } });
      return found;
    },
    save(project, body) {
      const { checks } = of(project);
      const old = body.id ? this.find(project, { id: body.id }) : null;
      if (!old && checks.length >= MAX_CHECKS) {
        throw new HttpError(409, `at most ${MAX_CHECKS} checks per project`, { code: 'check.limit', params: { max: MAX_CHECKS } });
      }
      const fields = clean(body, old);
      if (checks.some((c) => c.name.toLowerCase() === fields.name.toLowerCase() && c !== old && (!old || c.id !== old.id))) {
        throw new HttpError(409, `there is already a check called "${fields.name}"`, { code: 'check.duplicate', params: { name: fields.name } });
      }
      const check = Object.assign({ id: old ? old.id : crypto.randomBytes(6).toString('hex') }, fields);
      change(project, (entry) => {
        const at = entry.checks.findIndex((c) => c.id === check.id);
        if (at < 0) entry.checks.push(check);
        else entry.checks[at] = check;
      });
      return check;
    },
    remove(project, id) {
      this.find(project, { id });
      change(project, (entry) => { entry.checks = entry.checks.filter((c) => c.id !== id); });
    },
    settings(project, { feedback }) {
      if (typeof feedback !== 'boolean') throw bad('feedback', 'feedback must be true or false');
      change(project, (entry) => { entry.feedback = feedback; });
    },
    dropProject(project) {
      app.store.update('projects', (map = {}) => { delete map[project]; return map; });
    }
  };
}

module.exports = { createConfig, WHEN };
