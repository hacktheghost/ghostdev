'use strict';
/*
 * Where each agent CLI reads the MCP servers and skills of a project, and how an MCP server is
 * written there. A server comes as plugins and .mcp.json have it: { type, command, args, env,
 * url, headers }, with ${NAME} for a variable of the agent's environment. A CLI that cannot take
 * one as it is gets nothing: Unfit says why. Only formats their vendors document are here
 * (sources, read on 2026-12-30, in docs/plugins.md). Not here: opencode, whose versions 1 and 2
 * want different shapes in the same file.
 */
const crypto = require('crypto');
const json = require('./json');
const toml = require('./toml');

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const has = (object, name) => Object.prototype.hasOwnProperty.call(object, name);

class Unfit extends Error {
  constructor(code, message, params) {
    super(message);
    Object.assign(this, { unfit: true, code, params });
  }
}

// "Bearer ${TOKEN}" -> ['Bearer ', { name, fallback, source }]; `typed` values are text already.
function partsOf(template, typed = {}) {
  const parts = [];
  const add = (text) => { if (typeof parts[parts.length - 1] === 'string') parts.push(parts.pop() + text); else if (text) parts.push(text); };
  let at = 0;
  for (const m of template.matchAll(/\$\{([A-Za-z_]\w*)(?::-([^}]*))?\}/g)) {
    add(template.slice(at, m.index));
    if (has(typed, m[1])) add(typed[m[1]]);
    else parts.push({ name: m[1], fallback: m[2], source: m[0] });
    at = m.index + m[0].length;
  }
  add(template.slice(at));
  return parts;
}
const named = (parts) => parts.filter((p) => typeof p === 'object');

// A writer of values for a CLI. variables: which of its places read ${NAME}; fallbacks: also
// ${NAME:-text}; reads: what in plain text it would take for something else.
function writer(agent, server, { variables = [], fallbacks = false, reads = null }) {
  return (parts, place) => {
    const wrong = named(parts).filter((v) => !variables.includes(place) || (v.fallback !== undefined && !fallbacks)).map((v) => v.name);
    if (wrong.length) throw new Unfit('harness.agentVariable', `${agent.name} does not read ${wrong.join(', ')} from its environment there`, { agent: agent.name, server, names: wrong.join(', ') });
    if (reads && parts.some((p) => typeof p === 'string' && reads.test(p))) throw new Unfit('harness.agentText', `${agent.name} would read a value of "${server}" as something else than text`, { agent: agent.name, server });
    return parts.map((p) => (typeof p === 'string' ? p : p.source)).join('');
  };
}
const map = (entries, write, place) => Object.fromEntries(Object.entries(entries).map(([k, parts]) => [k, write(parts, place)]));
const noSse = (agent, server) => new Unfit('harness.agentSse', `${agent.name} does not connect to servers of type sse`, { agent: agent.name, server });

// The usual shape, { command, args, env } or an address under the name each CLI has for it.
function common({ address = { http: 'url' }, ...rules }) {
  return (agent, name, server) => {
    const write = writer(agent, name, rules);
    if (server.command) {
      return Object.assign({ command: write(server.command, 'command'), args: server.args.map((a) => write(a, 'args')) }, Object.keys(server.env).length ? { env: map(server.env, write, 'env') } : {});
    }
    if (!address[server.type]) throw noSse(agent, name);
    return Object.assign({ [address[server.type]]: write(server.url, 'url') }, Object.keys(server.headers).length ? { headers: map(server.headers, write, 'headers') } : {});
  };
}

