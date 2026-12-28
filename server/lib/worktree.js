'use strict';
// git worktree operations. Everything that changes a repository runs under its project lock.
const fsp = require('fs').promises;
const { HttpError } = require('./http');
const { exists } = require('./util');

async function emptyDir(path) {
  try { return (await fsp.readdir(path)).length === 0; } catch (e) { return false; }
}

function createWorktrees({ git, lock }) {
  const locked = (project, task) => lock(project.id, task);

  // Idempotent: a retry finds nothing, a finished worktree or a half-made one.
  const add = (project, { path, branch, base }) => locked(project, async () => {
    const registered = (await git.worktrees(project.path)).find((w) => w.path === path);
    if (registered && registered.branch === branch && await exists(path) &&
      await git.query(path, ['rev-parse', '--verify', '--quiet', 'HEAD'])) return;
    if (registered) await git.raw(project.path, ['worktree', 'remove', '--force', path]);
    if (await exists(path) && !await emptyDir(path)) throw new HttpError(409, `the folder ${path} already exists`, { code: 'workspace.folderExists', params: { path } });
    await git.raw(project.path, ['worktree', 'prune']);
    const reuse = await git.hasRef(project.path, `refs/heads/${branch}`);
    if (!reuse && !await git.isCommit(project.path, base)) throw new HttpError(400, `the base "${base}" no longer exists`, { code: 'workspace.baseGone', params: { base } });
    const args = reuse ? [path, branch] : ['--no-track', '-b', branch, path, base];
    await git.text(project.path, ['worktree', 'add', ...args], { timeout: 10 * 60000 });
  });

  // A workspace can end up on main after a checkout; deleting it must not delete main.
  const isBaseBranch = (project, ws) => [ws.base, project.defaultBase, 'main', 'master']
    .some((base) => base && (base === ws.branch || base === `origin/${ws.branch}`));

  // Modified or untracked files (ignored files do not count).
  const isDirty = async (path) => await git.text(path, ['--no-optional-locks', 'status', '--porcelain', '--untracked-files=all']) !== '';

  // Commits on `branch` that no other branch, remote or tag contains.
  async function unmergedCommits(project, branch) {
    const refs = (await git.text(project.path, ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes', 'refs/tags']))
      .split('\n').filter((ref) => ref && ref !== `refs/heads/${branch}`);
    const input = [`refs/heads/${branch}`, ...refs.map((ref) => `^${ref}`)].join('\n') + '\n';
    return Number(await git.text(project.path, ['rev-list', '--count', '--stdin'], { input }));
  }

  // Throws a 409 naming everything that would be lost and was not accepted: `force` discards
  // uncommitted changes, `forceUnmerged` deletes a branch with commits found nowhere else.
  // Base branches are never deleted.
  async function checkRemovable(project, ws, { force, forceUnmerged, deleteBranch }) {
    const registered = (await git.worktrees(project.path)).find((w) => w.path === ws.path);
    if (registered && registered.locked) throw new HttpError(409, 'the worktree is locked (git worktree unlock)', { locked: true, code: 'workspace.locked', params: {} });
    if (deleteBranch && ws.branch && isBaseBranch(project, ws)) {
      throw new HttpError(409, `"${ws.branch}" is a base branch and is never deleted; delete the workspace without it`, { protected: true, code: 'workspace.protectedBranch', params: { branch: ws.branch } });
    }
    const problems = [];
    const flags = {};
    if (!force && await exists(ws.path) && await isDirty(ws.path)) {
      problems.push('there are uncommitted changes');
      flags.dirty = true;
    }
    if (!forceUnmerged && deleteBranch && ws.branch && await git.hasRef(project.path, `refs/heads/${ws.branch}`)) {
      const count = await unmergedCommits(project, ws.branch);
      if (count) {
        problems.push(`branch "${ws.branch}" has ${count} commit(s) found nowhere else`);
        Object.assign(flags, { unmerged: true, commits: count });
      }
    }
    if (problems.length) throw new HttpError(409, problems.join('; '),
      Object.assign({ code: 'workspace.unsaved', params: { dirty: !!flags.dirty, commits: flags.commits || 0, branch: ws.branch } }, flags));
  }

  const remove = (project, ws, options) => locked(project, async () => {
    const { force, deleteBranch } = options;
    await checkRemovable(project, ws, options);
    if (await exists(ws.path)) {
      const result = await git.raw(project.path, ['worktree', 'remove', ...(force ? ['--force'] : []), ws.path], { timeout: 5 * 60000 });
      if (result.code !== 0) {
        if (/submodules/.test(result.stderr)) throw new HttpError(409, 'the worktree contains submodules', { dirty: true, code: 'workspace.submodules', params: {} });
        throw new HttpError(500, `git worktree remove failed: ${result.stderr.trim().split('\n')[0]}`,
          { code: 'workspace.removeFailed', params: { detail: result.stderr.trim().split('\n')[0] } });
      }
    }
    await git.raw(project.path, ['worktree', 'prune']);
    if (deleteBranch && ws.branch && await git.hasRef(project.path, `refs/heads/${ws.branch}`)) {
      await git.text(project.path, ['branch', '-D', ws.branch]);
    }
  });

  // Bring back the folder of an archived workspace.
  async function restore(project, ws) {
    if (await exists(ws.path)) return;
    if (!await git.hasRef(project.path, `refs/heads/${ws.branch}`)) throw new HttpError(409, `branch "${ws.branch}" no longer exists`, { code: 'workspace.branchGone', params: { branch: ws.branch } });
    if ((await git.worktrees(project.path)).some((w) => w.branch === ws.branch && w.path !== ws.path)) {
      throw new HttpError(409, `branch "${ws.branch}" is checked out in another folder`, { code: 'workspace.branchInUse', params: { branch: ws.branch } });
    }
    await add(project, ws);
  }

  // `name` is taken by a branch, a branch namespace ("name/...") or a prefix of it.
  async function branchConflict(project, name) {
    const parts = name.split('/');
    for (let i = 1; i <= parts.length; i++) {
      if (await git.hasRef(project.path, `refs/heads/${parts.slice(0, i).join('/')}`)) return true;
    }
    return !!await git.query(project.path, ['for-each-ref', '--count=1', `refs/heads/${name}/`]);
  }

  return { add, remove, restore, checkRemovable, unmergedCommits, isDirty, branchConflict };
}

module.exports = { createWorktrees };
