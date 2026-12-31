'use strict';
// A handle on one workspace's repository: how git is invoked there, and the small lookups
// (refs, remotes, upstream) the features share.
const fs = require('fs');
const P = require('path');
const { run, which } = require('./run');
const { nativePath } = require('../../lib/git');
const fsp = fs.promises;

const READ_MS = 30 * 1000;
const WRITE_MS = 60 * 1000;
const NETWORK_MS = 120 * 1000;

// Overrides for user settings that would change the output git's parsers here rely on.
const CONFIG = [
  'core.quotepath=off', 'core.pager=cat', 'color.ui=false', 'color.diff=false', 'i18n.logOutputEncoding=utf-8',
  'diff.noprefix=false', 'diff.mnemonicPrefix=false', 'diff.relative=false', 'diff.submodule=short',
  'diff.suppressBlankEmpty=false', // would print blank context lines without their leading space
  'status.renames=true', 'status.submodulesummary=false', 'log.showSignature=false',
  'apply.ignoreWhitespace=no', 'advice.statusHints=false'
// Windows: worktrees of deep projects pass the 260 character limit that git otherwise keeps to.
].concat(process.platform === 'win32' ? ['core.longpaths=true'] : []).flatMap((setting) => ['-c', setting]);

// Whether pull requests can work: a GitHub remote and the GitHub CLI.
function isGithub(env, remotes) {
  const hosts = ['github.com', 'ssh.github.com', env.GH_HOST].filter(Boolean);
  return remotes.some((r) => r.urls.some((url) => {
    const host = /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^/:]+)[/:]/i.exec(url);
    return !!host && hosts.includes(host[1].toLowerCase());
  }));
}
const ghAvailable = (repo, remotes) => isGithub(repo.env, remotes) && !!which('gh', repo.env);

// Output shown to the user: no escape codes or progress redraws, bounded.
function tidy(data, cap = 16384) {
  return String(data).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/[^\n]*\r(?!\n)/g, '').trim().slice(-cap);
}

function firstError(text) {
  const lines = text.split('\n').filter((l) => l.trim());
  return (lines.find((l) => /^(fatal|error):/.test(l)) || lines[0] || 'unknown error').replace(/^(fatal|error): /, '').slice(0, 300);
}

// The HttpError for a git run that failed in a way no caller expected.
function failure(fail, result, what, root) {
  const text = String(result.stderr.length ? result.stderr : result.stdout);
  if (result.timedOut) return fail(504, `git ${what} timed out`);
  if (result.truncated) return fail(413, `git ${what} produced too much output`);
  const lock = /Unable to create '([^'\n]+\.lock)': File exists/.exec(text);
  if (lock) return fail(409, `another git process holds ${lock[1]}. If none is running, delete that file.`, { locked: true });
  // The directory or its .git went away while git was starting or running.
  if (/unable to (?:read|get) current working directory/i.test(text) || /not a git repository \(or any /i.test(text) ||
      (root && !fs.existsSync(root))) {
    return fail(409, 'the workspace directory is missing', { missing: true });
  }
  if (/detected dubious ownership/.test(text)) return fail(403, 'git refuses this repository because another user owns it (see safe.directory)');
  return fail(500, `git ${what} failed: ${firstError(text)}`, { output: tidy(text) });
}