// Codex has no variables in values: it takes names of them, each in a field of its own.
function codex(agent, name, server) {
  const write = writer(agent, name, {});
  const only = (parts) => (parts.length === 1 && typeof parts[0] === 'object' && parts[0].fallback === undefined ? parts[0].name : null);
  const out = {}, fixed = {}, passed = [], fromEnv = {};
  if (server.command) {
    out.command = write(server.command, 'command');
    out.args = server.args.map((a) => write(a, 'args'));
    for (const [key, parts] of Object.entries(server.env)) if (only(parts) === key) passed.push(key); else fixed[key] = write(parts, 'env');
    if (Object.keys(fixed).length) out.env = fixed;
    if (passed.length) out.env_vars = passed;
    return out;
  }
  if (server.type !== 'http') throw noSse(agent, name);
  out.url = write(server.url, 'url');
  for (const [key, parts] of Object.entries(server.headers)) {
    if (only(parts)) fromEnv[key] = only(parts);
    else if (key.toLowerCase() === 'authorization' && parts[0] === 'Bearer ' && only(parts.slice(1))) out.bearer_token_env_var = parts[1].name;
    else fixed[key] = write(parts, 'headers');
  }
  if (Object.keys(fixed).length) out.http_headers = fixed;
  if (Object.keys(fromEnv).length) out.env_http_headers = fromEnv;
  return out;
}

