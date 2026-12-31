'use strict';
// What Claude Code would refuse, skip or silently ignore in each kind of harness file, after
// https://code.claude.com/docs/en/ (memory, skills, sub-agents, permissions, hooks, mcp).
const frontmatter = require('./frontmatter');
const { isSecretName, maskString, hasPlaceholder } = require('./secrets');

const problem = (severity, code, message, params) => Object.assign({ severity, code, message }, params && { params });
const error = (code, message, params) => problem('error', code, message, params);
const warning = (code, message, params) => problem('warning', code, message, params);
const info = (code, message, params) => problem('info', code, message, params);
const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const oneOf = (value, list) => list.includes(value);

const SKILL_FIELDS = ['name', 'description', 'when_to_use', 'argument-hint', 'arguments', 'disable-model-invocation',
  'user-invocable', 'allowed-tools', 'disallowed-tools', 'model', 'effort', 'context', 'agent', 'background', 'hooks',
  'paths', 'shell', 'metadata', 'license', 'compatibility'];
const FIELDS = {
  skill: SKILL_FIELDS,
  command: SKILL_FIELDS.filter((f) => f !== 'name' && f !== 'paths'),
  agent: ['name', 'description', 'tools', 'disallowedTools', 'model', 'permissionMode', 'maxTurns', 'autoCompactWindow',
    'skills', 'mcpServers', 'hooks', 'memory', 'background', 'effort', 'isolation', 'color', 'initialPrompt', 'omitClaudeMd',
    'experimental'],
  rule: ['paths']
};
const MODES = ['default', 'manual', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions'];
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const COLORS = ['red', 'blue', 'green', 'yellow', 'purple', 'orange', 'pink', 'cyan'];
const EVENTS = ['SessionStart', 'Setup', 'InstructionsLoaded', 'UserPromptSubmit', 'UserPromptExpansion',
  'PreSkillShellCommand', 'MessageDisplay', 'PreToolUse', 'PermissionRequest', 'PostToolUse', 'PostToolUseFailure',
  'PostToolBatch', 'PermissionDenied', 'Notification', 'SubagentStart', 'SubagentStop', 'TaskCreated', 'TaskCompleted',
  'Stop', 'StopFailure', 'Interrupt', 'TeammateIdle', 'ConfigChange', 'CwdChanged', 'DirectoryAdded', 'FileChanged',
  'WorktreeCreate', 'WorktreeRemove', 'PreCompact', 'PostCompact', 'PreModelSwitch', 'PostModelSwitch', 'SessionEnd',
  'Elicitation', 'ElicitationResult'];
const NO_MATCHER = ['UserPromptSubmit', 'PostToolBatch', 'Stop', 'TeammateIdle', 'TaskCreated', 'TaskCompleted',
  'WorktreeCreate', 'WorktreeRemove', 'MessageDisplay', 'CwdChanged'];
// Events where a hook's "if" is evaluated; on any other, a hook that has one never runs.
const IF_EVENTS = ['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionRequest', 'PermissionDenied', 'PreSkillShellCommand'];
const HOOK_REQUIRED = { command: ['command'], http: ['url'], mcp_tool: ['server', 'tool'], prompt: ['prompt'], agent: ['prompt'] };
const TRANSPORTS = { stdio: 'stdio', http: 'http', 'streamable-http': 'http', sse: 'sse', ws: 'ws' };
const RESERVED_SERVERS = ['workspace', 'claude-in-chrome', 'computer-use', 'Claude Preview', 'Claude Browser'];

// "Read, Bash(git status *)" or a list: tool entries, parentheses kept together.
function toolList(value) {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value !== 'string') return [];
  return value.match(/[^\s,()]+(?:\((?:[^()]|\([^()]*\))*\))?/g) || [];
}

function boolean(value) {
  if (typeof value === 'boolean') return value;
  if (value === 1 || /^(yes|on|true)$/i.test(value)) return true;
  if (value === 0 || /^(no|off|false)$/i.test(value)) return false;
  return undefined;
}

const knownModel = (value) => /^(sonnet|opus|haiku|fable|inherit|best|opusplan)(\[1m\])?$|claude|arn:|\//i.test(String(value));
const badName = (name) => /[\p{Cc}\p{Cf}\p{Co}\p{Cn}<>\u00a0\u2000-\u200f\u2028-\u202f]|\s\s|^\s|\s$/u.test(name);
const shellRule = (rule) => /^(Bash|PowerShell)(\((\*{1,2}|:\*)?\))?$/.test(rule);

