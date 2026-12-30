'use strict';
// Folder trust for the agent CLIs that stop at "Do you trust ...?" in every new directory, so a
// session ghostdev starts in one of its own worktrees does not sit waiting for Enter. Both CLIs
// take a documented session-only flag (the `trust` of their definition in agents.js), so nothing
// in ~/.gemini is ever modified on disk:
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

// Session-only CLI arguments that trust `trustedDir` for `def`, or []. `trust` is the agent's
// trait (agent-traits.js); an agent the user already gave one of those options keeps its own.
function trustArgs(def, trustedDir, trust) {
  if (!trustedDir || !def || !trust) return [];
  const args = Array.isArray(def.args) ? def.args : [];
  return trust.unless.some((o) => args.some((a) => a === o || a.startsWith(`${o}=`))) ? [] : trust.args(trustedDir);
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
