'use strict';
// Start an agent (or a plain shell) in a new tmux session, through lib/run-agent.sh.
const fsp = require('fs').promises;
const P = require('path');
const crypto = require('crypto');
const { HttpError } = require('./http');
const { findAgentFiles, agentEnv, HEADER } = require('./agent-access');
const { createAgentTrust } = require('./agent-trust');

const MCP_FILE = 'mcp.json'; // holds the session's token, as env/ does: never in the arguments
const WRAPPER = P.join(__dirname, 'run-agent.sh');

// ghostdev can watch another user's tmux (as root, through runuser), but agents, worktrees and
// hook files would then belong to the wrong user.
function assertCanLaunch(cfg) {
  if (cfg.canLaunch) return;
  throw new HttpError(501, 'workspaces need the ghostdev server and tmux to run as the same user ' +
    '(GHOSTDEV_TMUX_USER names another one)', { code: 'workspace.tmuxUser', params: {} });
}

// `settings` for this session only, in the one --settings '{...}' the CLI takes: folder trust
// (agent-trust.js) may have put it there already.
// `at`: how many of argv name the program (node and a script are two).
function addSettings(argv, settings, at = 1) {
  const i = argv.indexOf('--settings');
  if (i < 0) { argv.splice(at, 0, '--settings', JSON.stringify(settings)); return; }
  argv[i + 1] = JSON.stringify(Object.assign(JSON.parse(argv[i + 1]), settings));
}

