'use strict';
// Everything that configures Claude Code for a project, and which definition wins.
const fs = require('fs');
const P = require('path');
const files = require('./files');
const validate = require('./validate');
const frontmatter = require('./frontmatter');
const secrets = require('./secrets');
const { inside, relIn } = require('../../lib/paths');

const fsp = fs.promises;
const { error, warning, info, isObject, toolList, boolean } = validate;
const MAX_CLAUDE_JSON = 16 << 20;
const MAX_PARENTS = 8;
const MEMORY_FILES = ['CLAUDE.md', '.claude/CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', '.claude/AGENTS.md'];
const INTERPRETERS = /^(bash|sh|zsh|node|python3?|ruby|perl|bun|deno)$/;

const mask = (text) => (typeof text === 'string' ? secrets.maskString(text) : undefined);
const broken = (problems) => problems.some((p) => p.severity === 'error');
const writable = (ctx, scope) => ctx.writable && scope !== 'parent' && (scope !== 'user' || ctx.userWrite);
const userPrefix = '~/.claude/';

// `text` without the blanks (and `extra` characters) at its end. A loop, because a regular
// expression ending in "[ \t#]*$" takes quadratic time on a long run of blanks inside a line.
function trimEnd(text, extra = '') {
  let end = text.length;
  while (end > 0 && (text[end - 1] === ' ' || text[end - 1] === '\t' || extra.includes(text[end - 1]))) end--;
  return text.slice(0, end);
}

