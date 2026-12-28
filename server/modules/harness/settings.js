'use strict';
// Typed edits of settings files and .mcp.json. Each splices only what it changes, so unknown keys,
// their order and the formatting stay as they were.
const json = require('./json');
const validate = require('./validate');

const { isObject, permissionRule, EVENTS, MODES, RESERVED_SERVERS } = validate;
const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const isText = (v) => typeof v === 'string' && v.length <= 20000 && !v.includes('\0');
const TYPES = {
  text: isText,
  texts: (v) => Array.isArray(v) && v.length <= 200 && v.every(isText),
  map: (v) => isObject(v) && Object.keys(v).length <= 200 && Object.values(v).every(isText),
  object: isObject,
  number: (v) => Number.isFinite(v) && v > 0,
  flag: (v) => typeof v === 'boolean'
};
const HOOK_FIELDS = {
  type: 'text', command: 'text', args: 'texts', url: 'text', headers: 'map', allowedEnvVars: 'texts', server: 'text',
  tool: 'text', input: 'object', prompt: 'text', model: 'text', timeout: 'number', async: 'flag', asyncRewake: 'flag',
  shell: 'text', statusMessage: 'text', if: 'text', once: 'flag', onFailure: 'text'
};
const SERVER_FIELDS = { type: 'text', command: 'text', args: 'texts', url: 'text', env: 'map', headers: 'map', timeout: 'number', alwaysLoad: 'flag' };

