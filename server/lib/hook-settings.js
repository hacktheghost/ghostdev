'use strict';
// The per-session `claude --settings` file: hooks and status line that report to this server.
const fsp = require('fs').promises;
const os = require('os');
const P = require('path');
const { logLimited } = require('./util');
const { HttpError } = require('./http');
const { checkName } = require('./terminal');
const { WIN_DEVICE } = require('./paths');
const { READ_COMMANDS, FREE_COMMANDS, EXACT_READ_COMMANDS, CREW_COMMANDS } = require('./agent-access');
const { tools } = require('./capabilities');

// SessionStart does not support http hooks, so it posts through bin/ghostdev-hook.
const HTTP_EVENTS = ['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionRequest',
  'PermissionDenied', 'Notification', 'Stop', 'StopFailure', 'Interrupt', 'SubagentStart', 'SubagentStop', 'SessionEnd'];

const shellQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const WIN_CMD_UNSAFE = /[%!"\x00-\x1f\x7f]/;
const winCommand = (override, fallback, session) => {
  if (!override) return `${fallback} ${session}`;
  if (WIN_CMD_UNSAFE.test(override)) throw Object.assign(new Error(`${fallback}: unsafe character in override path`), { code: 'EARGUNSAFE' });
  return `"${String(override).replace(/\\+$/, '$&$&')}" ${session}`;
};

// Where a process on this machine reaches the server.
function loopbackBase(bind, port) {
  const host = !bind || bind === '0.0.0.0' || bind === '::' || bind === 'localhost' ? '127.0.0.1' : bind.includes(':') ? `[${bind}]` : bind;
  return `http://${host}:${port}`;
}

// A script of bin/: the one named by its variable, the one next to this server, the installed one.
async function findBin(name, override) {
  const candidates = [override, P.join(__dirname, '..', '..', 'bin', name), `/usr/local/bin/${name}`];
  for (const file of candidates.filter(Boolean)) {
    try { if ((await fsp.stat(file)).isFile()) return P.resolve(file); } catch (e) { /* next */ }
  }
  return null;
}

// The main checkout of the repository holding `dir` (`dir` itself outside one). A worktree's
// ".git" is a file pointing at <main>/.git/worktrees/<name>.
async function mainCheckout(dir) {
  for (let cur = dir; cur !== P.dirname(cur); cur = P.dirname(cur)) {
    const dot = P.join(cur, '.git');
    const stat = await fsp.stat(dot).catch(() => null);
    if (!stat) continue;
    if (stat.isDirectory()) return cur;
    try {
      const gitDir = P.resolve(cur, (await fsp.readFile(dot, 'utf8')).replace(/^gitdir:/, '').trim());
      const common = P.resolve(gitDir, (await fsp.readFile(P.join(gitDir, 'commondir'), 'utf8')).trim());
      return P.basename(common) === '.git' ? P.dirname(common) : cur;
    } catch (e) { return cur; } // a submodule
  }
  return dir;
}

// Project settings that may define a status line for a session in `dir`, strongest first, as
// Claude Code 2.1.358 resolves them: local settings of the main checkout, then the folder's.
async function projectSettingsFiles(dir) {
  const at = (root, name) => P.join(root, '.claude', name);
  const root = await mainCheckout(dir);
  return [...new Set([at(root, 'settings.local.json'), at(dir, 'settings.local.json'), at(dir, 'settings.json')])];
}

// The effective status line's options (padding etc.) are kept; only its command is wrapped.
async function statusLineOptions(env, projectFiles) {
  const home = env.CLAUDE_CONFIG_DIR || P.join(env.HOME || os.homedir(), '.claude');
  for (const file of [...projectFiles, P.join(home, 'settings.json')]) {
    try {
      const { statusLine } = JSON.parse(await fsp.readFile(file, 'utf8'));
      if (!statusLine) continue;
      const keep = {};
      for (const key of ['padding', 'refreshInterval', 'hideVimModeIndicator']) {
        if (statusLine[key] !== undefined) keep[key] = statusLine[key];
      }
      return keep;
    } catch (e) { /* missing or unreadable: the next one */ }
  }
  return {};
}

function createHookSettings({ cfg, baseUrl, platform = process.platform }) {
  const dir = P.join(cfg.stateDir, 'hooks');
  const files = (session) => ({
    settings: P.join(dir, `${session}.json`),
    hook: P.join(dir, `${session}.hook.json`),
    // No longer written. A session started before the SessionStart hook was bin/ghostdev-hook
    // still runs `curl -K` on this file, so it stays until that session is removed.
    curl: P.join(dir, `${session}.curl`),
    statusline: P.join(dir, `${session}.statusline.json`)
  });

  // Who may run CREW_COMMANDS without asking: any of these predicates says so for a workspace.
  const crewWorkspaces = new Set();
  const inCrew = (workspaceId) => [...crewWorkspaces].some((fn) => {
    try { return fn(workspaceId) === true; } catch (e) { logLimited('crew-access', e); return false; }
  });
  // More commands a module lets the sessions of some workspaces run without asking:
  // fn(workspaceId) -> a list of `ghostdev` commands, or nothing.
  const extraCommands = new Set();
  const extraFor = (workspaceId) => [...extraCommands].flatMap((fn) => {
    try { const list = fn(workspaceId); return Array.isArray(list) ? list.filter((c) => typeof c === 'string' && /^[a-z][a-z -]{0,40}$/.test(c)) : []; }
    catch (e) { logLimited('extra-commands', e); return []; }
  });
  // A trailing ":*" stops at a word boundary, and Claude Code checks every part of a compound
  // command on its own, so a rule never lets another command through behind "&&", ";" or "|".
  const rules = (commands) => commands.flatMap((c) => [`Bash(ghostdev ${c})`, `Bash(ghostdev ${c}:*)`]);

  // `cwd` is where Claude will start: its project settings are chained into the status line.
  // `more`: settings of the agent itself, such as a model provider's (providers/index.js).
  async function write({ session, token, workspaceId }, cwd, more = null) {
    // Validate here too: `session` is interpolated unquoted into Windows hook commands.
    checkName(session);
    const win = platform === 'win32';
    if (win && WIN_DEVICE.test(session)) throw new HttpError(400, 'invalid session name', { code: 'session.badName', params: {} });
    const f = files(session);
    const base = baseUrl();
    const url = `${base}/hooks/claude?s=${encodeURIComponent(session)}`;
    const headers = { 'X-Ghostdev-Hook': token };
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    const put = (file, text) => fsp.writeFile(file, text, { mode: 0o600 });

    // POSIX: absolute paths, quoted for the shell that runs the hook. Windows: the bare command
    // on PATH (or a quoted override from GHOSTDEV_*_BIN), reading GHOSTDEV_STATE_DIR.
    const command = (bin, name, file) => (win ? winCommand(bin === name ? null : bin, name, session)
      : `${shellQuote(process.execPath)} ${shellQuote(bin)} ${name === 'ghostdev-hook' ? '--meta ' : ''}${shellQuote(file)}`);
    const hooks = {};
    const hookBin = win ? (cfg.env.GHOSTDEV_HOOK_BIN || 'ghostdev-hook') : await findBin('ghostdev-hook', cfg.env.GHOSTDEV_HOOK_BIN);
    if (hookBin) {
      await put(f.hook, JSON.stringify({ url, token }));
      hooks.SessionStart = [{ hooks: [{ type: 'command', command: command(hookBin, 'ghostdev-hook', f.hook), timeout: 5 }] }];
    } else logLimited('hook', 'bin/ghostdev-hook not found: the start of a session will not be reported');
    for (const event of HTTP_EVENTS) hooks[event] = [{ hooks: [{ type: 'http', url, headers, timeout: 5 }] }];
    const free = [...READ_COMMANDS, ...FREE_COMMANDS, ...(inCrew(workspaceId) ? CREW_COMMANDS : []), ...extraFor(workspaceId)];
    // The tool of a command that runs without asking does too (modules/mcp-hub/own-tools.js).
    const freeTools = tools.filter((t) => t.commands.every((c) => free.includes(c) || EXACT_READ_COMMANDS.includes(c))).map((t) => `mcp__ghostdev__${t.name}`);
    const allow = [...new Set(rules(free).concat(EXACT_READ_COMMANDS.map((c) => `Bash(ghostdev ${c})`), freeTools))];
    const settings = Object.assign({}, more, { hooks, permissions: Object.assign({}, more && more.permissions, { allow }) });

    const bin = win ? (cfg.env.GHOSTDEV_STATUSLINE_BIN || 'ghostdev-statusline') : await findBin('ghostdev-statusline', cfg.env.GHOSTDEV_STATUSLINE_BIN);
    if (bin) {
      const projectSettings = cwd ? await projectSettingsFiles(cwd) : [];
      await put(f.statusline, JSON.stringify({ url: `${base}/hooks/statusline?s=${encodeURIComponent(session)}`, token, projectSettings }));
      settings.statusLine = Object.assign(await statusLineOptions(cfg.env, projectSettings), {
        type: 'command', command: command(bin, 'ghostdev-statusline', f.statusline)
      });
    } else logLimited('statusline', 'bin/ghostdev-statusline not found: context and usage will not be reported');

    await put(f.settings, JSON.stringify(settings, null, 1));
    return f.settings;
  }

  const remove = (session) => Promise.all(Object.values(files(session)).map((file) => fsp.rm(file, { force: true }).catch(() => {})));

  return { write, remove, files, allowCrewCommandsWhen: (fn) => { crewWorkspaces.add(fn); }, allowCommandsWhen: (fn) => { extraCommands.add(fn); } };
}

module.exports = { createHookSettings, loopbackBase, HTTP_EVENTS };
