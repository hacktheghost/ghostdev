'use strict';
/*
 * Skills and MCP servers that come and go as one, for Claude Code and the other agents of
 * mcp-agents.js: what a plugin (modules/plugins.js) puts into a project or into the user's configuration. The rules are those of the harness routes: who
 * may write, which paths, the trash, the audit list. On top of them, nothing that was there
 * before is ever replaced: only what an earlier call answered, and only while it is unchanged.
 */
const fsp = require('fs').promises;
const P = require('path');
const crypto = require('crypto');
const files = require('./files');
const secrets = require('./secrets');
const settings = require('./settings');
const trash = require('./trash');
const others = require('./mcp-agents');
const { lstatOrNull } = require('../../lib/paths');

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const FIELDS = ['type', 'command', 'args', 'url', 'env', 'headers'];

// What a server runs or talks to. Its env and headers are left out: they hold what the user typed.
const printOf = (server) => crypto.createHash('sha256')
  .update(JSON.stringify([server.type || 'stdio', server.command || '', server.args || [], server.url || ''])).digest('hex').slice(0, 32);

// The values to write for `server`. A secret typed now goes in place of its ${NAME}; one typed
// before stays, as long as the server still runs the same thing and uses it in the same place:
// an update must not carry a token to another address.
function configOf(server, before, removed) {
  const same = before && removed && removed.config && printOf(before) === printOf(server.config) && printOf(removed.config) === printOf(server.config);
  const config = Object.assign({}, server.config);
  for (const map of ['env', 'headers']) {
    if (!config[map]) continue;
    config[map] = Object.fromEntries(Object.entries(config[map]).map(([key, template]) => {
      const typed = template.replace(/\$\{(\w+)\}/g, (all, name) => (server.secrets && has(server.secrets, name) ? server.secrets[name] : all));
      const old = removed && removed.config && removed.config[map] ? removed.config[map][key] : undefined;
      const stored = same && isObject(before[map]) ? before[map][key] : undefined;
      const keep = typed === template && old === template && typeof stored === 'string' && stored !== template;
      return [key, keep ? { set: true } : typed];
    }));
  }
  return config;
}

