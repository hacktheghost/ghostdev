// Pure logic of the harness manager: what a change would let agents do, how form values become
// patch operations, and finding a hook again after its file moved on. No DOM; unit-tested.

export const HOOK_EVENTS = ['PreToolUse', 'PostToolUse', 'UserPromptSubmit', 'Stop', 'SubagentStop', 'SessionStart',
  'SessionEnd', 'Notification', 'PermissionRequest', 'PermissionDenied', 'PreCompact', 'PostCompact', 'PostToolUseFailure',
  'PostToolBatch', 'Setup', 'InstructionsLoaded', 'UserPromptExpansion', 'PreSkillShellCommand', 'MessageDisplay',
  'SubagentStart', 'TaskCreated', 'TaskCompleted', 'StopFailure', 'Interrupt', 'TeammateIdle', 'ConfigChange',
  'CwdChanged', 'DirectoryAdded', 'FileChanged', 'WorktreeCreate', 'WorktreeRemove', 'PreModelSwitch',
  'PostModelSwitch', 'Elicitation', 'ElicitationResult'];
export const NO_MATCHER = new Set(['UserPromptSubmit', 'PostToolBatch', 'Stop', 'TeammateIdle', 'TaskCreated',
  'TaskCompleted', 'WorktreeCreate', 'WorktreeRemove', 'MessageDisplay', 'CwdChanged']);