function sizes(kind, text) {
  const chars = text.length, lines = text.split('\n').length, out = [];
  if (chars > 4 << 20) out.push(error('too-large', 'over 4 MiB: Claude Code skips it', { chars }));
  else if ((kind === 'memory' || kind === 'rule') && chars > 40000) {
    out.push(warning('large', `${chars} characters: Claude Code warns above 40000`, { chars, limit: 40000 }));
  }
  if (kind === 'memory' && lines > 200) out.push(info('long', `${lines} lines: under 200 is followed more reliably`, { lines, limit: 200 }));
  if (kind === 'skill' && lines > 500) out.push(warning('long', `${lines} lines: keep SKILL.md under 500 and move reference material to other files`, { lines, limit: 500 }));
  return out;
}

function fieldChecks(kind, fields) {
  // "version" is widespread harmless metadata; any other stray field may be a typo.
  const out = Object.keys(fields).filter((f) => !FIELDS[kind].includes(f))
    .map((field) => (field === 'version' ? info : warning)('unknown-field', `"${field}" is not a ${kind} field: Claude Code ignores it`, { field }));
  if (fields.model !== undefined && !knownModel(fields.model)) out.push(warning('model', `unknown model "${fields.model}"`, { value: String(fields.model) }));
  if (fields.effort !== undefined && !oneOf(fields.effort, EFFORTS) && !Number.isInteger(fields.effort)) {
    out.push(warning('effort', `effort is one of ${EFFORTS.join(', ')}`, { value: String(fields.effort) }));
  }
  return out;
}

// Skills and command files share their frontmatter.
function skillLike(kind, doc, name) {
  const f = doc.fields, out = [...doc.problems, ...fieldChecks(kind, f)];
  const description = typeof f.description === 'string' ? f.description : '';
  if (!description) {
    out.push(problem(kind === 'skill' ? 'warning' : 'info', 'no-description',
      'no description: Claude uses the first line of text to decide when to use this'));
  }
  if (description.length + String(f.when_to_use || '').length > 1536) {
    out.push(warning('description-long', 'the description is cut at 1536 characters in the listing', { limit: 1536 }));
  }
  for (const field of ['disable-model-invocation', 'user-invocable', 'background']) {
    if (f[field] !== undefined && boolean(f[field]) === undefined) out.push(warning('not-boolean', `"${field}" must be true or false`, { field }));
  }
  if (f.context !== undefined && f.context !== 'fork') out.push(warning('context', 'the only context is "fork"'));
  if (toolList(f['allowed-tools']).some(shellRule)) {
    out.push(warning('allows-all-shell', 'allowed-tools pre-approves every shell command while this is active'));
  }
  const given = kind === 'skill' && typeof f.name === 'string' ? [name, f.name] : [name];
  if (given.some(badName)) out.push(error('name-chars', 'the name has characters Claude Code refuses'));
  if (kind === 'skill' && /^synced$/i.test(name)) out.push(error('name-reserved', '"synced" is reserved for skills from claude.ai'));
  if (given.some((n) => n === 'anthropic-skills' || n.startsWith('anthropic-skills:'))) out.push(error('name-reserved', 'the name "anthropic-skills" is reserved'));
  return out;
}

function agent(doc) {
  if (!doc.present) {
    return [...doc.problems, warning('agent-no-frontmatter', 'no frontmatter: Claude Code reads this as documentation, not as a subagent')];
  }
  const f = doc.fields, out = [...doc.problems, ...fieldChecks('agent', f)];
  const name = typeof f.name === 'string' ? f.name : '';
  if (!name) out.push(warning('agent-no-name', 'no name: Claude Code reads this as documentation, not as a subagent'));
  else if (name.startsWith('-') || name.includes(':') || name.length > 256) out.push(error('agent-name', 'a name cannot start with "-", contain ":" or pass 256 characters'));
  if (!f.description) out.push(error('agent-no-description', 'Claude Code skips a subagent without a description'));
  const choice = (field, list) => {
    if (f[field] !== undefined && !oneOf(f[field], list)) out.push(warning('value', `${field} is one of ${list.join(', ')}`, { field }));
  };
  choice('permissionMode', MODES);
  choice('color', COLORS);
  choice('memory', ['user', 'project', 'local']);
  choice('isolation', ['worktree']);
  if (f.permissionMode === 'bypassPermissions') out.push(warning('bypass-mode', 'this subagent runs everything without asking'));
  if (f.maxTurns !== undefined && !(Number.isInteger(f.maxTurns) && f.maxTurns > 0)) out.push(warning('value', 'maxTurns is a positive whole number', { field: 'maxTurns' }));
  if (f.tools !== undefined && !toolList(f.tools).length) out.push(warning('no-tools', 'an empty tools list leaves the subagent without tools'));
  return out;
}

