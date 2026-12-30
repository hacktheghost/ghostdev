'use strict';
/*
 * The people the Owner shares this server with, and the invitations that are waiting:
 *
 *   <state>/auth-people.json   { people, invites }, 0600. Passwords only as scrypt hashes and
 *                              invitations only as the SHA-256 of their token
 *
 * Somebody whom a proxy signs in (GHOSTDEV_AUTH=proxy) has no password here, and nobody without
 * one can sign in with a password. The Owner is not here: that is the one account of auth.json
 * (auth.js), which existing installs already have. Both the running server and `ghostdev auth ...` write this file, so every change
 * is one locked read-modify-write. Roles and limits: docs/sharing.md.
 */
const fs = require('fs');
const P = require('path');
const crypto = require('crypto');
const { renameRetrySync } = require('./util');

const FILE = 'auth-people.json';
const ROLES = ['editor', 'viewer']; // what can be given; there is exactly one owner
const MAX_PEOPLE = 50, MAX_INVITES = 50, MAX_PROJECTS = 200;
const HOUR = 3600 * 1000;
const INVITE_HOURS = 72, MAX_INVITE_HOURS = 14 * 24;
const LOCK_WAIT_MS = 2000, LOCK_STALE_MS = 10 * 1000;

const newEpoch = () => crypto.randomBytes(12).toString('base64url');
const newId = () => crypto.randomBytes(6).toString('hex');
const hashOf = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');
const sameName = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const sorry = (message, code, status = 400, params = {}) => Object.assign(new Error(message), { code, status, params, usage: true });

// Replace `file` in one step, private from its first byte.
function writePrivate(file, text) {
  fs.mkdirSync(P.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
    fs.chmodSync(tmp, 0o600); // whatever the umask
    renameRetrySync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (e2) { /* never made */ }
    throw e;
  }
}

const idList = (value) => Array.isArray(value) && value.length <= MAX_PROJECTS && value.every((id) => typeof id === 'string' && /^[a-z0-9]{1,32}$/.test(id));
const isPerson = (p) => !!p && typeof p.id === 'string' && !!p.id && typeof p.user === 'string' && ROLES.includes(p.role) && idList(p.projects) &&
  typeof p.epoch === 'string' && !!p.epoch && (p.scrypt === undefined || p.scrypt === null || typeof p.scrypt === 'object');
const isInvite = (i) => !!i && typeof i.id === 'string' && /^[0-9a-f]{64}$/.test(i.hash) && typeof i.user === 'string' && ROLES.includes(i.role) &&
  idList(i.projects) && Number.isFinite(i.expires) && (i.person === undefined || typeof i.person === 'string');

// Nobody when there is no file. An entry that is not whole is nobody either: it never gets a
// default role. `strict` (before writing): a file that cannot be read is not written over.
function readPeople(stateDir, { strict = false } = {}) {
  const none = { people: [], invites: [] };
  let data;
  try { data = JSON.parse(fs.readFileSync(P.join(stateDir, FILE), 'utf8')); } catch (e) {
    if (e.code !== 'ENOENT' && strict) throw new Error(`${P.join(stateDir, FILE)} cannot be read (${e.message}): nothing was changed`);
    return none;
  }
  if (!data || !Array.isArray(data.people) || !Array.isArray(data.invites)) {
    if (strict) throw new Error(`${P.join(stateDir, FILE)} is not in the expected form: nothing was changed`);
    return none;
  }
  return { people: data.people.filter(isPerson), invites: data.invites.filter(isInvite) };
}

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// fn(data) changes `data` in place and may throw to change nothing; its result is returned.
// Synchronous, so inside one process nothing comes between the reading and the writing.
function updatePeople(stateDir, fn) {
  const file = P.join(stateDir, FILE), lock = `${file}.lock`;
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try { fs.closeSync(fs.openSync(lock, 'wx', 0o600)); break; } catch (e) {
      if (e.code !== 'EEXIST' && e.code !== 'EPERM') throw e;
      // Left by a process that died while it wrote.
      try { if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) { fs.unlinkSync(lock); continue; } } catch (e2) { /* gone meanwhile */ }
      if (Date.now() > deadline) throw new Error(`${lock} is held by another process: try again`);
      pause(20);
    }
  }
  try {
    const data = readPeople(stateDir, { strict: true });
    const result = fn(data);
    writePrivate(file, JSON.stringify({ version: 1, people: data.people, invites: data.invites }, null, 2) + '\n');
    return result;
  } finally { try { fs.unlinkSync(lock); } catch (e) { /* gone */ } }
}

function checkRole(role) {
  if (!ROLES.includes(role)) throw sorry('the role must be editor or viewer', 'people.role');
  return role;
}
function checkProjects(projects) {
  if (!idList(projects) || !projects.length) throw sorry('name at least one project to share', 'people.projects');
  return [...new Set(projects)];
}

function checkHours(hours) {
  const wait = Number(hours);
  if (!Number.isFinite(wait) || wait <= 0 || wait > MAX_INVITE_HOURS) throw sorry(`an invitation lasts at most ${MAX_INVITE_HOURS} hours`, 'people.hours', 400, { max: MAX_INVITE_HOURS });
  return wait * HOUR;
}
const taken = (data, user, owner) => sameName(user, owner) || data.people.some((p) => sameName(p.user, user));

