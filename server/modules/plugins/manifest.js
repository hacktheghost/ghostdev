'use strict';
// ghostdev-plugin.json, read strictly: what is not known is refused, because a key somebody
// meant to matter and that is silently ignored would be missing from what the user confirms.
// The format is in docs/plugins.md.
const { WIN_DEVICE } = require('../../lib/paths');
const { mcpServer } = require('../harness/validate');
const theme = require('./theme');

const FILE = 'ghostdev-plugin.json';
const VERSION = 1;
const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const PERMISSIONS = ['workspace', 'storage', 'notify'];
const RESERVED_SKILLS = ['synced', 'anthropic-skills'];
const VARIABLE = /\$\{([A-Za-z_]\w*)(?::-[^}]*)?\}/g;
// Control characters, and the ones that reorder or hide text: a name shown in a confirmation
// must read as what it is.
const TRICKY = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/;

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

class ManifestError extends Error {
  constructor(field, message) {
    super(field ? `${FILE}: ${field}: ${message}` : `${FILE}: ${message}`);
    this.field = field;
    this.reason = message;
  }
}
const bad = (field, message) => { throw new ManifestError(field, message); };

function object(value, field, known) {
  if (!isObject(value)) bad(field, 'must be an object');
  for (const key of Object.keys(value)) if (!known.includes(key)) bad(field, `unknown key ${JSON.stringify(key.slice(0, 60))}`);
  return value;
}
function text(value, field, max, { optional = false } = {}) {
  if (value === undefined && optional) return '';
  if (typeof value !== 'string' || !value.trim()) bad(field, 'must be text');
  if (value.length > max) bad(field, `is longer than ${max} characters`);
  if (TRICKY.test(value)) bad(field, 'has control or invisible characters');
  return value.trim();
}