function rule(doc) {
  const out = [...doc.problems, ...fieldChecks('rule', doc.fields)];
  for (const glob of globs(doc.fields.paths)) {
    const plain = glob.replace(/\\\[/g, '');
    if (plain.lastIndexOf('[') > plain.lastIndexOf(']')) out.push(warning('glob', `"${glob}" has a "[" that never closes and matches nothing`, { glob }));
  }
  return out;
}

// Split at the commas that are not inside braces: those whose next brace is not a "}". One pass
// from the end, since a lookahead for that brace takes quadratic time on a line of commas.
function splitList(text) {
  const parts = [];
  let closes = false, end = text.length;
  for (let i = text.length - 1; i >= 0; i--) {
    const c = text[i];
    if (c === '}') closes = true;
    else if (c === '{') closes = false;
    else if (c === ',' && !closes) { parts.push(text.slice(i + 1, end)); end = i; }
  }
  parts.push(text.slice(0, end));
  return parts.reverse();
}
const globs = (value) => (Array.isArray(value) ? value.map(String)
  : typeof value === 'string' ? splitList(value).map((s) => s.trim()).filter(Boolean) : []);

// "@docs/git.md" outside code: what a memory file pulls in.
function imports(text) {
  const prose = text.replace(/^```[\s\S]*?(^```|(?![\s\S]))/gm, '').replace(/`[^`\n]*`/g, '');
  return [...prose.matchAll(/(?<=^|[\s(])@((?:\\ |[^\s`"'()<>[\]{}])+)/gm)]
    .map((m) => m[1].replace(/\\ /g, ' ').replace(/[.,;:!?]+$/, ''))
    .filter((p) => p.includes('/') || /\.\w+$/.test(p));
}

function permissionRule(value) {
  const match = typeof value === 'string' && /^([^()\s]+)(?:\(([\s\S]*)\))?$/.exec(value);
  return match ? { tool: match[1], specifier: match[2] } : null;
}

function ruleProblems(list, value) {
  const parsed = permissionRule(value);
  if (!parsed) return [error('rule-malformed', 'a rule is Tool or Tool(specifier): Claude Code skips this one', { list })];
  if (list !== 'allow') return [];
  const { tool, specifier } = parsed;
  const shown = { rule: maskString(value) }; // a rule can carry a token
  if (shellRule(value)) return [warning('allows-all-shell', 'every shell command runs without asking', shown)];
  // "git * main": with only the program before the "*", it stands for the subcommand and its options.
  const star = tool === 'Bash' && typeof specifier === 'string' ? specifier.indexOf('*') : -1;
  if (star >= 0 && specifier.slice(0, star).trim().split(/\s+/).length < 2 && specifier.slice(star + 1).trim()) {
    return [warning('wildcard-early', 'a "*" before the subcommand matches far more commands than it seems to', shown)];
  }
  if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(tool) && specifier === undefined) {
    return [warning('allows-all-edits', `${tool} can change any file without asking`, shown)];
  }
  if (value === 'WebFetch') return [warning('allows-all-fetch', 'any URL can be fetched without asking', shown)];
  if (tool.includes('*') && !/^mcp__[^*]+__/.test(tool)) {
    return [warning('allow-ignored', 'an allow rule cannot use "*" in the tool name: Claude Code skips it', shown)];
  }
  return [];
}

function matcherProblems(event, matcher) {
  if (matcher === undefined || matcher === '' || matcher === '*') return [];
  if (typeof matcher !== 'string') return [error('matcher', 'a matcher is text')];
  if (NO_MATCHER.includes(event)) return [info('matcher-ignored', `${event} has no matcher: it is ignored`, { event })];
  if (!/^[\w ,|-]*$/.test(matcher)) {
    try { new RegExp(matcher); } catch (e) { return [warning('matcher-regex', 'the matcher is not a valid regular expression')]; }
  }
  return [];
}

