'use strict';
/*
 * What a new user needs before the first session: a folder, git, a shell, an agent. The first
 * two and the shell are told here; agents have their own routes (/agents, /accounts).
 * GET /setup, POST /setup, POST /setup/folder.
 *
 * The page that uses it shows by itself only in the desktop application, and only until it was
 * finished or there is a project; anywhere else it opens from the palette and the settings.
 * Nothing is installed from here: that is lib/software (GET /software), which the page asks for the
 * agents, PowerShell 7 and Git. What this names, the command and the page of the maker, is the
 * last resort.
 */
const fsp = require('fs').promises;
const os = require('os');
const P = require('path');
const { envGet, which } = require('../lib/exec');
const { allows } = require('../lib/roots');
const { createShellRegistry, channelOf } = require('../lib/shells');
const { ownTool } = require('../lib/agent-setup/own-tools');

const GIT = {
  page: { win32: 'https://git-scm.com/downloads/win', darwin: 'https://git-scm.com/downloads/mac', linux: 'https://git-scm.com/downloads/linux' },
  command: { win32: 'winget install --id Git.Git -e --source winget' }
};
const PWSH = {
  page: 'https://learn.microsoft.com/powershell/scripting/install/installing-powershell-on-windows',
  command: 'winget install --id Microsoft.PowerShell --source winget'
};
const FOLDERS = ['Projects', 'projects', 'source/repos', 'dev', 'code', 'repos', 'git', 'Documents/GitHub'];
const NAME_MAX = 60;

// Whether the application's packages carry a digital signature. The file with the facts about
// the publisher says so once there is one; until then the honest answer is no.
function signed() {
  try { return require('../data/publisher.json').signed === true; } catch (e) { return false; }
}

// Where Git for Windows puts git.exe. A server that was already running when it was installed
// does not have the new PATH.
function gitFolders(env) {
  const under = (name, ...rest) => { const root = envGet(env, name); return root ? [P.win32.join(root, ...rest, 'Git', 'cmd')] : []; };
  return [...under('ProgramFiles'), ...under('LOCALAPPDATA', 'Programs'), ...under('ProgramFiles(x86)')];
}
function addToPath(env, dir) {
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
  env[key] = env[key] ? `${env[key]};${dir}` : dir;
}
// ghostdev's own Git (lib/software), in front of the PATH; the folder of an earlier version goes.
function useOwnGit(env, cfg, file) {
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
  const root = P.join(cfg.stateDir || '', 'tools', 'managed', 'git').toLowerCase();
  const dirs = String(env[key] || '').split(';').filter(Boolean);
  const kept = dirs.filter((dir) => !cfg.stateDir || !dir.toLowerCase().startsWith(root));
  const next = (file ? [P.dirname(file), ...kept] : kept).join(';');
  if (next === dirs.join(';')) return false;
  env[key] = next;
  return true;
}

// A name for a folder that every system takes.
function folderName(input) {
  const name = String(input || '').normalize('NFC').trim();
  const bad = !name || name.length > NAME_MAX || /[<>:"/\\|?*\x00-\x1f\x7f]/.test(name) || /^\.|[. ]$/.test(name)
    || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name);
  return bad ? null : name;
}