function operations(fail) {
  const bad = (message, field, code = 'harness.op') => { throw fail(400, message, Object.assign({ code }, field && { field })); };
  const read = (text) => JSON.parse(text.replace(/^\ufeff/, ''));
  const objectAt = (value, name) => {
    if (value !== undefined && !isObject(value)) bad(`"${name}" is not an object in this file: fix it in the editor`, name, 'harness.shape');
    return value || {};
  };
  const listAt = (value, name) => {
    if (value !== undefined && !Array.isArray(value)) bad(`"${name}" is not a list in this file: fix it in the editor`, name, 'harness.shape');
    return value || [];
  };
  const fields = (given, table, name, nullable) => {
    if (!isObject(given)) bad(`${name} must be an object`, name);
    for (const [key, value] of Object.entries(given)) {
      if (!has(table, key)) bad(`unknown field "${key}"`, `${name}.${key}`);
      if (value === null && nullable) continue;
      // env and headers also take { set: true }: keep the stored value.
      const kept = table === SERVER_FIELDS && table[key] === 'map' && isObject(value)
        ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, isObject(v) && v.set === true ? '' : v])) : value;
      if (!TYPES[table[key]](kept)) bad(`"${key}" has the wrong type`, `${name}.${key}`);
    }
  };
  const errorsOf = (problems, field) => {
    const first = problems.find((p) => p.severity === 'error');
    if (first) bad(first.message, field, `harness.${first.code}`);
  };

  // --- permissions
  const listName = (op) => (['allow', 'ask', 'deny'].includes(op.list) ? op.list : bad('list is allow, ask or deny', 'list'));
  function rulesOf(text, list) {
    const permissions = objectAt(read(text).permissions, 'permissions');
    return listAt(permissions[list], `permissions.${list}`);
  }
  const permission = {
    'permission.add'(text, op) {
      const list = listName(op), rules = rulesOf(text, list);
      if (!isText(op.rule) || !permissionRule(op.rule)) bad('a rule is Tool or Tool(specifier)', 'rule', 'harness.rule-malformed');
      return rules.includes(op.rule) ? text : json.push(text, ['permissions', list], op.rule);
    },
    'permission.remove'(text, op) {
      const list = listName(op), rules = rulesOf(text, list);
      if (!rules.includes(op.rule)) bad('that rule is not in the file', 'rule', 'harness.rule-missing');
      for (let i = rules.length - 1; i >= 0; i--) if (rules[i] === op.rule) text = json.remove(text, ['permissions', list, i]);
      return text;
    },
    'permission.defaultMode'(text, op) {
      objectAt(read(text).permissions, 'permissions');
      if (op.mode === null) return json.remove(text, ['permissions', 'defaultMode']);
      if (!MODES.includes(op.mode)) bad(`mode is one of ${MODES.join(', ')}`, 'mode');
      return json.set(text, ['permissions', 'defaultMode'], op.mode);
    }
  };

  // --- hooks
  const eventOf = (op) => (EVENTS.includes(op.event) ? op.event : bad('unknown hook event', 'event', 'harness.hook-event'));
  const matcherOf = (matcher) => {
    if (matcher === undefined || matcher === null || matcher === '') return undefined;
    return isText(matcher) && matcher.length <= 500 ? matcher : bad('matcher is text', 'matcher');
  };
  const sameMatcher = (a, b) => (a === '*' ? '' : a || '') === (b === '*' ? '' : b || '');
  const groupsOf = (text, event) => listAt(objectAt(read(text).hooks, 'hooks')[event], `hooks.${event}`);

  function locate(text, op) {
    // Existing events Claude Code does not know can still be edited and removed.
    if (typeof op.event !== 'string') bad('event is required', 'event');
    const groups = groupsOf(text, op.event), group = groups[op.group];
    const handler = isObject(group) && Array.isArray(group.hooks) ? group.hooks[op.index] : undefined;
    if (!Number.isInteger(op.group) || !Number.isInteger(op.index) || handler === undefined) {
      bad('there is no such hook in this file', 'index', 'harness.hook-missing');
    }
    return { groups, group, handler };
  }

  function addHook(text, event, matcher, handler) {
    const groups = groupsOf(text, event);
    const at = groups.findIndex((g) => isObject(g) && Array.isArray(g.hooks) && sameMatcher(g.matcher, matcher));
    if (at >= 0) return json.push(text, ['hooks', event, at, 'hooks'], handler);
    return json.push(text, ['hooks', event], matcher === undefined ? { hooks: [handler] } : { matcher, hooks: [handler] });
  }

  function removeHook(text, op) {
    const { groups, group } = locate(text, op);
    if (group.hooks.length > 1) return json.remove(text, ['hooks', op.event, op.group, 'hooks', op.index]);
    if (groups.length > 1) return json.remove(text, ['hooks', op.event, op.group]);
    const events = Object.keys(read(text).hooks);
    return json.remove(text, events.length > 1 ? ['hooks', op.event] : ['hooks']);
  }

  const hook = {
    'hook.add'(text, op) {
      const event = eventOf(op), matcher = matcherOf(op.matcher);
      fields(op.hook, HOOK_FIELDS, 'hook');
      errorsOf([...validate.matcherProblems(event, matcher), ...validate.handlerProblems(op.hook, event)], 'hook');
      return addHook(text, event, matcher, op.hook);
    },
    'hook.replace'(text, op) {
      const { group, handler } = locate(text, op);
      const patch = op.hook === undefined ? {} : op.hook;
      fields(patch, HOOK_FIELDS, 'hook', true);
      const merged = Object.assign({}, isObject(handler) ? handler : {});
      for (const [key, value] of Object.entries(patch)) {
        if (value === null) delete merged[key]; else merged[key] = value;
      }
      errorsOf(validate.handlerProblems(merged, op.event), 'hook');
      const at = ['hooks', op.event, op.group, 'hooks', op.index];
      if (!isObject(handler)) text = json.set(text, at, merged);
      else {
        for (const [key, value] of Object.entries(patch)) {
          if (value === null) text = json.remove(text, [...at, key]);
          else if (!same(handler[key], value)) text = json.set(text, [...at, key], value);
        }
      }
      if (op.matcher === undefined) return text;
      const matcher = matcherOf(op.matcher);
      if (sameMatcher(group.matcher, matcher)) return text;
      errorsOf(validate.matcherProblems(op.event, matcher), 'matcher');
      if (group.hooks.length === 1) {
        const where = ['hooks', op.event, op.group, 'matcher'];
        return matcher === undefined ? json.remove(text, where) : json.set(text, where, matcher);
      }
      // The other hooks of the group keep their matcher: this one moves.
      return addHook(removeHook(text, op), op.event, matcher, merged);
    },
    'hook.remove': removeHook,
    'hooks.disableAll'(text, op) {
      if (op.value === null) return json.remove(text, ['disableAllHooks']);
      if (typeof op.value !== 'boolean') bad('value is true, false or null', 'value');
      return json.set(text, ['disableAllHooks'], op.value);
    }
  };

  // --- MCP servers
  const serverName = (op) => (typeof op.name === 'string' && /^[\w-]{1,64}$/.test(op.name) && !RESERVED_SERVERS.includes(op.name)
    ? op.name : bad('a server name has letters, numbers, "-" and "_", and is not a built-in one', 'name', 'harness.mcp-name'));
  const serversOf = (text) => objectAt(read(text).mcpServers, 'mcpServers');
  const remote = (server) => server.type !== undefined && server.type !== 'stdio';

  // Changes one server, key by key so that what is not mentioned stays.
  function writeServer(text, name, before, after) {
    if (!before) return json.set(text, ['mcpServers', name], after);
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      const at = ['mcpServers', name, key];
      if (!has(after, key)) text = json.remove(text, at);
      else if (same(before[key], after[key])) continue;
      else if ((key === 'env' || key === 'headers') && isObject(before[key]) && isObject(after[key])) {
        for (const entry of new Set([...Object.keys(before[key]), ...Object.keys(after[key])])) {
          if (!has(after[key], entry)) text = json.remove(text, [...at, entry]);
          else if (before[key][entry] !== after[key][entry]) text = json.set(text, [...at, entry], after[key][entry]);
        }
      } else text = json.set(text, at, after[key]);
    }
    return text;
  }

  const mcp = {
    'mcp.set'(text, op) {
      const name = serverName(op), all = serversOf(text);
      fields(op.server, SERVER_FIELDS, 'server', true);
      const before = has(all, name) ? objectAt(all[name], `mcpServers.${name}`) : null;
      const after = Object.fromEntries(Object.entries(before || {}));
      for (const [key, value] of Object.entries(op.server)) {
        if (value === null) { delete after[key]; continue; }
        if (key !== 'env' && key !== 'headers') { after[key] = value; continue; }
        const stored = before && isObject(before[key]) ? before[key] : {};
        after[key] = Object.fromEntries(Object.entries(value).map(([entry, v]) => {
          if (!isObject(v)) return [entry, v];
          if (!has(stored, entry)) bad(`there is no stored value for "${entry}"`, `server.${key}.${entry}`, 'harness.secret');
          return [entry, stored[entry]];
        }));
      }
      // A change of transport drops what only the old one used.
      if (before && remote(before) !== remote(after)) {
        for (const key of remote(after) ? ['command', 'args'] : ['url', 'headers']) if (!has(op.server, key)) delete after[key];
      }
      errorsOf(validate.mcpServer(name, after, 'project').problems, 'server');
      return writeServer(text, name, before, after);
    },
    'mcp.remove'(text, op) {
      if (typeof op.name !== 'string' || !has(serversOf(text), op.name)) bad('there is no such server in this file', 'name', 'harness.mcp-missing');
      return json.remove(text, ['mcpServers', op.name]);
    }
  };

  // Whether a server of .mcp.json may start, as recorded in a settings file.
  const approval = {
    'mcp.approval'(text, op) {
      if (typeof op.name !== 'string' || !/^[\w. -]{1,100}$/.test(op.name)) bad('name is required', 'name');
      if (!['approved', 'rejected', 'ask'].includes(op.value)) bad('value is approved, rejected or ask', 'value');
      for (const [key, listed] of [['enabledMcpjsonServers', 'approved'], ['disabledMcpjsonServers', 'rejected']]) {
        const names = listAt(read(text)[key], key);
        if (op.value === listed) {
          if (!names.includes(op.name)) text = json.push(text, [key], op.name);
        } else for (let i = names.length - 1; i >= 0; i--) if (names[i] === op.name) text = json.remove(text, [key, i]);
      }
      return text;
    }
  };

  return { settings: Object.assign({}, permission, hook, approval), mcp };
}

