'use strict';
// What ghostdev installs for itself, all of it below <state>/tools and none of it touching the
// system's Node or npm:
//   npm/       a per-user npm prefix, for when npm's own global folder is not writable
//   node/      a private Node (runtime.js), for the CLIs the system's Node is too old for
//   node-cli/  the npm prefix of those CLIs
//   bin/       one launcher for each of them, which starts it on node/ and changes nothing else:
//              what the agent runs keeps finding the system's Node on PATH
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
    root, tmp: at('tmp'), npm: at('npm'), cli: at('node-cli'), node: at('node'), launchers: at('bin'),
    nodeBin: win ? at('node') : at('node', 'bin'), nodeExe: win ? at('node', 'node.exe') : at('node', 'bin', 'node'),
    // On the PATH of the sessions, in this order. npm puts commands in the prefix itself on Windows.
    bins: [at('bin'), win ? at('npm') : at('npm', 'bin')]
  };
}

// The folders of ghostdev's own tools for a PATH; [] without a state directory (some tests).
const ownPath = (cfg, platform) => (cfg && cfg.stateDir ? ownDirs(cfg.stateDir, platform).bins : []);

const shQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

// The launcher's text. `script` runs on Node; otherwise the target is a program of its own.
function launcherText({ node, target, script, platform = process.platform }) {
  if (platform === 'win32') {
    const q = (s) => `"${String(s).replace(/%/g, '%%')}"`;
    return `@echo off\r\nrem ${MARK}: starts this command on ghostdev's own Node.\r\n${script ? q(node) + ' ' : ''}${q(target)} %*\r\n`;
  }
  return `#!/bin/sh\n# ${MARK}: starts this command on ghostdev's own Node.\nexec ${script ? shQuote(node) + ' ' : ''}${shQuote(target)} "$@"\n`;
}

// What `command` of the package runs, from its package.json, or null when it is not there.
async function binOf(dirs, pkg, command, platform = process.platform) {
  const path = platform === 'win32' ? P.win32 : P.posix;
  const folder = platform === 'win32' ? path.join(dirs.cli, 'node_modules', pkg) : path.join(dirs.cli, 'lib', 'node_modules', pkg);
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

// Makes bin/ agree with what is installed on the private Node. `wanted`: [{ command, npm }].
// Returns the commands that have a launcher.
async function syncLaunchers(dirs, wanted, platform = process.platform) {
  const win = platform === 'win32';
  const path = win ? P.win32 : P.posix;
  if (!await fsp.stat(dirs.root).then(() => true, () => false)) return [];
  const node = await fsp.stat(dirs.nodeExe).then(() => true, () => false);
  const present = [];
  for (const { command, npm } of wanted) {
    const file = path.join(dirs.launchers, command + (win ? '.cmd' : ''));
    const bin = node && npm ? await binOf(dirs, npm, command, platform) : null;
    if (!bin) { await fsp.rm(file, { force: true }); continue; }
    const text = launcherText({ node: dirs.nodeExe, ...bin, platform });
    present.push(command);
    if (await fsp.readFile(file, 'utf8').catch(() => null) === text) continue;
    await fsp.mkdir(dirs.launchers, { recursive: true, mode: 0o700 });
    await fsp.writeFile(file + '.new', text, { mode: 0o755 });
    await fsp.rename(file + '.new', file);
  }
  return present;
}

module.exports = { ownDirs, ownPath, launcherText, syncLaunchers };