// options (tests): platform, shells, isFile(path).
exports.register = (app, options = {}) => {
  const { cfg } = app;
  const { env } = cfg;
  const platform = options.platform || process.platform;
  const isFile = options.isFile || ((path) => fsp.stat(path).then((st) => st.isFile(), () => false));
  const isDir = (path) => fsp.stat(path).then((st) => st.isDirectory(), () => false);
  const shells = options.shells || createShellRegistry({ env, resolvePath: app.resolvePath, stateDir: cfg.stateDir });
  const refuse = (status, message, code, params = {}) => new app.HttpError(status, message, { code, params });

  const saved = () => app.store.get('setup') || {}; // { done, shell }
  const save = (patch) => app.store.set('setup', Object.assign({}, saved(), patch));

  // The shell chosen here is the setting every part of the server already reads. One given where
  // ghostdev is started wins and cannot be changed from the interface.
  const fixed = !!String(env.GHOSTDEV_DEFAULT_SHELL || '').trim();
  // Terminals of tmux are started by tmux, with the shell of its own configuration.
  const choosable = env.GHOSTDEV_TERMINAL === 'host';
  const useShell = (id) => { if (id) env.GHOSTDEV_DEFAULT_SHELL = id; else delete env.GHOSTDEV_DEFAULT_SHELL; };
  if (!fixed && choosable && saved().shell) useShell(saved().shell);

  async function git() {
    const found = { page: GIT.page[platform] || GIT.page.linux, command: GIT.command[platform] || null };
    const own = platform === 'win32' ? ownTool(cfg, 'git', platform) : null;
    if (platform === 'win32' && useOwnGit(env, cfg, own) && app.resolvePath.invalidate) app.resolvePath.invalidate();
    if (platform === 'win32' && !await which('git', envGet(env, 'PATH') || '', { platform, pathExt: envGet(env, 'PATHEXT') })) {
      for (const dir of gitFolders(env)) {
        if (!await isFile(P.win32.join(dir, 'git.exe'))) continue;
        addToPath(env, dir);
        if (app.resolvePath.invalidate) app.resolvePath.invalidate();
        break;
      }
    }
    try {
      const { stdout, code } = await app.exec('git', ['--version'], { timeout: 8000 });
      const version = (/(\d+\.\d+(?:\.\d+)?)/.exec(stdout) || [])[1];
      return { ...found, ok: code === 0 && !!version, version: version || null, own: !!own };
    } catch (e) { return { ...found, ok: false, version: null }; }
  }

  async function shell(refresh) {
    if (refresh && shells.invalidate) shells.invalidate();
    const { shells: list, default: chosen } = await shells();
    const win = platform === 'win32';
    const missing = win && !list.some((s) => s.id === 'pwsh');
    const owned = shells.owned ? shells.owned() : {};
    // by: 'windows' (comes with it and is updated by it), or how it got here (lib/shells.js, channelOf).
    const row = async ({ id, name, file }) => (!win ? { id, name } : {
      id, name, file, by: ['powershell', 'cmd'].includes(id) ? 'windows' : ['pwsh', 'gitbash'].includes(id) ? channelOf(id, file, env, owned[id]) : null,
      version: id === 'pwsh' && shells.versionOf ? await shells.versionOf(file) : null, recommended: id === 'pwsh'
    });
    return {
      choosable: choosable && !fixed, fixed, shells: await Promise.all(list.map(row)), default: chosen.id,
      better: missing ? { id: 'pwsh', name: 'PowerShell 7', ...PWSH } : null
    };
  }

  // Where a new project goes: the folder for projects that is there, else one to be made.
  async function projectsFolder() {
    const home = env.HOME || env.USERPROFILE || os.homedir();
    const base = allows(cfg, await fsp.realpath(home).catch(() => home)) ? home : cfg.filesRoot;
    for (const name of FOLDERS) { const dir = P.join(base, ...name.split('/')); if (await isDir(dir)) return fsp.realpath(dir); }
    return P.join(base, 'Projects');
  }

  async function view({ refresh = false } = {}) {
    const [gitNow, shellNow, folder] = await Promise.all([git(), shell(refresh), projectsFolder()]);
    const started = app.projects.list().length > 0 || app.workspaces.list().length > 0;
    const desktop = !!env.GHOSTDEV_DESKTOP_VERSION;
    return { desktop, platform, done: !!saved().done, show: desktop && !saved().done && !started, folder, writable: cfg.filesRw, unsigned: desktop && platform === 'win32' && !signed(), git: gitNow, shell: shellNow };
  }

  app.route('GET', '/setup', (req, res, query) => view({ refresh: query.get('refresh') === '1' }));

  // { shell?: id, done?: true }
  app.route('POST', '/setup', async (req) => {
    const body = await app.readJson(req, 4096);
    if (body.shell !== undefined) {
      if (!choosable || fixed) throw refuse(409, 'the default shell is not chosen here', 'setup.shellFixed');
      if (!(await shells()).shells.some((s) => s.id === body.shell && s.id !== 'custom')) throw refuse(400, 'no such shell on this machine', 'setup.noShell');
      save({ shell: body.shell });
      useShell(body.shell);
    }
    if (body.done !== undefined) {
      if (body.done !== true) throw refuse(400, 'done must be true', 'setup.badValue');
      save({ done: true });
    }
    return view();
  });

  // { name }: an empty folder for a project that does not exist yet. What becomes of it (a
  // project, a workspace) is asked of the routes that make those.
  app.route('POST', '/setup/folder', async (req) => {
    const { name: asked } = await app.readJson(req, 4096);
    if (!cfg.filesRw) throw refuse(403, 'read-only mode', 'files.readOnly');
    const name = folderName(asked);
    if (!name) throw refuse(400, 'that cannot be the name of a folder', 'setup.badName');
    const parent = await projectsFolder();
    await fsp.mkdir(parent, { recursive: true });
    // It may lead elsewhere through a link: what counts is where it really is.
    const path = P.join(await fsp.realpath(parent), name);
    if (!allows(cfg, path)) throw refuse(403, `${path} is outside the folders ghostdev may use`, 'folder.outside', { path });
    try { await fsp.mkdir(path); } catch (e) {
      if (e.code === 'EEXIST') throw refuse(409, `${path} already exists`, 'setup.folderExists', { path });
      if (e.code === 'EACCES' || e.code === 'EPERM') throw refuse(403, `no permission to write in ${parent}`, 'setup.folderDenied', { path: parent });
      throw e;
    }
    return { path };
  });

  return { view };
};
exports.folderName = folderName;
exports.gitFolders = gitFolders;
