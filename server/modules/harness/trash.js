'use strict';
// Deleted items go to <state dir>/harness-trash/<id>/ as { item, meta.json } and can be put back.
const fs = require('fs');
const P = require('path');
const crypto = require('crypto');
const { renameRetry } = require('../../lib/util');
const files = require('./files');
const { lstatOrNull } = require('../../lib/paths');

const fsp = fs.promises;
const ID = /^[0-9a-z]+-[0-9a-f]{8}$/;
const LIST_CAP = 200;
const KINDS = ['memory', 'rule', 'skill', 'skill-file', 'agent', 'command', 'script'];

const rootOf = (ctx) => P.join(ctx.stateDir, 'harness-trash');

// Across filesystems a rename is not possible: copy (links stay links), then drop the original.
async function move(from, to) {
  try { await renameRetry(from, to); }
  catch (e) {
    if (e.code !== 'EXDEV') throw e;
    await fsp.cp(from, to, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true, errorOnExist: true, force: false });
    await fsp.rm(from, { recursive: true });
  }
}

// What deleting `path` removes: a skill is its whole folder.
const restOf = (info) => (info.kind === 'skill' ? P.posix.dirname(info.rest) : info.rest);

async function discard(ctx, info, { hash } = {}) {
  if (!KINDS.includes(info.kind)) throw ctx.fail(400, 'settings files are edited, not deleted', { code: 'harness.not-deletable' });
  const at = await files.entryOf(ctx, info, restOf(info));
  if (at.external) throw files.outside(ctx);
  const stat = await lstatOrNull(at.real);
  if (!stat) throw ctx.fail(404, 'no such file', { code: 'harness.missing' });
  if (hash !== undefined && hash !== null) {
    const current = await files.read(ctx, info).catch(() => null);
    if (current && files.hashOf(current.bytes) !== hash) throw ctx.fail(409, 'the file changed: reload it', { code: 'harness.changed' });
  }
  const id = `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
  const dir = P.join(rootOf(ctx), id);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  const meta = {
    id, at: Date.now(), project: ctx.project.id, root: ctx.root, path: info.path, scope: info.scope, kind: info.kind,
    directory: stat.isDirectory()
  };
  await fsp.writeFile(P.join(dir, 'meta.json'), JSON.stringify(meta), { mode: 0o600 });
  try { await move(at.real, P.join(dir, 'item')); }
  catch (e) {
    await fsp.rm(P.join(dir, 'meta.json'), { force: true });
    await fsp.rmdir(dir).catch(() => {});
    throw e;
  }
  return meta;
}

async function metaOf(ctx, id) {
  if (typeof id !== 'string' || !ID.test(id)) return null;
  try {
    const meta = JSON.parse(await fsp.readFile(P.join(rootOf(ctx), id, 'meta.json'), 'utf8'));
    // The user's files can be restored from any project; a project's only into itself.
    return meta.id === id && (meta.scope === 'user' || (meta.project === ctx.project.id && meta.root === ctx.root)) ? meta : null;
  } catch (e) { return null; }
}

const shown = ({ id, at, path, scope, kind, directory }) => ({ id, at, path, scope, kind, directory });

async function list(ctx) {
  const ids = (await files.entries(rootOf(ctx))).filter((e) => e.isDirectory()).map((e) => e.name);
  const found = [];
  for (const id of ids) {
    const meta = await metaOf(ctx, id);
    if (meta) found.push(shown(meta));
  }
  return found.sort((a, b) => b.at - a.at).slice(0, LIST_CAP);
}

async function restore(ctx, id) {
  const meta = await metaOf(ctx, id);
  if (!meta) throw ctx.fail(404, 'no such item in the trash', { code: 'harness.trash-missing' });
  const info = files.classify(meta.path);
  if (!info) throw ctx.fail(400, 'that item cannot be restored', { code: 'harness.path' });
  const rest = restOf(info);
  let at = await files.entryOf(ctx, info, rest);
  if (at.external) throw files.outside(ctx);
  if (await lstatOrNull(at.real)) throw ctx.fail(409, 'something is there now: move it first', { code: 'harness.exists' });
  await fsp.mkdir(P.dirname(at.real), { recursive: true });
  at = await files.entryOf(ctx, info, rest); // the folders that were just made
  if (at.external) throw files.outside(ctx);
  const dir = P.join(rootOf(ctx), meta.id);
  await move(P.join(dir, 'item'), at.real);
  await fsp.rm(P.join(dir, 'meta.json'), { force: true });
  await fsp.rmdir(dir).catch(() => {});
  return meta;
}

module.exports = { discard, list, restore, metaOf };
