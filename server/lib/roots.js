'use strict';
/*
 * The folders ghostdev may work in: GHOSTDEV_FILES_ROOT (the main root), the ones in
 * GHOSTDEV_EXTRA_ROOTS and the ones the user allowed from the interface. Whatever confines a path
 * asks here, so that the file explorer, projects, workspaces and modules agree on the answer.
 * Design and limits: docs/SECURITY.md, "Allowed folders".
 *
 * A path the interface shows is relative to the main root ("code/app"), as it always was. In
 * another root it is "//<root id>/<path>": no relative path starts with two slashes and no file
 * name holds one, so the two can never be confused.
 */
const fs = require('fs');
const os = require('os');
const P = require('path');
const crypto = require('crypto');
const { HttpError } = require('./http');
const { logLimited, renameRetrySync } = require('./util');
const { folderFacts } = require('./win-owner');
const { cleanRel, inside, isPrivate, protect, realpathSoft, relIn, resolveDir, resolveEntry, resolveIn } = require('./paths');

const fsp = fs.promises;
const SHOWN = /^\/\/(r[0-9a-f]{10})(?=\/|$)\/?/;
const MAX_ROOTS = 50;
const MAX_SUGGESTIONS = 60;

const refuse = (status, message, code, params = {}) => new HttpError(status, message, { code, params });

// ---- which there are -----------------------------------------------------------------------

const mainRoot = (cfg) => ({ id: '', path: cfg.filesRoot, source: 'main' });
// A configuration made by hand (tests) may know its files root only.
const others = (cfg) => (cfg.roots ? cfg.roots.list() : []);
const allRoots = (cfg) => [mainRoot(cfg), ...others(cfg)];
const extraRoots = (cfg) => others(cfg).filter((r) => !cfg.only || cfg.only.some((dir) => inside(r.path, dir))).map(({ id, path }) => ({ id, path }));
// The same configuration with nothing allowed but `folders` (real paths), whatever the roots
// hold: for a person who shares some projects only (access.js). Paths keep their names.
const onlyFolders = (cfg, folders) => Object.assign(Object.create(cfg), { only: folders });
// The configuration for whoever sent `req`: everything for the Owner, and for somebody the server
// is shared with the folders access.js found (none when its rule did not say `files`).
const cfgFor = (cfg, req) => (req.person && req.person.role !== 'owner'
  ? Object.assign(onlyFolders(cfg, req.folders || []), { filesRw: cfg.filesRw && req.person.role === 'editor' }) : cfg);
const among = (cfg, abs) => !cfg.only || cfg.only.some((dir) => inside(dir, abs));

// The root that holds `abs` (a real path): the main one before any other, so that what it holds
// keeps the name it has, then the closest. Null when none does.
function rootOf(cfg, abs, { without = null } = {}) {
  if (!among(cfg, abs)) return null;
  const holding = allRoots(cfg).filter((r) => (r.id === '' || r.id !== without) && inside(r.path, abs));
  return holding.find((r) => r.id === '') || holding.sort((a, b) => b.path.length - a.path.length)[0] || null;
}
const allows = (cfg, abs, options) => !!rootOf(cfg, abs, options);

// ---- paths as the interface shows them -----------------------------------------------------

function locate(cfg, shown) {
  const text = String(shown === null || shown === undefined ? '' : shown);
  const m = SHOWN.exec(text);
  const root = m ? others(cfg).find((r) => r.id === m[1]) : mainRoot(cfg);
  if (!root) throw refuse(404, 'that folder is not allowed any more', 'fs.rootGone');
  const rel = m ? text.slice(m[0].length) : text;
  // Before the disk is looked at, so that the answer does not tell what exists elsewhere.
  if (!among(cfg, P.join(root.path, cleanRel(rel)))) throw refuse(403, 'that is not shared with you', 'auth.notShared');
  return { root, rel };
}
const shownIn = (root, rel) => (root.id ? `//${root.id}${rel ? `/${rel}` : ''}` : rel);

// { path, atRoot }: the one spelling of a shown path.
function cleanShown(cfg, shown) {
  const { root, rel } = locate(cfg, shown);
  const clean = cleanRel(rel);
  return { path: shownIn(root, clean), atRoot: clean === '' };
}
// How a real path is shown; null outside every root.
function shownPath(cfg, abs) {
  const root = rootOf(cfg, abs);
  return root && shownIn(root, relIn(root.path, abs));
}

