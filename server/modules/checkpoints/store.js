'use strict';
// Snapshots of a workspace's work tree, kept as commits under refs/ghostdev/checkpoints/<ws>/<n>:
// outside every branch, so the user's branch, index and stash never change. One operation at a
// time per workspace.
const fsp = require('fs').promises;
const P = require('path');
const { gitIn, gitDirOf, snapshotTree } = require('../shared/snapshot');
const { writeAtomic } = require('../shared/journal');
const { parseNumstat } = require('../git/parse');

const KEEP = 50;
const DAYS = 14;
const IDENTITY = {
  GIT_AUTHOR_NAME: 'ghostdev', GIT_AUTHOR_EMAIL: 'ghostdev@localhost',
  GIT_COMMITTER_NAME: 'ghostdev', GIT_COMMITTER_EMAIL: 'ghostdev@localhost'
};

const refOf = (ws, id = '') => `refs/ghostdev/checkpoints/${ws}/${id}`;
const publicItem = ({ tree, head, ...item }) => item;

function createStore({ app, dir, tmpDir, keep = KEEP, maxAgeMs = DAYS * 86400000, options = () => ({}) }) {
  const metas = new Map(); // workspace -> { repo, next, items: oldest first }
  const locks = new Map(); // workspace -> chain of its operations
  const fileOf = (ws) => P.join(dir, `${ws}.json`);
  const fail = (status, message, code, extra = {}, params = {}) => new app.HttpError(status, message, Object.assign({ code, params }, extra));

  function lock(ws, task) {
    const next = (locks.get(ws) || Promise.resolve()).then(task);
    const settled = next.catch(() => {});
    locks.set(ws, settled);
    settled.then(() => { if (locks.get(ws) === settled) locks.delete(ws); });
    return next;
  }

  async function load(ws) {
    let meta = metas.get(ws);
    if (meta) return meta;
    meta = { repo: null, next: 1, items: [] };
    try {
      meta = Object.assign(meta, JSON.parse(await fsp.readFile(fileOf(ws), 'utf8')));
    } catch (e) {
      if (e.code !== 'ENOENT') console.error(`[checkpoints] ${fileOf(ws)}: ${e.message}`);
    }
    if (!metas.has(ws)) metas.set(ws, meta);
    return metas.get(ws);
  }

  async function save(ws, meta) {
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    await writeAtomic(fileOf(ws), JSON.stringify(meta));
  }

  // The workspace's work tree, or a 409 saying why it cannot have checkpoints.
  async function open(ws) {
    const root = app.workspaces.path(ws);
    const git = gitIn(app, root);
    const repo = await gitDirOf(git, root);
    if (!repo) throw fail(409, 'checkpoints need a workspace that is a git work tree', 'checkpoint.noGit');
    return Object.assign({ root, git, gitDir: repo.gitDir, commonDir: repo.commonDir }, options(ws));
  }

  async function snapshot(work) {
    try {
      return await snapshotTree({ git: work.git, root: work.root, gitDir: work.gitDir, tmpDir, secrets: work.secrets, include: work.include });
    } catch (e) {
      if (e.tooMany) throw fail(409, e.message, 'checkpoint.tooMany');
      throw e;
    }
  }

  // The present state as a tree that is only read (a diff asked for with GET): its objects go
  // to a directory of their own, with the repository's as the alternate, and that directory is
  // removed afterwards. The repository gains nothing. task({ tree, git }): `git` sees the tree.
  async function peek(work, task) {
    await fsp.mkdir(tmpDir, { recursive: true, mode: 0o700 });
    const objects = await fsp.mkdtemp(P.join(tmpDir, 'objects-'));
    const real = P.join(work.commonDir, 'objects');
    const scratch = {
      GIT_OBJECT_DIRECTORY: objects,
      // A list separated by colons; git reads an entry in double quotes as a C string.
      GIT_ALTERNATE_OBJECT_DIRECTORIES: /[:"\\\n]/.test(real) ? JSON.stringify(real) : real
    };
    const within = (run) => (args, opts = {}) => run(args, Object.assign({}, opts, { env: Object.assign({}, opts.env, scratch) }));
    const git = within(work.git);
    git.raw = within(work.git.raw);
    try {
      const { tree } = await snapshot(Object.assign({}, work, { git }));
      return await task({ tree, git });
    } finally {
      await fsp.rm(objects, { recursive: true, force: true }).catch(() => {});
    }
  }

  const headOf = async (git) => {
    const result = await git.raw(['rev-parse', '-q', '--verify', 'HEAD^{commit}']);
    return result.code === 0 ? result.stdout.toString().trim() : null;
  };

  async function statOf(git, from, to) {
    const stats = [...parseNumstat(await git(['diff-tree', '-r', '--no-renames', '--numstat', '-z', from, to])).values()];
    return {
      files: stats.length,
      insertions: stats.reduce((n, s) => n + s.insertions, 0),
      deletions: stats.reduce((n, s) => n + s.deletions, 0)
    };
  }

  // Drop what is over the count or too old (never the newest), refs first.
  async function prune(git, ws, meta) {
    const limit = Date.now() - maxAgeMs;
    const gone = [];
    while (meta.items.length > 1 && (meta.items.length > keep || meta.items[0].at < limit)) gone.push(meta.items.shift());
    if (!gone.length) return;
    await git(['update-ref', '--stdin'], { input: gone.map((i) => `delete ${refOf(ws, i.id)}\n`).join('') })
      .catch((e) => console.error(`[checkpoints] ${e.message}`));
  }

  // -> { checkpoint, created, tree }: when nothing changed since the latest one, that one.
  async function takeLocked(ws, { trigger, prompt = '', label = '', session = null, target }) {
    const at = Date.now();
    const work = await open(ws);
    const { tree, skipped } = await snapshot(work);
    const meta = await load(ws);
    const last = meta.items[meta.items.length - 1];
    if (last && last.tree === tree) {
      if (label && !last.label) {
        last.label = label;
        await save(ws, meta);
      }
      return { checkpoint: publicItem(last), created: false, tree, work };
    }
    const head = await headOf(work.git);
    const id = meta.next;
    const commit = (await work.git(['commit-tree', tree, ...(head ? ['-p', head] : []), '-m', `ghostdev checkpoint ${ws}/${id}`],
      { env: IDENTITY })).trim();
    await work.git(['update-ref', refOf(ws, id), commit]);
    const base = last ? last.tree : head ? `${head}^{tree}` : (await work.git(['hash-object', '-t', 'tree', '/dev/null'])).trim();
    const item = { id, at, trigger, prompt, label, session, commit, tree, head, stat: await statOf(work.git, base, tree) };
    if (target !== undefined) item.target = target;
    if (skipped.length) Object.assign(item, { skipped: skipped.length, skippedPaths: skipped.slice(0, 20) });
    meta.items.push(item);
    meta.next = id + 1;
    meta.repo = work.commonDir;
    await prune(work.git, ws, meta);
    await save(ws, meta);
    app.events.emit('checkpoint', { ws, checkpoint: publicItem(item) });
    return { checkpoint: publicItem(item), created: true, tree, work };
  }

  return {
    lock,
    open,
    snapshot,
    peek,
    takeLocked,
    take: (ws, options) => lock(ws, () => takeLocked(ws, options)),
    async list(ws) {
      return (await load(ws)).items.slice().reverse().map(publicItem);
    },
    // The stored record, with its tree.
    async get(ws, id) {
      const item = (await load(ws)).items.find((i) => i.id === Number(id));
      if (!item) throw fail(404, 'no such checkpoint', 'checkpoint.notFound', {}, { id: id === undefined ? null : String(id) });
      return item;
    },
    // Forget a workspace's checkpoints, refs included, through the repository they are in.
    drop: (ws) => lock(ws, async () => {
      const meta = await load(ws);
      metas.delete(ws);
      if (meta.repo) {
        const git = gitIn(app, meta.repo);
        try {
          const refs = (await git(['--git-dir', meta.repo, 'for-each-ref', '--format=%(refname)', refOf(ws)])).split('\n').filter(Boolean);
          if (refs.length) await git(['--git-dir', meta.repo, 'update-ref', '--stdin'], { input: refs.map((r) => `delete ${r}\n`).join('') });
        } catch (e) { console.error(`[checkpoints] ${e.message}`); }
      }
      await fsp.rm(fileOf(ws), { force: true });
    }),
    // Workspaces that have checkpoints.
    async known() {
      const names = await fsp.readdir(dir).catch(() => []);
      return names.filter((n) => /^[a-z0-9]{8}\.json$/.test(n)).map((n) => n.slice(0, -5));
    },
    idle: () => Promise.all([...locks.values()])
  };
}

module.exports = { createStore, refOf };
