'use strict';
// Which way to install or update an agent CLI on this machine, and what stands in the way.
// Pure: everything about the machine comes in `facts` (facts.js gathers them; the tests write
// them for all three platforms).
//
// facts: {
//   platform, arch, musl, home, env,           env: only the folders `lands` names
//   dirs: { npm, cli, nodeBin, bins },         ghostdev's own folders (own-tools.js)
//   tools: { curl: path|null, ... },           what is on the PATH of the sessions
//   node: { version }|null, npm: { version, prefix, writable }|null,
//   engines: range|null,                       of the package's newest release
//   runtime: { version }|null,                 ghostdev's own Node, when it is there
//   privateNode: { major, mb }|null,           the one that would be downloaded; null: none for this machine
//   net: { registry, vendor }                  true, false, or null (not asked, or behind a proxy)
//   proxy: text|null, freeMb: number|null, policy: text|null, path: [folders],
//   copies: [{ path, kind, prefix, manager }], every copy on PATH, the one that runs first
//   problem: { code }|null,                    why the present copy cannot run
//   sessions: [names]                          sessions running this agent
// }
const { CATALOG } = require('./catalog');
const { satisfies } = require('./engines');

const RUNTIME_MB = 260; // Node unpacked, and its archive while it is unpacked
const SELF_COMMAND = /^(npm|npm\.cmd)\s/;

const quote = (value, win) => {
  const text = String(value);
  if (win) return /^[A-Za-z0-9_:./\\-]+$/.test(text) ? text : `'${text.replace(/'/g, "''")}'`;
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`;
};

const major = (version) => parseInt(String(version || ''), 10);
const lineFor = (value, win) => (typeof value === 'string' ? value : (value && value[win ? 'win32' : 'posix']) || null);

// "~" and %NAME% in a landing folder. Null when the variable is not set.
function expand(dir, facts) {
  if (!dir) return null;
  let missing = false;
  const out = dir.replace(/^~/, () => facts.home).replace(/%([A-Za-z()0-9]+)%/g, (m, name) => (facts.env || {})[name] || ((missing = true), ''));
  return missing ? null : out;
}

const samePath = (a, b, win) => {
  const key = (p) => { const s = String(p).replace(/[\\/]+$/, ''); return win ? s.replace(/\//g, '\\').toLowerCase() : s; };
  return key(a) === key(b);
};

// The npm command line. where: 'npm' (its own global folder), 'prefix' or 'private'.
function npmCommand(entry, facts, where, prefix) {
  const win = facts.platform === 'win32';
  // On Windows plain `npm` is npm.ps1 in PowerShell, which the default policy refuses to run.
  const parts = [win ? 'npm.cmd' : 'npm', 'install', '-g'];
  if (prefix) parts.push('--prefix', quote(prefix, win));
  parts.push(...(entry.npmArgs || []));
  const npmMajor = where === 'private' ? 0 : major(facts.npm && facts.npm.version);
  if (entry.scripts && npmMajor >= 12) parts.push(win ? `'--allow-scripts=${entry.npm}'` : `--allow-scripts=${entry.npm}`);
  // Quoted in PowerShell: a bare "@name" is a splat there.
  parts.push(win ? `'${entry.npm}@latest'` : `${entry.npm}@latest`);
  const line = parts.join(' ');
  if (where !== 'private') return line;
  const dir = facts.dirs.nodeBin;
  return win ? `$env:PATH = '${dir.replace(/'/g, "''")};' + $env:PATH; ${line}` : `PATH=${quote(dir, false)}:"$PATH" ${line}`;
}

// { ok, node: 'ok'|'old'|'missing' } for what runs on the machine's own Node.
function nodeState(facts, range) {
  if (!facts.node) return 'missing';
  return range && satisfies(facts.node.version, range) === false ? 'old' : 'ok';
}

