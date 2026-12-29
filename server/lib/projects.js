'use strict';
// Projects: git repositories inside FILES_ROOT that workspaces are created from.
const fsp = require('fs').promises;
const P = require('path');
const { HttpError } = require('./http');
const { confineDir, inside } = require('./paths');
const { cached, newId } = require('./util');
const { cleanName } = require('./names');
const { nativePath } = require('./git');

const MAX_SETUP = 4096;
const DISCOVER = { depth: 3, dirs: 4000, results: 200 };

async function gitMarker(dir) {
  try {
    const st = await fsp.lstat(P.join(dir, '.git'));
    if (st.isDirectory()) return 'repo';
    // A ".git" file: a submodule is a project of its own, a linked worktree is not.
    return /[/\\]worktrees[/\\]/.test(await fsp.readFile(P.join(dir, '.git'), 'utf8')) ? 'worktree' : 'repo';
  } catch (e) { return null; }
}

// Repositories up to three levels under the root; hidden folders and dependencies are skipped.
async function findRepos(cfg) {
  const found = [];
  let visited = 0;
  async function walk(dir, depth) {
    if (found.length >= DISCOVER.results || ++visited > DISCOVER.dirs) return;
    const marker = await gitMarker(dir);
    if (marker === 'repo') found.push(dir);
    // The root may itself be a repository (a tracked home directory): look inside it anyway.
    if (depth >= DISCOVER.depth || (marker && depth > 0)) return;
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const child = P.join(dir, entry.name);
      if (child !== cfg.worktreesDir) await walk(child, depth + 1);
    }
  }
  await walk(cfg.filesRoot, 0);
  return found;
}

function createProjects({ cfg, store, git, events }) {
  const all = () => store.get('projects') || {};
  const own = (map, id) => (typeof id === 'string' && Object.prototype.hasOwnProperty.call(map, id) ? map[id] : null);
  const get = (id) => own(all(), id);
  const list = () => Object.values(all()).sort((a, b) => a.name.localeCompare(b.name));
  const require_ = (id) => {
    const project = get(id);
    if (!project) throw new HttpError(404, 'no such project', { code: 'project.notFound', params: {} });
    return project;
  };

  // origin's default branch, else main/master, else whatever is checked out.
  async function defaultBase(path) {
    const head = await git.query(path, ['symbolic-ref', '-q', 'refs/remotes/origin/HEAD']);
    if (head && await git.isCommit(path, head)) return head.replace(/^refs\/remotes\//, '');
    for (const [ref, name] of [['refs/remotes/origin/main', 'origin/main'], ['refs/remotes/origin/master', 'origin/master'],
      ['refs/heads/main', 'main'], ['refs/heads/master', 'master']]) {
      if (await git.hasRef(path, ref)) return name;
    }
    const current = await git.currentBranch(path);
    return current && await git.isCommit(path, current) ? current : null;
  }

  async function repositoryRoot(input) {
    const path = await confineDir(cfg.filesRoot, input);
    if (inside(cfg.worktreesDir, path)) throw new HttpError(400, 'this is a workspace folder, not a project', { code: 'project.isWorkspace', params: {} });
    const top = await git.query(path, ['rev-parse', '--show-toplevel']);
    if (top === null) throw new HttpError(400, 'not a git repository', { code: 'project.notRepo', params: {} });
    if (await fsp.realpath(top) !== path) {
      const root = nativePath(top); // git prints "/" on Windows too
      throw new HttpError(400, `add the repository root (${root}) instead`, { code: 'project.notRoot', params: { root } });
    }
    return path;
  }

  const publish = (project) => { events.emit('project', project); return project; };
  const scan = cached(60000, () => findRepos(cfg));

  return {
    get, list, require: require_,

    async add({ path, name }) {
      const root = await repositoryRoot(path);
      if (list().some((p) => p.path === root)) throw new HttpError(409, 'this repository is already a project', { code: 'project.exists', params: {} });
      const project = {
        id: newId(), name: cleanName(name, P.basename(root)), path: root,
        defaultBase: await defaultBase(root), setup: null, created: Date.now()
      };
      store.update('projects', (map = {}) => {
        if (Object.values(map).some((p) => p.path === root)) throw new HttpError(409, 'this repository is already a project', { code: 'project.exists', params: {} });
        map[project.id] = project;
        return map;
      });
      scan.invalidate();
      return publish(project);
    },

    async update({ id, name, defaultBase: base, setup }) {
      const project = require_(id);
      const changes = {};
      if (name !== undefined) changes.name = cleanName(name, project.name);
      if (base !== undefined) {
        if (base !== null && base !== '' && !await git.isCommit(project.path, base)) throw new HttpError(400, 'no such base branch', { code: 'project.noBase', params: { base } });
        changes.defaultBase = base || null;
      }
      if (setup !== undefined) {
        if (setup !== null && (typeof setup !== 'string' || setup.length > MAX_SETUP || setup.includes('\0'))) {
          throw new HttpError(400, `setup must be a shell command of at most ${MAX_SETUP} characters`, { code: 'project.setup', params: { max: MAX_SETUP } });
        }
        changes.setup = setup && setup.trim() ? setup : null;
      }
      store.update('projects', (map) => { if (map[id]) Object.assign(map[id], changes); });
      return publish(require_(id));
    },

    // Forgets the project; no file is touched.
    remove(id) {
      require_(id);
      store.update('projects', (map) => { delete map[id]; });
      events.emit('project-removed', { id });
      scan.invalidate();
      return { ok: true };
    },

    async discover() {
      const added = new Set(list().map((p) => p.path));
      return (await scan()).map((path) => ({ path, name: P.basename(path), added: added.has(path) }));
    },

    async refs(id) {
      const { path, defaultBase: base } = require_(id);
      const names = async (args) => (await git.text(path, ['for-each-ref', '--format=%(refname)', ...args])).split('\n').filter(Boolean);
      const [heads, remotes, current] = await Promise.all([
        names(['--sort=-committerdate', 'refs/heads']),
        names(['--sort=-committerdate', 'refs/remotes']),
        git.currentBranch(path)
      ]);
      return {
        branches: heads.map((r) => r.slice('refs/heads/'.length)),
        remotes: remotes.map((r) => r.slice('refs/remotes/'.length)).filter((r) => !r.endsWith('/HEAD')),
        current,
        defaultBase: base
      };
    }
  };
}

module.exports = { createProjects, findRepos };