function handlerProblems(handler, event) {
  if (!isObject(handler)) return [error('hook-shape', 'a hook is an object with a type')];
  const required = Object.prototype.hasOwnProperty.call(HOOK_REQUIRED, handler.type) && HOOK_REQUIRED[handler.type];
  if (!required) return [error('hook-type', `the type is one of ${Object.keys(HOOK_REQUIRED).join(', ')}`)];
  const out = required.filter((f) => typeof handler[f] !== 'string' || !handler[f])
    .map((field) => error('hook-field', `a ${handler.type} hook needs "${field}"`, { field }));
  if (handler.timeout !== undefined && !(handler.timeout > 0)) out.push(warning('value', 'timeout is a number of seconds', { field: 'timeout' }));
  if (handler.if !== undefined && event && !IF_EVENTS.includes(event)) {
    out.push(warning('hook-if-never', `with "if" set, this hook never runs on ${event}`, { event }));
  }
  if (handler.onFailure !== undefined && !oneOf(handler.onFailure, ['continue', 'block'])) {
    out.push(warning('value', 'onFailure is "continue" or "block"', { field: 'onFailure' }));
  }
  return out;
}

// Problems of the whole "hooks" object, outside the single handlers.
function hooksShape(hooks) {
  if (!isObject(hooks)) return [error('hooks-shape', '"hooks" is an object keyed by event')];
  const out = [];
  for (const [event, groups] of Object.entries(hooks)) {
    if (!EVENTS.includes(event)) out.push(warning('hook-event', `unknown hook event "${event}": Claude Code skips it`, { event }));
    if (!Array.isArray(groups) || groups.some((g) => !isObject(g) || !Array.isArray(g.hooks))) {
      out.push(error('hooks-shape', `${event} is a list of { matcher, hooks: [] }`, { event }));
    }
  }
  return out;
}

// A settings document: `scope` is user, project or local.
function settings(value, scope) {
  if (!isObject(value)) return [error('not-object', 'the file must hold a JSON object')];
  const out = [];
  const permissions = value.permissions;
  if (permissions !== undefined && !isObject(permissions)) out.push(error('shape', '"permissions" is an object', { field: 'permissions' }));
  else if (permissions) {
    for (const list of ['allow', 'ask', 'deny']) {
      if (permissions[list] === undefined) continue;
      if (!Array.isArray(permissions[list])) out.push(error('shape', `permissions.${list} is a list`, { field: list }));
      else for (const item of permissions[list]) out.push(...ruleProblems(list, item));
    }
    const mode = permissions.defaultMode;
    if (mode !== undefined && !MODES.includes(mode)) out.push(warning('mode-unknown', `defaultMode is one of ${MODES.join(', ')}`));
    else if ((mode === 'auto' || mode === 'bypassPermissions') && scope !== 'user') {
      out.push(warning('mode-ignored', `"${mode}" has no effect in project settings`, { mode }));
    } else if (mode === 'bypassPermissions') out.push(warning('bypass-mode', 'new sessions run everything without asking'));
  }
  if (value.enableAllProjectMcpServers === true) {
    out.push(warning('mcp-all-approved', 'every server in .mcp.json starts without asking'));
  }
  if (value.skipDangerousModePermissionPrompt === true) out.push(warning('bypass-prompt-skipped', 'bypass mode starts without its warning'));
  if (value.disableAllHooks === true) out.push(info('hooks-disabled', 'disableAllHooks is on: no hook runs'));
  if (value.env !== undefined) {
    if (!isObject(value.env)) out.push(error('shape', '"env" is an object of strings', { field: 'env' }));
    else if (scope === 'project') {
      const secret = Object.entries(value.env).filter(([k, v]) => typeof v === 'string' && v && !v.includes('$') &&
        (isSecretName(k) || maskString(v) !== v)).map(([k]) => k);
      if (secret.length) out.push(warning('committed-secret', `${secret.join(', ')}: a secret in a file meant to be committed`, { names: secret }));
    }
  }
  if (value.hooks !== undefined) out.push(...hooksShape(value.hooks));
  return out;
}