export const IF_EVENTS = new Set(['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionRequest', 'PermissionDenied', 'PreSkillShellCommand']);
export const HOOK_TYPES = ['command', 'http', 'mcp_tool', 'prompt', 'agent'];
export const MODES = ['default', 'manual', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions'];

const COMMON = ['timeout', 'statusMessage', 'if'];
export const TYPE_FIELDS = {
  command: ['command', 'args', 'async'],
  http: ['url', 'headers', 'allowedEnvVars'],
  mcp_tool: ['server', 'tool', 'input'],
  prompt: ['prompt', 'model'],
  agent: ['prompt', 'model'],
};

const MODE_RANK = { plan: 0, dontAsk: 0, default: 1, manual: 1, acceptEdits: 2, auto: 3, bypassPermissions: 4 };
export const widensMode = (from, to) => (MODE_RANK[to || 'default'] ?? 1) > (MODE_RANK[from || 'default'] ?? 1);

// A rule that lets a whole kind of tool through.
export const allowsEverything = (rule) => /^(\*|(Bash|PowerShell)(\((\*{1,2}|:\*|\*:\*)?\))?|(Edit|Write|MultiEdit|NotebookEdit)(\(\*{0,2}\))?|WebFetch(\(\*?\))?)$/.test(String(rule).trim());

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const list = (v) => (Array.isArray(v) ? v : []);
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const added = (before, after) => list(after).filter((x) => !list(before).some((y) => same(x, y)));

function parse(text) {
  try {
    const value = JSON.parse(String(text || '{}').replace(/^\ufeff/, ''));
    return isObject(value) ? value : null;
  } catch (e) {
    return null;
  }
}

// What one hook handler runs, in one line.
export function handlerText(h) {
  if (!isObject(h)) return String(h);
  if (h.type === 'http') return String(h.url || '');
  if (h.type === 'mcp_tool') return `${h.server || ''} ${h.tool || ''}`.trim();
  if (h.type === 'prompt' || h.type === 'agent') return String(h.prompt || '');
  return [h.command, ...list(h.args)].filter((x) => x !== undefined).join(' ');
}

export function serverText(s) {
  if (!isObject(s)) return String(s);
  if (s.url) return String(s.url);
  return [s.command, ...list(s.args)].filter((x) => x !== undefined && x !== '').join(' ');
}

function handlers(settings) {
  const out = [];
  for (const [event, groups] of Object.entries(isObject(settings.hooks) ? settings.hooks : {})) {
    for (const group of list(groups)) {
      for (const handler of list(group?.hooks)) out.push({ event, matcher: group.matcher || '', handler });
    }
  }
  return out;
}

const HELPERS = ['statusLine', 'apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport', 'otelHeadersHelper'];
const fact = (code, value, danger = false) => ({ code, value, danger });

// What saving `after` over `before` newly allows, runs or stops guarding. Settings and .mcp.json.
export function jsonFacts(beforeText, afterText) {
  const after = parse(afterText);
  if (!after) return [];
  const before = parse(beforeText) || {};
  const out = [];
  const pb = isObject(before.permissions) ? before.permissions : {};
  const pa = isObject(after.permissions) ? after.permissions : {};
  for (const rule of added(pb.allow, pa.allow)) out.push(fact('allow', rule, allowsEverything(rule)));
  for (const rule of added(pa.deny, pb.deny)) out.push(fact('undeny', rule));
  for (const rule of added(pa.ask, pb.ask)) out.push(fact('unask', rule));
  if (widensMode(pb.defaultMode, pa.defaultMode)) out.push(fact('mode', pa.defaultMode || 'default', pa.defaultMode === 'bypassPermissions'));
  for (const dir of added(pb.additionalDirectories, pa.additionalDirectories)) out.push(fact('dir', dir));
  if (after.enableAllProjectMcpServers === true && before.enableAllProjectMcpServers !== true) out.push(fact('mcpAll', '', true));
  for (const name of added(before.enabledMcpjsonServers, after.enabledMcpjsonServers)) out.push(fact('mcpApprove', name));
  for (const name of added(after.disabledMcpjsonServers, before.disabledMcpjsonServers)) out.push(fact('mcpUnreject', name));
  if ((before.disableAllHooks === true) !== (after.disableAllHooks === true)) out.push(fact(after.disableAllHooks === true ? 'hooksOff' : 'hooksOn', ''));
  const hb = handlers(before);
  const ha = handlers(after);
  for (const h of added(hb, ha)) out.push(fact('hookRun', `${h.event}${h.matcher ? ` (${h.matcher})` : ''}: ${handlerText(h.handler)}`));
  for (const h of added(ha, hb)) out.push(fact('hookStop', `${h.event}${h.matcher ? ` (${h.matcher})` : ''}: ${handlerText(h.handler)}`));
  const eb = isObject(before.env) ? before.env : {};
  for (const [key, value] of Object.entries(isObject(after.env) ? after.env : {})) if (!same(eb[key], value)) out.push(fact('env', key));
  for (const key of HELPERS) {
    if (after[key] === undefined || same(before[key], after[key])) continue;
    out.push(fact('helper', `${key}: ${typeof after[key] === 'string' ? after[key] : after[key]?.command || JSON.stringify(after[key])}`));
  }
  if (after.skipDangerousModePermissionPrompt === true && before.skipDangerousModePermissionPrompt !== true) out.push(fact('bypassPrompt', '', true));
  if (before.sandbox?.enabled === true && after.sandbox?.enabled !== true) out.push(fact('sandboxOff', '', true));
  for (const command of added(before.sandbox?.excludedCommands, after.sandbox?.excludedCommands)) out.push(fact('sandboxSkip', command));
  const sb = isObject(before.mcpServers) ? before.mcpServers : {};
  for (const [name, server] of Object.entries(isObject(after.mcpServers) ? after.mcpServers : {})) {
    if (!same(sb[name], server)) out.push(fact(server?.url ? 'connect' : 'start', `${name}: ${serverText(server)}`));
  }
  return out;
}

// The frontmatter keys of a markdown item, each with its raw lines.
export function frontmatterOf(text) {
  const block = /^\ufeff?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(\r?\n|$)/.exec(String(text || ''));
  const out = {};
  let key = null;
  for (const line of block ? block[1].split(/\r?\n/) : []) {
    const start = /^([A-Za-z][\w-]*)[ \t]*:(.*)$/.exec(line);
    if (start) { key = start[1]; out[key] = start[2].trim(); } else if (key && /^(\s|-)/.test(line)) out[key] += `\n${line.trim()}`;
  }
  return out;
}

const tools = (value) => String(value || '').replace(/^\[|\]$/g, '').split(/\n|,(?![^()]*\))/)
  .map((s) => s.replace(/^-\s*/, '').trim().replace(/^["']|["']$/g, '')).filter(Boolean);

function inlineCommands(text) {
  const out = [];
  for (const m of String(text || '').matchAll(/(^|[^`\w])!`([^`\n]+)`/g)) out.push(m[2]);
  for (const m of String(text || '').matchAll(/^```!.*\n([\s\S]*?)^```/gm)) out.push(m[1].trim());
  return out;
}

// The same for skills, commands and subagents: their frontmatter and inline commands.
export function markdownFacts(kind, beforeText, afterText) {
  if (!['skill', 'command', 'agent'].includes(kind)) return [];
  const before = frontmatterOf(beforeText);
  const after = frontmatterOf(afterText);
  const out = [];
  for (const rule of added(tools(before['allowed-tools']), tools(after['allowed-tools']))) out.push(fact('tool', rule, allowsEverything(rule)));
  if (kind === 'agent') {
    if (before.tools && !after.tools) out.push(fact('allTools', ''));
    else if (after.tools) for (const tool of added(before.tools === undefined ? tools(after.tools) : tools(before.tools), tools(after.tools))) out.push(fact('agentTool', tool, allowsEverything(tool)));
    if (after.permissionMode && widensMode(before.permissionMode, after.permissionMode)) {
      out.push(fact('agentMode', after.permissionMode, after.permissionMode === 'bypassPermissions'));
    }
  }
  if (after.hooks !== undefined && after.hooks !== before.hooks) out.push(fact('frontHooks', ''));
  if (after.mcpServers !== undefined && after.mcpServers !== before.mcpServers) out.push(fact('frontMcp', ''));
  if (kind !== 'agent') for (const command of added(inlineCommands(beforeText), inlineCommands(afterText))) out.push(fact('inline', command));
  return out;
}

export const factsFor = (kind, before, after) => (kind === 'settings' || kind === 'mcp' ? jsonFacts(before, after) : markdownFacts(kind, before, after));

// Where a hook is now, by what it is rather than by the index it had.
export function findHook(text, event, matcher, handler) {
  const value = parse(text);
  const found = [];
  list(value?.hooks?.[event]).forEach((group, g) => {
    if ((group?.matcher || '') !== (matcher || '')) return;
    list(group?.hooks).forEach((h, i) => { if (same(h, handler)) found.push({ group: g, index: i }); });
  });
  return found;
}

export const lines = (text) => String(text || '').split('\n').map((s) => s.trim()).filter(Boolean);

const jsonOrText = (text) => { try { return JSON.parse(text); } catch (e) { return text; } };

// Form state -> hook handler. Rows are [{key, value, kept, original}].
export function handlerFromForm(f) {
  const out = { type: f.type };
  const put = (key, value) => { if (value !== undefined && value !== '' && !(Array.isArray(value) && !value.length)) out[key] = value; };
  if (f.type === 'command') { put('command', f.command.trim()); put('args', lines(f.args)); if (f.async) out.async = true; }
  if (f.type === 'http') {
    put('url', f.url.trim());
    const headers = Object.fromEntries(f.headers.filter((r) => r.key.trim()).map((r) => [r.key.trim(), r.kept && r.value === '' ? r.original : r.value]));
    if (Object.keys(headers).length) out.headers = headers;
    put('allowedEnvVars', lines(f.allowedEnvVars));
  }
  if (f.type === 'mcp_tool') {
    put('server', f.server.trim());
    put('tool', f.tool.trim());
    // An untouched value keeps its type: the text "1" stays text.
    const input = Object.fromEntries(f.input.filter((r) => r.key.trim()).map((r) => [r.key.trim(), r.value === r.originalText ? r.original : jsonOrText(r.value)]));
    if (Object.keys(input).length) out.input = input;
  }
  if (f.type === 'prompt' || f.type === 'agent') { put('prompt', f.prompt); put('model', f.model.trim()); }
  if (String(f.timeout).trim()) out.timeout = Number(f.timeout);
  put('statusMessage', f.statusMessage.trim());
  if (IF_EVENTS.has(f.event)) put('if', f.if.trim());
  return out;
}

// Only the fields the form manages: anything else in the hook stays as it is. `original` is what
// the form produced before anything was typed, so an untouched field is never rewritten.
export function hookPatch(original, next) {
  const keys = new Set(['type', ...COMMON, ...(TYPE_FIELDS[next.type] || [])]);
  if (original.type !== next.type) for (const key of TYPE_FIELDS[original.type] || []) keys.add(key);
  const patch = {};
  const empty = (v) => v === undefined || v === false || (Array.isArray(v) && !v.length);
  for (const key of keys) {
    if (empty(next[key]) && empty(original[key])) continue;
    if (next[key] === undefined) { if (original[key] !== undefined) patch[key] = null; } else if (!same(original[key], next[key])) patch[key] = next[key];
  }
  return patch;
}

// Form state -> mcp.set server. `before` is the inventory entry, or null for a new server.
export function serverFromForm(before, f, markers) {
  const out = {};
  const stdio = f.transport === 'stdio';
  if (!before || before.transport !== f.transport) {
    if (!stdio) out.type = f.transport;
    else if (before?.type !== undefined) out.type = null;
  }
  // A field left as it was filled in is not sent at all, whatever it looked like in the file.
  const text = (key, raw) => {
    const old = before ? markers.show(before[key] || '') : '';
    const value = raw.trim();
    if (raw !== old && value !== old) out[key] = value === '' ? (before && before[key] !== undefined ? null : undefined) : markers.hide(value);
  };
  if (stdio) {
    text('command', f.command);
    const old = list(before?.args).map((a) => markers.show(a));
    const args = lines(f.args);
    if (f.args !== old.join('\n') && !same(args, old)) out.args = args.length ? args.map(markers.hide) : before?.args !== undefined ? null : undefined;
  } else text('url', f.url);
  for (const key of stdio ? ['env'] : ['headers']) {
    const old = Object.keys(before?.[key] || {});
    const rows = f[key].filter((r) => r.key.trim());
    const changed = rows.length !== old.length || rows.some((r) => !r.kept || r.value !== '');
    if (!changed) continue;
    const map = Object.fromEntries(rows.map((r) => [r.key.trim(), r.kept && r.value === '' ? { set: true } : r.value]));
    out[key] = rows.length ? map : old.length ? null : undefined;
  }
  const timeout = String(f.timeout).trim() ? Number(f.timeout) : undefined;
  if (timeout !== before?.timeout) out.timeout = timeout === undefined ? null : timeout;
  if (!!f.alwaysLoad !== !!before?.alwaysLoad) out.alwaysLoad = f.alwaysLoad ? true : null;
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined));
}
