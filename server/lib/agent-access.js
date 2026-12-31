'use strict';
// What agents get inside their sessions (the `ghostdev` CLI, its skill and a per-session
// secret), and how the /agent/* routes recognise that secret.
const fsp = require('fs').promises;
const P = require('path');
const crypto = require('crypto');
const { HttpError } = require('./http');
const { isLocal } = require('./hooks');

const ROOT = P.join(__dirname, '..', '..');
const HEADER = 'x-ghostdev-agent';
// Claude Code runs these without asking: they only read the board. Anything that changes it or
// reaches another agent goes through the permission mode the user chose.
const READ_COMMANDS = ['status', 'peers', 'inbox', 'task list', 'task show', 'checks', 'machine status'];
// Allowed only exactly as written: "crew say" reaches other agents.
// Nor these: one looks up what there is, the others file a proposal that does nothing until the
// user accepts it in the interface, and that the server limits (orchestration/proposals.js).
const FREE_COMMANDS = ['help', 'capabilities', 'crew templates', 'crew proposals', 'crew propose', 'company propose'];
const EXACT_READ_COMMANDS = ['crew', 'crew --json'];
// Also without asking, but only in the sessions of a crew mission whose crew allows it: the
// server itself enforces the limits, approvals and loop protection of these.
const CREW_COMMANDS = ['delegate', 'spawn', 'report', 'crew say', 'crew release', 'task block', 'check', 'checks', 'msg send'];
// The assistant capability: what only the session of the workspace with this role may call
// (/agent/assistant/*, and messages across projects). No route gives a workspace a role; the
// assistant module makes that one workspace itself (workspaces.home).
const ASSISTANT_ROLE = 'assistant';

const digest = (s) => crypto.createHash('sha256').update(String(s)).digest();

async function firstOf(candidates, test) {
  for (const path of candidates.filter(Boolean)) {
    try { if (test(await fsp.stat(path))) return P.resolve(path); } catch (e) { /* next */ }
  }
  return null;
}

// { cli: path of bin/ghostdev or null, skillDir: the Claude Code plugin holding SKILL.md or null }
// Windows: the command is the launcher bin/win/ghostdev.cmd. Its folder goes on the PATH of
// every session (agentEnv), and it also holds the launchers of the hook and the status line,
// each as a batch file (cmd.exe, PowerShell) and as a shell script (Git Bash): bin/ghostdev
// itself is a script for "#!", which Windows cannot start. The desktop application on Linux and
// macOS uses the shell script too (`launcher`): the machine may have no Node but the bundled one.
async function findAgentFiles(env, { platform = process.platform } = {}) {
  const off = env.GHOSTDEV_SKILL_DIR === 'off';
  const launcher = platform !== 'win32' && !!env.GHOSTDEV_DESKTOP_VERSION;
  const cli = await firstOf(platform === 'win32'
    ? [env.GHOSTDEV_CLI_BIN, P.join(ROOT, 'bin', 'win', 'ghostdev.cmd')]
    : [env.GHOSTDEV_CLI_BIN, launcher && P.join(ROOT, 'bin', 'win', 'ghostdev'), P.join(ROOT, 'bin', 'ghostdev'), '/usr/local/bin/ghostdev'], (s) => s.isFile());
  const skill = off ? null : await firstOf(
    [env.GHOSTDEV_SKILL_DIR, P.join(ROOT, 'agent-skill', 'ghostdev')].concat(platform === 'win32' ? [] : ['/usr/local/share/ghostdev/skill'])
      .map((dir) => dir && P.join(dir, 'SKILL.md')), (s) => s.isFile());
  return { cli, launcher, skillDir: skill && P.dirname(skill) };
}

// Environment of a new session. The token must only travel through the private launch
// directory: never through the tmux command line.
function agentEnv({ url, workspaceId, token, path, files, stateDir, platform = process.platform, node = process.execPath }) {
  const env = { PATH: path, GHOSTDEV_URL: url, GHOSTDEV_WS: workspaceId, GHOSTDEV_TOKEN: token };
  // What the launchers of bin/win run the scripts with: the desktop app brings its own Node,
  // and the user's machine may have none on PATH.
  if (platform === 'win32' || files.launcher) env.GHOSTDEV_NODE = node;
  // Where `ghostdev-hook <session>` and `ghostdev-statusline <session>` find the session's files.
  if (stateDir) env.GHOSTDEV_STATE_DIR = stateDir;
  if (files.cli) {
    // Only when it is not found anyway: moving a system directory to the front would change
    // which of the user's tools win.
    const dir = P.dirname(files.cli);
    const same = (a, b) => (platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
    if (!path.split(P.delimiter).some((entry) => same(entry, dir))) env.PATH = `${dir}${P.delimiter}${path}`;
    env.GHOSTDEV_CLI = files.cli;
    env.GHOSTDEV_AGENT_HINT = 'You are running in a ghostdev workspace. `ghostdev capabilities` lists what you can do in it for your user: ' +
      'propose a crew (a team of agents), ask for files or a decision, Telegram, pages, a browser, tasks (`ghostdev --help`).' + (files.skillDir ? ` Instructions: ${P.join(files.skillDir, 'SKILL.md')}` : '');
  }
  if (files.skillDir) env.GHOSTDEV_SKILL = P.join(files.skillDir, 'SKILL.md');
  return env;
}

// Returns auth(req) -> { workspaceId, session }. A token is good only from this machine, while
// its session is known and its workspace is not archived.
function createAgentAuth({ launches, workspaces }) {
  return (req) => {
    if (!isLocal(req)) throw new HttpError(403, 'the agent API is reachable from this machine only', { code: 'agent.notLocal', params: {} });
    const token = req.headers[HEADER];
    let found = null;
    if (typeof token === 'string' && token) {
      const want = digest(token);
      for (const r of launches.all()) if (r.agentToken && crypto.timingSafeEqual(want, digest(r.agentToken))) found = r;
    }
    const ws = found && workspaces.get(found.workspaceId);
    if (!ws || ws.status === 'archived') {
      throw new HttpError(401, 'invalid or expired agent token: this session is not registered with the ghostdev server ' +
        '(its workspace was archived, or the server lost its launch record); start the agent again from its workspace to use ghostdev commands',
        { auth: true, code: 'agent.auth', params: {} });
    }
    return { workspaceId: found.workspaceId, session: found.session, role: ws.role || null };
  };
}

// auth(req) for the routes of the assistant capability: a good token of any other session is
// refused with 403, whatever it asks for.
function requireAssistant(agentAuth) {
  return (req) => {
    const agent = agentAuth(req);
    if (agent.role !== ASSISTANT_ROLE) {
      throw new HttpError(403, 'only the Ghost assistant session may do this', { code: 'agent.capability', params: { capability: ASSISTANT_ROLE } });
    }
    return agent;
  };
}

module.exports = { createAgentAuth, requireAssistant, ASSISTANT_ROLE, findAgentFiles, agentEnv, READ_COMMANDS, FREE_COMMANDS, EXACT_READ_COMMANDS, CREW_COMMANDS, HEADER };
