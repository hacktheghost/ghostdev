'use strict';
// Everything is configured through environment variables (see .env.example).
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const P = require('path');
const { execFileSync } = require('child_process');
const { inside, realpathSoft, realpathSync } = require('./paths');
const { authConfig } = require('./auth');
const { createRoots } = require('./roots');

function realUserHome({ userHome } = {}) {
  const given = typeof userHome === 'function' ? userHome() : userHome;
  if (given) return given;
  try { return os.userInfo().homedir; } catch (e) { return ''; }
}

// The home directory of another user, from the system's user database; '' when unknown.
function homeOf(user) {
  if (!/^[A-Za-z_][A-Za-z0-9_.-]*\$?$/.test(user)) return '';
  const field = (text) => {
    for (const line of String(text).split('\n')) {
      const f = line.split(':');
      if (f[0] === user && f.length >= 6 && P.isAbsolute(f[5])) return f[5];
    }
    return '';
  };
  // getent also knows users that are not in /etc/passwd (LDAP, systemd-homed).
  try { return field(execFileSync('getent', ['passwd', user], { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] })); } catch (e) { /* not there */ }
  try { return field(fs.readFileSync('/etc/passwd', 'utf8')); } catch (e) { return ''; }
}

// A server running as root for another user (GHOSTDEV_TMUX_USER) runs every tmux command as
// that user (lib/tmux.js): the tmux server it reads is theirs, and so is the home that counts.
function tmuxUserHome(env, options = {}) {
  const user = String(env.GHOSTDEV_TMUX_USER || '').trim();
  const uid = options.uid !== undefined ? options.uid : (process.getuid ? process.getuid() : -1);
  if (!user || user === 'root' || uid !== 0) return '';
  return (options.homeOf || homeOf)(user) || '';
}

// Which tmux socket to talk to (`default`, a `-L` name, or a `-S` path). The user's own
// ~/.ghostdev keeps the default tmux server; any other state directory gets a stable private
// `gd-<hash>` socket so a test or dev server never shares sessions with the live product.
// "The user" is whoever owns the tmux server: for root reading another user's tmux, that user,
// so a state directory in their home reads their default tmux server and not a derived one.
// Root's own ~/.ghostdev keeps meaning the default server there too, as it always has.
// config/ghostdev-ttyd (tmux_socket) and install/install.sh follow the same rule.
function resolveTmuxSocket(env = {}, stateDir, options = {}) {
  const explicit = String(env.GHOSTDEV_TMUX_SOCKET || '').trim();
  if (explicit) return explicit;
  const fallbackHome = env.HOME || env.USERPROFILE || os.homedir();
  const homes = [tmuxUserHome(env, options), realUserHome(options) || fallbackHome].filter(Boolean);
  const curDir = realpathSoft(stateDir || P.join(fallbackHome, '.ghostdev'));
  const windows = (options.platform || process.platform) === 'win32';
  const same = homes.some((home) => {
    const defDir = realpathSoft(P.join(home, '.ghostdev'));
    return windows ? curDir.toLowerCase() === defDir.toLowerCase() : curDir === defDir;
  });
  if (same) return 'default';
  return 'gd-' + crypto.createHash('sha256').update(curDir).digest('hex').slice(0, 12);
}

// Just the socket name, never a filesystem path, for /healthz and /stats.
function tmuxSocketName(socket) {
  if (!socket || socket === 'default') return 'default';
  return String(socket).split(/[/\\]/).filter(Boolean).pop() || 'default';
}

// CLI flags for `tmux`: none for the default server, `-S` for a path, `-L` for a name.
function tmuxSocketArgs(socket) {
  if (!socket || socket === 'default') return [];
  return /[/\\]/.test(socket) ? ['-S', socket] : ['-L', socket];
}

// Worktrees must be inside the files root so the file explorer can show them.
function worktreesDir(env, filesRoot, stateDir) {
  if (env.GHOSTDEV_WORKTREES_DIR) return realpathSoft(env.GHOSTDEV_WORKTREES_DIR);
  const preferred = realpathSoft(P.join(stateDir, 'worktrees'));
  return inside(filesRoot, preferred) ? preferred : P.join(filesRoot, '.ghostdev-worktrees');
}