// A file or folder of the plugin: "/" between segments, names every system can hold, no way
// up and nothing hidden. Throws with `field`, or answers false when that is not given.
function relPath(path, field) {
  const fine = typeof path === 'string' && path.length <= 200 && !TRICKY.test(path) && !/[\\<>:"|?*]/.test(path) &&
    path.split('/').every((s) => s && !s.startsWith('.') && !/[. ]$/.test(s) && !WIN_DEVICE.test(s));
  if (!fine && field) bad(field, 'must be a relative path inside the plugin, with "/" and without hidden or reserved names');
  return fine ? path : false;
}

function colours(value, field, known) {
  if (value === undefined) return {};
  object(value, field, known);
  for (const [key, colour] of Object.entries(value)) if (typeof colour !== 'string' || !theme.COLOUR.test(colour)) bad(`${field}.${key}`, 'must be a colour as #rrggbb');
  return Object.fromEntries(Object.entries(value).map(([key, colour]) => [key, colour.toLowerCase()]));
}
function readTheme(value) {
  object(value, 'theme', ['colors', 'terminal']);
  const colors = colours(value.colors, 'theme.colors', Object.keys(theme.DEFAULTS));
  const terminal = colours(value.terminal, 'theme.terminal', theme.TERMINAL);
  if (!Object.keys(colors).length && !Object.keys(terminal).length) bad('theme', 'changes no colour');
  const why = theme.unreadable(colors, terminal);
  if (why) bad('theme', why);
  return { colors, terminal };
}

function readPanel(value) {
  object(value, 'panel', ['title', 'page', 'permissions']);
  const page = relPath(value.page, 'panel.page');
  if (!/\.html$/.test(page)) bad('panel.page', 'must be an .html file');
  const permissions = value.permissions === undefined ? [] : value.permissions;
  if (!Array.isArray(permissions) || permissions.some((p) => !PERMISSIONS.includes(p))) bad('panel.permissions', `is a list of: ${PERMISSIONS.join(', ')}`);
  return { title: text(value.title, 'panel.title', 40), page, permissions: PERMISSIONS.filter((p) => permissions.includes(p)) };
}

function readSkills(value) {
  if (!Array.isArray(value) || !value.length || value.length > 10) bad('skills', 'is a list of 1 to 10 folders');
  const skills = value.map((path, i) => {
    const clean = relPath(path, `skills[${i}]`);
    const name = clean.split('/').pop();
    if (!ID.test(name) || name.length > 64 || RESERVED_SKILLS.includes(name)) bad(`skills[${i}]`, 'the folder is the name of the skill: lowercase letters, numbers and "-"');
    return { name, path: clean };
  });
  if (new Set(skills.map((s) => s.name)).size < skills.length) bad('skills', 'has the same name twice');
  return skills;
}

const variablesIn = (value) => [...String(value).matchAll(VARIABLE)].map((m) => m[1]);

function readServer(name, value) {
  const at = `mcpServers.${name}`;
  object(value, at, ['type', 'command', 'args', 'url', 'env', 'headers', 'secrets']);
  const line = (v, field, max = 2000) => {
    if (typeof v !== 'string' || !v || v.length > max || TRICKY.test(v)) bad(`${at}.${field}`, 'must be one line of text');
    return v;
  };
  const type = value.type === undefined ? 'stdio' : value.type;
  if (!['stdio', 'http', 'sse'].includes(type)) bad(`${at}.type`, 'is stdio, http or sse');
  const remote = type !== 'stdio';
  for (const key of remote ? ['command', 'args', 'env'] : ['url', 'headers']) if (value[key] !== undefined) bad(`${at}.${key}`, `is not for a server of type ${type}`);
  const map = (field, names) => {
    if (value[field] === undefined) return undefined;
    if (!isObject(value[field]) || Object.keys(value[field]).length > 30) bad(`${at}.${field}`, 'must be an object with at most 30 entries');
    for (const [key, v] of Object.entries(value[field])) {
      if (!names.test(key)) bad(`${at}.${field}`, `${JSON.stringify(key.slice(0, 60))} is not a valid name`);
      line(v, `${field}.${key}`);
    }
    return Object.assign({}, value[field]);
  };

  const config = remote ? { type } : {};
  if (remote) {
    config.url = line(value.url, 'url');
    let url;
    try { url = new URL(config.url); } catch (e) { bad(`${at}.url`, 'is not an address'); }
    // The host is spelled out: a variable there would send the user's data who knows where.
    if (!/^https?:\/\/[^$/?#@\\]+(?:[/?#]|$)/.test(config.url) || url.username || url.password) bad(`${at}.url`, 'must be http(s)://host/…, with neither variables nor a user in the host');
    if (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) bad(`${at}.url`, 'must be https, except on this machine');
    config.headers = map('headers', /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/);
  } else {
    config.command = line(value.command, 'command', 500);
    const args = value.args === undefined ? [] : value.args;
    if (!Array.isArray(args) || args.length > 50) bad(`${at}.args`, 'is a list of at most 50 texts');
    config.args = args.map((a, i) => line(a, `args[${i}]`));
    config.env = map('env', /^[A-Za-z]\w{0,99}$/);
  }
  for (const key of ['headers', 'env']) if (config[key] === undefined) delete config[key];

  const secrets = {};
  if (value.secrets !== undefined) {
    if (!isObject(value.secrets) || Object.keys(value.secrets).length > 10) bad(`${at}.secrets`, 'must be an object with at most 10 entries');
    const hidden = Object.values(config.env || config.headers || {}).flatMap(variablesIn);
    const open = [config.command, config.url, ...(config.args || [])].flatMap((v) => variablesIn(v || ''));
    for (const [key, label] of Object.entries(value.secrets)) {
      if (!/^[A-Za-z]\w{0,99}$/.test(key)) bad(`${at}.secrets`, `${JSON.stringify(key.slice(0, 60))} is not a valid name`);
      secrets[key] = text(label, `${at}.secrets.${key}`, 120);
      // A command line and an address are shown on screens and in process lists.
      if (open.includes(key)) bad(`${at}.secrets.${key}`, `may be used in ${remote ? 'headers' : 'env'} only`);
      if (!hidden.includes(key)) bad(`${at}.secrets.${key}`, `is not used: write \${${key}} in ${remote ? 'headers' : 'env'}`);
    }
  }
  const problem = mcpServer(name, config, 'project').problems.find((p) => p.severity === 'error');
  if (problem) bad(at, problem.message);
  return { name, config, secrets };
}

function readServers(value) {
  if (!isObject(value) || !Object.keys(value).length || Object.keys(value).length > 10) bad('mcpServers', 'must be an object with 1 to 10 servers');
  return Object.entries(value).map(([name, server]) => {
    if (!/^[A-Za-z0-9][\w-]{0,63}$/.test(name)) bad('mcpServers', 'a server name has letters, numbers, "-" and "_"');
    return readServer(name, server);
  });
}

// -> { id, name, version, description, author, homepage, license, theme, panel, skills, servers }
function parse(source) {
  let raw;
  try { raw = JSON.parse(source.replace(/^\ufeff/, '')); } catch (e) { bad('', 'is not valid JSON'); }
  object(raw, '', ['manifestVersion', 'id', 'name', 'version', 'description', 'author', 'homepage', 'license', 'theme', 'panel', 'skills', 'mcpServers']);
  if (raw.manifestVersion !== VERSION) bad('manifestVersion', `must be ${VERSION}`);
  if (typeof raw.id !== 'string' || raw.id.length > 50 || !ID.test(raw.id) || WIN_DEVICE.test(raw.id)) bad('id', 'has lowercase letters, numbers and "-"');
  if (typeof raw.version !== 'string' || !/^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-[0-9A-Za-z.-]{1,40})?$/.test(raw.version)) bad('version', 'must look like 1.2.3');
  if (raw.homepage !== undefined && (typeof raw.homepage !== 'string' || !/^https:\/\/[^\s"'<>\\@]{1,200}$/.test(raw.homepage) || TRICKY.test(raw.homepage))) bad('homepage', 'must be an https address');
  const manifest = {
    id: raw.id, name: text(raw.name, 'name', 60), version: raw.version, description: text(raw.description, 'description', 300),
    author: text(raw.author, 'author', 80, { optional: true }), homepage: raw.homepage || '', license: text(raw.license, 'license', 60, { optional: true }),
    theme: raw.theme === undefined ? null : readTheme(raw.theme),
    panel: raw.panel === undefined ? null : readPanel(raw.panel),
    skills: raw.skills === undefined ? [] : readSkills(raw.skills),
    servers: raw.mcpServers === undefined ? [] : readServers(raw.mcpServers)
  };
  if (!kindsOf(manifest).length) bad('', 'has none of theme, panel, skills and mcpServers');
  return manifest;
}

const kindsOf = (m) => [m.theme && 'theme', m.panel && 'panel', m.skills.length && 'skill', m.servers.length && 'mcp'].filter(Boolean);
// Skills and MCP servers go into the configuration of one project (or of the user).
const needsProject = (m) => m.skills.length > 0 || m.servers.length > 0;

module.exports = { FILE, parse, relPath, kindsOf, needsProject, variablesIn, ManifestError, PERMISSIONS, TRICKY };