// -> { invite, token }. The token is shown once and never kept.
function invite(stateDir, { user, role, projects, hours = INVITE_HOURS, owner = '', now = Date.now() }) {
  checkRole(role);
  const shared = checkProjects(projects);
  const lasts = checkHours(hours);
  const token = crypto.randomBytes(32).toString('base64url');
  return updatePeople(stateDir, (data) => {
    data.invites = data.invites.filter((i) => i.expires > now);
    if (taken(data, user, owner)) throw sorry(`there is already a user "${user}"`, 'people.taken', 409, { user });
    data.invites = data.invites.filter((i) => !sameName(i.user, user)); // a new link replaces the old one
    if (data.people.length >= MAX_PEOPLE || data.invites.length >= MAX_INVITES) throw sorry(`at most ${MAX_PEOPLE} people`, 'people.tooMany', 409, { max: MAX_PEOPLE });
    const made = { id: newId(), hash: hashOf(token), user, role, projects: shared, created: now, expires: now + lasts };
    data.invites.push(made);
    return { invite: made, token };
  });
}

// A link with which somebody who is here already chooses another password -> { invite, token }.
// The old one stops working now, and their sessions end: whoever knew it is out, whether or not
// the link is ever opened. A new link replaces the one before.
function reset(stateDir, id, { hours = INVITE_HOURS, now = Date.now() } = {}) {
  const lasts = checkHours(hours);
  const token = crypto.randomBytes(32).toString('base64url');
  return updatePeople(stateDir, (data) => {
    const person = need(data, id);
    data.invites = data.invites.filter((i) => i.expires > now && i.person !== id);
    if (data.invites.length >= MAX_INVITES) throw sorry(`at most ${MAX_PEOPLE} people`, 'people.tooMany', 409, { max: MAX_PEOPLE });
    person.scrypt = null;
    person.epoch = newEpoch();
    const made = { id: newId(), hash: hashOf(token), user: person.user, role: person.role, projects: person.projects, created: now, expires: now + lasts, person: id };
    data.invites.push(made);
    return { invite: made, token };
  });
}

// Somebody a proxy signs in: there at once, without a link or a password. `arrived`: they came
// by themselves, and see nothing until the Owner shares a project.
function add(stateDir, { user, role, projects, owner = '', arrived = false, now = Date.now() }) {
  checkRole(role);
  const shared = arrived ? [] : checkProjects(projects);
  return updatePeople(stateDir, (data) => {
    if (taken(data, user, owner)) throw sorry(`there is already a user "${user}"`, 'people.taken', 409, { user });
    if (data.people.length >= MAX_PEOPLE) throw sorry(`at most ${MAX_PEOPLE} people`, 'people.tooMany', 409, { max: MAX_PEOPLE });
    data.invites = data.invites.filter((i) => !sameName(i.user, user));
    const person = { id: newId(), user, role, projects: shared, epoch: newEpoch(), created: now, scrypt: null };
    data.people.push(person);
    return person;
  });
}

function findInvite(data, token, now = Date.now()) {
  if (typeof token !== 'string' || token.length < 32 || token.length > 128) return null;
  const hash = hashOf(token); // looked up by its hash: the time it takes says nothing about a token
  return data.invites.find((i) => i.hash === hash && i.expires > now) || null;
}

// The invitation becomes a person, once: whoever comes second finds no invitation.
function accept(stateDir, { token, scrypt, owner = '', now = Date.now() }) {
  return updatePeople(stateDir, (data) => {
    const found = findInvite(data, token, now);
    if (!found) throw sorry('this invitation was used, cancelled or is too old', 'people.badInvite', 410);
    if (found.person !== undefined) {
      // Another password, for who they are now: the role may have changed since the link was made.
      const person = data.people.find((p) => p.id === found.person);
      if (!person) throw sorry('this invitation was used, cancelled or is too old', 'people.badInvite', 410);
      data.invites = data.invites.filter((i) => i !== found);
      person.scrypt = scrypt;
      person.epoch = newEpoch();
      return person;
    }
    if (taken(data, found.user, owner)) throw sorry(`there is already a user "${found.user}"`, 'people.taken', 409, { user: found.user });
    data.invites = data.invites.filter((i) => i !== found);
    const person = { id: newId(), user: found.user, role: found.role, projects: found.projects, epoch: newEpoch(), created: now, scrypt };
    data.people.push(person);
    return person;
  });
}

const need = (data, id) => {
  const person = data.people.find((p) => p.id === id);
  if (!person) throw sorry('no such user', 'people.unknown', 404);
  return person;
};

// Another role or other projects: a new epoch, so every session made under the old ones ends.
function change(stateDir, id, { role, projects }) {
  return updatePeople(stateDir, (data) => {
    const person = need(data, id);
    if (role !== undefined) person.role = checkRole(role);
    if (projects !== undefined) person.projects = checkProjects(projects);
    person.epoch = newEpoch();
    return person;
  });
}
const signOut = (stateDir, id) => updatePeople(stateDir, (data) => { const person = need(data, id); person.epoch = newEpoch(); return person; });

// A person, or an invitation that waits.
function remove(stateDir, id) {
  return updatePeople(stateDir, (data) => {
    const gone = data.people.find((p) => p.id === id) || data.invites.find((i) => i.id === id);
    if (!gone) throw sorry('no such user', 'people.unknown', 404);
    data.people = data.people.filter((p) => p !== gone);
    data.invites = data.invites.filter((i) => i !== gone && i.person !== gone.id);
    return gone;
  });
}

module.exports = { FILE, ROLES, INVITE_HOURS, readPeople, updatePeople, invite, reset, add, findInvite, accept, change, signOut, remove, sameName, sorry, writePrivate };