const EVERYWHERE = ['command', 'args', 'env', 'url', 'headers'];
// file: in the project's folder. skills: the folder it reads project skills from.
const AGENTS = [
  { id: 'claude', name: 'Claude Code', file: '.mcp.json', format: 'json', skills: '.claude/skills',
    // Written as it comes: its ${NAME} is where the notation is from.
    entry: (agent, name, server) => {
      const out = common({ address: { http: 'url', sse: 'url' }, variables: EVERYWHERE, fallbacks: true })(agent, name, server);
      return server.command ? out : Object.assign({ type: server.type }, out);
    } },
  { id: 'codex', name: 'Codex', file: '.codex/config.toml', format: 'toml', skills: '.agents/skills', entry: codex },
  { id: 'antigravity', name: 'Antigravity CLI', file: '.agents/mcp_config.json', format: 'json', skills: '.agents/skills',
    // Its documentation names no variables: a value has to be typed.
    entry: common({ address: { http: 'serverUrl' } }) },
  { id: 'gemini', name: 'Gemini CLI', file: '.gemini/settings.json', format: 'json', skills: '.agents/skills',
    entry: common({ address: { http: 'httpUrl', sse: 'url' }, variables: EVERYWHERE, fallbacks: true, reads: /\$(?:\w|\{)|%\w+%/ }) },
  { id: 'qwen', name: 'Qwen Code', file: '.qwen/settings.json', format: 'json', skills: '.agents/skills',
    entry: common({ address: { http: 'httpUrl', sse: 'url' }, variables: EVERYWHERE, reads: /\$(?:\w|\{)/ }) },
  { id: 'pi', name: 'Pi', file: '.pi/mcp.json', format: 'json', skills: '.agents/skills',
    // A value of env or headers that begins with "!" is a command it runs.
    entry: common({ variables: ['env', 'headers'], reads: /^!|\$(?:\w|\{)/ }) },
  { id: 'kiro', name: 'Kiro CLI', file: '.kiro/settings/mcp.json', format: 'json', skills: null,
    entry: common({ variables: ['env', 'headers'], reads: /\$\{/ }) }
];
const agentOf = (id) => AGENTS.find((a) => a.id === (id || 'claude')) || null;

// A server's config with its values taken apart. typed: { NAME: value }.
function take(config, typed) {
  const all = (values = {}) => Object.fromEntries(Object.entries(values).map(([k, v]) => [k, partsOf(v, typed)]));
  // Only env and headers take secrets (plugins/manifest.js).
  return config.command ? { command: partsOf(config.command), args: (config.args || []).map((a) => partsOf(a)), env: all(config.env) }
    : { type: config.type, url: partsOf(config.url), headers: all(config.headers) };
}

// What an entry runs or talks to, without its values: they hold what the user typed.
const VALUES = ['env', 'env_vars', 'headers', 'http_headers', 'env_http_headers', 'bearer_token_env_var'];
const printOf = (entry) => crypto.createHash('sha256').update(JSON.stringify(Object.entries(entry).filter(([k]) => !VALUES.includes(k)).sort(([a], [b]) => (a < b ? -1 : 1)))).digest('hex').slice(0, 32);

const runs = ({ command, args = [], type, url }) => JSON.stringify([command, args, type, url]);
/** Those of the typed `names` that outlive a change of `was` to `config`, for the preview of it. */
function keptNames(was, config, names) {
  if (!was || runs(was) !== runs(config)) return [];
  const place = config.command ? 'env' : 'headers';
  const uses = (c, name) => JSON.stringify(Object.entries(c[place] || {}).filter(([, v]) => named(partsOf(v)).some((p) => p.name === name)).sort());
  return names.filter((name) => uses(config, name) !== '[]' && uses(was, name) === uses(config, name));
}

/**
 * The entry of `server` { name, config, secrets } for `agent`. now: the entry in the file, and
 * was: the { config } it was made from: a value typed then stays, if the server still runs the
 * same thing and uses it in the same place.
 */
function entryFor(agent, server, { now = null, was = null } = {}) {
  const parts = take(server.config, server.secrets || {});
  if (now && was && was.config) {
    const place = server.config.command ? 'env' : 'headers';
    const same = runs(was.config) === runs(server.config);
    const stored = now[place] || (place === 'headers' && now.http_headers) || {};
    for (const [key, template] of Object.entries(server.config[place] || {})) {
      const typed = JSON.stringify(partsOf(template)) !== JSON.stringify(parts[place][key]);
      const old = was.config[place] && was.config[place][key];
      if (same && !typed && old === template && named(parts[place][key]).length && typeof stored[key] === 'string' && stored[key] !== template) parts[place][key] = [stored[key]];
    }
  }
  return agent.entry(agent, server.name, parts);
}

// ---- the files: read(text) -> Map name -> entry (null for one not written here), put, drop.
const FORMATS = {
  json: {
    empty: '{}\n',
    read(text) {
      json.parse(text);
      const value = JSON.parse(text.replace(/^\ufeff/, ''));
      if (!isObject(value) || (value.mcpServers !== undefined && !isObject(value.mcpServers))) throw new Error('mcpServers is not an object');
      return new Map(Object.entries(value.mcpServers || {}).map(([k, v]) => [k, isObject(v) ? v : null]));
    },
    put: (text, name, entry) => json.set(text, ['mcpServers', name], entry),
    drop: (text, name) => json.remove(text, ['mcpServers', name]),
    show: (name, entry) => JSON.stringify({ mcpServers: { [name]: entry } }, null, 2)
  },
  toml: {
    empty: '',
    read: (text) => new Map([...toml.tablesOf(text, ['mcp_servers'])].map(([k, v]) => [k, v.table])),
    put: (text, name, entry) => toml.append(FORMATS.toml.drop(text, name), ['mcp_servers', name], entry),
    drop(text, name) {
      const at = toml.tablesOf(text, ['mcp_servers']).get(name);
      return at ? toml.cut(text, at) : text;
    },
    show: (name, entry) => toml.render(['mcp_servers', name], entry).trimEnd()
  }
};
const formatOf = (agent) => FORMATS[agent.format];

const HIDDEN = '••••••';
/**
 * What enabling would write for `agent`: { writes: [{ path, server, text }], problems: [{ code,
 * params, message }] }. typed: { server: [NAME] }, the secrets that will be typed: shown as dots.
 */
function preview(agent, servers, typed = {}) {
  const writes = [], problems = [];
  for (const server of servers) {
    const secrets = Object.fromEntries((typed[server.name] || []).filter((n) => has(server.secrets, n)).map((n) => [n, HIDDEN]));
    try { writes.push({ path: agent.file, server: server.name, text: formatOf(agent).show(server.name, entryFor(agent, { name: server.name, config: server.config, secrets })) }); } catch (e) {
      if (!e.unfit) throw e;
      problems.push({ code: e.code, params: e.params, message: e.message });
    }
  }
  return { writes, problems };
}

module.exports = { AGENTS, agentOf, entryFor, keptNames, printOf, formatOf, preview, partsOf, Unfit };