function loadConfig(env, options = {}) {
  const home = env.HOME || os.homedir();
  const root = env.GHOSTDEV_FILES_ROOT || home;
  let filesRoot;
  try { filesRoot = realpathSync(root); } catch (e) { filesRoot = P.resolve(root); }
  const maxUp = Number(env.GHOSTDEV_MAX_UPLOAD_MB);
  const stateDir = P.resolve(env.GHOSTDEV_STATE_DIR || P.join(home, '.ghostdev'));
  const tmuxUser = env.GHOSTDEV_TMUX_USER || '';
  const tmuxSocket = resolveTmuxSocket(env, stateDir, options);
  return {
    env,
    port: parseInt(env.GHOSTDEV_STATS_PORT || '9090', 10),
    bind: env.GHOSTDEV_STATS_BIND || '127.0.0.1',
    // The gateway (gateway.js): serve the interface from this folder, without nginx. Off when empty.
    webRoot: env.GHOSTDEV_WEB_ROOT ? P.resolve(env.GHOSTDEV_WEB_ROOT) : '',
    enterKey: env.GHOSTDEV_ENTER_KEY || '',
    // Built-in sign-in (auth.js). Off unless GHOSTDEV_AUTH=password.
    auth: authConfig(env),
    label: env.GHOSTDEV_NODE_LABEL || os.hostname(),
    showPublicIp: (env.GHOSTDEV_SHOW_PUBLIC_IP || 'true') !== 'false',
    tmuxUser,
    tmuxSocket,
    // The configuration a new tmux server starts with; tmux's own rules when not given.
    tmuxArgs: env.GHOSTDEV_TMUX_CONF ? ['-f', env.GHOSTDEV_TMUX_CONF] : [],
    tmuxSocketName: env.GHOSTDEV_TERMINAL === 'host' ? null : tmuxSocketName(tmuxSocket),
    // Reading another user's tmux works as root; starting agents as that user does not.
    canLaunch: !(tmuxUser && tmuxUser !== 'root' && process.getuid && process.getuid() === 0),
    filesEnabled: (env.GHOSTDEV_FILES_ENABLED || 'true') !== 'false',
    filesRw: (env.GHOSTDEV_FILES_READONLY || 'false') !== 'true',
    filesRoot,
    // Every folder the explorer, projects and workspaces may be in: filesRoot and the ones added to it.
    roots: createRoots({ env, filesRoot, stateDir }),
    maxUpload: (maxUp > 0 ? maxUp : 2048) * 1024 * 1024,
    fetchUrl: (env.GHOSTDEV_FETCH_URL || 'true') !== 'false',
    stateDir,
    worktreesDir: worktreesDir(env, filesRoot, stateDir),
    fakeAgent: env.GHOSTDEV_FAKE_AGENT === '1',
    // What to do at startup with agent sessions that died with the machine.
    restoreSessions: ['off', 'ask', 'auto'].includes(env.GHOSTDEV_RESTORE_SESSIONS) ? env.GHOSTDEV_RESTORE_SESSIONS : 'ask',
    loginPath: (env.GHOSTDEV_LOGIN_PATH || 'true') !== 'false',
    hostModule: env.GHOSTDEV_HOST_STATS_MODULE || '',
    pve: {
      enabled: env.GHOSTDEV_PROXMOX_ENABLED === 'true',
      host: env.GHOSTDEV_PROXMOX_HOST || '',
      tokenId: env.GHOSTDEV_PROXMOX_TOKEN_ID || '',
      secret: env.GHOSTDEV_PROXMOX_TOKEN_SECRET || '',
      node: env.GHOSTDEV_PROXMOX_NODE || ''
    }
  };
}

module.exports = { loadConfig, resolveTmuxSocket, tmuxSocketName, tmuxSocketArgs };