function createBundles({ context, target, person, mayWrite, serialize, current, write, record, fail }) {
  // root: the folder of project skills of an agent (mcp-agents.js).
  const skillFile = (scope, name, path = 'SKILL.md', root = '.claude/skills') => target(`${scope === 'user' ? '~/' : ''}${root}/${name}/${path}`);
  const taken = (path) => fail(409, `${path} is there already, or was changed: move or delete it first`, { code: 'harness.exists', params: { path } });

  // Whether every file the plugin put there is still as it was. false when one is not, null
  // when the whole skill is gone.
  async function untouched(ctx, scope, skill) {
    const main = skillFile(scope, skill.name, undefined, skill.root);
    const at = await files.entryOf(ctx, main, P.posix.dirname(main.rest));
    if (at.external) return false;
    if (!await lstatOrNull(at.real)) return null;
    for (const [path, hash] of Object.entries(skill.files)) {
      const now = await files.read(ctx, skillFile(scope, skill.name, path, skill.root)).catch(() => null);
      if (!now || files.hashOf(now.bytes) !== hash) return false;
    }
    return true;
  }

  async function putBack(ctx, { info, before, had }) {
    if (had) { await files.write(ctx, info, before); return; }
    const at = await files.resolve(ctx, info);
    if (!at.external) await fsp.rm(at.real, { force: true });
  }

  // The change to the file of an agent other than Claude Code, by the rules .mcp.json has: what
  // is there under the same name stops it, what was changed since stays and is told in `kept`.
  async function planFor(ctx, agent, olds, news, kept) {
    const info = { path: agent.file, rest: agent.file, scope: 'project', kind: 'agent-mcp', up: 0 };
    const format = others.formatOf(agent);
    const now = await current(ctx, info);
    const before = now ? now.text : format.empty;
    const unreadable = (e) => fail(409, `${agent.file} cannot be changed: ${e.message}`, { code: 'harness.agentFile', params: { path: agent.file } });
    let there;
    try { there = format.read(before.trim() ? before : format.empty); } catch (e) { throw unreadable(e); }
    const out = [];
    for (const old of olds) {
      if (!there.has(old.name)) continue;
      const entry = there.get(old.name);
      if (entry && others.printOf(entry) === old.print) out.push(old.name);
      else kept.push(`${agent.file}: ${old.name}`);
    }
    for (const { name } of news) if (there.has(name) && !out.includes(name)) throw taken(`${agent.file}: ${name}`);
    const ops = [], servers = [];
    let text = before.trim() ? before : format.empty;
    try {
      for (const name of out) if (!news.some((s) => s.name === name)) { text = format.drop(text, name); ops.push({ op: 'mcp.remove' }); }
      for (const server of news) {
        const entry = others.entryFor(agent, server, { now: out.includes(server.name) ? there.get(server.name) : null, was: olds.find((s) => s.name === server.name) });
        text = format.put(text, server.name, entry);
        ops.push({ op: 'mcp.set' });
        servers.push({ name: server.name, agent: agent.id, print: others.printOf(entry), config: server.config });
      }
      format.read(text);
    } catch (e) {
      if (e.unfit) throw fail(409, e.message, { code: e.code, params: e.params });
      throw unreadable(e);
    }
    return { info, before, had: !!now, text: ops.length ? text : before, ops, servers };
  }

  /**
   * apply(req, { project, scope }, { remove, add }) -> { skills, servers, kept }.
   * add: { agents: [id], skills: [{ name, files: { path: Buffer } }], servers: [{ name, config,
   * secrets }] }: each skill and server for each of the agents, Claude Code when none is named.
   * remove: what an earlier call answered in `skills` and `servers`. What was changed since
   * then stays where it is and is listed in `kept`; removed skills go to the trash.
   * All or nothing: when something cannot be written, what was done is undone.
   */
  async function apply(req, { project, scope = 'project' }, { remove = {}, add = {} }) {
    person(req);
    const ctx = await context(project);
    const oldSkills = remove.skills || [];
    const agents = (add.agents || ['claude']).map((id) => others.agentOf(id));
    if (agents.includes(null) || (scope === 'user' && agents.some((a) => a.id !== 'claude'))) throw fail(400, 'no such agent, or not in your own configuration', { code: 'harness.agent-unknown' });
    // Several agents read the same folder.
    const roots = [...new Set(agents.map((a) => a.skills).filter(Boolean))];
    const newSkills = roots.flatMap((root) => (add.skills || []).map((skill) => Object.assign({ root }, skill)));
    const newServers = agents.some((a) => a.id === 'claude') ? add.servers || [] : [];
    const mine = (id) => (remove.servers || []).filter((s) => (s.agent || 'claude') === id);
    return serialize(async () => {
      const kept = [], oldServers = mine('claude');
      const same = (a, b) => a.name === b.name && (a.root || '.claude/skills') === (b.root || '.claude/skills');
      // ---- look at everything first
      const discard = [];
      for (const skill of oldSkills) {
        const info = skillFile(scope, skill.name, undefined, skill.root);
        mayWrite(ctx, info, scope);
        const state = await untouched(ctx, scope, skill);
        if (state === true) discard.push(skill);
        else if (state === false) kept.push(info.path);
      }
      for (const skill of newSkills) {
        const info = skillFile(scope, skill.name, undefined, skill.root);
        mayWrite(ctx, info, scope);
        for (const path of Object.keys(skill.files)) skillFile(scope, skill.name, path, skill.root);
        const at = await files.entryOf(ctx, info, P.posix.dirname(info.rest));
        if (at.external) throw files.outside(ctx);
        if (!discard.some((old) => same(old, skill)) && await lstatOrNull(at.real)) throw taken(P.posix.dirname(info.path));
      }
      let mcp = null;
      if (oldServers.length || newServers.length) {
        const info = target('.mcp.json');
        mayWrite(ctx, info, scope);
        const now = await current(ctx, info);
        const before = now ? now.text : '{}\n';
        let all = {};
        try { all = JSON.parse(before.replace(/^\ufeff/, '')).mcpServers; } catch (e) { /* patch() says so, if there is anything to do */ }
        if (!isObject(all)) all = {};
        const ops = [], out = [];
        for (const server of oldServers) {
          if (!has(all, server.name)) continue;
          if (isObject(all[server.name]) && printOf(all[server.name]) === server.print) out.push(server.name);
          else kept.push(`.mcp.json: ${server.name}`);
        }
        for (const server of newServers) if (has(all, server.name) && !out.includes(server.name)) throw taken(`.mcp.json: ${server.name}`);
        for (const name of out) if (!newServers.some((s) => s.name === name)) ops.push({ op: 'mcp.remove', name });
        for (const server of newServers) {
          const had = out.includes(server.name) ? all[server.name] : null;
          const config = configOf(server, had, oldServers.find((s) => s.name === server.name));
          if (had) for (const key of FIELDS) if (has(had, key) && !has(config, key)) config[key] = null;
          ops.push({ op: 'mcp.set', name: server.name, server: config });
        }
        // No placeholder means anything here: one in a plugin is refused.
        if (ops.length) mcp = { info, before, had: !!now, ops, text: settings.patch(before, ops, { kind: 'mcp', vault: secrets.createVault(), fail }) };
      }

      const rest = [];
      for (const agent of others.AGENTS) {
        const adds = agent.id !== 'claude' && agents.includes(agent) ? add.servers || [] : [];
        if (agent.id !== 'claude' && (adds.length || mine(agent.id).length)) rest.push(await planFor(ctx, agent, mine(agent.id), adds, kept));
      }

      // ---- then do it
      const undo = [];
      const skills = [];
      try {
        for (const skill of discard) {
          const info = skillFile(scope, skill.name, undefined, skill.root);
          const meta = await trash.discard(ctx, info);
          undo.push(() => trash.restore(ctx, meta.id));
          record(req, ctx, 'delete', info, { trash: meta.id });
        }
        for (const skill of newSkills) {
          const info = skillFile(scope, skill.name, undefined, skill.root), hashes = {};
          undo.push(() => trash.discard(ctx, info).catch((e) => { if (e.status !== 404) throw e; }));
          for (const [path, bytes] of Object.entries(skill.files)) {
            const script = bytes.length > 1 && bytes[0] === 0x23 && bytes[1] === 0x21; // "#!"
            hashes[path] = (await files.write(ctx, skillFile(scope, skill.name, path, skill.root), bytes, script ? 0o755 : 0o644)).hash;
          }
          record(req, ctx, 'create', info);
          skills.push(Object.assign({ name: skill.name, files: hashes }, skill.root === '.claude/skills' ? {} : { root: skill.root }));
        }
        for (const change of [mcp, ...rest]) {
          if (!change || change.text === change.before) continue;
          undo.push(() => putBack(ctx, change));
          await write(ctx, change.info, change.text);
          record(req, ctx, change.had ? 'patch' : 'create', change.info, { ops: change.ops.map((op) => op.op) });
        }
      } catch (e) {
        for (const back of undo.reverse()) await back().catch((err) => console.error(`[harness] could not undo: ${err.message}`));
        throw e;
      }
      return { skills, servers: [...newServers.map((s) => ({ name: s.name, print: printOf(s.config), config: s.config })), ...rest.flatMap((r) => r.servers)], kept };
    });
  }

  // What the user may choose from: { id, name, root, writable, user: { available, writable } }.
  async function place(projectId) {
    const ctx = await context(projectId);
    return { id: ctx.project.id, name: ctx.project.name, writable: ctx.writable, userWritable: ctx.userWrite };
  }

  return { apply, place };
}

module.exports = { createBundles, printOf, configOf };