function createRepo(ctx, ws, root, env) {
  const git = async (argv, options) => {
    try { return await run('git', argv, Object.assign({ cwd: root, env }, options)); }
    catch (e) {
      if (e.code !== 'ENOENT') throw e;
      // spawn reports a working directory that is gone the same way as a missing program.
      throw fs.existsSync(root) ? ctx.fail(503, 'git is not installed')
        : ctx.fail(409, 'the workspace directory is missing', { missing: true });
    }
  };

  const repo = {
    ctx, ws, root, env, id: ws.id, fail: ctx.fail,
    gitDir: '', commonDir: '',
    networkTimeout: Number(env.GHOSTDEV_GIT_TIMEOUT_MS) || NETWORK_MS,
    failure: (result, what) => failure(ctx.fail, result, what, root),

    // Reads never take index.lock, so a status refresh cannot make a commit fail.
    read: (args, options) => git(['--no-optional-locks', ...CONFIG, ...args], Object.assign({ timeout: READ_MS }, options)),
    write: (args, options) => git([...CONFIG, ...args], Object.assign({ timeout: WRITE_MS, hooks: true }, options)),

    // stdout of a command that has to succeed.
    async text(args, options) {
      const result = await repo.read(args, options);
      if (result.code !== 0 || result.truncated) throw repo.failure(result, args[0]);
      return result.stdout.toString('utf8');
    },
    // Trimmed stdout, or null when git exits non-zero ("there is no such thing").
    async query(args) {
      const result = await repo.read(args);
      return result.code === 0 ? result.stdout.toString('utf8').replace(/\r?\n$/, '') : null;
    },

    head: () => repo.query(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']),
    async branch() {
      const ref = await repo.query(['symbolic-ref', '-q', 'HEAD']);
      return ref && ref.replace(/^refs\/heads\//, '');
    },
    // Any revision syntax that names a commit. `--end-of-options` keeps it from being an option.
    resolveCommit(ref) {
      if (typeof ref !== 'string' || !ref || ref.length > 256 || /[\0-\x20:]/.test(ref) || ref.startsWith('-')) return Promise.resolve(null);
      return repo.query(['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]);
    },
    async isBranchName(name) {
      if (typeof name !== 'string' || !name || name.length > 200 || name.startsWith('-') || name === 'HEAD') return false;
      return (await repo.read(['check-ref-format', `refs/heads/${name}`])).code === 0;
    },
    emptyTree: async () => (await repo.text(['hash-object', '-t', 'tree', '/dev/null'])).trim(),
    mergeBase: (a, b) => repo.query(['merge-base', a, b]),
    // { behind, ahead } of `head` relative to `base`.
    async divergence(base, head) {
      const [behind, ahead] = (await repo.text(['rev-list', '--left-right', '--count', `${base}...${head}`, '--'])).trim().split(/\s+/).map(Number);
      return { behind, ahead };
    },
    config: (key) => repo.query(['config', '--get', key]),

    // Whether any of these hooks is installed (git only says that a command failed, not why).
    async hasHook(names) {
      const dir = P.resolve(root, (await repo.query(['rev-parse', '--git-path', 'hooks'])) || '');
      for (const name of names) {
        try { await fsp.access(P.join(dir, name), fs.constants.X_OK); return true; } catch (e) { /* not installed */ }
      }
      return false;
    },

    // [{ name, urls }] with url.insteadOf rewrites applied.
    async remotes() {
      const remotes = new Map();
      for (const line of (await repo.text(['remote', '-v'])).split('\n')) {
        const match = /^([^\t]+)\t(.*) \((?:fetch|push)\)/.exec(line);
        if (!match) continue;
        if (!remotes.has(match[1])) remotes.set(match[1], new Set());
        remotes.get(match[1]).add(match[2]);
      }
      return [...remotes].map(([name, urls]) => ({ name, urls: [...urls] }));
    },
    // The configured upstream of a local branch: { remote, ref, short } or null.
    async upstream(branch) {
      const format = '--format=%(refname)%00%(upstream:remotename)%00%(upstream:remoteref)%00%(upstream:short)';
      const out = await repo.text(['for-each-ref', format, `refs/heads/${branch}`]);
      const line = out.split('\n').find((l) => l.startsWith(`refs/heads/${branch}\0`));
      const [, remote, ref, short] = line ? line.split('\0') : [];
      return remote ? { remote, ref, short } : null;
    }
  };
  return repo;
}

// Why the directory of a workspace cannot be used as a repository; `top` is the work tree git
// found from there, if any. Always { notGit: true }, with what tells the three cases apart.
function notRepository(fail, found, top) {
  if (found.code === 0 && top) {
    const outer = nativePath(top); // git prints "/" on Windows too
    return fail(409, `this folder is not a git repository of its own: it is inside the repository at ${outer}`, { notGit: true, insideRepo: outer });
  }
  if (/must be run in a work tree/i.test(found.stderr)) {
    return fail(409, 'this folder is inside a .git directory, not in a work tree', { notGit: true, gitDir: true });
  }
  return fail(409, 'this folder is not a git repository: there is no .git here or in any folder above it', { notGit: true });
}

// Loads the workspace `id` and checks that its directory is the root of a work tree.
async function openRepo(ctx, id, since = 0) {
  const { app, fail } = ctx;
  if (typeof id !== 'string' || !id) throw fail(400, 'ws is required');
  const ws = await app.workspaces.get(id);
  if (!ws) throw fail(404, 'no such workspace');
  if (ws.status === 'creating') throw fail(409, 'the workspace is still being created', { creating: true });
  let root;
  try { root = await fsp.realpath((await app.workspaces.path(id)) || ws.path); }
  catch (e) { throw fail(409, 'the workspace directory is missing', { missing: true }); }

  // Services start with a minimal PATH; hooks, gh and claude often need the login shell's.
  const env = app.resolvePath ? Object.assign({}, ctx.env, { PATH: await app.resolvePath() }) : ctx.env;
  const repo = createRepo(ctx, ws, root, env);
  // The answer depends only on the directory, so a burst of requests asks once.
  const found = await ctx.reads.share(root, ['open', root],
    () => repo.read(['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-common-dir']), since);
  const [top, gitDir, commonDir] = found.stdout.toString('utf8').split('\n');
  if (found.code !== 0 && /dubious ownership/.test(found.stderr)) throw repo.failure(found, 'rev-parse');
  // A directory inside some other repository (say, a dotfiles repo in $HOME) is not this one.
  if (found.code !== 0 || (await fsp.realpath(top).catch(() => null)) !== root) {
    if (!fs.existsSync(root) || /unable to (?:read|get) current working directory/i.test(found.stderr)) {
      throw fail(409, 'the workspace directory is missing', { missing: true });
    }
    throw notRepository(fail, found, top);
  }
  repo.gitDir = gitDir;
  repo.commonDir = P.resolve(root, commonDir);
  repo.since = since; // reads for this request must not have started before it
  ctx.repositories.set(id, repo.commonDir);
  return repo;
}

module.exports = { openRepo, tidy, firstError, isGithub, ghAvailable };
