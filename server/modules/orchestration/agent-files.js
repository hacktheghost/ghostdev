'use strict';
// Agent definitions that other tools keep as files (Claude Code's .claude/agents, Codex's
// .codex/agents and the like): found, read as members of a crew, watched for changes, and written
// from a crew. Where each format comes from and what was not confirmed: docs/crews.md.
const fs = require('fs');
const fsp = fs.promises;
const P = require('path');
const crypto = require('crypto');
const frontmatter = require('../harness/frontmatter');
const { parse: parseData, parseToml } = require('./yaml');
const { oneLine, clip, refuser } = require('./common');
const { inside, realpathSoft } = require('../../lib/paths');

const MAX_FILES = 60;
const MAX_BYTES = 256 * 1024;
const MAX_INSTRUCTIONS = 8000;

// `agent`: which of ghostdev's agents runs such a file. `home`: the folder below the home folder.
const FORMATS = [
  { id: 'claude', name: 'Claude Code', project: '.claude/agents', home: '.claude/agents', ext: ['.md'], deep: true, agent: 'claude' },
  { id: 'codex', name: 'Codex', project: '.codex/agents', home: '.codex/agents', ext: ['.toml'], agent: 'codex' },
  { id: 'qwen', name: 'Qwen Code', project: '.qwen/agents', home: '.qwen/agents', ext: ['.md'], agent: 'qwen' },
  { id: 'antigravity', name: 'Antigravity CLI', project: '.agents/agents', home: '.gemini/config/agents', ext: ['.md'], deep: true, agent: 'antigravity' },
  { id: 'gemini', name: 'Gemini CLI', project: '.gemini/agents', home: '.gemini/agents', ext: ['.md'], agent: 'gemini' },
  { id: 'copilot', name: 'GitHub Copilot', project: '.github/agents', home: '.copilot/agents', ext: ['.md'], agent: 'copilot' },
  { id: 'opencode', name: 'opencode', project: '.opencode/agents', home: '.config/opencode/agents', ext: ['.md'], deep: true, agent: 'opencode' },
  { id: 'kiro', name: 'Kiro CLI', project: '.kiro/agents', home: '.kiro/agents', ext: ['.json', '.md'], agent: 'kiro' }
];
const formatOf = (id) => FORMATS.find((f) => f.id === id);

const list = (v) => (Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : []).filter((x) => typeof x === 'string').map((x) => x.trim()).filter(Boolean);
const text = (v) => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const LOOSE = { bypassPermissions: 'yolo', yolo: 'yolo', acceptEdits: 'auto', auto: 'auto', 'auto-edit': 'auto', eager: 'auto' };
const STRICT = ['plan', 'default', 'manual', 'dontAsk', 'bubble'];
const CHANGES = /^(edit|write|multiedit|notebookedit|bash|powershell|shell|execute|write_file|edit_file|edit|replace|run_shell_command|run_command|\*|all)\b/i;
const LEADS = /(^|[^a-z])(lead|leader|manager|coordinator|orchestrator|líder|lider|jefe|coordinador|chef|líder)([^a-z]|$)/i;

// The closest permission mode, to suggest: null when the file does not say.
function permissionOf(mode, tools, denied) {
  if (mode && LOOSE[mode]) return LOOSE[mode];
  if (mode && STRICT.includes(mode)) return 'manual';
  const left = tools && tools.filter((t) => !denied.includes(t));
  if (left) return left.some((t) => CHANGES.test(t)) ? 'auto' : 'manual';
  return null;
}

/** One file as { name, description, instructions, model, permission, tools, readOnly }; throws an Error that says what is wrong. */
function read(format, path, source) {
  const base = P.basename(path).replace(/\.agent\.md$|\.md$|\.toml$|\.json$/i, '');
  let f, body;
  if (/\.toml$/i.test(path)) { f = parseToml(source); body = text(f.developer_instructions); } else if (/\.json$/i.test(path)) {
    f = parseData(source);
    if (!f || typeof f !== 'object' || Array.isArray(f)) throw new Error('it holds no agent');
    body = text(f.prompt);
  } else {
    const doc = frontmatter.parse(source);
    if (!doc.present) throw new Error('it has no frontmatter: it is not an agent definition');
    f = doc.fields;
    body = doc.body.replace(/\r\n?/g, '\n').trim();
    if (!body && !text(f.description)) throw new Error('it has neither a description nor instructions');
  }
  // agents/<name>/agent.md is called as its folder.
  const name = text(f.name) || (base === 'agent' ? P.basename(P.dirname(path)) : base);
  const tools = f.tools === undefined || f.tools === null ? null : list(f.tools);
  const denied = list(f.disallowedTools);
  const model = text(f.model).trim();
  const permission = permissionOf(text(f.permissionMode || f.approvalMode), tools, denied);
  return {
    name: clip(oneLine(name), 40), description: text(f.description).trim(), body, tools, model: !model || model === 'inherit' ? null : model,
    permission, readOnly: !!tools && permission === 'manual' && !tools.some((t) => CHANGES.test(t)), leads: LEADS.test(name.replace(/[-_]/g, ' ')) || /Leads the others\.$/.test(text(f.description).trim())
  };
}

