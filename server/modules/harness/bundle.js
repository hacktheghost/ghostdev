'use strict';
/*
 * Skills and MCP servers that come and go as one: what a plugin (modules/plugins.js) puts into
 * a project or into the user's configuration. The rules are those of the harness routes: who
 * may write, which paths, the trash, the audit list. On top of them, nothing that was there
 * before is ever replaced: only what an earlier call answered, and only while it is unchanged.
 */
const P = require('path');
const crypto = require('crypto');
const files = require('./files');
const secrets = require('./secrets');
const settings = require('./settings');
const trash = require('./trash');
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
  const root = (scope) => (scope === 'user' ? '~/.claude' : '.claude');
  const skillFile = (scope, name, path = 'SKILL.md') => target(`${root(scope)}/skills/${name}/${path}`);
  const taken = (path) => fail(409, `${path} is there already, or was changed: move or delete it first`, { code: 'harness.exists', params: { path } });

  // Whether every file the plugin put there is still as it was. false when one is not, null
  // when the whole skill is gone.
  async function untouched(ctx, scope, skill) {
    const at = await files.entryOf(ctx, skillFile(scope, skill.name), P.posix.dirname(skillFile(scope, skill.name).rest));
    if (at.external) return false;
    if (!await lstatOrNull(at.real)) return null;
    for (const [path, hash] of Object.entries(skill.files)) {
      const now = await files.read(ctx, skillFile(scope, skill.name, path)).catch(() => null);
      if (!now || files.hashOf(now.bytes) !== hash) return false;
    }
    return true;
  }

  /**
   * apply(req, { project, scope }, { remove, add }) -> { skills, servers, kept }.
   * add: { skills: [{ name, files: { path: Buffer } }], servers: [{ name, config, secrets }] }.
   * remove: what an earlier call answered in `skills` and `servers`. What was changed since
   * then stays where it is and is listed in `kept`; removed skills go to the trash.
   * All or nothing: when something cannot be written, what was done is undone.
   */
  async function apply(req, { project, scope = 'project' }, { remove = {}, add = {} }) {
    person(req);
    const ctx = await context(project);
    const oldSkills = remove.skills || [], oldServers = remove.servers || [];
    const newSkills = add.skills || [], newServers = add.servers || [];
    return serialize(async () => {
      const kept = [];
      // ---- look at everything first
      const discard = [];
      for (const skill of oldSkills) {
        mayWrite(ctx, skillFile(scope, skill.name), scope);
        const state = await untouched(ctx, scope, skill);
        if (state === true) discard.push(skill.name);
        else if (state === false) kept.push(skillFile(scope, skill.name).path);
      }
      for (const skill of newSkills) {
        const info = skillFile(scope, skill.name);
        mayWrite(ctx, info, scope);
        for (const path of Object.keys(skill.files)) skillFile(scope, skill.name, path);
        const at = await files.entryOf(ctx, info, P.posix.dirname(info.rest));
        if (at.external) throw files.outside(ctx);
        if (!discard.includes(skill.name) && await lstatOrNull(at.real)) throw taken(P.posix.dirname(info.path));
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

      // ---- then do it
      const undo = [];
      const skills = [];
      try {
        for (const name of discard) {
          const info = skillFile(scope, name);
          const meta = await trash.discard(ctx, info);
          undo.push(() => trash.restore(ctx, meta.id));
          record(req, ctx, 'delete', info, { trash: meta.id });
        }
        for (const skill of newSkills) {
          const info = skillFile(scope, skill.name), hashes = {};
          undo.push(() => trash.discard(ctx, info).catch((e) => { if (e.status !== 404) throw e; }));
          for (const [path, bytes] of Object.entries(skill.files)) {
            const script = bytes.length > 1 && bytes[0] === 0x23 && bytes[1] === 0x21; // "#!"
            hashes[path] = (await files.write(ctx, skillFile(scope, skill.name, path), bytes, script ? 0o755 : 0o644)).hash;
          }
          record(req, ctx, 'create', info);
          skills.push({ name: skill.name, files: hashes });
        }
        if (mcp && mcp.text !== mcp.before) {
          await write(ctx, mcp.info, mcp.text);
          record(req, ctx, mcp.had ? 'patch' : 'create', mcp.info, { ops: mcp.ops.map((op) => op.op) });
        }
      } catch (e) {
        for (const back of undo.reverse()) await back().catch((err) => console.error(`[harness] could not undo: ${err.message}`));
        throw e;
      }
      return { skills, servers: newServers.map((s) => ({ name: s.name, print: printOf(s.config), config: s.config })), kept };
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