// Applies `ops` to the text of a settings or .mcp.json file. Placeholders for secrets the client was
// shown are turned back into their values through `vault`.
function patch(text, ops, { kind, vault, fail }) {
  if (!Array.isArray(ops) || !ops.length || ops.length > 100) throw fail(400, 'ops is a list of operations', { code: 'harness.op', field: 'ops' });
  let value;
  try { json.parse(text); value = JSON.parse(text.replace(/^\ufeff/, '')); }
  catch (e) { throw fail(400, 'the file is not valid JSON: fix it in the editor first', { code: 'harness.json', line: e.line, column: e.column }); }
  if (!isObject(value)) throw fail(400, 'the file does not hold a JSON object', { code: 'harness.json' });

  const table = operations(fail)[kind];
  const restore = (v) => (typeof v === 'string' ? vault.restoreValue(v) : Array.isArray(v) ? v.map(restore)
    : isObject(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, restore(x)])) : v);
  for (const op of ops) {
    if (!isObject(op) || !has(table, op.op)) throw fail(400, 'unknown operation for this file', { code: 'harness.op', field: 'ops' });
    let restored;
    try { restored = restore(op); }
    catch (e) { throw e.secret ? fail(400, e.message, { code: 'harness.secret' }) : e; }
    text = table[op.op](text, restored);
  }
  json.parse(text);
  return text;
}

module.exports = { patch };
