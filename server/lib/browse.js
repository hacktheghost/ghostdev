'use strict';
/*
 * Looking for a folder anywhere on the machine (GET /roots/browse, modules/roots.js): the names of
 * the folders in one folder, and what a person needs to choose. Nothing here opens a file, and
 * nothing that is seen here can be used because of it: that takes an allowed folder (roots.js).
 *
 * Any folder can be on a disk that does not answer, and a call to it then holds one of the few
 * threads Node has for files. So every reading has a time limit, one that is stuck is not started
 * again, and with a few of those nothing else is tried until one of them ends.
 */
const fs = require('fs');
const os = require('os');
const P = require('path');
const { HttpError } = require('./http');
const { allRoots, allows, realFolder } = require('./roots');
const { inside, isPrivate } = require('./paths');

const fsp = fs.promises;
const MAX_FOLDERS = 500;
const READ_MS = 10 * 1000;  // for a folder; the page waits longer
const MARK_MS = 1500;       // for what is said about each folder in it
const PLACES_MS = 1500;
const AT_ONCE = 2;          // calls of one request, of the four threads
const MAX_STUCK = 2;
const DRIVES_FOR_MS = 15 * 1000;

const refuse = (status, message, code, params = {}) => new HttpError(status, message, { code, params });

// fn(item) for each, `limit` at a time, for `ms` at most. Returns what came in time, and which
// items were asked about without an answer.
async function pooled(items, limit, ms, fn) {
  const answers = new Map(), asked = new Set();
  let next = 0, over = false, timer;
  const worker = async () => {
    while (!over && next < items.length) {
      const item = items[next++];
      asked.add(item);
      const value = await fn(item);
      asked.delete(item);
      if (!over) answers.set(item, value);
    }
  };
  await Promise.race([
    Promise.all(Array.from({ length: limit }, worker)),
    new Promise((done) => { timer = setTimeout(done, ms); })
  ]);
  over = true;
  clearTimeout(timer);
  return { answers, silent: [...asked] };
}

// ---- what is hidden -------------------------------------------------------------------------

// Node does not tell the "hidden" attribute of Windows: the names that always have it.
const WIN_HIDDEN = new Set(['appdata', 'programdata', 'recovery', 'system volume information', 'msocache', 'documents and settings', 'config.msi', 'perflogs']);
const isHidden = (name, platform = process.platform) => name.startsWith('.') || (platform === 'win32' && (name.startsWith('$') || WIN_HIDDEN.has(name.toLowerCase())));

// ---- where to start --------------------------------------------------------------------------

const isFolder = (path) => fsp.stat(path).then((st) => st.isDirectory(), () => false);

// The drives of Windows. A letter nobody uses says so at once; one that keeps us waiting is a
// network drive that is away, and is listed all the same.
async function findDrives({ exists = isFolder, ms = PLACES_MS } = {}) {
  const letters = Array.from({ length: 26 }, (_, i) => `${String.fromCharCode(65 + i)}:\\`);
  const { answers, silent } = await pooled(letters, AT_ONCE, ms, exists);
  return letters.filter((drive) => answers.get(drive) || silent.includes(drive));
}