function titleOf(body) {
  const heading = /^#{1,6}[ \t]+(.+)$/m.exec(body);
  const first = heading ? null : /^[ \t]*([^\s<`-].*)$/m.exec(body);
  const line = heading ? trimEnd(heading[1], '#') || heading[1][0] : first ? trimEnd(first[1]) : null;
  return line ? secrets.maskString(line).slice(0, 120) : null;
}

// One markdown document: { item, text, doc }, or null when there is no such file.
async function document(ctx, path, name = P.basename(path, '.md')) {
  const at = files.classify(path);
  if (!at) return null;
  const item = { path, scope: at.scope, kind: at.kind, writable: writable(ctx, at.scope), exists: true, problems: [] };
  let file;
  try { file = await files.read(ctx, at); }
  catch (e) {
    // A file that cannot be shown is listed with the reason.
    const code = e.extra && e.extra.code;
    if (!code && e.code !== 'EACCES' && e.code !== 'EPERM') throw e;
    if (code === 'harness.outside') Object.assign(item, { external: true, writable: false });
    item.problems.push(error(code ? code.replace('harness.', '') : 'unreadable', code ? e.message : 'permission denied'));
    return { item: Object.assign(item, { valid: false }), text: null, doc: null };
  }
  if (!file) return null;
  const text = file.bytes.toString('utf8');
  const doc = frontmatter.parse(text);
  Object.assign(item, {
    size: file.stat.size, mtime: Math.round(file.stat.mtimeMs), title: titleOf(doc.body),
    problems: validate.check(at.kind, text, { name, scope: at.scope })
  });
  item.valid = !broken(item.problems);
  return { item, text, doc };
}

const describe = (doc) => (doc && typeof doc.fields.description === 'string' ? mask(doc.fields.description) : '');

// --- Memory ---------------------------------------------------------------------------------

function parentPaths(ctx) {
  const rel = P.relative(ctx.filesRoot, ctx.root);
  const depth = rel && inside(ctx.filesRoot, ctx.root) ? Math.min(rel.split(P.sep).length, MAX_PARENTS) : 0;
  const paths = [];
  for (let up = depth; up >= 1; up--) paths.push(...MEMORY_FILES.map((name) => '../'.repeat(up) + name));
  // ~/.claude/CLAUDE.md is the user's file, not one of a parent folder.
  const users = [P.join(ctx.home, '.claude'), ctx.userDir].filter(Boolean);
  return paths.filter((path) => !users.some((dir) => inside(dir, P.resolve(ctx.root, path))));
}

// The directory a memory file speaks for, relative to the project ("" is the root).
const folderOf = (path) => P.posix.dirname(path).replace(/(^|\/)\.claude$/, '').replace(/^\.$/, '');

async function missingImports(ctx, path, text) {
  const at = files.classify(path);
  const dir = P.dirname((await files.resolve(ctx, at)).abs);
  const found = [], targets = [];
  for (const target of validate.imports(text)) {
    const abs = target.startsWith('~/') ? P.join(ctx.home, target.slice(2)) : P.resolve(dir, target);
    targets.push(abs);
    if (!inside(ctx.filesRoot, abs) && !inside(ctx.root, abs)) continue; // not ours to probe
    if (await fsp.access(abs).then(() => false, () => true)) {
      const level = /\.\w+$/.test(target) ? warning : info;
      found.push(level('import-missing', `"@${target}" imports a file that does not exist`, { target }));
    }
  }
  return { problems: found, targets };
}

async function memory(ctx, walk, instructionFiles) {
  const paths = [...(ctx.userDir ? [`${userPrefix}CLAUDE.md`] : []), ...parentPaths(ctx), ...walk.memory];
  for (const dir of walk.configDirs) paths.push(...['CLAUDE.md', 'AGENTS.md'].map((n) => P.posix.join(dir, '.claude', n)));
  const found = [], imported = new Set();
  for (const path of [...new Set(paths)]) {
    const read = await document(ctx, path);
    if (!read) continue;
    const { item } = read;
    item.load = item.scope !== 'user' && item.scope !== 'parent' && folderOf(path) ? 'on-demand' : 'launch';
    if (read.text !== null && !path.endsWith('AGENTS.md')) {
      const { problems, targets } = await missingImports(ctx, path, read.text);
      item.problems.push(...problems);
      targets.forEach((t) => imported.add(t));
    }
    found.push(item);
  }
  // AGENTS.md is read only where no CLAUDE.md speaks, unless the user's settings say otherwise.
  const claude = found.filter((m) => m.scope !== 'user' && !m.path.endsWith('AGENTS.md'));
  for (const item of found.filter((m) => m.path.endsWith('AGENTS.md'))) {
    const hidden = claude.some((m) => m.scope === 'parent' || !folderOf(m.path) || folderOf(m.path) === folderOf(item.path));
    const used = instructionFiles === 'claude-md-and-agents-md' || (instructionFiles !== 'claude-md' && !hidden);
    const viaImport = imported.has((await files.resolve(ctx, files.classify(item.path))).abs);
    if (!used && !viaImport) {
      item.load = 'ignored';
      item.problems.push(warning('agents-md-ignored', 'Claude Code does not read this: a CLAUDE.md takes its place. Import it with "@AGENTS.md"'));
    }
  }
  if (instructionFiles === 'managed-only') found.filter((m) => m.load === 'launch').forEach((m) => { m.load = 'ignored'; });
  return found;
}

// --- Rules, skills, subagents, commands -----------------------------------------------------

// The .claude directories to look into: the project's, nested ones, and the user's.
function bases(ctx, walk, nested) {
  const list = walk.configDirs.filter((dir) => nested || !dir)
    .map((dir) => ({ dir: P.join(ctx.root, dir, '.claude'), prefix: `${dir ? `${dir}/` : ''}.claude/`, allowed: ctx.root, nested: dir }));
  if (ctx.userDir) list.push({ dir: ctx.userDir, prefix: userPrefix, allowed: ctx.filesRoot, nested: '' });
  return list;
}

async function markdownIn(ctx, base, folder, warnings) {
  const refused = (rel) => warnings.push(Object.assign(
    warning('link-outside', 'a link to a folder outside what the harness may read'), { path: `${base.prefix}${folder}/${rel}` }));
  const dir = P.join(base.dir, folder);
  const stat = await fsp.lstat(dir).catch(() => null);
  if (stat && stat.isSymbolicLink() && !await files.listable(dir, base.allowed)) refused('');
  return (await files.listTree(dir, base.allowed, (n) => n.endsWith('.md'), refused)).map((rel) => `${base.prefix}${folder}/${rel}`);
}

async function rules(ctx, walk, warnings) {
  const found = [];
  for (const base of bases(ctx, walk, true)) {
    for (const path of await markdownIn(ctx, base, 'rules', warnings)) {
      const read = await document(ctx, path);
      if (!read) continue;
      const paths = validate.globs(read.doc && read.doc.fields.paths);
      found.push(Object.assign(read.item, { paths, load: paths.length ? 'paths' : base.nested ? 'on-demand' : 'launch' }));
    }
  }
  return found;
}

async function skills(ctx, walk, settings) {
  const found = [];
  for (const base of bases(ctx, walk, true)) {
    const dir = P.join(base.dir, 'skills');
    if (!await files.listable(dir, base.allowed)) continue;
    for (const entry of await files.entries(dir)) {
      const name = entry.name;
      if (name.startsWith('.') || name === 'synced' || !(entry.isDirectory() || entry.isSymbolicLink())) continue;
      const path = `${base.prefix}skills/${name}/SKILL.md`;
      const at = files.classify(path);
      if (!at) continue;
      let read = await document(ctx, path, name);
      if (!read) {
        const stat = await fsp.stat(P.join(dir, name)).catch(() => null);
        if (!stat || !stat.isDirectory()) continue;
        read = {
          item: { path, scope: at.scope, kind: 'skill', exists: false, writable: writable(ctx, at.scope), valid: false,
            problems: [error('no-skill-file', 'this folder has no SKILL.md: Claude Code ignores it')] },
          doc: null
        };
      }
      const fields = read.doc ? read.doc.fields : {};
      const supporting = (await files.listTree(P.join(dir, name), base.allowed, (n) => n !== 'SKILL.md'))
        .map((rel) => `${base.prefix}skills/${name}/${rel}`);
      found.push(Object.assign(read.item, {
        name, command: typeof fields.name === 'string' && fields.name ? fields.name : name, description: describe(read.doc),
        userInvocable: boolean(fields['user-invocable']) !== false,
        modelInvocable: boolean(fields['disable-model-invocation']) !== true,
        definesHooks: !!read.doc && read.doc.entries.some((e) => e.key === 'hooks'), files: supporting
      }));
    }
  }
  // The user's skill wins over the project's of the same name; a nested one keeps a qualified name.
  const mine = new Set(found.filter((s) => s.scope === 'user' && s.exists).map((s) => s.command));
  for (const skill of found) {
    if (skill.path.startsWith('.claude/') && mine.has(skill.command)) skill.shadowedBy = 'user';
    // "skillOverrides" hides or narrows a skill without editing its file.
    const override = setting(settings, (v) => (isObject(v.skillOverrides) && Object.prototype.hasOwnProperty.call(v.skillOverrides, skill.command)
      ? v.skillOverrides[skill.command] : undefined));
    if (override) skill.override = { value: String(override.value), source: override.source };
  }
  return found;
}

async function agents(ctx, walk, warnings) {
  const found = [];
  for (const base of bases(ctx, walk, false)) {
    for (const path of await markdownIn(ctx, base, 'agents', warnings)) {
      const read = await document(ctx, path);
      if (!read) continue;
      const f = read.doc ? read.doc.fields : {};
      const name = typeof f.name === 'string' && f.name ? f.name : null;
      const item = Object.assign(read.item, {
        name: name || P.basename(path, '.md'), description: describe(read.doc), model: f.model === undefined ? null : String(f.model),
        tools: f.tools === undefined ? null : toolList(f.tools).map(mask), disallowedTools: toolList(f.disallowedTools).map(mask),
        permissionMode: f.permissionMode || null, color: f.color || null,
        definesHooks: !!read.doc && read.doc.entries.some((e) => e.key === 'hooks')
      });
      item.valid = item.valid && !!name && !!f.description;
      found.push(item);
    }
  }
  const active = found.filter((a) => a.valid);
  for (const a of active) {
    if (active.some((b) => b !== a && b.scope === a.scope && b.name === a.name)) {
      a.problems.push(warning('duplicate-name', `two ${a.scope} subagents are called "${a.name}": only one loads`, { name: a.name }));
    }
    if (a.scope === 'user' && active.some((b) => b.scope === 'project' && b.name === a.name)) a.shadowedBy = 'project';
  }
  return found;
}

async function commands(ctx, walk, skillList, warnings) {
  const found = [];
  for (const base of bases(ctx, walk, false)) {
    for (const path of await markdownIn(ctx, base, 'commands', warnings)) {
      const read = await document(ctx, path);
      if (!read) continue;
      const command = path.slice(`${base.prefix}commands/`.length, -'.md'.length).replace(/\//g, ':');
      found.push(Object.assign(read.item, {
        command, description: describe(read.doc),
        argumentHint: read.doc && read.doc.fields['argument-hint'] !== undefined ? mask(String(read.doc.fields['argument-hint'])) : null
      }));
    }
  }
  const skillNames = new Set(skillList.filter((s) => s.exists).map((s) => s.command));
  for (const c of found) {
    if (skillNames.has(c.command)) c.shadowedBy = 'skill';
    else if (c.scope !== 'user' && found.some((o) => o.scope === 'user' && o.command === c.command)) c.shadowedBy = 'user';
  }
  return found;
}

// --- Settings, hooks, permissions, plugins --------------------------------------------------

// A JSON file of the harness: what the views need to know about it, and its parsed value.
async function jsonFile(ctx, path) {
  const at = files.classify(path);
  const item = { path, scope: at.scope, kind: at.kind, exists: false, hash: null, writable: writable(ctx, at.scope), problems: [] };
  let file;
  try { file = await files.read(ctx, at); }
  catch (e) {
    const code = e.extra && e.extra.code;
    if (!code && e.code !== 'EACCES' && e.code !== 'EPERM') throw e;
    item.problems.push(error(code ? code.replace('harness.', '') : 'unreadable', code ? e.message : 'permission denied'));
    return { item: Object.assign(item, { exists: true, writable: false, external: code === 'harness.outside' }), value: null };
  }
  if (!file) return { item, value: null };
  const text = file.bytes.toString('utf8');
  Object.assign(item, {
    exists: true, hash: files.hashOf(file.bytes), size: file.stat.size, mtime: Math.round(file.stat.mtimeMs),
    problems: validate.check(at.kind, text, { scope: at.scope })
  });
  let value = null;
  try { value = JSON.parse(text.replace(/^\ufeff/, '')); }
  catch (e) {
    const { line, column, message } = validate.jsonProblem(text);
    item.error = { line, column, message };
  }
  return { item, value: isObject(value) ? value : null };
}

// Shell words, as far as finding the script of a hook needs them: "$DIR"/run.sh is one word.
const words = (command) => (command.match(/(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s;&|<>"'])+/g) || [])
  .map((w) => w.replace(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g, (all, double, single) => (double === undefined ? single : double)));

// The script a command hook runs, when it can be told: { file, direct }.
function scriptOf(ctx, hook) {
  if (hook.type !== 'command' || typeof hook.command !== 'string') return null;
  const argv = Array.isArray(hook.args) ? [hook.command, ...hook.args.map(String)] : words(hook.command);
  let file = argv[0], direct = true;
  if (file && INTERPRETERS.test(P.basename(file))) {
    if (argv.includes('-c') || argv.includes('-e')) return null;
    file = argv.slice(1).find((a) => !a.startsWith('-'));
    direct = false;
  }
  if (!file) return null;
  file = file.replace(/^\$\{?CLAUDE_PROJECT_DIR\}?/, ctx.root).replace(/^(~|\$\{?HOME\}?)(?=\/)/, ctx.home);
  if (file.includes('$') || !file.includes('/')) return null;
  return { file: P.resolve(ctx.root, file), direct };
}

// The path the interface shows and sends back (files.js, classify): "/" on every system.
const shownAs = (ctx, file) => (inside(ctx.root, file) ? relIn(ctx.root, file)
  : ctx.userDir && inside(ctx.userDir, file) ? userPrefix + relIn(ctx.userDir, file) : relIn(ctx.filesRoot, file));

async function hookScript(ctx, hook) {
  const found = scriptOf(ctx, hook);
  if (!found || !(inside(ctx.root, found.file) || inside(ctx.filesRoot, found.file))) return { problems: [] };
  const stat = await fsp.stat(found.file).catch(() => null);
  if (stat && !stat.isFile()) return { problems: [] };
  const path = shownAs(ctx, found.file);
  const problems = !stat ? [warning('hook-script-missing', `the hook runs ${path}, which does not exist`, { path })]
    : found.direct && !(stat.mode & 0o111) ? [warning('hook-script-not-executable', `${path} is not executable`, { path })] : [];
  return { script: { path, exists: !!stat }, problems };
}

function summaryOf(hook) {
  const text = hook.type === 'command' ? [hook.command, ...(Array.isArray(hook.args) ? hook.args : [])].join(' ')
    : hook.type === 'http' ? hook.url : hook.type === 'mcp_tool' ? `${hook.server}/${hook.tool}` : hook.prompt;
  return mask(String(text || '')).split('\n')[0].slice(0, 160);
}

async function hooks(ctx, settings, disabled) {
  const found = [];
  for (const { item, value } of settings) {
    for (const [event, groups] of Object.entries(value && isObject(value.hooks) ? value.hooks : {})) {
      if (!Array.isArray(groups)) continue;
      for (const [g, group] of groups.entries()) {
        for (const [i, hook] of (isObject(group) && Array.isArray(group.hooks) ? group.hooks : []).entries()) {
          const entry = {
            id: `${item.path}#${event}/${g}/${i}`, event, matcher: typeof group.matcher === 'string' ? group.matcher : null,
            source: item.path, scope: item.scope, group: g, index: i, writable: item.writable, disabled
          };
          const { script, problems } = await hookScript(ctx, isObject(hook) ? hook : {});
          entry.problems = [...validate.matcherProblems(event, group.matcher), ...validate.handlerProblems(hook, event), ...problems];
          if (script) entry.script = script;
          if (isObject(hook)) {
            Object.assign(entry, { type: String(hook.type), summary: summaryOf(hook), timeout: hook.timeout, async: hook.async === true });
            for (const key of ['command', 'url', 'prompt']) if (typeof hook[key] === 'string') entry[key] = mask(hook[key]);
            if (Array.isArray(hook.args)) entry.args = secrets.maskArgs(hook.args);
          }
          found.push(entry);
        }
      }
    }
  }
  return found;
}

