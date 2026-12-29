'use strict';
// Everything is configured through environment variables (see .env.example).
const fs = require('fs');
const os = require('os');
const P = require('path');
const { inside, realpathSoft } = require('./paths');

// Worktrees must be inside the files root so the file explorer can show them.
function worktreesDir(env, filesRoot, stateDir) {
  if (env.GHOSTDEV_WORKTREES_DIR) return realpathSoft(env.GHOSTDEV_WORKTREES_DIR);
  const preferred = realpathSoft(P.join(stateDir, 'worktrees'));
  return inside(filesRoot, preferred) ? preferred : P.join(filesRoot, '.ghostdev-worktrees');
}

function loadConfig(env) {
  const root = env.GHOSTDEV_FILES_ROOT || os.homedir();
  let filesRoot;
  try { filesRoot = fs.realpathSync(root); } catch (e) { filesRoot = P.resolve(root); }
  const maxUp = Number(env.GHOSTDEV_MAX_UPLOAD_MB);
  const stateDir = P.resolve(env.GHOSTDEV_STATE_DIR || P.join(os.homedir(), '.ghostdev'));
  const tmuxUser = env.GHOSTDEV_TMUX_USER || '';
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

module.exports = { loadConfig };
