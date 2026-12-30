'use strict';
// Test support (no tests here): stand-ins for the programs the server starts by name (agent
// CLIs, gh, a git that records its calls), written in Node and startable on every system.
//
// POSIX: a script with an interpreter line. Windows cannot start a script by name, and what an
// npm-installed CLI is there (name.cmd) goes through cmd.exe, which takes no argument with a
// quote, "%", "!" or a line break (lib/exec.js, spawnPlan). So the stand-in is a real program
// there: a small launcher, compiled once per machine with the C# compiler every Windows has,
// copied to `name.exe` next to `name.js`, which it runs with the Node of the tests and its own
// command line as it got it. Where that compiler is missing or the launcher does not pass its
// check, the stand-in is `name.cmd`, with the limits above.
const fs = require('fs');
const os = require('os');
const P = require('path');
const crypto = require('crypto');
const { spawnSync, execFileSync } = require('child_process');

const WIN = process.platform === 'win32';

// C# 5, which is what the compiler of .NET Framework 4 takes. The arguments are not parsed and
// quoted again: the rest of the command line goes on as it is.
const LAUNCHER = `
using System;
using System.Diagnostics;
using System.IO;
class GhostdevTestLauncher {
  static int Main() {
    string self = Process.GetCurrentProcess().MainModule.FileName;
    string script = Path.ChangeExtension(self, ".js");
    string node = File.ReadAllText(Path.ChangeExtension(self, ".runtime")).Trim();
    string line = Environment.CommandLine;
    int i = 0;
    if (line.Length > 0 && line[0] == '"') { i = line.IndexOf('"', 1); i = i < 0 ? line.Length : i + 1; }
    else { while (i < line.Length && line[i] != ' ' && line[i] != '\\t') i++; }
    ProcessStartInfo info = new ProcessStartInfo(node, "\\"" + script + "\\"" + line.Substring(i));
    info.UseShellExecute = false;
    using (Process child = Process.Start(info)) {
      child.WaitForExit();
      return child.ExitCode;
    }
  }
}
`;

const PROBE = 'process.stdout.write(JSON.stringify([...process.argv.slice(2), require("fs").readFileSync(0, "utf8")])); process.exit(7);';
const PROBE_ARGS = ['plain', 'two words', 'a "quoted" one', '100% & !x! ^', '', 'line\nbreak', 'back\\slash\\'];

function writeLaunched(launcher, dir, name, source) {
  fs.writeFileSync(P.join(dir, `${name}.js`), source);
  fs.writeFileSync(P.join(dir, `${name}.runtime`), process.execPath);
  const file = P.join(dir, `${name}.exe`);
  if (!fs.existsSync(file)) fs.copyFileSync(launcher, file);
  return file;
}

let launcherAnswer; // undefined: not looked for yet; null: not available
function windowsLauncher() {
  if (launcherAnswer !== undefined) return launcherAnswer;
  launcherAnswer = null;
  if (process.env.GHOSTDEV_TEST_LAUNCHER === 'cmd') return null; // to run the suite on the fallback
  try {
    const id = crypto.createHash('sha256').update(LAUNCHER + PROBE).digest('hex').slice(0, 12);
    const dir = P.join(os.tmpdir(), `gd-test-launcher-${id}`);
    const exe = P.join(dir, 'launcher.exe');
    if (!fs.existsSync(exe)) {
      const root = process.env.SystemRoot || process.env.windir || 'C:\\Windows';
      const csc = ['Framework64', 'Framework'].map((f) => P.join(root, 'Microsoft.NET', f, 'v4.0.30319', 'csc.exe')).find((f) => fs.existsSync(f));
      if (!csc) return null;
      // Built aside and checked there, then moved into place: other test files do the same at
      // the same moment, and whichever comes first wins.
      const work = fs.mkdtempSync(P.join(os.tmpdir(), 'gd-test-launcher-build-'));
      try {
        fs.writeFileSync(P.join(work, 'launcher.cs'), LAUNCHER);
        const built = spawnSync(csc, ['/nologo', '/optimize+', '/target:exe', '/out:launcher.exe', 'launcher.cs'], { cwd: work, encoding: 'utf8', timeout: 120000, windowsHide: true });
        if (built.status !== 0 || !fs.existsSync(P.join(work, 'launcher.exe'))) return null;
        const probe = writeLaunched(P.join(work, 'launcher.exe'), work, 'probe', PROBE);
        const ran = spawnSync(probe, PROBE_ARGS, { input: 'standard input', encoding: 'utf8', timeout: 60000, windowsHide: true });
        if (ran.status !== 7 || ran.stdout !== JSON.stringify([...PROBE_ARGS, 'standard input'])) return null;
        fs.mkdirSync(dir, { recursive: true });
        try { fs.renameSync(P.join(work, 'launcher.exe'), exe); } catch (e) { if (!fs.existsSync(exe)) return null; }
      } finally { fs.rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
    }
    launcherAnswer = exe;
  } catch (e) { launcherAnswer = null; }
  return launcherAnswer;
}

// Whether a stand-in takes any argument (true on POSIX): false when it is a batch file.
const anyArgument = () => !WIN || !!windowsLauncher();
// The skip reason for a test whose stand-in is given an argument a batch file cannot take.
const needsAnyArgument = () => !anyArgument() && 'the stand-in program is a batch file here (no C# compiler for the launcher), and cmd.exe takes no argument with a quote, %, ! or a line break';

// The program `name` in `dir`, running the Node `source`. Returns the file a lookup finds.
// Writing it again replaces the source and keeps the file.
function nodeProgram(dir, name, source) {
  fs.mkdirSync(dir, { recursive: true });
  if (!WIN) {
    const file = P.join(dir, name);
    fs.writeFileSync(file, `#!${process.execPath}\n${source}`, { mode: 0o755 });
    return file;
  }
  const launcher = windowsLauncher();
  if (launcher) return writeLaunched(launcher, dir, name, source);
  fs.writeFileSync(P.join(dir, `${name}.js`), source);
  const file = P.join(dir, `${name}.cmd`);
  fs.writeFileSync(file, `@echo off\r\n"${process.execPath}" "%~dp0${name}.js" %*\r\n`);
  return file;
}

// The program `name` of this machine's PATH (`git` is git.exe on Windows), or undefined.
function onPath(name, path = process.env.PATH || process.env.Path || '') {
  const names = WIN ? [`${name}.exe`, `${name}.cmd`, `${name}.bat`] : [name];
  for (const dir of path.split(P.delimiter)) {
    for (const candidate of names) {
      const file = P.join(dir, candidate);
      try { if (dir && fs.statSync(file).isFile()) return file; } catch (e) { /* not here */ }
    }
  }
  return undefined;
}

// The shell a hook or status line command of Claude Code runs in: /bin/sh, and Git Bash on Windows.
function hookShell() {
  if (!WIN) return '/bin/sh';
  return require('../../../bin/ghostdev-statusline').gitBash(process.env);
}

// Runs such a command the way a session would: on Windows the commands are the bare names of
// bin/win, found on the session's PATH, and they read the session's files from the state directory.
function runHook(command, input, { stateDir } = {}) {
  const env = WIN
    ? Object.assign({}, process.env, { PATH: `${P.join(__dirname, '..', '..', '..', 'bin', 'win')}${P.delimiter}${process.env.PATH}`,
      GHOSTDEV_STATE_DIR: stateDir, GHOSTDEV_NODE: process.execPath })
    : process.env;
  return execFileSync(hookShell(), ['-c', command], { input, env });
}

module.exports = { nodeProgram, onPath, anyArgument, needsAnyArgument, hookShell, runHook };