// Later entries win: user, then project, then local.
const byPrecedence = (settings) => ['user', 'project', 'local'].map((s) => settings.find((f) => f.item.scope === s)).filter(Boolean);

function setting(settings, pick) {
  let found = null;
  for (const { item, value } of byPrecedence(settings)) {
    const v = value && pick(value, item);
    if (v !== undefined && v !== null) found = { value: v, source: item.path };
  }
  return found;
}

function permissions(settings) {
  const strings = (v) => (Array.isArray(v) ? v.filter((r) => typeof r === 'string').map((r) => mask(r)) : []);
  const list = byPrecedence(settings).map(({ item, value }) => {
    const p = value && isObject(value.permissions) ? value.permissions : {};
    return {
      path: item.path, scope: item.scope, exists: item.exists, hash: item.hash, writable: item.writable,
      allow: strings(p.allow), ask: strings(p.ask), deny: strings(p.deny), additionalDirectories: strings(p.additionalDirectories),
      defaultMode: typeof p.defaultMode === 'string' ? p.defaultMode : null
    };
  });
  const effective = {};
  for (const name of ['allow', 'ask', 'deny']) {
    const rules = new Map();
    for (const file of list) for (const rule of file[name]) rules.set(rule, [...(rules.get(rule) || []), file.path]);
    effective[name] = [...rules].map(([rule, sources]) => ({ rule, sources }));
  }
  // "auto" and "bypassPermissions" are ignored from project settings.
  effective.defaultMode = setting(settings, (v, item) => {
    const mode = isObject(v.permissions) ? v.permissions.defaultMode : undefined;
    return item.scope !== 'user' && (mode === 'auto' || mode === 'bypassPermissions') ? undefined : mode;
  });
  return { files: list, effective };
}

