'use strict';
// git for projects and workspaces: argv only, predictable output, never a prompt.
const P = require('path');
const { run } = require('./exec');
const { HttpError } = require('./http');
const { firstLine } = require('./util');

// Inherited repository pointers would silently redirect every command.
const REPO_VARS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR', 'GIT_NAMESPACE', 'GIT_PREFIX'];

function gitEnv(base) {
  const env = Object.assign({}, base);
  for (const name of REPO_VARS) delete env[name];
  return Object.assign(env, { LC_ALL: 'C.UTF-8', GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS_REQUIRE: 'never' });
}

// git prints paths with "/" on Windows too; everything here compares them with path.join() results.
const nativePath = (path, platform = process.platform) => (platform === 'win32' ? P.win32.normalize(path) : path);

function createGit(cfg) {
  const baseEnv = gitEnv(cfg.env);

  // { stdout, stderr, code }; non-zero exits are returned, not thrown.
  async function raw(cwd, args, options) {
    try { return await run('git', ['-C', cwd, '-c', 'core.quotepath=off', ...args], Object.assign({ baseEnv }, options)); }
    catch (e) {
      if (e.code === 'ENOENT') throw new HttpError(503, 'git is not installed', { code: 'git.notInstalled', params: {} });
      if (e.code === 'ETIMEDOUT') throw new HttpError(504, `git ${args[0]} timed out`, { code: 'git.timeout', params: { command: args[0] } });
      throw e;
    }
  }

  const failure = (result, args) => new HttpError(500,
    `git ${args[0]} failed: ${firstLine(result.stderr.replace(/^(fatal|error): /gm, '')) || `exit ${result.code}`}`,
    { code: 'git.failed', params: { command: args[0] } });

  return {
    raw,
    async text(cwd, args, options) {
      const result = await raw(cwd, args, options);
      if (result.code !== 0) throw failure(result, args);
      return result.stdout.replace(/\n$/, '');
    },
    // Trimmed output, or null when git exits non-zero ("there is no such thing").
    async query(cwd, args, options) {
      const result = await raw(cwd, args, options);
      return result.code === 0 ? result.stdout.replace(/\n$/, '') : null;
    },
    async hasRef(cwd, ref) {
      return (await raw(cwd, ['show-ref', '--verify', '--quiet', ref])).code === 0;
    },
    // Whether `ref` names a commit (any revision syntax, never read as an option).
    async isCommit(cwd, ref) {
      if (typeof ref !== 'string' || !ref || ref.length > 250 || ref.startsWith('-') || /[\0-\x20]/.test(ref)) return false;
      return (await raw(cwd, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`])).code === 0;
    },
    async isBranchName(cwd, name) {
      if (typeof name !== 'string' || !name || name.length > 200 || name.startsWith('-') || name.includes('@{') || name === 'HEAD') return false;
      return (await raw(cwd, ['check-ref-format', `refs/heads/${name}`])).code === 0;
    },
    currentBranch: async (cwd) => {
      const ref = await raw(cwd, ['symbolic-ref', '-q', 'HEAD']);
      return ref.code === 0 ? ref.stdout.trim().replace(/^refs\/heads\//, '') : null;
    },
    // [{ path, branch, locked }] of every worktree of the repository at `cwd`.
    async worktrees(cwd) {
      const out = await this.text(cwd, ['worktree', 'list', '--porcelain']); // -z needs git 2.36
      const list = [];
      for (const field of out.split('\n')) {
        if (field.startsWith('worktree ')) list.push({ path: nativePath(field.slice(9)), branch: null, locked: false });
        else if (list.length && field.startsWith('branch ')) list[list.length - 1].branch = field.slice(7).replace(/^refs\/heads\//, '');
        else if (list.length && field.startsWith('locked')) list[list.length - 1].locked = true;
      }
      return list;
    }
  };
}

module.exports = { createGit, gitEnv, nativePath };
