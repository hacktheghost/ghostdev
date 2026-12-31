'use strict';
// What ghostdev installs for itself, all of it below <state>/tools and none of it touching the
// system's Node or npm:
//   npm/       a per-user npm prefix, for when npm's own global folder is not writable
//   node/      a private Node (runtime.js), for the CLIs the system's Node is too old for
//   node-cli/  the npm prefix of those CLIs
//   bin/       one launcher for each of them, which starts it on node/ and changes nothing else:
//              what the agent runs keeps finding the system's Node on PATH
//   managed/   what ghostdev installs and keeps up to date, each version in a folder of its own
//              (lib/software): managed/<id>/versions.json says which one is in use
const fs = require('fs');
const P = require('path');

const fsp = fs.promises;
const MARK = 'Written by ghostdev';

function ownDirs(stateDir, platform = process.platform) {
  const win = platform === 'win32';
  const path = win ? P.win32 : P.posix;
  const root = path.join(stateDir, 'tools');
  const at = (...names) => path.join(root, ...names);
  return {
    root, tmp: at('tmp'), managed: at('managed'), work: at('work'), backup: at('backup'), npm: at('npm'), cli: at('node-cli'), node: at('node'), launchers: at('bin'),
    nodeBin: win ? at('node') : at('node', 'bin'), nodeExe: win ? at('node', 'node.exe') : at('node', 'bin', 'node'),
    // On the PATH of the sessions, in this order. npm puts commands in the prefix itself on Windows.
    bins: [at('bin'), win ? at('npm') : at('npm', 'bin')]
  };
}

// The folders of ghostdev's own tools for a PATH; [] without a state directory (some tests).
const ownPath = (cfg, platform) => (cfg && cfg.stateDir ? ownDirs(cfg.stateDir, platform).bins : []);

// The version in use of what ghostdev keeps itself, or null: { dir, version, target, script, node, env }.
// Read each time: a file of a few lines, asked for when a session starts or the PATH is made.
function managedOf(stateDir, id) {
  if (!stateDir) return null;
  const folder = P.join(stateDir, 'tools', 'managed', id);
  try {
    const { current, versions } = JSON.parse(fs.readFileSync(P.join(folder, 'versions.json'), 'utf8'));
    const found = versions.find((v) => v.dir === current);
    return found ? Object.assign({}, found, { path: P.join(folder, found.dir) }) : null;
  } catch (e) { return null; }
}

// Tools that are not agents (Windows): the program of each, inside the folder of its version.
const TOOL_FILES = { pwsh: { main: ['pwsh.exe'] }, git: { main: ['cmd', 'git.exe'], bash: ['bin', 'bash.exe'] } };
function ownTool(cfg, id, platform = process.platform, part = 'main') {
  const mine = cfg && managedOf(cfg.stateDir, id);
  return mine ? P.join(mine.path, ...TOOL_FILES[id][part]) : null;
}
// Their folders, for a PATH.
const toolDirs = (cfg, platform = process.platform) => (platform === 'win32' ? ['git', 'pwsh'].map((id) => ownTool(cfg, id, platform)).filter(Boolean).map((file) => P.dirname(file)) : []);

const shQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

// The launcher's text. `script` runs on Node; otherwise the target is a program of its own.
// env: set for the command only when the user has not set it (what stops a CLI from updating itself).
function launcherText({ node, target, script, env = {}, platform = process.platform }) {
  if (platform === 'win32') {
    const q = (s) => `"${String(s).replace(/%/g, '%%')}"`;
    const vars = Object.entries(env).map(([k, v]) => `if not defined ${k} set "${k}=${String(v).replace(/%/g, '%%')}"\r\n`).join('');
    return `@echo off\r\nrem ${MARK}: starts this command on ghostdev's own Node.\r\n${vars}${script ? q(node) + ' ' : ''}${q(target)} %*\r\n`;
  }
  const vars = Object.entries(env).map(([k, v]) => `: "\${${k}=${v}}"; export ${k}\n`).join('');
  return `#!/bin/sh\n# ${MARK}: starts this command on ghostdev's own Node.\n${vars}exec ${script ? shQuote(node) + ' ' : ''}${shQuote(target)} "$@"\n`;
}

// What `command` of the package runs, from its package.json, or null when it is not there.
// `prefix`: the npm prefix it was installed in.
async function binOf(prefix, pkg, command, platform = process.platform) {
  const path = platform === 'win32' ? P.win32 : P.posix;
  const folder = platform === 'win32' ? path.join(prefix, 'node_modules', pkg) : path.join(prefix, 'lib', 'node_modules', pkg);
  try {
    const { bin } = JSON.parse(await fsp.readFile(path.join(folder, 'package.json'), 'utf8'));
    const file = typeof bin === 'string' ? bin : bin && bin[command];
    if (typeof file !== 'string') return null;
    const target = path.join(folder, file);
    if (!target.startsWith(folder + path.sep)) return null;
    const head = Buffer.alloc(2);
    const handle = await fsp.open(target, 'r');
    try { await handle.read(head, 0, 2, 0); } finally { await handle.close(); }
    return { target, script: /\.[cm]?js$/i.test(target) || head.toString('latin1') === '#!' };
  } catch (e) { return null; }
}

// Makes bin/ agree with what is installed: the versions ghostdev keeps, else what is on the private
// Node. `wanted`: [{ id, command, npm }]. Returns the commands that run on the private Node.
async function syncLaunchers(dirs, wanted, platform = process.platform) {
  const win = platform === 'win32';
  const path = win ? P.win32 : P.posix;
  if (!await fsp.stat(dirs.root).then(() => true, () => false)) return [];
  const node = await fsp.stat(dirs.nodeExe).then(() => true, () => false);
  const present = [];
  for (const { id, command, npm } of wanted) {
    const file = path.join(dirs.launchers, command + (win ? '.cmd' : ''));
    const mine = id ? managedOf(P.dirname(dirs.root), id) : null;
    const bin = mine || (node && npm ? await binOf(dirs.cli, npm, command, platform) : null);
    if (!bin) { await fsp.rm(file, { force: true }); continue; }
    const onPrivate = !mine || (mine.script && mine.node === dirs.nodeExe);
    const text = launcherText({ node: (mine && mine.node) || dirs.nodeExe, target: mine ? P.join(mine.path, mine.target) : bin.target, script: bin.script, env: (mine && mine.env) || {}, platform });
    if (onPrivate) present.push(command);
    if (await fsp.readFile(file, 'utf8').catch(() => null) === text) continue;
    await fsp.mkdir(dirs.launchers, { recursive: true, mode: 0o700 });
    await fsp.writeFile(file + '.new', text, { mode: 0o755 });
    await fsp.rename(file + '.new', file);
  }
  return present;
}

module.exports = { ownDirs, ownPath, managedOf, ownTool, toolDirs, launcherText, binOf, syncLaunchers };