function plugins(settings) {
  const found = new Map();
  for (const { item, value } of byPrecedence(settings)) {
    for (const [name, enabled] of Object.entries(value && isObject(value.enabledPlugins) ? value.enabledPlugins : {})) {
      found.set(name, { name, enabled: enabled !== false, source: item.path });
    }
  }
  return [...found.values()];
}

// --- MCP servers ----------------------------------------------------------------------------

// Claude Code's own state file. Only the MCP parts are ever looked at.
async function claudeState(ctx) {
  const empty = { user: {}, local: {}, disabled: [], trusted: false, problems: [] };
  if (!ctx.claudeJson) return empty;
  const real = await files.realTarget(ctx.claudeJson);
  if (!real || !inside(ctx.filesRoot, real)) return empty;
  let data;
  try {
    const stat = await fsp.stat(real);
    if (!stat.isFile() || stat.size > MAX_CLAUDE_JSON) {
      return Object.assign(empty, { problems: [warning('state-too-large', '~/.claude.json is too large to read: user MCP servers are not listed')] });
    }
    data = JSON.parse(await fsp.readFile(real, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return empty;
    return Object.assign(empty, { problems: [warning('state-unreadable', '~/.claude.json cannot be read: user MCP servers are not listed')] });
  }
  const projects = isObject(data) && isObject(data.projects) ? data.projects : {};
  const project = isObject(projects[ctx.root]) ? projects[ctx.root] : {};
  return {
    user: isObject(data.mcpServers) ? data.mcpServers : {}, local: isObject(project.mcpServers) ? project.mcpServers : {},
    disabled: Array.isArray(project.disabledMcpServers) ? project.disabledMcpServers : [],
    trusted: project.hasTrustDialogAccepted === true, problems: []
  };
}

// Whether a server of .mcp.json may start without asking.
function approval(settings, trusted, name) {
  const listed = (value, key) => Array.isArray(value[key]) && value[key].includes(name);
  if (settings.some(({ value }) => value && listed(value, 'disabledMcpjsonServers'))) return 'rejected';
  // What the committed file approves counts only in a trusted folder.
  const honored = settings.filter(({ item }) => item.scope !== 'project' || trusted);
  if (honored.some(({ value }) => value && listed(value, 'enabledMcpjsonServers'))) return 'approved';
  const all = setting(honored, (v) => (typeof v.enableAllProjectMcpServers === 'boolean' ? v.enableAllProjectMcpServers : undefined));
  return all && all.value ? 'approved' : 'pending';
}

function serverView(name, config, scope) {
  const { transport, problems } = validate.mcpServer(name, config, scope);
  const view = { name, scope, transport, problems };
  if (!isObject(config)) return view;
  for (const key of ['command', 'url']) if (typeof config[key] === 'string') view[key] = mask(config[key]);
  if (Array.isArray(config.args)) view.args = secrets.maskArgs(config.args);
  for (const key of ['env', 'headers']) {
    view[key] = Object.fromEntries(Object.entries(isObject(config[key]) ? config[key] : {}).map(([k, v]) => [k, secrets.maskValue(v)]));
  }
  for (const key of ['type', 'timeout', 'alwaysLoad']) if (config[key] !== undefined) view[key] = config[key];
  return view;
}

function servers(mcpFile, state, settings) {
  const sources = [
    ['local', state.local, '~/.claude.json'],
    ['project', mcpFile.value && isObject(mcpFile.value.mcpServers) ? mcpFile.value.mcpServers : {}, '.mcp.json'],
    ['user', state.user, '~/.claude.json']
  ];
  const found = [], winner = new Map(), conflicts = new Set();
  for (const [scope, map, source] of sources) { // strongest first
    for (const [name, config] of Object.entries(map)) {
      const view = Object.assign(serverView(name, config, scope), {
        source, editable: source === '.mcp.json' && mcpFile.item.writable, disabled: state.disabled.includes(name)
      });
      if (scope === 'project') view.approval = approval(settings, state.trusted, name);
      const first = winner.get(name);
      view.effective = !first && !view.disabled && view.approval !== 'rejected';
      if (first) {
        view.shadowedBy = first.scope;
        if (JSON.stringify(first.config) !== JSON.stringify(config)) conflicts.add(name);
      } else winner.set(name, { scope, config });
      found.push(view);
    }
  }
  return { servers: found, conflicts: [...conflicts] };
}

// --- All of it ------------------------------------------------------------------------------

async function inventory(ctx) {
  const walk = await files.walkProject(ctx.root);
  if (!walk.configDirs.includes('')) walk.configDirs.unshift('');
  const warnings = [];
  const configDirs = [];
  for (const dir of walk.configDirs) {
    const path = P.join(ctx.root, dir, '.claude');
    const link = await fsp.lstat(path).then((s) => s.isSymbolicLink(), () => false);
    if (!link || await files.listable(path, ctx.root)) configDirs.push(dir);
    else warnings.push(Object.assign(warning('link-outside', 'a link to a folder outside what the harness may read'), { path: `${P.posix.join(dir, '.claude')}/` }));
  }
  walk.configDirs = configDirs;
  const settingsPaths = [...(ctx.userDir ? [`${userPrefix}settings.json`] : []), '.claude/settings.json', '.claude/settings.local.json'];
  const settings = [];
  for (const path of settingsPaths) settings.push(await jsonFile(ctx, path));
  const mcpFile = await jsonFile(ctx, '.mcp.json');

  const userValue = (settings.find((s) => s.item.scope === 'user') || {}).value || {};
  const plugin = isObject(userValue.pluginConfigs)
    ? userValue.pluginConfigs['cc-plugin-agents-md@builtin'] || userValue.pluginConfigs['agents-md@builtin'] : null;
  const instructionFiles = plugin && isObject(plugin.options) ? plugin.options.instructionFiles : undefined;

  const memoryList = await memory(ctx, walk, instructionFiles);
  const ruleList = await rules(ctx, walk, warnings);
  if (instructionFiles === 'managed-only') ruleList.filter((r) => r.load === 'launch').forEach((r) => { r.load = 'ignored'; });
  const skillList = await skills(ctx, walk, settings);
  const agentList = await agents(ctx, walk, warnings);
  const commandList = await commands(ctx, walk, skillList, warnings);
  const disabled = setting(settings, (v) => (typeof v.disableAllHooks === 'boolean' ? v.disableAllHooks : undefined));
  const hookList = await hooks(ctx, settings, !!disabled && disabled.value);
  const state = await claudeState(ctx);
  const mcp = servers(mcpFile, state, settings);

  // One list of everything that needs attention.
  const add = (list, path, scope) => warnings.push(...list.filter((p) => p.severity !== 'info').map((p) => Object.assign({}, p, { path, scope })));
  for (const item of [...memoryList, ...ruleList, ...skillList, ...agentList, ...commandList]) add(item.problems, item.path, item.scope);
  for (const { item } of [...settings, mcpFile]) add(item.problems, item.path, item.scope);
  for (const hook of hookList) add(hook.problems.filter((p) => p.code.startsWith('hook-script')), hook.source, hook.scope);
  for (const server of mcp.servers.filter((s) => s.source !== '.mcp.json')) add(server.problems, server.source, server.scope);
  add(state.problems, '~/.claude.json', 'user');
  for (const name of mcp.conflicts) {
    warnings.push(warning('mcp-conflict', `"${name}" is defined differently in two scopes: the stronger one is used`, { name }));
  }
  for (const skill of skillList.filter((s) => s.shadowedBy)) {
    add([warning('shadowed', `your own skill "${skill.command}" runs instead of this one`, { name: skill.command })], skill.path, skill.scope);
  }

  return {
    memory: memoryList, rules: ruleList, skills: skillList, agents: agentList, commands: commandList,
    settings: [...settings, mcpFile].map((s) => s.item), hooks: hookList, mcp: mcp.servers,
    permissions: permissions(settings), plugins: plugins(settings), warnings, truncated: walk.truncated
  };
}

module.exports = { inventory, titleOf };