// resolveIn, resolveEntry and resolveDir (paths.js) for a shown path. A link may lead from one
// allowed folder into another.
const within = (cfg) => ({ allowed: (real) => allows(cfg, real) });
async function resolveShown(cfg, shown) {
  const { root, rel } = locate(cfg, shown);
  return resolveIn(root.path, rel, within(cfg));
}
async function resolveShownDir(cfg, shown) {
  const { root, rel } = locate(cfg, shown);
  return resolveDir(root.path, rel, within(cfg));
}
async function resolveShownEntry(cfg, shown) {
  const { root, rel } = locate(cfg, shown);
  const abs = await resolveEntry(root.path, rel, within(cfg));
  // A root can lie inside another one: it is not moved or deleted from there.
  if (allRoots(cfg).some((r) => inside(abs, r.path))) throw refuse(400, 'cannot modify an allowed folder itself', 'fs.isRoot');
  if (cfg.only && cfg.only.some((dir) => inside(abs, dir))) throw refuse(400, 'cannot modify a shared folder itself', 'fs.isRoot');
  return abs;
}

// ---- paths as people type them -------------------------------------------------------------

const homeOf = (env) => env.HOME || os.homedir();

// "~", and on Windows the quotes that "Copy as path" puts around it, and a drive without its "\", which
// would mean the folder this process happens to be in on that drive.
function expand(input, { home, platform = process.platform }) {
  let text = String(input).trim();
  if (platform === 'win32') text = text.replace(/^"(.*)"$/, '$1').replace(/^[a-z]:$/i, '$&\\');
  const path = platform === 'win32' ? P.win32 : P.posix;
  return /^~(?=$|\/)/.test(text) || (platform === 'win32' && text.startsWith('~\\')) ? path.join(home, text.slice(1)) : text;
}

// The real path of a folder somebody typed: absolute, "~/..." or relative to the main root.
// Says which path it means, because that is not always the one that was typed.
async function realFolder(cfg, input) {
  if (typeof input !== 'string' || !input.trim() || input.includes('\0')) throw refuse(400, 'path required', 'fs.pathRequired');
  const path = P.resolve(cfg.filesRoot, expand(input, { home: homeOf(cfg.env || {}) }));
  let real;
  try { real = await fsp.realpath(path); } catch (e) {
    if (e.code === 'EACCES' || e.code === 'EPERM') throw refuse(403, `no permission to open ${path}`, 'folder.denied', { path });
    throw refuse(e.code === 'ENOENT' ? 404 : 400, `there is no folder ${path}`, 'folder.notFound', { path });
  }
  if (!(await fsp.stat(real)).isDirectory()) throw refuse(400, `${path} is a file, not a folder`, 'folder.notDirectory', { path });
  return real;
}

// The same, when it is in an allowed folder: what projects and workspaces are made from.
async function confineFolder(cfg, input) {
  const real = await realFolder(cfg, input);
  if (!allows(cfg, real)) {
    const allowed = allRoots(cfg).map((r) => r.path);
    throw refuse(403, `${real} is outside the folders ghostdev may use (${allowed.join(', ')})`, 'folder.outside', { path: real, allowed });
  }
  if (isPrivate(real)) throw refuse(403, 'this folder holds keys and sign-ins of ghostdev and is not shown', 'fs.private');
  await assertUsable(real);
  return real;
}
async function assertUsable(real) {
  try { await fsp.access(real, fs.constants.R_OK | fs.constants.X_OK); } catch (e) { throw refuse(403, `no permission to open ${real}`, 'folder.denied', { path: real }); }
}

const cutOf = (text, platform) => Math.max(text.lastIndexOf('/'), platform === 'win32' ? text.lastIndexOf('\\') : -1) + 1;