// Every way that exists for this agent here, best first: { method, command, dir, why: [findings] }.
// `why` holds what makes it unusable; empty means it can be used.
function waysToInstall(def, entry, facts) {
  const win = facts.platform === 'win32';
  const sep = win ? '\\' : '/';
  const range = facts.engines || entry.engines || null;
  const node = nodeState(facts, range);
  const nodeFinding = node === 'old' ? { code: 'nodeTooOld', params: { have: facts.node.version, need: range } }
    : node === 'missing' ? { code: 'nodeMissing', params: { need: range || '' } } : null;
  const missing = (tool) => ({ code: 'toolMissing', params: { tool } });
  const ways = [];

  const vendor = () => {
    if (!entry.vendor) return;
    let command = lineFor(entry.vendor.command, win) || lineFor(def.setup.install, win);
    if (!command || SELF_COMMAND.test(command)) return;
    const why = [];
    if (win) {
      if (/^winget\b/.test(command)) { if (!facts.tools.winget) why.push(missing('winget')); } else if (!facts.tools.powershell) why.push(missing('powershell'));
    } else {
      if (/^curl -fsSL /.test(command) && !facts.tools.curl) {
        // These installers download with either; only the first step names curl.
        if (facts.tools.wget) command = command.replace(/^curl -fsSL /, 'wget -qO- ');
        else why.push(missing('curl'));
      }
      if (/\|\s*bash$/.test(command) && !facts.tools.bash) why.push(missing('bash'));
      for (const tool of entry.vendor.needs || []) if (!facts.tools[tool]) why.push(missing(tool));
    }
    if (entry.vendor.musl === false && facts.musl) why.push({ code: 'muslUnsupported', params: {} });
    if (entry.vendor.node && nodeFinding) why.push(nodeFinding);
    if (entry.vendor.node && !nodeFinding && !facts.npm) why.push(missing('npm'));
    if (facts.net.vendor === false) why.push({ code: 'hostUnreachable', params: { host: entry.vendor.host } });
    ways.push({ method: /^winget\b/.test(command) ? 'winget' : 'vendor', command, dir: expand(lineFor(entry.vendor.lands, win), facts), why });
  };

  const npm = () => {
    if (!entry.npm || (win && entry.npmWindows === false)) return;
    const offline = facts.net.registry === false ? [{ code: 'registryUnreachable', params: {} }] : [];
    const system = [nodeFinding, facts.npm || nodeFinding ? null : missing('npm')].filter(Boolean);
    const prefix = facts.npm && facts.npm.prefix;
    const locked = facts.npm && !facts.npm.writable ? [{ code: 'prefixNotWritable', params: { dir: prefix } }] : [];
    ways.push({ method: 'npm', command: npmCommand(entry, facts, 'npm', null), dir: prefix ? (win ? prefix : prefix + sep + 'bin') : null, why: [...system, ...locked, ...offline] });
    ways.push({ method: 'npm-user', command: npmCommand(entry, facts, 'prefix', facts.dirs.npm), dir: win ? facts.dirs.npm : facts.dirs.npm + sep + 'bin', why: [...system, ...offline] });
    const none = facts.runtime || facts.privateNode ? [] : [{ code: 'noPrivateNode', params: { arch: facts.arch } }];
    ways.push({
      method: 'npm-private', command: facts.dirs.nodeBin ? npmCommand(entry, facts, 'private', facts.dirs.cli) : null, dir: facts.dirs.bins[0], why: [...none, ...offline],
      needsRuntime: !facts.runtime || satisfies(facts.runtime.version, range) === false
    });
  };
  for (const kind of entry.prefer) (kind === 'vendor' ? vendor : npm)();
  return ways;
}

// The way that keeps the copy sessions run now current, or null: then it is an installation.
function wayToUpdate(def, entry, facts, ways) {
  const current = facts.copies[0];
  if (!current || facts.problem) return null;
  const win = facts.platform === 'win32';
  const by = (method) => ways.find((w) => w.method === method) || null;
  const own = lineFor(def.setup.update, win);
  switch (current.kind) {
    case 'private': return by('npm-private');
    case 'prefix': return by('npm-user');
    case 'npm': {
      const npm = by('npm');
      if (!npm) break;
      if (facts.npm && facts.npm.prefix && samePath(facts.npm.prefix, current.prefix, win)) return npm;
      // The copy belongs to another npm (another nvm version, say): name its folder.
      const why = npm.why.filter((f) => f.code !== 'prefixNotWritable');
      if (!current.writable) why.push({ code: 'prefixNotWritable', params: { dir: current.prefix } });
      return Object.assign({}, npm, { command: npmCommand(entry, facts, 'prefix', current.prefix), dir: null, why });
    }
    case 'brew': if (entry.brew) return { method: 'brew', command: `brew upgrade ${entry.brew}`, dir: null, why: facts.tools.brew ? [] : [{ code: 'toolMissing', params: { tool: 'brew' } }] }; break;
    case 'winget': if (entry.winget) return { method: 'winget', command: `winget upgrade ${entry.winget}`, dir: null, why: facts.tools.winget ? [] : [{ code: 'toolMissing', params: { tool: 'winget' } }] }; break;
    case 'manager':
      if (entry.npm && current.manager === 'volta') return { method: 'manager', command: `volta install ${entry.npm}@latest`, dir: null, why: [] };
      if (entry.npm && current.manager === 'bun') return { method: 'manager', command: `bun install -g ${entry.npm}@latest`, dir: null, why: [] };
      break;
    default:
  }
  // The vendor's own copy, or one nobody can place: its updater, when it documents one.
  return own && !SELF_COMMAND.test(own) ? { method: 'self', command: own, dir: null, why: [] } : null;
}

