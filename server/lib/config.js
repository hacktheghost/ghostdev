'use strict';
// Everything is configured through environment variables (see .env.example).
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const P = require('path');
const { inside, realpathSoft } = require('./paths');

function realUserHome({ userHome } = {}) {
  const given = typeof userHome === 'function' ? userHome() : userHome;
  if (given) return given;
  try { return os.userInfo().homedir; } catch (e) { return ''; }
}

// Which tmux socket to talk to (`default`, a `-L` name, or a `-S` path). The user's own
// ~/.ghostdev keeps the default tmux server; any other state directory gets a stable private
// `gd-<hash>` socket so a test or dev server never shares sessions with the live product.
function resolveTmuxSocket(env = {}, stateDir, options = {}) {
  const explicit = String(env.GHOSTDEV_TMUX_SOCKET || '').trim();
  if (explicit) return explicit;
  const fallbackHome = env.HOME || env.USERPROFILE || os.homedir();
  const defDir = realpathSoft(P.join(realUserHome(options) || fallbackHome, '.ghostdev'));
  const curDir = realpathSoft(stateDir || P.join(fallbackHome, '.ghostdev'));
  const same = (options.platform || process.platform) === 'win32'
    ? curDir.toLowerCase() === defDir.toLowerCase()
    : curDir === defDir;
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
  try { filesRoot = fs.realpathSync(root); } catch (e) { filesRoot = P.resolve(root); }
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
    label: env.GHOSTDEV_NODE_LABEL || os.hostname(),
    showPublicIp: (env.GHOSTDEV_SHOW_PUBLIC_IP || 'true') !== 'false',
    tmuxUser,
    tmuxSocket,
    tmuxSocketName: env.GHOSTDEV_TERMINAL === 'host' ? null : tmuxSocketName(tmuxSocket),
    // Reading another user's tmux works as root; starting agents as that user does not.
    canLaunch: !(tmuxUser && tmuxUser !== 'root' && process.getuid && process.getuid() === 0),
    filesEnabled: (env.GHOSTDEV_FILES_ENABLED || 'true') !== 'false',
    filesRw: (env.GHOSTDEV_FILES_READONLY || 'false') !== 'true',
    filesRoot,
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