// What a file says, as a member of a crew. `notes` are { code, params } for whoever reads the preview.
function toMember(def, format) {
  const notes = [];
  const purpose = oneLine(def.description);
  // A file ghostdev wrote (exportTo) has it already.
  const told = !purpose || /^Your remit:/.test(def.body) || def.body.includes(purpose);
  const parts = [!told && `Your remit: ${purpose}`, def.body, def.readOnly && 'You only read and report: change no files.',
    def.tools && def.tools.length && !def.readOnly && `This role was written for these tools: ${def.tools.join(', ')}.`].filter(Boolean);
  let instructions = parts.join('\n\n');
  if (Array.from(instructions).length > MAX_INSTRUCTIONS) { instructions = clip(instructions, MAX_INSTRUCTIONS); notes.push({ code: 'cut', params: { max: MAX_INSTRUCTIONS } }); }
  if (def.tools || def.permission) notes.push({ code: 'tools', params: { mode: def.permission || 'manual' } });
  const role = clip((purpose.split(/[.:;](?:\s|$)/)[0] || def.name.replace(/[-_]+/g, ' ')).trim(), 60) || def.name;
  return { member: { name: def.name, role, agent: format.agent, model: def.model, permission: def.permission, instructions, canSpawn: false, lead: false }, leads: def.leads, notes };
}

const hashOf = (source) => crypto.createHash('sha256').update(source.replace(/^\ufeff/, '').replace(/\r\n?/g, '\n')).digest('hex').slice(0, 32);
const slug = (name) => name.normalize('NFKD').replace(/[^\w\s-]/g, '').trim().toLowerCase().replace(/[\s_]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);

