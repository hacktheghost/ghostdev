'use strict';
/*
 * How something is installed: one function for each way. All of them are given `job` (its steps,
 * its output, its AbortSignal) and answer with the entry of a new version (versions.js), or, for
 * a copy that is changed where it is, with nothing. Whatever they throw has `setup` or `output`
 * for classify.js; what they had begun is taken away by who called them.
 */
const fs = require('fs');
const os = require('os');
const P = require('path');
const { spawn } = require('child_process');
const { cleanEnv, spawnPlan, contained, killTree, which } = require('../exec');
const { binOf } = require('../agent-setup/own-tools');
const { satisfies } = require('../agent-setup/engines');
const { startProblem, classify, redact, tail } = require('../agent-setup/classify');
const { failure } = require('./download');

const fsp = fs.promises;
const LIMIT_MS = 30 * 60 * 1000;
const PROBE_MS = 90 * 1000; // the first start of a new program is looked at by the antivirus of Windows
const VERSION_RE = /\d+\.\d+(?:\.\d+)+(?:-[0-9A-Za-z.]+)?/;
const NICE = 10;

const cancelled = () => Object.assign(new Error('cancelled'), { setup: { code: 'cancelled', params: {} } });

// Runs a program to its end, what it prints going to the job line by line. In a job object on
// Windows and a process group elsewhere, so that cancelling takes all of it.
function runIn(job, file, args, { cwd, env, platform = process.platform, limit = LIMIT_MS, line = () => {}, show = null }) {
  return new Promise((resolve, reject) => {
    if (job.signal.aborted) return reject(cancelled());
    const childEnv = cleanEnv(env);
    let child;
    job.fact({ kind: 'command', text: redact(show || [file, ...args].map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')) });
    try {
      const plan = contained(spawnPlan(file, args, { platform }), { env: childEnv, platform });
      child = spawn(plan.file, plan.args, Object.assign({ cwd, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] }, platform === 'win32' ? { windowsHide: true } : { detached: true }, plan.options));
    } catch (e) { return reject(e); }
    try { if (child.pid) os.setPriority(child.pid, NICE); } catch (e) { /* it ended, or may not */ }
    let output = '', timedOut = false;
    const stop = () => killTree(child, { grace: 1500, platform });
    const timer = setTimeout(() => { timedOut = true; stop(); }, limit);
    const eat = (chunk) => {
      const text = chunk.toString('utf8');
      output = (output + text).slice(-200000);
      job.out(text);
      for (const one of text.split(/[\r\n]+/)) if (one) line(one);
    };
    child.stdout.on('data', eat);
    child.stderr.on('data', eat);
    job.signal.addEventListener('abort', stop, { once: true });
    const over = () => { clearTimeout(timer); job.signal.removeEventListener('abort', stop); };
    child.on('error', (e) => { over(); reject(job.signal.aborted ? cancelled() : e); });
    child.on('close', (code) => {
      over();
      if (job.signal.aborted) return reject(cancelled());
      if (timedOut) return reject(failure('timeout', 'it took too long', { minutes: Math.round(limit / 60000) }));
      if (code === 0) return resolve(output);
      reject(Object.assign(new Error(`it ended with ${code}`), { output, exit: code }));
    });
  });
}

// Does it start, and which version does it say it is? Throws why not.
async function probe(file, args, { env, runCmd, versionOf = (text) => (VERSION_RE.exec(text) || [null])[0], signal }) {
  let out;
  try { out = await runCmd(file, args, { timeout: PROBE_MS, maxBuffer: 1 << 18, baseEnv: env, cwd: os.tmpdir(), signal }); }
  catch (e) {
    if (e.code === 'ABORT_ERR') throw cancelled();
    const problem = startProblem({ error: e });
    throw failure(problem ? problem.code : 'exits', e.message, problem ? problem.params : {});
  }
  const problem = startProblem(out);
  const version = versionOf(out.stdout) || versionOf(out.stderr);
  if (problem || out.code !== 0) throw Object.assign(failure(problem ? problem.code : 'exits', 'it does not start', problem ? problem.params : { status: out.code }), { output: `${out.stdout}\n${out.stderr}` });
  if (!version) throw Object.assign(failure('noVersion', 'it does not say its version'), { output: `${out.stdout}\n${out.stderr}` });
  return version;
}

async function sizeOf(dir) {
  let total = 0;
  for (const e of await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const path = P.join(dir, e.name);
    total += e.isDirectory() ? await sizeOf(path) : await fsp.lstat(path).then((s) => s.size, () => 0);
  }
  return total;
}

function createWays({ cfg, dirs, facts, runtime, downloads, versions, resolvePath, runCmd, platform, npmBase, runner = runIn }) {
  const win = platform === 'win32';
  const base = async (more = {}) => Object.assign({}, cfg.env, { PATH: await resolvePath() }, more);
  const home = cfg.env.HOME || cfg.env.USERPROFILE || os.homedir();

  // The Node a package runs on: the machine's when it is new enough, else ghostdev's own, which is
  // downloaded when it is not there yet. -> { exe, npm: [file, ...args], path, own }
  async function nodeFor(job, range) {
    const sys = await facts.system();
    if (sys.node && sys.npm && sys.tools.node && satisfies(sys.node.version, range) !== false) return { exe: sys.tools.node, npm: [sys.tools.npm], path: null, own: false };
    const have = await runtime.installed();
    if (!have || satisfies(have.version, range) === false) {
      job.step('node');
      const stop = () => { runtime.cancel(); };
      job.signal.addEventListener('abort', stop, { once: true });
      const follow = setInterval(() => runtime.view().then((v) => { if (v.status !== 'ready') job.progress(v.received, v.total, v.version); }, () => {}), 400);
      let result;
      try { result = await runtime.start(range); } finally { clearInterval(follow); job.signal.removeEventListener('abort', stop); }
      if (job.signal.aborted) throw cancelled();
      if (!result.ok) throw Object.assign(failure(result.error.code, result.error.detail || 'Node could not be downloaded', result.error.params), { output: result.error.detail });
      job.fact({ kind: 'file', url: 'https://nodejs.org/dist/', path: dirs.node, note: `Node ${(await runtime.installed() || {}).version}`, checked: 'sha256' });
    }
    const cli = win ? P.join(dirs.nodeBin, 'node_modules', 'npm', 'bin', 'npm-cli.js') : P.join(dirs.nodeBin, 'npm');
    return { exe: dirs.nodeExe, npm: win ? [dirs.nodeExe, cli] : [cli], path: dirs.nodeBin, own: true };
  }

  return {
    probe: async (file, args, options = {}) => probe(file, args, Object.assign({ env: await base(options.env), runCmd }, options, { env: await base(options.env) })),

    // An npm package in a prefix of its own.
    async npm(job, { id, def, entry, release, into }) {
      const range = release.engines || entry.engines || null;
      const node = await nodeFor(job, range);
      const sys = await facts.system();
      const cache = P.join(dirs.work, 'npm-cache');
      await fsp.mkdir(cache, { recursive: true, mode: 0o700 });
      const major = node.own ? 0 : parseInt((sys.npm || {}).version || '0', 10);
      const args = [...node.npm.slice(1), 'install', '-g', '--prefix', into, '--cache', cache, '--no-fund', '--no-audit', '--no-update-notifier', '--loglevel=http', '--foreground-scripts',
        ...(entry.npmArgs || []), ...(entry.scripts && major >= 12 ? [`--allow-scripts=${entry.npm}`] : []), `${entry.npm}@${release.version}`];
      const path = await resolvePath();
      const env = await base(node.path ? { PATH: node.path + P.delimiter + path } : {});
      job.fact({ kind: 'package', url: `${npmBase}/${entry.npm}`, note: `${entry.npm} ${release.version}`, path: into, checked: 'npm' });
      job.step('download');
      let last = 0;
      const follow = setInterval(async () => { const size = await sizeOf(cache); if (size > last) { last = size; job.progress(size, 0); } }, 1000);
      try {
        await runner(job, node.npm[0], args, { cwd: os.tmpdir(), env, platform, line(text) { if (/^> |\badded \d+ package|\bpostinstall\b/.test(text)) job.step('install'); } });
      } finally {
        clearInterval(follow);
        await fsp.rm(cache, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
      }
      job.step('check');
      const bin = await binOf(into, entry.npm, def.command, platform);
      if (!bin) throw failure('noCommand', `the package has no ${def.command}`, { command: def.command });
      const extra = Object.assign({}, entry.env);
      if (entry.defaults && !await fsp.stat(entry.defaults.path[platform] || '/').then((s) => s.isFile(), () => false)) {
        const file = P.join(into, 'ghostdev-defaults.json');
        await fsp.writeFile(file, '{"general":{"enableAutoUpdate":false}}\n', { mode: 0o600 });
        extra[entry.defaults.variable] = file;
      }
      const version = await probe(bin.script ? node.exe : bin.target, [...(bin.script ? [bin.target] : []), ...def.setup.version], { env: await base(extra), runCmd, signal: job.signal });
      return { version, wanted: release.version, target: P.relative(into, bin.target), script: bin.script, node: bin.script ? node.exe : null, env: extra };
    },

    // The vendor's own build, checked against the checksum the vendor publishes.
    async archive(job, { id, release, into, main, args = ['--version'], env = {}, versionOf }) {
      await fsp.mkdir(dirs.work, { recursive: true, mode: 0o700 });
      const name = release.file.replace(/[^\w.-]/g, '_');
      const part = P.join(dirs.work, `${id}-${release.version}-${name}`);
      job.step('download');
      const { url } = await downloads.file(release.url, part, { signal: job.signal, max: 400 << 20, progress: (n, total) => job.progress(n, total || release.size) })
        .catch((e) => { throw job.signal.aborted ? cancelled() : e; });
      if (await downloads.digest(part, release.algorithm) !== release.sum) {
        await fsp.rm(part, { force: true });
        throw failure('checksum', 'the download does not match its published checksum');
      }
      job.fact({ kind: 'file', url: release.url, from: url === release.url ? null : new URL(url).host, [release.algorithm]: release.sum, path: into, checked: release.algorithm });
      job.step('install');
      if (/\.7z\.exe$/i.test(name)) {
        // Git's portable edition unpacks itself. -y and -o are the switches of the 7-Zip module it is
        // made with; its README names the step that is left when it is unpacked in another way.
        const run_ = part + '.run.exe';
        await fsp.rename(part, run_);
        try { await runner(job, run_, ['-y', `-o${into}`], { cwd: dirs.work, env: await base(), platform }); } finally { await fsp.rm(run_, { force: true, maxRetries: 3 }).catch(() => {}); }
        if (await fsp.stat(P.join(into, 'post-install.bat')).then(() => true, () => false)) {
          const root = cfg.env.SystemRoot || cfg.env.windir || 'C:\\Windows';
          await runner(job, P.win32.join(root, 'System32', 'cmd.exe'), ['/d', '/c', 'post-install.bat'], { cwd: into, env: await base(), platform }).catch((e) => { if (job.signal.aborted) throw e; });
        }
      } else if (/\.exe$/i.test(name)) await fsp.rename(part, P.join(into, main[0]));
      else await downloads.unpack(part, into, { signal: job.signal }).catch((e) => { throw job.signal.aborted ? cancelled() : e; });
      await fsp.rm(part, { force: true });
      job.step('check');
      const file = await firstFile(into, main);
      if (!file) throw failure('noCommand', `the archive has no ${main[0]}`, { command: main[0] });
      if (!win) await fsp.chmod(file, 0o755);
      const version = await probe(file, args, { env: await base(env), runCmd, versionOf, signal: job.signal });
      return { version, wanted: release.version, target: P.relative(into, file), script: false, node: null, env, sum: release.sum };
    },

    // The vendor's installer: downloaded to a file, its checksum written down, and that file run.
    async script(job, { id, entry, script }) {
      await fsp.mkdir(dirs.work, { recursive: true, mode: 0o700 });
      const file = P.join(dirs.work, `${id}-installer${win ? '.ps1' : '.sh'}`);
      job.step('download');
      await fsp.rm(file, { force: true });
      const { url } = await downloads.file(script.url, file, { signal: job.signal, max: 8 << 20, progress: job.progress }).catch((e) => { throw job.signal.aborted ? cancelled() : e; });
      const sum = await downloads.digest(file);
      const text = await fsp.readFile(file);
      // A page instead of a script: a region that is not served, a portal.
      if (/^\s*<(?:!doctype|html)/i.test(text.subarray(0, 200).toString('utf8'))) throw failure('forbidden', 'the address answered with a web page');
      // Windows PowerShell reads a file without a mark as the code page of the machine.
      if (win && !text.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))) await fsp.writeFile(file, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), text]));
      job.fact({ kind: 'script', url: script.url, from: url === script.url ? null : new URL(url).host, sha256: sum, path: file });
      job.step('install');
      const vendor = entry.vendor;
      const args = (vendor.args && vendor.args[win ? 'win32' : 'posix']) || [];
      const env = await base(vendor.env);
      try {
        if (win) {
          const root = cfg.env.SystemRoot || cfg.env.windir || 'C:\\Windows';
          await runner(job, P.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file, ...args], { cwd: home, env, platform });
        } else {
          const shell = await which(script.shell, env.PATH);
          if (!shell) throw failure('missingTool', `${script.shell} is not installed`, { tool: script.shell });
          await runner(job, shell, [file, ...args], { cwd: home, env, platform });
        }
      } finally { await fsp.rm(file, { force: true }).catch(() => {}); }
      job.step('check');
      return sum;
    },

    // A copy the user installed, through what installed it: one command line.
    async own(job, { command }) {
      job.step('install');
      const env = await base();
      if (win) {
        const root = cfg.env.SystemRoot || cfg.env.windir || 'C:\\Windows';
        const line = `$ProgressPreference = 'SilentlyContinue'; $global:LASTEXITCODE = 0; ${command}; if (-not $?) { exit $(if ($LASTEXITCODE) { $LASTEXITCODE } else { 1 }) }; exit $LASTEXITCODE`;
        await runner(job, P.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(line, 'utf16le').toString('base64')], { cwd: home, env, platform, show: command });
      } else await runner(job, '/bin/sh', ['-c', command], { cwd: home, env, platform, show: command });
      job.step('check');
    }
  };
}

// The first of `names` in a folder or one level below it.
async function firstFile(root, names) {
  const isFile = (path) => fsp.stat(path).then((s) => s.isFile(), () => false);
  const below = (await fsp.readdir(root, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => P.join(root, e.name));
  for (const dir of [root, ...below]) for (const name of names) if (await isFile(P.join(dir, name))) return P.join(dir, name);
  return null;
}

// Why it failed, for the interface: { cause, params, also, detail }.
function explain(e, output = '') {
  if (e.setup) return { cause: e.setup.code, params: e.setup.params || {}, also: [], detail: tail([output, e.output || '', e.message].join('\n'), 40) };
  if (e.code === 'ENOSPC') return { cause: 'noSpace', params: {}, also: [], detail: e.message };
  if (['EACCES', 'EPERM', 'EROFS'].includes(e.code)) return { cause: 'permission', params: e.path ? { path: e.path } : {}, also: [], detail: e.message };
  const seen = classify([output, e.output || '', e.code || '', e.message].join('\n'));
  return Object.assign(seen, { detail: tail([output, e.message].join('\n'), 40) });
}

module.exports = { createWays, explain, cancelled, probe, firstFile };