function mcpServer(name, server, scope) {
  if (!isObject(server)) return { transport: 'unknown', problems: [error('mcp-shape', 'a server is an object')] };
  const out = [];
  const transport = server.type === undefined ? 'stdio'
    : Object.prototype.hasOwnProperty.call(TRANSPORTS, server.type) ? TRANSPORTS[server.type] : 'unknown';
  if (RESERVED_SERVERS.includes(name)) out.push(error('mcp-reserved', `"${name}" is a built-in server name: Claude Code skips it`));
  else if (!/^[\w-]+$/.test(name)) out.push(warning('mcp-name', 'use only letters, numbers, "-" and "_" in a server name'));
  if (server.type === undefined && server.url !== undefined) out.push(error('mcp-url-without-type', 'a "url" needs "type": "http", "sse" or "ws"'));
  else if (transport === 'unknown') out.push(error('mcp-type', 'the type is stdio, http, sse or ws'));
  else {
    const field = transport === 'stdio' ? 'command' : 'url';
    if (typeof server[field] !== 'string' || !server[field]) out.push(error('mcp-field', `a ${transport} server needs "${field}"`, { field }));
  }
  if (server.args !== undefined && !(Array.isArray(server.args) && server.args.every((a) => typeof a === 'string'))) {
    out.push(error('mcp-field', '"args" is a list of strings', { field: 'args' }));
  }
  const spaced = [], literal = [];
  const look = (field, value) => { if (typeof value === 'string' && value !== value.trim()) spaced.push(field); };
  ['command', 'url'].forEach((f) => look(f, server[f]));
  (Array.isArray(server.args) ? server.args : []).forEach((a, i) => look(`args.${i}`, a));
  for (const map of ['env', 'headers']) {
    if (server[map] === undefined) continue;
    if (!isObject(server[map]) || Object.values(server[map]).some((v) => typeof v !== 'string')) {
      out.push(error('mcp-field', `"${map}" is an object of strings`, { field: map }));
      continue;
    }
    for (const [key, v] of Object.entries(server[map])) {
      look(`${map}.${key}`, v);
      look(`${map}.${key}`, key);
      if (v && !v.includes('$') && !hasPlaceholder(v) && (isSecretName(key) || maskString(v) !== v)) literal.push(`${map}.${key}`);
    }
  }
  if (spaced.length) out.push(warning('mcp-whitespace', `leading or trailing spaces in ${spaced.join(', ')}`, { fields: spaced }));
  if (scope === 'project' && literal.length) {
    out.push(warning('committed-secret', `${literal.join(', ')}: a secret in a file meant to be committed; use \${VAR}`, { names: literal }));
  }
  return { transport, problems: out };
}

// Problems of a whole document of a given kind. `name` is the file or folder name.
function check(kind, text, { name = '', scope = 'project' } = {}) {
  if (kind === 'memory') return sizes(kind, text);
  if (kind === 'skill' || kind === 'command' || kind === 'agent' || kind === 'rule') {
    const doc = frontmatter.parse(text);
    const found = kind === 'agent' ? agent(doc) : kind === 'rule' ? rule(doc) : skillLike(kind, doc, name);
    return [...found, ...sizes(kind, text)];
  }
  if (kind !== 'settings' && kind !== 'mcp') return [];
  let value;
  try { value = JSON.parse(text.replace(/^\ufeff/, '')); }
  catch (e) { return [jsonProblem(text)]; }
  if (kind === 'mcp') {
    if (!isObject(value) || (value.mcpServers !== undefined && !isObject(value.mcpServers))) {
      return [error('shape', '.mcp.json holds { "mcpServers": { } }')];
    }
    return Object.entries(value.mcpServers || {}).flatMap(([server, config]) =>
      mcpServer(server, config, scope).problems.map((p) => Object.assign(p, { params: Object.assign({ server }, p.params) })));
  }
  const handlers = isObject(value) && isObject(value.hooks) ? Object.entries(value.hooks).flatMap(([event, groups]) =>
    (Array.isArray(groups) ? groups : []).flatMap((g) => (isObject(g) && Array.isArray(g.hooks)
      ? [...matcherProblems(event, g.matcher), ...g.hooks.flatMap((h) => handlerProblems(h, event))] : []))) : [];
  return [...settings(value, scope), ...handlers];
}

// Line and column of the first syntax error, without quoting the file.
function jsonProblem(text) {
  try { require('./json').parse(text); }
  catch (e) { return Object.assign(error('invalid-json', e.message), { line: e.line, column: e.column }); }
  return error('invalid-json', 'not valid JSON');
}

module.exports = {
  check, jsonProblem, settings, mcpServer, handlerProblems, matcherProblems, permissionRule, imports, toolList, boolean, globs,
  error, warning, info, isObject, EVENTS, MODES, RESERVED_SERVERS
};