// Windows, where the session host starts the agent itself (desktop/host/README.md, Windows):
// what it cannot do yet is refused here, with a reason, instead of a session that
// starts and prints an error nobody reads.
// - standard input from a file (an agent whose prompt goes in on stdin);
// - a batch file (an npm-installed CLI is `name.cmd`) with an argument cmd.exe would read as
//   more than text. The host quotes an argument only when it has a space, a tab or a quote,
//   and cmd.exe splits the line again by rules of its own: "%" and "!" expand even inside
//   quotes, a quote ends them, and outside quotes & | < > ^ are commands. A prompt is where
//   such characters come from.
const BATCH_FILE = /\.(cmd|bat)[. ]*$/i;
const batchUnsafe = (value) => /[%!"\x00-\x1f\x7f]/.test(value) || (!value.includes(' ') && /[&|<>^]/.test(value));

// - a command line longer than Windows takes: CreateProcess stops at 32,767 characters, program,
//   options and prompt together, and what does not fit is a session that ends as it starts.
//   Counted as the host writes it: quotes around an argument, a backslash before each quote
//   (and room for the ones doubled before it).
const WIN_COMMAND_LINE = 32767;
const commandLineLength = (argv) => argv.reduce((n, value) => n + value.length + (value.match(/["\\]/g) || []).length + 3, 0);

function assertWindowsLaunch(agent, argv, stdin) {
  if (commandLineLength(argv) > WIN_COMMAND_LINE) {
    throw new HttpError(400, `${agent.name} cannot be started with a prompt this long on Windows (a command line holds ${WIN_COMMAND_LINE} characters): start it with a shorter one and send the rest in the session`,
      { code: 'agent.commandTooLong', params: { agent: agent.name, max: WIN_COMMAND_LINE } });
  }
  if (typeof stdin === 'string') {
    throw new HttpError(501, `${agent.name} takes its prompt on standard input, which does not work on Windows yet: start it without a prompt`,
      { code: 'agent.stdinUnsupported', params: { agent: agent.name } });
  }
  if (argv.length && BATCH_FILE.test(argv[0]) && argv.some(batchUnsafe)) {
    throw new HttpError(400, `${agent.name} is a batch file (${P.win32.basename(argv[0])}), and the prompt or an option has a character that cmd.exe cannot take (%, !, ", &, |, <, >, ^ or a line break): start it without a prompt and type it in the session`,
      { code: 'agent.batchArgument', params: { agent: agent.name, command: P.win32.basename(argv[0]) } });
  }
}

// guard: { nice, oom, prefix } of the agent (guard/index.js), or null.
async function writeLaunchDir(dir, { cwd, label, env, argv, stdin, setup, mcp, guard = null }) {
  await fsp.rm(dir, { recursive: true, force: true });
  await fsp.mkdir(P.join(dir, 'env'), { recursive: true, mode: 0o700 });
  await fsp.mkdir(P.join(dir, 'argv'), { mode: 0o700 });
  const write = (name, value) => fsp.writeFile(P.join(dir, name), value, { mode: 0o600 });
  await Promise.all([
    write('cwd', cwd),
    write('label', label),
    ...Object.entries(env).map(([key, value]) => write(P.join('env', key), value)),
    ...argv.map((value, i) => write(P.join('argv', String(i)), value)),
    ...(typeof stdin === 'string' ? [write('stdin', stdin)] : []),
    ...(setup ? [write('setup', setup)] : []),
    ...(mcp ? [write(MCP_FILE, JSON.stringify(mcp))] : []),
    ...(guard ? [write('guard', `${guard.nice || 0} ${guard.oom || 0}\n`)] : [])
  ]);
  if (guard && guard.prefix) {
    await fsp.mkdir(P.join(dir, 'prefix'), { mode: 0o700 });
    await Promise.all(guard.prefix.map((value, i) => write(P.join('prefix', String(i)), value)));
  }
}

// started() is called once a new session exists, so that the next listing includes it.
function createLauncher({ cfg, tmux, launches, hookSettings, resolvePath, baseUrl, accountFor = () => ({ account: null, env: {}, settings: null }), started = () => {}, guard = null, platform = process.platform }) {
  const trust = createAgentTrust({ cfg });
  let isWorktree = () => true;
  let isHome = () => false;
  let hasMcp = () => null;

  // agent: { id, name, detect }; command(settingsFile, { pluginDir, trustedDir }) -> { argv, stdin, conversation }
  // options: { permission, model, account } the agent was started with, kept to start it again
  // alike; { conversation, resumed, was } when it continues an earlier session (restore.js). accountFor(agentId, account, { model, trustedDir }) -> { account, env, settings } (accounts.js; providers/index.js for the agent of a model provider).
  async function start(asked) {
    assertCanLaunch(cfg);
    const { workspaceId, cwd } = asked;
    const taken = (await tmux.list()).map((s) => s.name);
    const write = await writer(asked);

    for (let attempt = 0; ; attempt++) {
      const session = launches.reserve(workspaceId, taken);
      try {
        const { record, dir, shared } = await write(session);
        launches.put(record); // before the agent runs, so that its first hook is accepted
        record.paneId = tmux.launch
          ? await tmux.launch(session, { dir, cwd, env: shared })
          : await tmux.newSession(session, ['bash', '-l', WRAPPER, dir], { cwd, env: shared });
        launches.patch(session, { paneId: record.paneId });
        started();
        return record;
      } catch (e) {
        await launches.remove(session);
        const duplicate = /duplicate session/i.test(e.stderr || '') || (e instanceof HttpError && e.extra && e.extra.code === 'session.exists');
        if (attempt >= 3 || !duplicate) {
          if (e instanceof HttpError) throw e;
          throw new HttpError(500, `could not start the session: ${e.stderr || e.message}`, { code: 'session.startFailed', params: { detail: e.stderr || e.message } });
        }
        taken.push(session);
      }
    }
  }

  // The same for a terminal that is open already, `paneId` of `session`: whoever asked runs what is
  // in the folder there (bin/ghostdev, "agent start"). -> { record, dir }
  async function startIn({ session, paneId, ...asked }) {
    assertCanLaunch(cfg);
    const { record, dir } = await (await writer(asked))(session);
    launches.put(Object.assign(record, { paneId }));
    return { record, dir };
  }

  // -> write(session): the record of a session, and its launch folder with the environment (the key
  // of a model provider is in there), the arguments and the hooks.
  async function writer({ workspaceId, agent, cwd, command, setup, prompted = false, options = {} }) {
    const path = await resolvePath();
    const files = await findAgentFiles(cfg.env);
    // A worktree ghostdev made, or a folder of its own that holds only what it wrote there.
    const trustedDir = isHome(workspaceId, cwd) ? (trust.enabled ? cwd : null) : isWorktree(workspaceId, cwd) ? await trust.resolveWorktree(cwd) : null;

    return async (session) => {
      const signedIn = await accountFor(agent.id, options.account, { model: options.model || null, trustedDir });
      const record = {
        session, workspaceId, agent: agent.id, detect: agent.detect, token: crypto.randomBytes(24).toString('base64url'), agentToken: crypto.randomBytes(24).toString('base64url'),
        created: 0, argc: 0, paneId: null, exitCode: null, claudeSessionId: options.conversation || null, usage: null, prompted,
        permission: options.permission || null, model: options.model || null, account: signedIn.account,
        turned: !!options.resumed // whether its conversation has anything in it
      };
      if (options.was && options.was.length) record.was = options.was;
      const settingsFile = agent.detect === 'claude-hooks' ? await hookSettings.write(record, cwd, signedIn.settings) : null;
      const dir = launches.runDir(session);
      const mcpFile = P.join(dir, MCP_FILE);
      // A path that a batch file cannot take must not keep the agent from starting.
      const mcpFor = hasMcp(workspaceId);
      const wantsMcp = !!mcpFor && !(platform === 'win32' && batchUnsafe(mcpFile));
      const url = `${baseUrl()}/agent/mcp`;
      const { argv, stdin, conversation } = await command(settingsFile, { pluginDir: files.skillDir, trustedDir, mcpFile: wantsMcp ? mcpFile : null, mcpUrl: url, mcpAsked: mcpFor === 'asked', indexFile: files.skillDir ? P.join(files.skillDir, 'AGENTS.md') : null });
      if (conversation) record.claudeSessionId = conversation;
      if (signedIn.settings && !settingsFile) addSettings(argv, signedIn.settings, agent.start ? agent.start.length : 1);
      if (platform === 'win32') assertWindowsLaunch(agent, argv, stdin);
      const shared = { GHOSTDEV_SESSION: session, GHOSTDEV_WORKSPACE: workspaceId, GHOSTDEV_API: baseUrl() };
      const mcp = wantsMcp ? { mcpServers: { ghostdev: Object.assign({ type: 'http', url, httpUrl: url, headers: { [HEADER]: record.agentToken } }, agent.mcpEntry) } } : null; // httpUrl: Qwen Code's name for it
      await writeLaunchDir(dir, {
        cwd, label: agent.name, argv, stdin, setup, mcp, guard: guard && guard.launchOptions(session, agent.id),
        env: Object.assign({}, agent.startEnv, signedIn.env, agentEnv({ url: baseUrl(), workspaceId, token: record.agentToken, path, files, stateDir: cfg.stateDir }), shared)
      });
      Object.assign(record, { created: Date.now(), argc: argv.length, command: argv[0] || '' });
      return { record, dir, shared };
    };
  }

  return { start, startIn, setWorktreeCheck: (fn) => { isWorktree = fn; }, setHomeCheck: (fn) => { isHome = fn; }, setMcpCheck: (fn) => { hasMcp = fn; } };
}

module.exports = { createLauncher, addSettings, assertCanLaunch, assertWindowsLaunch };
