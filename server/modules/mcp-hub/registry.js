'use strict';
// The MCP servers the hub knows: what the Owner may write down, and what is shown of it. The
// values of `env` and `headers` are secrets: they are kept in the state file and never sent back.
const P = require('path');

const ID = /^[a-z][a-z0-9-]{0,23}$/;
const NAME = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/, HEADER = /^[A-Za-z0-9-]{1,100}$/;
const CHANGES = ['ask', 'allow', 'never'];
const MAX = 40;
// What a tool is called for the agent: some CLIs take 64 characters with a prefix of their own.
const TOOL = /^[A-Za-z0-9_-]{1,64}$/;
const plain = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v, max) => typeof v === 'string' && v.length <= max && !v.includes('\0');

function createRegistry({ store, refuse, projectExists }) {
  const all = () => store.get('servers') || [];
  const find = (id) => all().find((s) => s.id === id) || null;
  const bad = (code, message, params) => refuse(400, `mcpHub.${code}`, message, params);

  // null keeps the value that is stored: the interface never had it.
  function secrets(value, old, pattern, what) {
    if (value === undefined) return old || {};
    if (!plain(value) || Object.keys(value).length > 50) throw bad('values', `${what} must be an object of texts`, { what });
    const next = {};
    for (const [k, v] of Object.entries(value)) {
      if (!pattern.test(k) || /^GHOSTDEV_/i.test(k)) throw bad('valueName', `${what}: "${String(k).slice(0, 60)}" cannot be used as a name`, { name: String(k).slice(0, 60) });
      if (v === null && old && Object.prototype.hasOwnProperty.call(old, k)) next[k] = old[k];
      else if (text(v, 8192) && !/[\r\n]/.test(v)) next[k] = v;
      else throw bad('value', `${what}: the value of ${k} is missing or not a text of one line`, { name: k });
    }
    return next;
  }

  function save(body) {
    const id = String(body.id || '');
    if (!ID.test(id)) throw bad('id', 'the name takes a-z, 0-9 and "-", starts with a letter and has at most 24 characters');
    const old = find(id);
    if (body.isNew === true && old) throw refuse(409, 'mcpHub.exists', 'there is an MCP server with that name', { id });
    if (!old && all().length >= MAX) throw bad('tooMany', `at most ${MAX} MCP servers`, { max: MAX });
    const next = { id, enabled: body.enabled === undefined ? (old ? old.enabled : true) : body.enabled === true };
    const url = body.url === undefined && body.command === undefined ? old && old.url : body.url;
    if (url) {
      let u = null;
      try { u = new URL(url); } catch (e) { /* refused below */ }
      const local = u && /^(localhost|127(\.\d+){3}|\[::1\]|10(\.\d+){3}|192\.168(\.\d+){2}|172\.(1[6-9]|2\d|3[01])(\.\d+){2})$/.test(u.hostname);
      if (!u || u.username || u.password || !(u.protocol === 'https:' || (u.protocol === 'http:' && local))) throw bad('url', 'the address must be https, or http in your own network, without a password in it');
      next.url = u.href;
      // Another address never gets the keys of the last one.
      next.headers = secrets(body.headers, old && old.url === next.url ? old.headers : null, HEADER, 'headers');
    } else {
      const command = body.command === undefined ? old && old.command : body.command;
      if (!text(command, 1024) || !command.trim() || !(P.isAbsolute(command) || /^[A-Za-z0-9][\w.+-]*$/.test(command))) throw bad('command', 'the command is the name of a program or its absolute path; its arguments go apart');
      const args = body.args === undefined ? (old && old.args) || [] : body.args;
      if (!Array.isArray(args) || args.length > 64 || !args.every((a) => text(a, 4096))) throw bad('args', 'the arguments must be a list of texts');
      Object.assign(next, { command, args, env: secrets(body.env, old && old.command === command ? old.env : null, NAME, 'env') });
    }
    next.changes = body.changes === undefined ? (old ? old.changes : 'ask') : body.changes;
    if (!CHANGES.includes(next.changes)) throw bad('changes', 'changes must be ask, allow or never');
    // Nobody's until it says whose.
    const projects = body.projects === undefined ? (old ? old.projects : []) : body.projects;
    if (projects !== 'all' && !(Array.isArray(projects) && projects.length <= 500 && projects.every((p) => typeof p === 'string'))) throw bad('projects', 'projects must be "all" or a list');
    next.projects = projects === 'all' ? 'all' : [...new Set(projects)].filter(projectExists);
    store.set('servers', [...all().filter((s) => s.id !== id), next].sort((a, b) => a.id.localeCompare(b.id)));
    return next;
  }

  return {
    all, find, save,
    remove(id) { if (!find(id)) throw refuse(404, 'mcpHub.notFound', 'no such MCP server'); store.set('servers', all().filter((s) => s.id !== id)); },
    forget(project) { store.set('servers', all().map((s) => (s.projects === 'all' ? s : Object.assign({}, s, { projects: s.projects.filter((p) => p !== project) })))); },
    view: (s) => ({ id: s.id, enabled: s.enabled, command: s.command || null, args: s.args || [], url: s.url || null, env: Object.keys(s.env || {}), headers: Object.keys(s.headers || {}), changes: s.changes, projects: s.projects }),
    // The servers a workspace may use.
    open: (project) => all().filter((s) => s.enabled && (s.projects === 'all' || (!!project && s.projects.includes(project))))
  };
}

// A tool as the hub keeps it. A server says itself whether a tool only reads; one that says
// nothing is taken to change things.
//
// _meta["ghostdev/approval"] = { preview: {…}, approved: {…} }: the tool can say what it would do.
// Called with `preview` it changes nothing and its answer is shown to the user; `approved` goes
// with the call once they said yes. Both are the hub's to fill in, so agents never see them.
function toolOf(tool) {
  if (!plain(tool) || typeof tool.name !== 'string' || !tool.name || tool.name.length > 200) return null;
  const schema = plain(tool.inputSchema) ? structuredClone(tool.inputSchema) : { type: 'object', properties: {} };
  const meta = plain(tool._meta) && plain(tool._meta['ghostdev/approval']) ? tool._meta['ghostdev/approval'] : null;
  const approval = meta && plain(meta.preview) && plain(meta.approved) ? { preview: meta.preview, approved: meta.approved } : null;
  const reads = !!tool.annotations && tool.annotations.readOnlyHint === true;
  if (approval && plain(schema.properties)) {
    for (const key of [...Object.keys(approval.preview), ...Object.keys(approval.approved)]) delete schema.properties[key];
    if (Array.isArray(schema.required)) schema.required = schema.required.filter((k) => schema.properties[k]);
  }
  return { name: tool.name, description: String(tool.description || '').slice(0, 4000), schema, reads, approval: reads ? null : approval };
}

// { exposed name: { server, tool } } of these servers; a name no CLI takes is left out.
function exposed(servers, toolsOf) {
  const out = new Map();
  for (const server of servers) {
    for (const tool of toolsOf(server.id)) {
      if (!tool.reads && server.changes === 'never') continue;
      const name = `${server.id}__${tool.name.replace(/[^A-Za-z0-9_-]/g, '_')}`;
      if (TOOL.test(name) && !out.has(name)) out.set(name, { server, tool });
    }
  }
  return out;
}

module.exports = { createRegistry, toolOf, exposed };