// Those of `paths` that what is typed leads to: [{ path, shown }], `shown` spelled the way it is
// ("~/", or on Windows either separator), since the field only offers what continues its text.
function leadingTo(paths, typed, { home, platform = process.platform }) {
  const win = platform === 'win32';
  const plain = (text) => { const full = expand(text, { home, platform }); return win ? full.replace(/\//g, '\\') : full; };
  const starts = (path, start) => (win ? path.toLowerCase().startsWith(start.toLowerCase()) : path.startsWith(start));
  const prefix = typed === '~' ? '' : plain(typed).toLowerCase();
  const head = typed.slice(0, cutOf(typed, platform));
  const start = head && plain(head);
  return paths.filter((path) => path.toLowerCase().startsWith(prefix))
    .map((path) => ({ path, shown: starts(path, start) ? head + path.slice(start.length) : path }));
}

// Folders that continue what is typed, spelled the way it is: [{ path, repo }].
async function suggestFolders(cfg, typed) {
  const text = typeof typed === 'string' && !typed.includes('\0') ? typed.trimStart() : '';
  const cut = cutOf(text, process.platform);
  const home = homeOf(cfg.env || {});
  const isRepo = (dir) => fsp.lstat(P.join(dir, '.git')).then(() => true, () => false);
  const roots = () => Promise.all(leadingTo(allRoots(cfg).map((r) => r.path), text, { home }).map(async ({ path, shown }) => ({ path: shown, repo: await isRepo(path) })));
  if (!cut) return roots();
  const head = text.slice(0, cut), tail = text.slice(cut).toLowerCase();
  let dir;
  try { dir = await fsp.realpath(P.resolve(cfg.filesRoot, expand(head, { home }))); } catch (e) { return []; }
  if (!allows(cfg, dir)) return roots();
  if (isPrivate(dir) || cfg.filesEnabled === false) return [];
  const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
  const names = entries.filter((e) => e.isDirectory() && (tail.startsWith('.') || !e.name.startsWith('.')) && e.name.toLowerCase().includes(tail) && !isPrivate(P.join(dir, e.name)))
    .map((e) => e.name).sort((a, b) => b.toLowerCase().startsWith(tail) - a.toLowerCase().startsWith(tail) || a.localeCompare(b));
  return Promise.all(names.slice(0, MAX_SUGGESTIONS).map(async (name) => ({ path: head + name, repo: await isRepo(P.join(dir, name)) })));
}

// ---- what may never be one -----------------------------------------------------------------

// The system's own, whoever asks.
const SYSTEM = ['/proc', '/sys', '/dev', '/etc', '/boot', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32', '/usr/bin', '/usr/sbin', '/usr/lib',
  '/usr/lib32', '/usr/lib64', '/usr/libexec', '/usr/include', '/usr/share', '/usr/local/bin', '/usr/local/sbin', '/usr/local/lib', '/usr/local/etc',
  '/snap', '/nix', '/lost+found', '/System', '/Library', '/Applications', '/cores'];
// Holds the folders of many programs or people: one of them may be allowed, not all.
const HOLDERS = ['/', '/usr', '/usr/local', '/var', '/private', '/Volumes', '/run/media'];
// The system's too, but a service has its home there.
const SERVICES = ['/var/lib', '/var/log', '/var/spool', '/var/cache', '/var/db', '/var/mail', '/var/backups', '/var/run', '/var/lock'];
const SECRETS = ['.ssh', '.gnupg', '.aws', '.kube', '.password-store'];
// Where Windows and its GnuPG keep keys and saved passwords.
const WIN_SECRETS = ['Roaming\\gnupg', ...['Roaming', 'Local'].flatMap((part) => ['Credentials', 'Crypto', 'Protect', 'Vault'].map((name) => `${part}\\Microsoft\\${name}`))].map((name) => `AppData\\${name}`);
const WIN_SYSTEM = new Set(['windows', 'winnt', 'program files', 'program files (x86)', 'programdata', '$recycle.bin', '$windows.~bt', '$winreagent',
  'system volume information', 'recovery', 'boot', 'efi', 'perflogs', 'msocache', 'documents and settings', 'config.msi']);

/**
 * Why a real path can never be an allowed folder: { code, message, params }, or null.
 * homes: the ones of the user ghostdev runs as. ownerOf(path): uid, or null when unknown.
 * otherHomes: the profiles of other users, as Windows lists them; they can be on any drive.
 */
function neverRoot(real, { platform = process.platform, stateDir, homes = [], otherHomes = [], uid = null, ownerOf = () => null, systemDrive = 'C:' }) {
  const path = platform === 'win32' ? P.win32 : P.posix;
  const at = { platform };
  const no = (code, message) => ({ code, message, params: { path: real } });
  const system = () => no('root.system', `${real} belongs to the system`);
  const otherHome = () => no('root.otherHome', `${real} is the home of another user`);
  // On a Mac /etc and /var are links into /private, and names have no case.
  const plain = platform === 'darwin' ? real.replace(/^\/private(?=\/(etc|var|tmp)(\/|$))/i, '') : real;
  const fold = platform === 'darwin' ? (p) => p.toLowerCase() : (p) => p;
  const under = (dir, p = plain) => inside(fold(dir), fold(p), at);
  const is = (dir) => under(dir) && under(plain, dir);
  // These come resolved, as `real` does.
  const mineAt = (dir) => under(dir, real);
  const mine = homes.filter((h) => h && path.dirname(h) !== h);

  let segments = [], onSystemDrive = false;
  if (platform === 'win32') {
    if (/^[\\/]{2}[.?][\\/](?![a-z]:|unc[\\/])/i.test(real)) return system(); // a device, not a folder
    const bare = real.replace(/\//g, '\\').replace(/^\\\\\?\\(?=[a-z]:)/i, '');
    segments = bare.slice(path.parse(bare).root.length).split('\\').filter(Boolean).map((s) => s.toLowerCase());
    onSystemDrive = bare.slice(0, 2).toLowerCase() === systemDrive.toLowerCase();
    if ((!segments.length && onSystemDrive) || WIN_SYSTEM.has(segments[0])) return system();
  } else if (HOLDERS.some(is) || SYSTEM.some((dir) => under(dir))) return system();

  if (stateDir && (mineAt(stateDir) || under(real, stateDir))) return no('root.state', `${real} holds the data and keys of ghostdev itself`);
  for (const home of mine) if ([...SECRETS, ...(platform === 'win32' ? WIN_SECRETS : [])].some((name) => mineAt(path.join(home, name)))) return no('root.secrets', `${real} holds your keys`);
  if (mine.some(mineAt)) return null;

  if (platform === 'win32') {
    const theirs = otherHomes.some((home) => mineAt(home) || under(real, home));
    // Whoever owns it: what is in Users and is not ours is a profile, or is shared by all of them.
    return theirs || (onSystemDrive && segments[0] === 'users') ? otherHome() : null;
  }
  if (under('/run') && !under('/run/media')) return system();
  if (SERVICES.some((dir) => under(dir))) return system();
  if (under('/root')) return otherHome();
  for (const homesDir of ['/home', '/var/home', '/Users']) {
    if (is(homesDir)) return otherHome();
    if (!under(homesDir)) continue;
    // Below /home, but not somebody's: a disk mounted there, or a folder of this user's.
    const top = path.join(homesDir, path.relative(homesDir, plain).split('/')[0]);
    if (uid === null || ownerOf(top) !== uid) return otherHome();
  }
  return null;
}

// ---- the list ------------------------------------------------------------------------------

const idOf = (path, platform = process.platform) =>
  `r${crypto.createHash('sha256').update(platform === 'win32' ? path.toLowerCase() : path).digest('hex').slice(0, 10)}`;
const ownerOf = (path) => { try { return fs.statSync(path).uid; } catch (e) { return null; } };

function userName(uid) {
  try { const me = os.userInfo(); if (me.uid === uid) return me.username; } catch (e) { /* no entry of its own */ }
  try {
    const line = fs.readFileSync('/etc/passwd', 'utf8').split('\n').find((l) => l.split(':')[2] === String(uid));
    if (line) return line.split(':')[0];
  } catch (e) { /* not that kind of system */ }
  return String(uid);
}

/**
 * createRoots({ env, filesRoot, stateDir }) -> the roots beside the main one.
 * <state>/roots/roots.json (0600, a protected folder: the explorer cannot write itself a new
 * root) holds the user's; it repeats the configured ones for the Telegram bridge, which checks
 * every file it sends against the same list.
 * facts(path) -> { owner, otherHomes }: for a system whose stat() knows no owner.
 */
function createRoots({ env = {}, filesRoot, stateDir, log = (line) => console.error(line), facts = process.platform === 'win32' ? (path) => folderFacts(path, { env }) : null }) {
  const dir = P.join(stateDir, 'roots');
  const file = P.join(dir, 'roots.json');
  protect(dir);
  const real = realpathSoft(stateDir);
  let account = '';
  try { account = os.userInfo().homedir; } catch (e) { /* a uid without an entry */ }
  const limits = {
    stateDir: real, homes: [...new Set([homeOf(env), account].filter(Boolean).map(realpathSoft))],
    uid: process.getuid ? process.getuid() : null, ownerOf, systemDrive: env.SystemDrive || env.SYSTEMDRIVE || 'C:'
  };
  let version = 0;

  function configured() {
    const found = [];
    for (const given of String(env.GHOSTDEV_EXTRA_ROOTS || '').split(P.delimiter).map((s) => s.trim()).filter(Boolean)) {
      const wanted = expand(given, { home: homeOf(env) });
      const path = realpathSoft(wanted);
      const never = P.isAbsolute(wanted) ? neverRoot(path, limits) : { message: `${given} is not an absolute path` };
      if (never) log(`[roots] GHOSTDEV_EXTRA_ROOTS: ${never.message}: left out`);
      else if (!inside(filesRoot, path) && !found.some((r) => r.path === path)) found.push({ id: idOf(path), path, source: 'config' });
    }
    return found;
  }
  function stored() {
    let data;
    try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
      if (e.code !== 'ENOENT') log(`[roots] ${file} cannot be read: ${e.message}`);
      return [];
    }
    return (Array.isArray(data.user) ? data.user : []).filter((r) => {
      if (!r || typeof r.path !== 'string' || !P.isAbsolute(r.path)) return false;
      // What was allowed is this path. If a link stands there now, it leads somewhere nobody saw.
      const never = realpathSoft(r.path) !== r.path ? { message: `${r.path} is a link now` } : neverRoot(r.path, limits);
      if (never) log(`[roots] ${never.message}: no longer allowed`);
      return !never;
    }).map((r) => ({ id: idOf(r.path), path: r.path, source: 'user', added: Number(r.added) || 0 }));
  }

  const fromConfig = configured();
  let fromUser = stored();
  const list = () => [...fromConfig, ...fromUser.filter((r) => !fromConfig.some((c) => c.id === r.id))];

  function save(next) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    const text = JSON.stringify({ version: 1, user: next.map(({ path, added }) => ({ path, added })), config: fromConfig.map((r) => r.path) }, null, 2) + '\n';
    try {
      fs.writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
      renameRetrySync(tmp, file);
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch (e2) { /* never made */ }
      throw e;
    }
    fromUser = next;
    version += 1;
  }

  // Everything the dialog shows before anybody agrees to it.
  async function describe(cfg, input) {
    const path = await realFolder(cfg, input);
    const st = await fsp.stat(path);
    const can = (mode) => fsp.access(path, mode).then(() => true, () => false);
    const [readable, writable] = await Promise.all([can(fs.constants.R_OK | fs.constants.X_OK), can(fs.constants.W_OK)]);
    // When Windows does not say, the owner is null and the interface says that it is not known.
    const asked = facts && await facts(path).catch((e) => { logLimited('roots', e); return null; });
    const owner = facts ? asked && asked.owner : limits.uid !== null ? { name: userName(st.uid), mine: st.uid === limits.uid } : null;
    const never = neverRoot(path, asked ? { ...limits, otherHomes: asked.otherHomes.map(realpathSoft) } : limits);
    const holder = rootOf(cfg, path);
    const why = never || (holder ? { code: 'root.covered', message: `${path} is already allowed, inside ${holder.path}`, params: { path, root: holder.path } }
      : !readable ? { code: 'folder.denied', message: `no permission to open ${path}`, params: { path } }
        : list().length >= MAX_ROOTS ? { code: 'root.tooMany', message: `at most ${MAX_ROOTS} folders can be allowed`, params: { max: MAX_ROOTS } } : null);
    return {
      path, owner, writable, covered: !never && !!holder,
      refused: why && { code: why.code, params: why.params, error: why.message }
    };
  }

  return {
    list,
    version: () => version,
    describe,
    // Why a real path can never be one, as far as that is known without asking Windows whose
    // profiles there are: describe() does.
    never: (path) => neverRoot(path, limits),
    // `path` is what describe() answered: a link typed here is refused, since nobody was shown
    // where it leads.
    async add(cfg, path) {
      const seen = await describe(cfg, path);
      if (seen.path !== path) throw refuse(409, `${path} leads to ${seen.path}: allow that path`, 'root.moved', { path: seen.path });
      if (seen.refused) throw refuse(seen.covered ? 409 : 403, seen.refused.error, seen.refused.code, seen.refused.params);
      const root = { id: idOf(path), path, source: 'user', added: Date.now() };
      save([...fromUser.filter((r) => r.id !== root.id), root]);
      return root;
    },
    remove(id) {
      const root = list().find((r) => r.id === id);
      if (!root) throw refuse(404, 'no such folder in the list', 'root.notFound');
      if (root.source === 'config') throw refuse(409, 'this folder comes from GHOSTDEV_EXTRA_ROOTS: take it out of the configuration', 'root.fromConfig');
      save(fromUser.filter((r) => r.id !== id));
    },
    // At startup: the file says what the configuration says now.
    publish() {
      if (!fromConfig.length && !fs.existsSync(file)) return;
      try { save(fromUser); } catch (e) { log(`[roots] cannot save: ${e.message}`); }
    }
  };
}

module.exports = {
  createRoots, onlyFolders, cfgFor, neverRoot, expand, leadingTo, rootOf, allows, allRoots, extraRoots, locate, cleanShown, shownPath,
  resolveShown, resolveShownDir, resolveShownEntry, realFolder, confineFolder, suggestFolders
};