/**
 * { agent, action, method, command, dir, needsRuntime, blocked, findings, others, docs }, or null
 * when nothing is documented for this system. A finding is { code, level, params, solved }:
 * level 'block' (cannot work), 'warn' or 'info'; solved: the chosen way already avoids it.
 * `method` asks for one of the ways instead of the best one.
 */
function planSetup(def, action, facts, { method = null } = {}) {
  const entry = CATALOG[def.id];
  if (!entry || !def.setup) return null;
  const win = facts.platform === 'win32';
  const ways = waysToInstall(def, entry, facts);
  const update = action === 'update' ? wayToUpdate(def, entry, facts, ways) : null;
  // opencode documents no updater: nothing is made up for a copy that cannot be placed.
  if (action === 'update' && !update && !facts.problem && facts.copies[0] && facts.copies[0].kind === 'unknown' && !lineFor(def.setup.update, win)) return null;
  const all = update ? [update, ...ways.filter((w) => w !== update && w.method !== update.method)] : ways;
  if (!all.length) return null;
  const usable = all.filter((w) => !w.why.length);
  const chosen = (method && all.find((w) => w.method === method)) || usable[0] || all[0];

  const findings = [];
  const add = (code, level, params = {}, solved = false) => {
    if (!findings.some((f) => f.code === code && JSON.stringify(f.params) === JSON.stringify(params))) findings.push({ code, level, params, solved });
  };
  for (const f of chosen.why) add(f.code, 'block', f.params);
  // What the better-placed ways failed on: the reason this one was chosen.
  for (const way of all.slice(0, all.indexOf(chosen))) for (const f of way.why) add(f.code, 'info', f.params, true);

  const need = entry.mb + (chosen.needsRuntime ? RUNTIME_MB : 0);
  if (facts.freeMb !== null && facts.freeMb < need) add('diskLow', 'warn', { free: facts.freeMb, need });
  if (facts.proxy) add('proxy', 'info', { proxy: facts.proxy });
  if (action === 'update' && facts.sessions.length) add(win ? 'inUseWindows' : 'inUse', 'warn', { sessions: facts.sessions.join(', '), count: facts.sessions.length });
  const inOwn = facts.dirs.bins.some((d) => chosen.dir && samePath(d, chosen.dir, win));
  if (chosen.dir && !inOwn && !facts.path.some((d) => samePath(d, chosen.dir, win))) add('notOnPath', 'info', { dir: chosen.dir });
  // Another copy: which one sessions will run afterwards depends on the order of PATH.
  const other = chosen !== update && facts.copies.find((c) => !(chosen.method === 'npm-private' && c.kind === 'private') && !(chosen.method === 'npm-user' && c.kind === 'prefix'));
  if (other && chosen.dir) {
    const rank = (dir) => { const i = facts.path.findIndex((d) => samePath(d, dir, win)); return i < 0 ? Infinity : i; };
    const folder = other.path.replace(/[\\/][^\\/]*$/, '');
    if (!samePath(folder, chosen.dir, win)) {
      const wins = inOwn || rank(chosen.dir) < rank(folder);
      add(wins ? 'replacesCopy' : 'shadowedBy', wins ? 'info' : 'warn', { path: other.path, dir: chosen.dir });
    }
  } else if (chosen === update && facts.copies.length > 1) {
    add('otherCopies', 'info', { path: facts.copies[0].path, others: facts.copies.slice(1).map((c) => c.path).join(', ') });
  }
  if (win && entry.vendor && entry.vendor.admin === 'win32' && chosen.method === 'vendor') add('needsAdmin', 'warn');
  if (win && /^npm/.test(chosen.method)) {
    if (/^(Restricted|AllSigned|Undefined)$/i.test(facts.policy || '')) add('execPolicy', 'info', { policy: facts.policy, command: def.command });
    add('cmdShim', 'info', { command: def.command });
  }
  if (inOwn) add('ghostdevOnly', 'info', { dir: chosen.dir });

  return {
    agent: def.id, action, method: chosen.method, command: chosen.command, dir: chosen.dir,
    needsRuntime: chosen.needsRuntime && facts.privateNode ? facts.privateNode : null,
    blocked: findings.some((f) => f.level === 'block'), findings,
    others: usable.filter((w) => w !== chosen).map((w) => w.method), docs: entry.docs
  };
}

module.exports = { planSetup, expand, samePath };