// Folders most people have in their home, by the name the disk gives them. OneDrive moves some,
// and a Linux desktop in another language names them its own way and says so in
// ~/.config/user-dirs.dirs (`xdg`: that file's text), e.g. XDG_DESKTOP_DIR="$HOME/Escritorio".
function knownFolders(home, platform = process.platform, xdg = '') {
  const path = platform === 'win32' ? P.win32 : P.posix;
  const said = new Map();
  for (const line of String(xdg).split('\n')) {
    const m = /^\s*XDG_(DESKTOP|DOCUMENTS|DOWNLOAD)_DIR="(\$HOME\/|\/)([^"$`\\]*)"\s*$/.exec(line);
    if (!m) continue;
    const dir = m[2] === '/' ? path.join('/', m[3]) : path.join(home, m[3]);
    if (dir !== home && dir !== home + path.sep) said.set(m[1] === 'DOWNLOAD' ? 'Downloads' : m[1][0] + m[1].slice(1).toLowerCase(), dir); // "$HOME/" means it has none
  }
  return ['Desktop', 'Documents', 'Downloads'].map((name) => ({
    kind: name.toLowerCase(),
    paths: [...new Set([
      ...(platform !== 'win32' && said.has(name) ? [said.get(name)] : []),
      ...(platform === 'win32' ? [path.join(home, 'OneDrive', name)] : []),
      path.join(home, name)
    ])]
  }));
}

/**
 * createBrowse({ cfg }) -> browse({ path, hidden, find, places, limited }).
 * limited: only the allowed folders, for whoever may not allow another one.
 */
function createBrowse({ cfg, platform = process.platform, readMs = READ_MS, max = MAX_FOLDERS, read = (dir) => fsp.readdir(dir, { withFileTypes: true }) }) {
  const reading = new Map(); // what -> { work, stuck }, also after everybody gave up on it
  let drives = null;         // { at, list }

  const slow = (path) => refuse(504, `${path} does not answer: a network drive or a disk that is away?`, 'browse.slow', { path });
  async function inTime(what, path, start) {
    let one = reading.get(what);
    if (one ? one.stuck : [...reading.values()].filter((r) => r.stuck).length >= MAX_STUCK) throw slow(path);
    if (!one) {
      one = { work: start(), stuck: false };
      reading.set(what, one);
      const done = () => reading.delete(what);
      one.work.then(done, done);
    }
    let timer;
    const late = new Promise((_, fail) => { timer = setTimeout(() => { one.stuck = true; fail(slow(path)); }, readMs); });
    try { return await Promise.race([one.work, late]); } finally { clearTimeout(timer); }
  }

  const home = () => (cfg.env && cfg.env.HOME) || os.homedir();

  async function placesOf(limited) {
    const roots = allRoots(cfg).map((r) => ({ kind: r.id ? 'allowed' : 'main', path: r.path }));
    if (limited) return roots;
    const mine = await fsp.realpath(home()).catch(home);
    const xdg = platform === 'win32' ? '' : await fsp.readFile(P.join(mine, '.config', 'user-dirs.dirs'), 'utf8').catch(() => '');
    const known = knownFolders(mine, platform, xdg);
    const { answers } = await pooled(known.flatMap((k) => k.paths), AT_ONCE, PLACES_MS, isFolder);
    if (platform === 'win32' && !(drives && drives.at + DRIVES_FOR_MS > Date.now())) drives = { at: Date.now(), list: await findDrives() };
    const found = [
      { kind: 'home', path: mine },
      ...known.map(({ kind, paths }) => ({ kind, path: paths.find((path) => answers.get(path)) })).filter((k) => k.path),
      ...roots,
      ...(platform === 'win32' ? drives.list.map((path) => ({ kind: 'drive', path })) : [{ kind: 'system', path: '/' }])
    ];
    // The files root is the home folder unless it was set: once is enough.
    return found.filter((p, i) => found.findIndex((q) => inside(q.path, p.path) && inside(p.path, q.path)) === i);
  }

  async function look(dir, { hidden, find }) {
    let entries;
    try { entries = await read(dir); } catch (e) {
      if (e.code === 'EACCES' || e.code === 'EPERM') throw refuse(403, `no permission to open ${dir}`, 'folder.denied', { path: dir });
      if (e.code === 'ENOENT') throw refuse(404, `there is no folder ${dir}`, 'folder.notFound', { path: dir });
      throw refuse(400, `${dir} cannot be read: ${e.code || e.message}`, 'browse.failed', { path: dir, detail: e.code || e.message });
    }
    const wanted = String(find || '').trim().toLowerCase();
    const links = entries.filter((e) => e.isSymbolicLink());
    // Where a link leads is only known by following it.
    const { answers: led, silent } = await pooled(links, AT_ONCE, MARK_MS, (e) => isFolder(P.join(dir, e.name)));
    const folders = entries.filter((e) => (e.isDirectory() || led.get(e) || silent.includes(e)) && !isPrivate(P.join(dir, e.name)));
    const showing = folders.filter((e) => hidden || !isHidden(e.name, platform));
    const matching = wanted ? showing.filter((e) => e.name.toLowerCase().includes(wanted)) : showing;
    const names = matching.map((e) => e.name).sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
    const shown = names.slice(0, max);
    const linked = new Set(links.map((e) => e.name));
    const { answers: marks } = await pooled(shown, AT_ONCE, MARK_MS, async (name) => {
      const path = P.join(dir, name);
      const readable = await fsp.access(path, fs.constants.R_OK | fs.constants.X_OK).then(() => true, () => false);
      return { readable, repo: readable && await fsp.lstat(P.join(path, '.git')).then(() => true, () => false) };
    });
    return {
      folders: shown.map((name) => ({ name, path: P.join(dir, name), repo: false, readable: true, ...marks.get(name), link: linked.has(name), hidden: isHidden(name, platform) })),
      total: names.length, cut: names.length > shown.length,
      hidden: folders.length - showing.length, files: entries.length - folders.length
    };
  }

  return async function browse({ path, hidden = false, find = '', places = false, limited = false }) {
    const start = path || (limited && !allows(cfg, home()) ? cfg.filesRoot : home());
    const real = await inTime(`? ${start}`, start, () => realFolder(cfg, start));
    const allowed = allows(cfg, real);
    if (limited && !allowed) throw refuse(403, `${real} is not an allowed folder`, 'browse.limited', { path: real });
    if (isPrivate(real)) throw refuse(403, 'this folder holds keys and sign-ins of ghostdev and is not shown', 'fs.private');
    const found = await inTime(JSON.stringify([real, !!hidden, find]), real, () => look(real, { hidden, find }));
    const up = P.dirname(real);
    const never = allowed || !cfg.roots ? null : cfg.roots.never(real);
    return {
      path: real, parent: up === real || (limited && !allows(cfg, up)) ? null : up,
      allowed, refused: never && { code: never.code, params: never.params, error: never.message },
      ...found,
      ...(places ? { places: await placesOf(limited) } : {})
    };
  };
}

module.exports = { createBrowse, findDrives, knownFolders, isHidden, pooled, MAX_FOLDERS };
