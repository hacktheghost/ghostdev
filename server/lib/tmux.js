'use strict';
// The tmux terminal backend (the contract is in terminal.js): one runner (as this user, or through runuser) plus the session commands.
const crypto = require('crypto');
const P = require('path');
const { execFile } = require('child_process');
const { HttpError } = require('./http');
const { cached, logLimited, sleep } = require('./util');
const { cleanEnv } = require('./exec');
const { resolveTmuxSocket, tmuxSocketName, tmuxSocketArgs } = require('./config');
const { SESS_RE, PASTE_UNSAFE, stripAnsi, checkName, validateSend } = require('./terminal');

const SEP = '|~|';
// pane_current_path goes last: a path may contain the separator.
const PANE_FORMAT = ['session_name', 'session_windows', 'session_attached', 'session_created', 'session_activity',
  'window_active', 'pane_active', 'pane_pid', 'pane_id', 'pane_current_command', 'window_activity',
  'pane_width', 'pane_height', 'pane_current_path'].map((f) => `#{${f}}`).join(SEP);

const noServer = (e) => /no server running|error connecting to .*\((?:No such file|Connection refused)|no sessions/i.test(e.stderr || '');
const noTarget = (e) => noServer(e) || /can't find|session not found|no such session|no current target/i.test(e.stderr || '');
// tmux reads a trailing ";" in an argument as a command separator unless it is escaped.
const escapeArg = (a) => (a.endsWith(';') ? a.slice(0, -1) + '\\;' : a);

const TOUCH_KEYS = [['root', 'M-S-WheelUpPane'], ['root', 'M-S-WheelDownPane'], ['root', 'C-M-WheelUpPane'], ['root', 'C-M-WheelDownPane'],
  ...['copy-mode', 'copy-mode-vi'].flatMap((table) => ['M-S-WheelUpPane', 'M-S-WheelDownPane', 'C-M-S-WheelDownPane'].map((key) => [table, key]))];
function hasTouchBindings(listKeys) {
  const bound = new Set();
  for (const line of listKeys.split('\n')) {
    const m = /^bind-key\s+(?:-r\s+)?-T\s+(\S+)\s+(\S+)/.exec(line);
    if (m) bound.add(`${m[1]} ${m[2]}`);
  }
  return TOUCH_KEYS.every(([table, key]) => bound.has(`${table} ${key}`));
}

function createTmux(cfg) {
  const asUser = !cfg.canLaunch;
  const socket = cfg.tmuxSocket || (cfg.stateDir
    ? resolveTmuxSocket(cfg.env || {}, cfg.stateDir)
    : String((cfg.env && cfg.env.GHOSTDEV_TMUX_SOCKET) || '').trim() || 'default');
  const socketArgs = tmuxSocketArgs(socket);
  const socketName = tmuxSocketName(socket);
  // A server started from here hands this environment to every session.
  const env = cleanEnv(cfg.env);
  if (!env.LANG && !env.LC_ALL && !env.LC_CTYPE) env.LANG = 'C.UTF-8';
  if (!env.TERM) env.TERM = 'xterm-256color';

  function run(args, options = {}) {
    // -u: without a UTF-8 locale tmux replaces tabs and "❯" with "_".
    const argv = ['-u', ...(cfg.tmuxArgs || []), ...socketArgs, ...args];
    return new Promise((resolve, reject) => {
      const child = execFile(asUser ? '/usr/sbin/runuser' : 'tmux',
        asUser ? ['-u', cfg.tmuxUser, '--', 'tmux'].concat(argv) : argv,
        { encoding: 'utf8', maxBuffer: 16 << 20, timeout: 10000, env, cwd: options.cwd },
        (err, stdout, stderr) => {
          if (!err) return resolve(stdout);
          err.stderr = String(stderr || '').trim();
          reject(err);
        });
      if (options.input !== undefined) {
        child.stdin.on('error', () => {}); // tmux may exit without reading
        child.stdin.end(options.input);
      }
    });
  }

  // Sessions with their panes, the active pane of the active window first.
  const list = cached(1000, async () => {
    let out = '';
    try { out = await run(['list-panes', '-a', '-F', PANE_FORMAT]); }
    catch (e) { if (!noServer(e)) { logLimited('tmux', e.stderr || e); throw new HttpError(500, 'tmux unavailable', { code: 'session.tmuxUnavailable', params: {} }); } }
    const sessions = new Map();
    for (const line of out.split('\n')) {
      const f = line.split(SEP);
      if (f.length < 14) continue;
      const [name, windows, attached, created, activity, winActive, paneActive, pid, id, cmd, outputAt, width, height] = f;
      if (!sessions.has(name)) {
        sessions.set(name, { name, windows: +windows || 1, attached: +attached > 0, created: +created, activity: +activity, cwd: '', cmd: '', panes: [] });
      }
      const s = sessions.get(name);
      const pane = { pid, id, cmd, outputAt: +outputAt || 0, size: `${width}x${height}` };
      if (winActive === '1' && paneActive === '1') {
        s.cwd = f.slice(13).join(SEP);
        s.cmd = cmd;
        s.panes.unshift(pane);
      } else s.panes.push(pane);
    }
    return [...sessions.values()];
  });

  const capture = async (paneId) => run(['capture-pane', '-p', '-t', paneId]);

  // Visible screens of several panes with one tmux process. Missing panes are left out.
  // A screen reads the same whatever else is asked for with it: with the line end that closes the
  // whole answer left on, the last one differed by a newline from the same screen asked for first,
  // and an agent that had done nothing counted as at work for some seconds.
  async function captureMany(paneIds) {
    const whole = (text) => text.replace(/\n$/, '');
    const result = new Map();
    if (!paneIds.length) return result;
    const mark = `gd-${crypto.randomBytes(6).toString('hex')}:`;
    const args = [];
    paneIds.forEach((id, i) => {
      if (i) args.push(';');
      args.push('display-message', '-p', '-t', id, mark + i, ';', 'capture-pane', '-p', '-t', id);
    });
    try {
      let current = null;
      for (const line of whole(await run(args)).split('\n')) {
        if (line.startsWith(mark)) {
          current = paneIds[Number(line.slice(mark.length))];
          result.set(current, []);
        } else if (current) result.get(current).push(line);
      }
      for (const [id, lines] of result) result.set(id, lines.join('\n'));
    } catch (e) { // one pane vanished and aborted the chain: capture them one by one
      result.clear();
      await Promise.all(paneIds.map(async (id) => {
        try { result.set(id, whole(await capture(id))); } catch (err) { /* gone */ }
      }));
    }
    return result;
  }

  // Run tmux against one session, turning "can't find" into 404. `=` forces exact matching.
  async function onSession(args, options) {
    try { return await run(args, options); }
    catch (e) {
      if (noTarget(e)) throw new HttpError(404, 'no such session', { code: 'session.notFound', params: {} });
      logLimited('tmux', e.stderr || e);
      throw new HttpError(500, 'tmux command failed', { code: 'session.tmuxFailed', params: {} });
    }
  }

  async function has(name) {
    try { await run(['has-session', '-t', '=' + name]); return true; }
    catch (e) { if (noTarget(e)) return false; throw e; }
  }

  // Start a detached session running `argv` and return its pane id. The directory is inherited
  // from the tmux client on purpose: tmux expands "#(command)" in a -c argument.
  // `env` ({NAME: value}) is also set for windows the user opens later; it must not hold secrets.
  async function newSession(name, argv, { cwd, env = {} }) {
    const command = argv.map(escapeArg);
    if (command.length < 2) throw new Error('a command needs at least two arguments to skip the shell');
    const args = ['new-session', '-d', '-s', checkName(name), '-x', '200', '-y', '50', '-P', '-F', '#{pane_id}', '--', ...command];
    for (const [key, value] of Object.entries(env)) args.push(';', 'set-environment', '-t', `=${name}:`, key, escapeArg(value));
    const out = await run(args, { cwd });
    list.invalidate();
    return out.split('\n')[0].trim();
  }

  // The user's own shell in a detached session, as attaching to a new name starts it
  // (config/ghostdev-ttyd), in the folder `cwd`.
  async function newShell(name, { cwd }) {
    try { await run(['new-session', '-d', '-s', checkName(name), '-x', '200', '-y', '50'], { cwd }); }
    catch (e) {
      if (/duplicate session/i.test(e.stderr || '')) throw new HttpError(409, 'session already exists', { code: 'session.exists', params: {} });
      throw e;
    }
    list.invalidate();
  }

  // Put `text` into a pane or session without pressing Enter. One line is typed as keys. Several
  // lines go in as one paste, bracketed when the program asked for that (shells and agent TUIs
  // do): typed, every newline would arrive as Enter and run the line before it. `paste` does the
  // same for one line, for text a program should see as pasted (the path of a pasted image).
  async function insert(target, text, paste = false) {
    if (!paste && !/[\r\n]/.test(text)) return onSession(['send-keys', '-t', target, '-l', '--', escapeArg(text)]);
    const buffer = `gd-${crypto.randomBytes(8).toString('hex')}`;
    const input = text.replace(/\r\n?/g, '\n').replace(PASTE_UNSAFE, '');
    try {
      await onSession(['load-buffer', '-b', buffer, '-'], { input });
      await onSession(['paste-buffer', '-p', '-d', '-b', buffer, '-t', target]);
    } catch (e) {
      await run(['delete-buffer', '-b', buffer]).catch(() => {}); // -d did not get to it
      throw e;
    }
  }

  // With colour and style sequences, to tell typed text from placeholders.
  const captureStyled = (paneId) => run(['capture-pane', '-p', '-e', '-t', paneId]);

  // Type one line into a particular pane and press Enter. False when the pane is gone or the
  // user is scrolling it (copy mode): they are not to be interrupted.
  async function typeInto(paneId, text) {
    const mode = await onSession(['display-message', '-p', '-t', paneId, '#{pane_in_mode}']);
    if (mode.trim() !== '0') return false;
    await insert(paneId, text);
    await sleep(text.length > 500 ? 400 : 150);
    await onSession(['send-keys', '-t', paneId, 'Enter']);
    list.invalidate();
    return true;
  }

  // Session name -> pids of its panes.
  async function panePids() {
    const pids = new Map();
    let out = '';
    try { out = await run(['list-panes', '-a', '-F', '#{session_name}|#{pane_pid}']); }
    catch (e) { if (!noServer(e)) { logLimited('tmux', e.stderr || e); throw new HttpError(500, 'tmux unavailable', { code: 'session.tmuxUnavailable', params: {} }); } }
    for (const line of out.split('\n')) {
      const [name, pid] = line.split('|');
      if (!pid) continue;
      if (!pids.has(name)) pids.set(name, []);
      pids.get(name).push(Number(pid));
    }
    return pids;
  }

  // When the tmux server started, in epoch seconds; null when there is none or it does not say.
  async function serverStarted() {
    try {
      const at = Number((await run(['display-message', '-p', '#{start_time}'])).trim());
      return Number.isFinite(at) && at > 0 ? at : null;
    } catch (e) { return null; }
  }

  // Session name -> when somebody last typed there (epoch seconds), for sessions that are open somewhere.
  async function typedAt() {
    const typed = new Map();
    let out = '';
    try { out = await run(['list-clients', '-F', '#{client_activity}|#{session_name}']); }
    catch (e) { if (!noServer(e)) throw e; }
    for (const line of out.split('\n')) {
      const cut = line.indexOf('|');
      const at = Number(line.slice(0, cut)), name = line.slice(cut + 1);
      if (cut > 0 && at > (typed.get(name) || 0)) typed.set(name, at);
    }
    return typed;
  }

  // Whether this tmux has the bindings of config/tmux.conf that scroll one line for one wheel
  // report of a finger drag (web/js/terminal/scroll-target.js sends them). An install with an
  // older or a changed ~/.tmux.conf, or a tmux server that has not read the new one yet, has not.
  const touchScroll = cached(10000, async () => {
    // Terminals that run something else than tmux (config/ghostdev-ttyd) have no bindings.
    const shell = String((cfg.env && cfg.env.GHOSTDEV_SHELL) || '').trim();
    if (shell && !/^(?:\S*\/)?tmux(?:\s|$)/.test(shell)) return false;
    // list-keys would start a server where none runs.
    if (await serverStarted() === null) return false;
    try { return hasTouchBindings(await run(['list-keys'])); } catch (e) { return false; }
  });

  return {
    kind: 'tmux',
    socket,
    socketName,
    list,
    panePids,
    serverStarted,
    typedAt,
    touchScroll,
    capture,
    captureStyled,
    typeInto,
    captureMany,
    has,
    newSession,
    newShell,
    async peek(s, lines) {
      checkName(s);
      const n = Math.max(1, Math.min(200, parseInt(lines, 10) || 40));
      const out = await onSession(['capture-pane', '-p', '-t', `=${s}:`, '-S', '-200']);
      const all = stripAnsi(out).split('\n');
      while (all.length && !all[all.length - 1].trim()) all.pop();
      return { name: s, text: all.slice(-n).join('\n') };
    },
    // Draw the whole screen again for every client of a session. Nothing is resized, so the
    // program inside is not told. Answers the size tmux has for each client.
    async redraw(s) {
      checkName(s);
      let out = '';
      try { out = await onSession(['list-clients', '-t', '=' + s, '-F', '#{client_width}|#{client_height}|#{client_name}']); }
      catch (e) { if (e.status !== 404) throw e; } // pages ask on their own, also just after a session ended
      const clients = out.split('\n').map((line) => line.split('|')).filter((f) => f.length > 2);
      // One that has just gone is no error.
      await Promise.all(clients.map((f) => run(['refresh-client', '-t', f.slice(2).join('|')]).catch(() => {})));
      return { ok: true, clients: clients.map(([cols, rows]) => ({ cols: Number(cols), rows: Number(rows) })) };
    },
    async kill(s) {
      await onSession(['kill-session', '-t', '=' + checkName(s)]);
      list.invalidate();
      return { ok: true };
    },
    async rename(s, to) {
      checkName(s); checkName(to);
      const name = to.replace(/\./g, '_'); // tmux does not allow "." in session names
      await onSession(['has-session', '-t', '=' + s]);
      if (name !== s) {
        if (await has(name)) throw new HttpError(409, 'session already exists', { code: 'session.exists', params: {} });
        try { await run(['rename-session', '-t', '=' + s, name]); }
        catch (e) {
          if (/duplicate session/i.test(e.stderr)) throw new HttpError(409, 'session already exists', { code: 'session.exists', params: {} });
          throw new HttpError(noTarget(e) ? 404 : 500, 'rename failed', { code: 'session.renameFailed', params: {} });
        }
        list.invalidate();
      }
      return { ok: true, name };
    },
    async send({ s, text, keys, enter, paste }) {
      validateSend({ s, text, keys });
      const target = `=${s}:`;
      const mode = await onSession(['display-message', '-p', '-t', target, '#{session_name}|#{pane_in_mode}']);
      if (mode.trim() === `${s}|1`) await onSession(['send-keys', '-t', target, '-X', 'cancel']); // leave copy mode
      else if (mode.trim() !== `${s}|0`) throw new HttpError(404, 'no such session', { code: 'session.notFound', params: {} }); // display-message doesn't fail
      if (text) await insert(target, text, paste === true);
      if (keys && keys.length) await onSession(['send-keys', '-t', target, '--', ...keys]);
      if (enter === true) {
        // An Enter glued to the text is taken as part of a paste by TUIs such as Claude Code.
        if (text) await sleep(120);
        await onSession(['send-keys', '-t', target, 'Enter']);
      }
      list.invalidate();
      return { ok: true };
    }
  };
}

module.exports = { createTmux, hasTouchBindings, checkName, SESS_RE, resolveTmuxSocket, tmuxSocketName, tmuxSocketArgs };