function createAgentFiles({ app, roles }) {
  const refuse = refuser(app.HttpError);
  const home = app.cfg.env.HOME || app.cfg.env.USERPROFILE || '';
  const below = (root, dir) => P.join(root, ...dir.split('/'));

  // The folders a request may reach: of the project (and the caller's workspace) and the known
  // ones of the home folder, by their real paths.
  function placesOf(roots) {
    const places = [];
    for (const root of roots.filter(Boolean)) for (const format of FORMATS) places.push({ format, dir: below(root, format.project), scope: 'project', root });
    if (home) for (const format of FORMATS) places.push({ format, dir: below(home, format.home), scope: 'user', root: home });
    return places;
  }

  async function filesIn(dir, format, depth = 0, out = []) {
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch (e) { return out; }
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (out.length >= MAX_FILES) break;
      const path = P.join(dir, e.name);
      if (e.isDirectory() && format.deep && depth < 3 && !e.name.startsWith('.')) await filesIn(path, format, depth + 1, out);
      else if (!e.isDirectory() && format.ext.includes(P.extname(e.name).toLowerCase()) && !/^readme\./i.test(e.name)) out.push(path);
    }
    return out;
  }

  // Read through its real path, which must stay below `roots`: a link does not lead out of them.
  async function load(path, roots) {
    const real = await fsp.realpath(path).catch(() => null);
    if (!real) throw refuse(404, 'import.missing', `there is no ${clip(path, 200)}`, {}, { path: clip(path, 200) });
    if (!roots.some((root) => inside(realpathSoft(root), real))) throw refuse(403, 'import.outside', 'only agent files of the project, of the workspace and of your home folder can be imported', {}, {});
    const st = await fsp.stat(real);
    if (!st.isFile() || st.size > MAX_BYTES) throw refuse(400, 'import.tooLarge', `${P.basename(path)} is not a file of at most ${MAX_BYTES / 1024} KB`, {}, { path: P.basename(path), max: MAX_BYTES / 1024 });
    const bytes = await fsp.readFile(real);
    return bytes[0] === 0xff && bytes[1] === 0xfe ? bytes.subarray(2).toString('utf16le') : bytes.toString('utf8');
  }

  // [{ format, scope, dir, files: [{ path, name, description, problem }] }], the empty ones left out.
  async function sources(roots) {
    const out = [];
    for (const { format, dir, scope, root } of placesOf(roots)) {
      const files = [];
      for (const path of await filesIn(dir, format)) {
        try { const def = read(format, path, await load(path, [root])); files.push({ path, name: def.name, description: clip(oneLine(def.description), 240), problem: null }); }
        catch (e) { files.push({ path, name: P.basename(path), description: '', problem: e.message }); }
      }
      if (files.length) out.push({ format: format.id, name: format.name, scope, dir, files });
    }
    return out;
  }

  const same = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
  // The format of a file: by the folder it is in, else by how it is written.
  function guess(path, places) {
    const place = places.filter((p) => inside(p.dir, path)).sort((a, b) => b.dir.length - a.dir.length)[0];
    if (place) return place.format;
    const parts = P.dirname(path).split(/[\\/]/).slice(-3).join('/');
    return FORMATS.find((f) => parts.includes(f.project)) || formatOf({ '.toml': 'codex', '.json': 'kiro' }[P.extname(path).toLowerCase()] || 'claude');
  }

  // Files and folders -> the paths of the definitions in them. A project folder gives all it has.
  async function expand(paths, roots) {
    const places = placesOf(roots);
    const allowed = [...roots.filter(Boolean), ...places.filter((p) => p.scope === 'user').map((p) => p.dir)];
    const found = [];
    for (const given of paths) {
      const path = P.resolve(given);
      const real = await fsp.realpath(path).catch(() => null);
      if (!real) throw refuse(404, 'import.missing', `there is no ${clip(path, 200)}`, {}, { path: clip(path, 200) });
      if (!allowed.some((dir) => inside(dir, path) || inside(realpathSoft(dir), real))) throw refuse(403, 'import.outside', 'only agent files of the project, of the workspace and of your home folder can be imported', {}, {});
      if (!(await fsp.stat(real)).isDirectory()) { found.push({ path, format: guess(path, places) }); continue; }
      const here = places.filter((p) => same(p.dir, path));
      const inIt = here.length ? here : FORMATS.map((format) => ({ format, dir: below(path, format.project) }));
      let some = [];
      for (const { format, dir } of inIt) some.push(...(await filesIn(dir, format)).map((p) => ({ path: p, format })));
      if (!some.length) some = (await filesIn(path, { ext: ['.md', '.toml', '.json'], deep: false })).map((p) => ({ path: p, format: guess(p, places) }));
      found.push(...some);
    }
    return { allowed, found: found.filter((f, i) => found.findIndex((g) => same(g.path, f.path)) === i) };
  }

  // The agents that can be started here: a member keeps the one of its file when it is among them.
  async function usable() { return (await app.agents.list()).filter((a) => a.available && a.id !== 'shell' && a.promptArg !== 'none').map((a) => a.id); }

  /*
   * The members `paths` describe: { members, source: { files }, skipped: [{ path, why }], notes: [{ member, code, params }], lead }.
   * `lead`: the name of who leads; else whoever is called a lead, else one is added from the
   * catalogue: agent files are written for a main session that coordinates them.
   */
  // A role of the catalogue, when that is what the file describes.
  const roleIn = (about) => { const r = about && roles.all().roles.find((x) => roles.summary(x.id) && oneLine(about).startsWith(oneLine(roles.summary(x.id)))); return r ? r.id : null; };

  async function toCrew(paths, roots, { lead = '', fallback = null } = {}) {
    const { allowed, found } = await expand(paths, roots);
    const agents = await usable();
    const spare = [fallback, 'claude', agents[0]].find((id) => id && agents.includes(id)) || 'claude';
    const members = [], files = [], skipped = [], notes = [];
    let chosen = -1;
    for (const { path, format } of found) {
      let made, source;
      try { source = await load(path, allowed); const def = read(format, path, source); made = toMember(def, format); made.member.role = roleIn(def.description) || made.member.role; } catch (e) {
        if (e instanceof app.HttpError && e.status === 403) throw e;
        skipped.push({ path, why: e.message });
        continue;
      }
      const { member } = made;
      if (members.some((m) => m.name.toLowerCase() === member.name.toLowerCase())) { skipped.push({ path, why: `another one is called "${member.name}"` }); continue; }
      const say = (code, params = {}) => notes.push({ member: member.name, code, params });
      for (const n of made.notes) say(n.code, n.params);
      if (!agents.includes(member.agent)) { say('agent', { from: format.name, to: spare }); Object.assign(member, { agent: spare, model: null }); }
      if (member.model) {
        try { await app.agents.check(member.agent, { prompt: 'x', model: member.model, permission: null }); } catch (e) { say('model', { model: member.model }); member.model = null; }
      }
      if (member.permission) {
        try { await app.agents.check(member.agent, { prompt: 'x', model: null, permission: member.permission }); } catch (e) { member.permission = null; }
      }
      if (chosen < 0 && (lead ? member.name.toLowerCase() === lead.toLowerCase() : made.leads)) chosen = members.length;
      members.push(member);
      files.push({ path, format: format.id, member: member.name, hash: hashOf(source) });
    }
    if (!members.length) {
      throw refuse(400, 'import.nothing', skipped.length ? `nothing could be read: ${skipped.slice(0, 3).map((s) => `${P.basename(s.path)}: ${s.why}`).join('; ')}` : 'no agent definitions there', {}, {});
    }
    if (lead && chosen < 0) throw refuse(400, 'import.noLead', `nobody is called "${clip(lead, 40)}": ${members.map((m) => m.name).join(', ')}`, {}, { name: clip(lead, 40) });
    let added = false;
    if (chosen >= 0) members[chosen].lead = true;
    else {
      const r = roles.get('lead');
      added = true;
      const taken = members.some((m) => m.name.toLowerCase() === 'lead');
      members.unshift({ name: taken ? 'crew lead' : 'lead', role: r ? 'lead' : 'Lead', agent: spare, model: null, permission: null, instructions: r ? r.instructions : 'Split the work, delegate it, review and merge it, and report.', canSpawn: !!(r && r.canSpawn), lead: true });
    }
    return { members, source: { files }, skipped, notes, added };
  }

  // What a crew remembers of the files it came from, from a request: { files: [{ path, member }] }.
  async function link(value, roots, members) {
    if (!value || !Array.isArray(value.files) || !value.files.length) return null;
    const files = [];
    for (const f of value.files.slice(0, MAX_FILES)) {
      const path = String((f && f.path) || ''), member = members.find((m) => m.name === String(f && f.member));
      // One that is gone since does not keep the crew from being made; it is not followed.
      if (!member || !path || !fs.existsSync(path)) continue;
      const { allowed, found } = await expand([path], roots);
      if (found.length === 1) files.push({ path: found[0].path, format: found[0].format.id, member: member.id, hash: hashOf(await load(found[0].path, allowed)) });
    }
    return files.length ? { files, at: Date.now() } : null;
  }

  // Which of the files changed since: [{ path, member, state: same | changed | gone }].
  async function compare(source, roots) {
    const places = placesOf(roots);
    const allowed = [...roots.filter(Boolean), ...places.filter((p) => p.scope === 'user').map((p) => p.dir)];
    const out = [];
    for (const f of (source && source.files) || []) {
      const path = locate(f, roots);
      let state = 'gone';
      try { state = hashOf(await load(path, allowed)) === f.hash ? 'same' : 'changed'; } catch (e) { /* gone, or no longer to be read */ }
      out.push({ path, member: f.member, format: f.format, state });
    }
    return out;
  }
  // A file imported from a worktree is looked for in the project once that is gone.
  function locate(f, roots) {
    if (fs.existsSync(f.path)) return f.path;
    const format = formatOf(f.format);
    const at = format ? f.path.replace(/\\/g, '/').lastIndexOf(`/${format.project}/`) : -1;
    return at < 0 || !roots[0] ? f.path : below(roots[0], f.path.replace(/\\/g, '/').slice(at + 1));
  }

  // A crew as Claude Code subagents in `root`: { written, exists }. Nothing is replaced unless asked.
  async function exportTo(crew, root, { overwrite = false } = {}) {
    const dir = below(root, FORMATS[0].project);
    const real = realpathSoft(dir);
    if (!inside(realpathSoft(root), real)) throw refuse(403, 'import.outside', 'the folder leads out of the project', {}, {});
    const quote = (s) => JSON.stringify(s);
    const files = crew.members.map((m, i) => {
      const about = oneLine(roles.summary(m.role) || m.role).replace(/\.$/, '');
      const head = [`name: ${slug(m.name) || `member-${i + 1}`}`, `description: ${quote(clip(`${about}${m.lead ? '. Leads the others.' : ''}`, 500))}`];
      if (m.agent === 'claude' && m.model) head.push(`model: ${quote(m.model)}`);
      if (m.permission === 'auto') head.push('permissionMode: acceptEdits'); // yolo is not handed on
      return { path: P.join(dir, `${slug(m.name) || `member-${i + 1}`}.md`), text: `---\n${head.join('\n')}\n---\n\n${m.instructions || about}\n` };
    }).filter((f, i, all) => all.findIndex((g) => g.path === f.path) === i);
    const exists = files.filter((f) => fs.existsSync(f.path)).map((f) => f.path);
    if (exists.length && !overwrite) return { written: [], exists, dir };
    await fsp.mkdir(dir, { recursive: true });
    for (const f of files) {
      const st = await fsp.lstat(f.path).catch(() => null);
      if (st && !st.isFile()) throw refuse(409, 'import.outside', 'a link stands where the file would go', {}, {});
      await fsp.writeFile(f.path, f.text, { flag: st ? 'w' : 'wx' });
    }
    return { written: files.map((f) => f.path), exists, dir };
  }

  return { sources, toCrew, link, compare, exportTo };
}

module.exports = { createAgentFiles, FORMATS, read, toMember, hashOf };
