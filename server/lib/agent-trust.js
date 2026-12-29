'use strict';
// Folder trust for the agent CLIs that stop at "Do you trust ...?" in every new directory, so a
// session ghostdev starts in one of its own worktrees does not sit waiting for Enter. Both CLIs
// take a documented session-only flag, so nothing in ~/.gemini is ever modified on disk:
//   Gemini CLI       --skip-trust
//   Antigravity CLI  --settings '{"trustedWorkspaces":["<worktree>"]}'
// Nothing outside ghostdev's worktrees directory becomes trusted, and GHOSTDEV_TRUST_WORKTREES=off
// (or false) turns it off. Research: docs/research/antigravity-cli.md. Trade-off: docs/SECURITY.md.
const fs = require('fs');
const P = require('path');
const { confineDir, inside, lstatOrNull } = require('./paths');

const fsp = fs.promises;

function isTrustEnabled(cfg) {
  if (!cfg || !cfg.worktreesDir) return false;
  const raw = cfg.env && cfg.env.GHOSTDEV_TRUST_WORKTREES;
  return !/^(off|false|0)$/i.test(String(raw || '').trim());
}

const commandName = (def) => P.basename(String((def && def.command) || '').replace(/\\/g, '/'))
  .replace(/\.(exe|cmd|bat)$/i, '').toLowerCase();

// Session-only CLI arguments that trust `trustedDir` for `def`, or [].
function trustArgs(def, trustedDir) {
  if (!trustedDir || !def) return [];
  const args = Array.isArray(def.args) ? def.args : [];
  const name = commandName(def);
  if (def.id === 'gemini' || name === 'gemini') {
    return args.includes('--skip-trust') ? [] : ['--skip-trust'];
  }
  if (def.id === 'antigravity' || name === 'agy') {
    return args.some((a) => a === '--settings' || a.startsWith('--settings='))
      ? []
      : ['--settings', JSON.stringify({ trustedWorkspaces: [trustedDir] })];
  }
  return [];
}

function createAgentTrust({ cfg }) {
  const enabled = isTrustEnabled(cfg);

  async function worktreesRoot() {
    try {
      const root = await fsp.realpath(cfg.worktreesDir);
      if (cfg.filesRoot) {
        const filesRoot = await fsp.realpath(cfg.filesRoot).catch(() => cfg.filesRoot);
        if (!inside(filesRoot, root)) return null;
      }
      return root;
    } catch (e) { return null; }
  }

  // Real path of `cwd` when it is a linked git worktree ghostdev created at
  // <worktreesDir>/<project>/<folder>, else null. Never throws.
  async function resolveWorktree(cwd) {
    if (!enabled || typeof cwd !== 'string' || !P.isAbsolute(cwd)) return null;
    const root = await worktreesRoot();
    if (!root) return null;
    let real;
    try { real = await confineDir(root, cwd); } catch (e) { return null; }
    const parts = P.relative(root, real).split(P.sep).filter(Boolean);
    if (parts.length !== 2) return null;
    // Linked git worktrees have a regular .git file; standalone clones have a .git directory.
    const git = await lstatOrNull(P.join(real, '.git')).catch(() => null);
    return git && git.isFile() ? real : null;
  }

  return { enabled, resolveWorktree };
}

module.exports = { createAgentTrust, isTrustEnabled, trustArgs };
