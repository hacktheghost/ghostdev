'use strict';
/*
 * ghostdev-stats: tiny JSON backend for the GHOST.dev web terminal.
 *
 * Serves on 127.0.0.1:<port> (default 9090), proxied under /api/ by nginx. State-changing
 * requests are POST/PUT only and must carry `X-Ghostdev: 1` (CSRF guard).
 *
 *   GET  /healthz                     liveness + version
 *   GET  /stats                       machine stats, IPs, node label, Claude Code version
 *   GET  /sessions                    tmux sessions, each annotated with its Claude state
 *   GET  /sessions/peek?s=&lines=     last lines of a session's active pane
 *   POST /sessions/kill|rename|send   { s, ... }
 *   --- file explorer (confined to GHOSTDEV_FILES_ROOT, symlinks included) ---
 *   GET  /fs/list?path=   GET /fs/read?path=[&dl=1]   PUT /fs/upload?path=&name=[&overwrite=1]
 *   POST /fs/save|create|mkdir|rename|move|delete|fetch-url
 *
 * No external dependencies (Node >= 18 stdlib only). No secrets: everything is configured
 * through environment variables (see .env.example). The optional Proxmox host-stats module
 * uses a READ-ONLY API token (never a root password) and is OFF by default.
 */
const http = require('http');
const https = require('https');
const fs = require('fs');
const os = require('os');
const P = require('path');
const net = require('net');
const dns = require('dns');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { pipeline } = require('stream');
const fsp = fs.promises;

let VERSION = '2.0.0'; // fallback when installed without package.json next to this file
try { VERSION = require('./package.json').version || VERSION; } catch (e) { /* keep fallback */ }

// ---------------------------------------------------------------------------
// Claude state detection (the headline feature).
// Heuristic over the visible tmux pane, verified against Claude Code 2.1.358. Claude's UI
// changes between releases, so these are intentionally easy to find and edit.
// See docs/claude-status.md.
//   input box present (a "❯" line right under a horizontal rule, rule again below):
//       busy  = "esc to interrupt" in the footer, or a spinner line just above the box
//               ("✶ Crystallizing…", "* Burrowing… (4m 8s · ↓ 21.6k tokens)",
//               "✻ Waiting for 3 background agents to finish")
//       input = otherwise (dialog text left in the scrollback is ignored)
//   no input box (a dialog replaced it):
//       perms = permission / trust / question dialog
//       busy  = spinner or "esc to interrupt"
//       input = other menus (RE_READY), else busy
// ---------------------------------------------------------------------------
const RE_PERMS = /Do you want to (?:proceed|make|create|run|allow|apply|edit|overwrite|delete|use)|Would you like to proceed\?|Yes, and don'?t ask again|No, and tell Claude|❯\s*\d+\.\s*(?:Yes|Allow)\b|Trust this folder\?|Do you trust the files|Enter to select · ↑\/↓/i;
const RE_BUSY = /esc to interrupt|Waiting for \d+ background \w+ to finish|^\s*[·✢✳✶✻✽✺✷✸✹*]\s+[^\n]{0,80}?…(?:\s*\(|[ \t]*(?:$|Jump to))/m;
const RE_READY = /^[❯!](?:\s|$)|esc to (?:cancel|exit)|enter to (?:confirm|save|select)/im;
const RE_RULE = /^\s*─{4,}/;
const RE_PROMPT = /^[❯!](?:\s|$)/;

function classifyPane(text) {
  const lines = String(text).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').split('\n');
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  let box = -1;
  for (let i = lines.length - 2; i >= Math.max(1, lines.length - 40); i--) {
    if (RE_PROMPT.test(lines[i]) && RE_RULE.test(lines[i - 1]) && lines.slice(i + 1).some((l) => RE_RULE.test(l))) { box = i; break; }
  }
  if (box >= 0) {
    // Above the box only spinner lines count: transcript text may quote "esc to interrupt".
    const above = lines.slice(Math.max(0, box - 9), box - 1).filter((l) => !/esc to interrupt/.test(l));
    const footer = lines.slice(box + 1).filter((l) => /esc to interrupt/.test(l));
    return RE_BUSY.test(above.concat(footer).join('\n')) ? 'busy' : 'input';
  }
  const tail = lines.slice(-15).join('\n');
  if (RE_PERMS.test(tail)) return 'perms';
  if (RE_BUSY.test(tail)) return 'busy';
  return RE_READY.test(tail) ? 'input' : 'busy';
}

// ---------------------------------------------------------------------------
// Config (all via env, with safe defaults)
// ---------------------------------------------------------------------------
function loadConfig(env) {
  const root = env.GHOSTDEV_FILES_ROOT || os.homedir();
  let filesRoot;
  try { filesRoot = fs.realpathSync(root); } catch (e) { filesRoot = P.resolve(root); }
  const maxUp = Number(env.GHOSTDEV_MAX_UPLOAD_MB);
  return {
    env,
    port: parseInt(env.GHOSTDEV_STATS_PORT || '9090', 10),
    bind: env.GHOSTDEV_STATS_BIND || '127.0.0.1',
    label: env.GHOSTDEV_NODE_LABEL || os.hostname(),
    showPublicIp: (env.GHOSTDEV_SHOW_PUBLIC_IP || 'true') !== 'false',
    tmuxUser: env.GHOSTDEV_TMUX_USER || '',
    filesEnabled: (env.GHOSTDEV_FILES_ENABLED || 'true') !== 'false',
    filesRw: (env.GHOSTDEV_FILES_READONLY || 'false') !== 'true',
    filesRoot,
    maxUpload: (maxUp > 0 ? maxUp : 2048) * 1024 * 1024,
    fetchUrl: (env.GHOSTDEV_FETCH_URL || 'true') !== 'false',
    hostModule: env.GHOSTDEV_HOST_STATS_MODULE || '',
    pve: {
      enabled: env.GHOSTDEV_PROXMOX_ENABLED === 'true',
      host: env.GHOSTDEV_PROXMOX_HOST || '',
      tokenId: env.GHOSTDEV_PROXMOX_TOKEN_ID || '',
      secret: env.GHOSTDEV_PROXMOX_TOKEN_SECRET || '',
      node: env.GHOSTDEV_PROXMOX_NODE || ''
    }
  };
}

const MAX_URL_FETCH = 4 * 1024 * 1024 * 1024; // remote URL download cap
const FETCH_DEADLINE = 30 * 60 * 1000;
const SMALL_BODY = 64 * 1024;
const SAVE_BODY = 8 * 1024 * 1024;
const SESS_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,40}$/;
const SEND_KEYS = new Set(('Enter Escape Tab BTab Space BSpace Up Down Left Right Home End PPage NPage DC ' +
  'C-c C-d C-z C-l C-a C-e C-r C-u C-w C-b').split(' '));

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const FS_ERRORS = {
  ENOENT: [404, 'not found'], EEXIST: [409, 'already exists'], ENOTEMPTY: [409, 'target not empty'],
  ENOTDIR: [400, 'not a directory'], EISDIR: [400, 'is a directory'], EACCES: [403, 'permission denied'],
  EPERM: [403, 'permission denied'], EROFS: [403, 'read-only filesystem'], ENOSPC: [507, 'no space left'],
  ENAMETOOLONG: [400, 'name too long'], EINVAL: [400, 'invalid operation'], ELOOP: [400, 'symlink loop']
};

// Cache an async producer for `ttl` ms; concurrent callers share the in-flight promise.
function cached(ttl, produce) {
  let value, at = 0, pending = null, gen = 0;
  const get = () => {
    if (at && Date.now() - at < ttl) return Promise.resolve(value);
    if (!pending) {
      const g = gen;
      const p = Promise.resolve().then(produce).then((v) => {
        if (g === gen) { value = v; at = Date.now(); pending = null; }
        return v;
      }, (e) => { if (g === gen) pending = null; throw e; });
      pending = p;
    }
    return pending;
  };
  get.invalidate = () => { gen++; at = 0; pending = null; };
  return get;
}

const lastLog = new Map();
function logLimited(tag, err) {
  if (Date.now() - (lastLog.get(tag) || 0) < 60000) return;
  lastLog.set(tag, Date.now());
  console.error(`[${tag}] ${(err && err.message) || err}`);
}

function withTimeout(promise, ms) {
  let t;
  return Promise.race([promise, new Promise((_, rej) => { t = setTimeout(() => rej(new Error('timeout')), ms); })])
    .finally(() => clearTimeout(t));
}

async function readText(path) { try { return await fsp.readFile(path, 'utf8'); } catch (e) { return ''; } }

// ---------------------------------------------------------------------------
// Local machine stats
// ---------------------------------------------------------------------------
function localIp() {
  const ifs = os.networkInterfaces();
  for (const name of Object.keys(ifs)) {
    for (const a of ifs[name] || []) {
      if (a.family === 'IPv4' && !a.internal) return a.address;
    }
  }
  return '127.0.0.1';
}

function cpuSampler() {
  let prev = null, at = 0, pct = 0;
  return async () => {
    if (prev && Date.now() - at < 1000) return pct; // short windows are just noise
    at = Date.now();
    const line = (await readText('/proc/stat')).split('\n')[0];
    const p = line.trim().split(/\s+/).slice(1).map(Number);
    const cur = { idle: (p[3] || 0) + (p[4] || 0), total: p.reduce((a, b) => a + b, 0) };
    if (prev && cur.total > prev.total) {
      pct = Math.round(Math.max(0, Math.min(100, (1 - (cur.idle - prev.idle) / (cur.total - prev.total)) * 100)));
    }
    prev = cur;
    return pct;
  };
}

async function localMem() { // cgroup v2 if limited, else /proc/meminfo
  const cur = parseInt(await readText('/sys/fs/cgroup/memory.current'), 10);
  const max = parseInt(await readText('/sys/fs/cgroup/memory.max'), 10);
  if (max && !isNaN(cur)) return { used: cur, total: max };
  const mi = await readText('/proc/meminfo');
  const tot = (mi.match(/MemTotal:\s+(\d+)/) || [])[1] * 1024;
  const av = (mi.match(/MemAvailable:\s+(\d+)/) || [])[1] * 1024;
  return tot ? { used: tot - av, total: tot } : { used: os.totalmem() - os.freemem(), total: os.totalmem() };
}

async function localDisk() {
  try {
    if (fsp.statfs) {
      const s = await fsp.statfs('/');
      return { used: (s.blocks - s.bfree) * s.bsize, total: s.blocks * s.bsize };
    }
    const out = await new Promise((res, rej) => execFile('df', ['-kP', '/'], (e, o) => (e ? rej(e) : res(o))));
    const f = out.trim().split('\n')[1].split(/\s+/);
    return { used: f[2] * 1024, total: f[1] * 1024 };
  } catch (e) { return { used: 0, total: 0 }; }
}

async function loadAndUptime() {
  const l = (await readText('/proc/loadavg')).split(' ').slice(0, 3).map(Number);
  const up = parseFloat(await readText('/proc/uptime'));
  return { load: l.length === 3 ? l : os.loadavg(), uptime: Math.round(up || os.uptime()) };
}

// ---------------------------------------------------------------------------
// Host stats providers: a user module, or the built-in Proxmox one (READ-ONLY token)
// ---------------------------------------------------------------------------
function proxmoxProvider(pve) {
  let node = pve.node || null;
  const get = (path) => new Promise((resolve, reject) => {
    const req = https.request({
      host: pve.host, port: 8006, path: '/api2/json' + path,
      rejectUnauthorized: false, timeout: 6000,
      headers: { Authorization: `PVEAPIToken=${pve.tokenId}=${pve.secret}` }
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('error', reject);
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString()).data); }
        catch (e) { reject(new Error('bad Proxmox response (http ' + res.statusCode + ')')); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.end();
  });
  return async () => {
    if (!node) { const n = await get('/nodes'); node = (n && n[0] && n[0].node) || 'pve'; }
    const s = await get(`/nodes/${encodeURIComponent(node)}/status`);
    return {
      cpu: Math.round((s.cpu || 0) * 100),
      mem: { used: s.memory.used, total: s.memory.total },
      disk: { used: s.rootfs.used, total: s.rootfs.total },
      node
    };
  };
}

// Returns null when no provider is configured, else () => Promise<stats | {error:true}>.
function hostStatsSource(cfg) {
  let provider = null;
  if (cfg.hostModule) {
    try {
      const mod = require(cfg.hostModule);
      if (typeof mod.hostStats !== 'function') throw new Error('module does not export hostStats()');
      provider = mod.hostStats;
    } catch (e) {
      logLimited('host-stats', e);
      provider = () => { throw e; };
    }
  } else if (cfg.pve.enabled && cfg.pve.host && cfg.pve.tokenId && cfg.pve.secret) {
    provider = proxmoxProvider(cfg.pve);
  }
  if (!provider) return null;
  return cached(5000, async () => {
    try {
      const r = await withTimeout(Promise.resolve().then(provider), 8000);
      if (!r || !r.mem || !r.disk) throw new Error('provider returned an invalid result');
      return r;
    } catch (e) { logLimited('host-stats', e); return { error: true }; }
  });
}

// ---------------------------------------------------------------------------
// tmux sessions (as this process's user, or via runuser if configured)
// ---------------------------------------------------------------------------
function tmuxRunner(cfg) {
  const asUser = cfg.tmuxUser && process.getuid && process.getuid() === 0;
  return (args) => new Promise((resolve, reject) => {
    // -u: without a UTF-8 locale tmux replaces tabs and "❯" with "_".
    const argv = ['-u'].concat(args);
    execFile(asUser ? '/usr/sbin/runuser' : 'tmux',
      asUser ? ['-u', cfg.tmuxUser, '--', 'tmux'].concat(argv) : argv,
      { encoding: 'utf8', maxBuffer: 4 << 20, timeout: 5000, env: cfg.env },
      (err, stdout, stderr) => {
        if (!err) return resolve(stdout);
        err.stderr = String(stderr || '').trim();
        reject(err);
      });
  });
}
const noServer = (e) => /no server running|error connecting to .*\((?:No such file|Connection refused)|no sessions/i.test(e.stderr || '');
const noTarget = (e) => noServer(e) || /can't find|session not found|no such session/i.test(e.stderr || '');

function isClaudeArgv(argv) {
  const base = P.basename(argv[0] || '');
  if (base === 'claude' || base === 'claude.exe') return true;
  if (!/^(node|bun)$/.test(base)) return false;
  const script = argv.slice(1).find((a) => a && !a.startsWith('-')) || '';
  return P.basename(script) === 'claude' || /\/@anthropic-ai\/claude-code\//.test(script);
}

// Walk a pane's process tree. true/false, or null when /proc can't answer.
async function procHasClaude(pid, depth, budget) {
  const cmdline = await readText(`/proc/${pid}/cmdline`);
  if (!cmdline) return depth === 0 ? null : false;
  if (isClaudeArgv(cmdline.split('\0'))) return true;
  if (depth >= 4) return false;
  let kids = '';
  try {
    for (const tid of await fsp.readdir(`/proc/${pid}/task`)) {
      kids += ' ' + await fsp.readFile(`/proc/${pid}/task/${tid}/children`, 'utf8');
    }
  } catch (e) { return depth === 0 ? null : false; }
  for (const kid of kids.split(/\s+/).filter(Boolean)) {
    if (--budget.n < 0) break;
    if (await procHasClaude(kid, depth + 1, budget)) return true;
  }
  return false;
}

const SEP = '|~|';
const PANE_FORMAT = ['#{session_name}', '#{session_windows}', '#{session_attached}', '#{session_created}',
  '#{session_activity}', '#{window_active}', '#{pane_active}', '#{pane_pid}', '#{pane_id}',
  '#{pane_current_command}', '#{pane_current_path}'].join(SEP);

function sessionStore(cfg) {
  const tmux = tmuxRunner(cfg);
  const since = new Map();    // session name -> { state, since, created }
  const procCache = new Map(); // pane pid -> { at, value }

  async function hasClaude(pane) {
    if (pane.cmd === 'claude') return true;
    const hit = procCache.get(pane.pid);
    if (hit && Date.now() - hit.at < 3000 && hit.cmd === pane.cmd) return hit.value;
    let value = await procHasClaude(pane.pid, 0, { n: 64 });
    if (value === null) value = pane.cmd === 'node';
    procCache.set(pane.pid, { at: Date.now(), cmd: pane.cmd, value });
    return value;
  }

  async function stateOf(panes) {
    for (const pane of panes) { // active pane first
      if (!await hasClaude(pane)) continue;
      try { return classifyPane(await tmux(['capture-pane', '-p', '-t', pane.id])); }
      catch (e) { return 'busy'; }
    }
    return 'shell';
  }

  const snapshot = cached(1000, async () => {
    let out = '';
    try { out = await tmux(['list-panes', '-a', '-F', PANE_FORMAT]); }
    catch (e) { if (!noServer(e)) { logLimited('tmux', e.stderr || e); throw new HttpError(500, 'tmux unavailable'); } }
    const sessions = new Map(), pids = new Set();
    for (const line of out.split('\n')) {
      const f = line.split(SEP);
      if (f.length < 11) continue;
      const [name, windows, attached, created, activity, winActive, paneActive, pid, id, cmd] = f;
      if (!sessions.has(name)) {
        sessions.set(name, { info: { name, windows: +windows || 1, attached: +attached > 0, created: +created, activity: +activity, cwd: '', cmd: '' }, panes: [] });
      }
      const s = sessions.get(name);
      const pane = { pid, id, cmd };
      pids.add(pid);
      if (winActive === '1' && paneActive === '1') {
        s.info.cwd = f.slice(10).join(SEP);
        s.info.cmd = cmd;
        s.panes.unshift(pane);
      } else s.panes.push(pane);
    }
    const list = await Promise.all([...sessions.values()].map(async (s) => ({ info: s.info, state: await stateOf(s.panes) })));
    for (const name of since.keys()) if (!sessions.has(name)) since.delete(name);
    for (const pid of procCache.keys()) if (!pids.has(pid)) procCache.delete(pid);
    return list.map(({ info, state }) => {
      let t = since.get(info.name);
      if (!t || t.state !== state || t.created !== info.created) {
        t = { state, since: Date.now(), created: info.created };
        since.set(info.name, t);
      }
      return Object.assign(info, { claude: state, since: t.since });
    });
  });

  function checkName(s) {
    if (typeof s !== 'string' || !SESS_RE.test(s)) throw new HttpError(400, 'invalid session name');
    return s;
  }
  // Run tmux against one session, turning "can't find" into 404. `=` forces exact matching.
  async function onSession(args) {
    try { return await tmux(args); }
    catch (e) {
      if (noTarget(e)) throw new HttpError(404, 'no such session');
      logLimited('tmux', e.stderr || e);
      throw new HttpError(500, 'tmux command failed');
    }
  }

  return {
    list: snapshot,
    async peek(s, lines) {
      checkName(s);
      const n = Math.max(1, Math.min(200, parseInt(lines, 10) || 40));
      const out = await onSession(['capture-pane', '-p', '-t', `=${s}:`, '-S', '-200']);
      const all = out.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').split('\n');
      while (all.length && !all[all.length - 1].trim()) all.pop();
      return { name: s, text: all.slice(-n).join('\n') };
    },
    async kill(s) {
      await onSession(['kill-session', '-t', '=' + checkName(s)]);
      since.delete(s);
      snapshot.invalidate();
      return { ok: true };
    },
    async rename(s, to) {
      checkName(s); checkName(to);
      const name = to.replace(/\./g, '_'); // tmux does not allow "." in session names
      await onSession(['has-session', '-t', '=' + s]);
      if (name !== s) {
        let exists = true;
        try { await tmux(['has-session', '-t', '=' + name]); } catch (e) { exists = false; }
        if (exists) throw new HttpError(409, 'session already exists');
        try { await tmux(['rename-session', '-t', '=' + s, name]); }
        catch (e) {
          if (/duplicate session/i.test(e.stderr)) throw new HttpError(409, 'session already exists');
          throw new HttpError(noTarget(e) ? 404 : 500, 'rename failed');
        }
        if (since.has(s)) { since.set(name, since.get(s)); since.delete(s); }
        snapshot.invalidate();
      }
      return { ok: true, name };
    },
    async send({ s, text, keys, enter }) {
      checkName(s);
      if (text != null && (typeof text !== 'string' || text.length > 4096 || text.includes('\0'))) throw new HttpError(400, 'invalid text');
      if (keys != null && (!Array.isArray(keys) || keys.length > 64 || !keys.every((k) => SEND_KEYS.has(k)))) throw new HttpError(400, 'key not allowed');
      const target = `=${s}:`;
      const mode = await onSession(['display-message', '-p', '-t', target, '#{session_name}|#{pane_in_mode}']);
      if (mode.trim() === `${s}|1`) await onSession(['send-keys', '-t', target, '-X', 'cancel']); // leave copy mode
      else if (mode.trim() !== `${s}|0`) throw new HttpError(404, 'no such session'); // display-message doesn't fail
      if (text) {
        // tmux reads a trailing ";" in an argument as a command separator unless escaped.
        const arg = text.endsWith(';') ? text.slice(0, -1) + '\\;' : text;
        await onSession(['send-keys', '-t', target, '-l', '--', arg]);
      }
      if (keys && keys.length) await onSession(['send-keys', '-t', target, '--', ...keys]);
      if (enter === true) {
        // An Enter glued to the text is taken as part of a paste by TUIs such as Claude Code.
        if (text) await new Promise((r) => setTimeout(r, 120));
        await onSession(['send-keys', '-t', target, 'Enter']);
      }
      snapshot.invalidate();
      return { ok: true };
    }
  };
}

// ---------------------------------------------------------------------------
// File explorer: every path is confined to FILES_ROOT *after resolving symlinks*
// ---------------------------------------------------------------------------
function cleanRel(rel) {
  rel = String(rel == null ? '' : rel);
  if (rel.includes('\0')) throw new HttpError(400, 'bad path');
  return P.posix.normalize('/' + rel).replace(/^\/+|\/+$/g, '');
}
const inside = (root, abs) => abs === root || abs.startsWith(root.endsWith(P.sep) ? root : root + P.sep);

// Real path of `rel` (it, or its nearest existing ancestor, is resolved). Throws if outside.
async function resolveIn(root, rel) {
  let cur = P.join(root, cleanRel(rel));
  const missing = [];
  for (;;) {
    try { await fsp.lstat(cur); break; }
    catch (e) {
      if (e.code !== 'ENOENT' || cur === P.dirname(cur)) throw e;
      missing.unshift(P.basename(cur));
      cur = P.dirname(cur);
    }
  }
  let real;
  try { real = await fsp.realpath(cur); }
  catch (e) { throw new HttpError(403, 'broken or looping symlink'); } // never write through it
  if (!inside(root, real)) throw new HttpError(403, 'path is outside the files root');
  return P.join(real, ...missing);
}
// Same, but the final component is NOT followed (delete/rename/move act on the link itself).
async function resolveEntry(root, rel) {
  const clean = cleanRel(rel);
  if (!clean) throw new HttpError(400, 'cannot modify the files root');
  return P.join(await resolveIn(root, P.posix.dirname(clean)), P.posix.basename(clean));
}
async function resolveDir(root, rel) {
  const dir = await resolveIn(root, rel);
  if (!(await fsp.stat(dir)).isDirectory()) throw new HttpError(400, 'not a directory');
  return dir;
}
async function lstatOrNull(p) {
  try { return await fsp.lstat(p); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}
function safeName(n) {
  n = typeof n === 'string' ? n.trim() : '';
  if (!n || n === '.' || n === '..' || /[/\\\0]/.test(n) || Buffer.byteLength(n) > 255) throw new HttpError(400, 'invalid name');
  return n;
}
function tempPath(dir, name) {
  return P.join(dir, `.${Array.from(name).slice(0, 50).join('')}.ghostdev-part-${crypto.randomBytes(6).toString('hex')}`);
}

// Stream `source` (an IncomingMessage) into the new file `tmp`, enforcing `max` bytes. On
// failure the source keeps being drained so the client can still receive the error response.
function receiveToFile(source, tmp, max) {
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(tmp, { flags: 'wx' });
    let size = 0, failed = null;
    const fail = (err) => {
      if (failed) return;
      failed = err;
      source.resume();
      out.destroy();
    };
    out.on('error', fail);
    out.on('close', () => (failed ? reject(failed) : resolve(size)));
    source.on('data', (chunk) => {
      if (failed) return;
      size += chunk.length;
      if (size > max) return fail(new HttpError(413, 'file too large'));
      if (!out.write(chunk)) { source.pause(); out.once('drain', () => source.resume()); }
    });
    source.on('end', () => { if (!failed) out.end(); });
    source.on('error', () => fail(new HttpError(400, 'transfer aborted')));
    source.on('close', () => { if (!source.complete) fail(new HttpError(400, 'transfer aborted')); });
  });
}

// Move `tmp` into dir/name. Without overwrite, pick name, name-1.ext, name-2.ext, ...
async function placeFile(tmp, dir, name, overwrite) {
  if (overwrite) {
    const old = await lstatOrNull(P.join(dir, name));
    if (old && old.isDirectory()) throw new HttpError(409, 'a folder with that name exists');
    if (old && old.isFile()) await fsp.chmod(tmp, old.mode & 0o777);
    await fsp.rename(tmp, P.join(dir, name)); // replaces a symlink itself, never its target
    return name;
  }
  const ext = P.extname(name), base = name.slice(0, name.length - ext.length);
  for (let i = 0; i < 10000; i++) {
    const candidate = i ? `${base}-${i}${ext}` : name;
    const dest = P.join(dir, candidate);
    try { await (await fsp.open(dest, 'wx')).close(); } // atomically reserve the name
    catch (e) { if (e.code === 'EEXIST') continue; throw e; }
    try { await fsp.rename(tmp, dest); }
    catch (e) { await fsp.rm(dest, { force: true }); throw e; }
    return candidate;
  }
  throw new HttpError(409, 'too many files with that name');
}

async function storeStream(source, dir, name, max, overwrite) {
  const tmp = tempPath(dir, name);
  try {
    const size = await receiveToFile(source, tmp, max);
    return { name: await placeFile(tmp, dir, name, overwrite), size };
  } finally { await fsp.rm(tmp, { force: true }).catch(() => {}); }
}

async function fsList(cfg, rel) {
  const dir = await resolveDir(cfg.filesRoot, rel);
  const names = await fsp.readdir(dir);
  const entries = [];
  for (let i = 0; i < names.length; i += 64) {
    entries.push(...await Promise.all(names.slice(i, i + 64).map(async (name) => {
      const full = P.join(dir, name);
      let st = await lstatOrNull(full);
      if (!st) return null;
      const link = st.isSymbolicLink();
      if (link) { // describe the target only when it lies inside the root
        try {
          const real = await fsp.realpath(full);
          if (inside(cfg.filesRoot, real)) st = await fsp.stat(real);
        } catch (e) { /* dangling */ }
      }
      return { name, type: st.isDirectory() ? 'dir' : 'file', size: st.size, mtime: st.mtimeMs, link };
    })));
  }
  const path = cleanRel(rel);
  return {
    root: cfg.filesRoot, path, atRoot: path === '', rw: cfg.filesRw,
    entries: entries.filter(Boolean).sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : (a.type === 'dir' ? -1 : 1)))
  };
}

// Never serve user files with an active content type on the app's origin.
const IMAGE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp', '.ico': 'image/x-icon', '.avif': 'image/avif' };
const TEXT_EXT = new Set(('txt md markdown log js mjs cjs jsx ts tsx json jsonl yml yaml toml ini cfg conf env sh bash zsh fish ' +
  'py rb go rs java kt c h cc cpp hpp cs php pl lua sql html htm xhtml css scss less xml csv tsv vue svelte diff patch lock ' +
  'service timer tmpl gitignore dockerignore editorconfig').split(' '));
const TEXT_NAMES = new Set(['Dockerfile', 'Makefile', 'LICENSE', 'README', 'CHANGELOG', '.bashrc', '.zshrc', '.profile']);

function contentHeaders(name) {
  const ext = P.extname(name).toLowerCase();
  if (ext === '.svg') return { 'Content-Type': 'image/svg+xml', 'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'" };
  if (IMAGE_TYPES[ext]) return { 'Content-Type': IMAGE_TYPES[ext] };
  if (TEXT_EXT.has((ext || name).replace(/^\./, '').toLowerCase()) || TEXT_NAMES.has(name)) return { 'Content-Type': 'text/plain; charset=utf-8' };
  return { 'Content-Type': 'application/octet-stream' };
}

function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header || '');
  if (!m || (!m[1] && !m[2])) return null; // absent, multi-range or malformed: send it all
  let start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  if (!m[1] && Number(m[2]) === 0) start = size;
  if (m[1] && m[2] && Number(m[2]) < start) return null;
  return start >= size ? { unsatisfiable: true } : { start, end };
}

async function fsRead(cfg, req, res, query) {
  const abs = await resolveIn(cfg.filesRoot, query.get('path'));
  // O_NONBLOCK so that opening a FIFO cannot hang a worker thread.
  const handle = await fsp.open(abs, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  let streaming = false;
  try {
    const st = await handle.stat();
    if (!st.isFile()) throw new HttpError(400, st.isDirectory() ? 'is a directory' : 'not a regular file');
    const name = P.basename(cleanRel(query.get('path')));
    const headers = Object.assign(contentHeaders(name), {
      'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store', 'Accept-Ranges': 'bytes'
    });
    if (query.get('dl')) {
      const enc = encodeURIComponent(name.toWellFormed ? name.toWellFormed() : name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
      headers['Content-Disposition'] = `attachment; filename="${name.replace(/[^\x20-\x7e]|["\\]/g, '_')}"; filename*=UTF-8''${enc}`;
    }
    const range = parseRange(req.headers.range, st.size);
    if (range && range.unsatisfiable) {
      res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
      return res.end();
    }
    const start = range ? range.start : 0, end = range ? range.end : st.size - 1;
    headers['Content-Length'] = end - start + 1;
    if (range) headers['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
    res.writeHead(range ? 206 : 200, headers);
    if (req.method === 'HEAD' || st.size === 0) return res.end();
    streaming = true; // the stream now owns (and closes) the handle
    pipeline(handle.createReadStream({ start, end }), res, (err) => {
      if (err && err.code !== 'ERR_STREAM_PREMATURE_CLOSE') logLimited('fs-read', err);
    });
  } finally { if (!streaming) await handle.close(); }
}

// ---------------------------------------------------------------------------
// Remote URL download, refusing loopback / link-local / unspecified on every hop
// (private LAN ranges stay allowed on purpose).
// ---------------------------------------------------------------------------
const BLOCKED = new net.BlockList(); // IPv4-mapped IPv6 addresses match the IPv4 rules
for (const [addr, bits] of [['0.0.0.0', 8], ['127.0.0.0', 8], ['169.254.0.0', 16], ['224.0.0.0', 4]]) BLOCKED.addSubnet(addr, bits, 'ipv4');
BLOCKED.addAddress('255.255.255.255', 'ipv4');
for (const [addr, bits] of [['::', 96], ['fe80::', 10], ['ff00::', 8], ['64:ff9b::', 96]]) BLOCKED.addSubnet(addr, bits, 'ipv6');

function isBlockedAddress(addr) {
  const family = net.isIP(addr);
  if (!family) return true;
  if (BLOCKED.check(addr, family === 6 ? 'ipv6' : 'ipv4')) return true;
  // this machine's own addresses are loopback by another name
  return Object.values(os.networkInterfaces()).some((l) => (l || []).some((a) => a.address === addr));
}

function openUrl(url, blocked, signal, hops = 0) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { return reject(new HttpError(400, 'invalid url')); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return reject(new HttpError(400, 'only http/https'));
    const refused = () => new HttpError(400, 'address not allowed');
    const literal = u.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(literal) && blocked(literal)) return reject(refused()); // literals skip lookup()
    const lookup = (host, opts, cb) => {
      dns.lookup(host, Object.assign({}, opts, { all: true }), (err, list) => {
        if (err) return cb(err);
        if (!list.length || list.some((a) => blocked(a.address))) return cb(refused());
        return opts.all ? cb(null, list) : cb(null, list[0].address, list[0].family);
      });
    };
    const req = (u.protocol === 'https:' ? https : http).get(u, { lookup, agent: false, signal, timeout: 20000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.destroy();
        if (hops >= 5) return reject(new HttpError(400, 'too many redirects'));
        let next;
        try { next = new URL(res.headers.location, u).href; } catch (e) { return reject(new HttpError(400, 'bad redirect')); }
        return openUrl(next, blocked, signal, hops + 1).then(resolve, reject);
      }
      if (res.statusCode !== 200) { res.destroy(); return reject(new HttpError(400, 'remote returned http ' + res.statusCode)); }
      resolve({ res, url: u });
    });
    req.on('timeout', () => req.destroy(new HttpError(400, 'remote timed out')));
    req.on('error', (e) => reject(e instanceof HttpError ? e : new HttpError(400, 'fetch failed: ' + (e.code || e.message))));
  });
}

function remoteName(res, url) {
  const decode = (s) => { try { return decodeURIComponent(s); } catch (e) { return s; } };
  const cd = res.headers['content-disposition'] || '';
  const m = cd.match(/filename\*\s*=\s*UTF-8''([^;]+)/i) || cd.match(/filename\s*=\s*"?([^";]+)"?/i);
  const raw = m ? decode(m[1]) : decode(P.basename(url.pathname));
  try { return safeName(P.basename(raw)); } catch (e) { return 'download'; }
}

async function fetchToDir(cfg, blocked, clientRes, dir, url) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), FETCH_DEADLINE);
  const onClose = () => abort.abort(); // client gave up
  clientRes.on('close', onClose);
  try {
    const { res, url: finalUrl } = await openUrl(url, blocked, abort.signal);
    if (Number(res.headers['content-length']) > MAX_URL_FETCH) { res.destroy(); throw new HttpError(413, 'file too large'); }
    try { return await storeStream(res, dir, remoteName(res, finalUrl), MAX_URL_FETCH, false); }
    finally { if (!res.complete) res.destroy(); }
  } finally {
    clearTimeout(timer);
    clientRes.removeListener('close', onClose);
  }
}

// ---------------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------------
function sendJson(res, code, obj) {
  if (res.headersSent || res.destroyed) return res.destroy();
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(obj));
}

function readJson(req, cap) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const tooBig = () => { chunks.length = 0; reject(new HttpError(413, 'body too large')); };
    if (Number(req.headers['content-length']) > cap) { req.resume(); return tooBig(); }
    req.on('data', (c) => {
      if (size > cap) return; // drain the rest
      size += c.length;
      if (size > cap) tooBig(); else chunks.push(c);
    });
    req.on('end', () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('not an object');
        resolve(body);
      } catch (e) { reject(new HttpError(400, 'invalid JSON')); }
    });
    req.on('error', reject);
    req.on('close', () => { if (!req.complete) reject(new HttpError(400, 'request aborted')); });
  });
}

// options.env: environment to configure from; options.isBlockedAddress: SSRF policy (tests).
function createServer(options = {}) {
  const cfg = loadConfig(options.env || process.env);
  const blocked = options.isBlockedAddress || isBlockedAddress;
  const sessions = sessionStore(cfg);
  const hostSource = hostStatsSource(cfg);
  const cpu = cpuSampler();
  const disk = cached(30000, localDisk);
  cpu();

  let pubIp = null, pubAt = 0;
  function refreshPubIp() { // fire and forget; cached 5 min
    if (pubAt && Date.now() - pubAt < 5 * 60 * 1000) return;
    pubAt = Date.now();
    https.get('https://api.ipify.org', { timeout: 5000 }, (res) => {
      let b = '';
      res.on('data', (c) => { b += c; });
      res.on('error', () => {});
      res.on('end', () => { if (/^[0-9.]+$/.test(b.trim())) pubIp = b.trim(); });
    }).on('timeout', function () { this.destroy(); }).on('error', () => {});
  }

  let claudeVersion = null, claudeAt = 0;
  function refreshClaudeVersion() { // at startup, then hourly; never blocks a request
    if (claudeAt && Date.now() - claudeAt < 3600 * 1000) return;
    claudeAt = Date.now();
    const env = Object.assign({}, cfg.env, { PATH: `${cfg.env.PATH || ''}:${P.join(os.homedir(), '.local/bin')}:/usr/local/bin` });
    execFile('claude', ['--version'], { timeout: 10000, env }, (err, out) => {
      claudeVersion = err ? null : (String(out).match(/\d+\.\d+\.\d+\S*/) || [null])[0];
    });
  }
  refreshClaudeVersion();

  async function stats() {
    refreshClaudeVersion();
    const ips = { ct: localIp() };
    if (cfg.showPublicIp) { refreshPubIp(); ips.public = pubIp || '–'; }
    const [c, mem, d, lu, host] = await Promise.all([cpu(), localMem(), disk(), loadAndUptime(), hostSource && hostSource()]);
    const out = {
      label: cfg.label, version: VERSION, files: cfg.filesEnabled, filesRw: cfg.filesEnabled && cfg.filesRw, fetchUrl: cfg.fetchUrl,
      ct: Object.assign({ cpu: c, mem, disk: d }, lu), ips, claudeVersion, ts: Date.now()
    };
    if (host) {
      const { ip, ...rest } = host;
      out.host = rest;
      if (!host.error && (ip || cfg.pve.host)) ips.host = ip || cfg.pve.host;
    }
    return out;
  }

  const root = cfg.filesRoot;
  const body = (req) => readJson(req, SMALL_BODY);
  const ok = { ok: true };

  // path -> [method, handler(req, res, query)]; a returned value is sent as JSON.
  const routes = {
    '/healthz': ['GET', () => ({ ok: true, version: VERSION })],
    '/stats': ['GET', stats],
    '/sessions': ['GET', () => sessions.list()],
    '/sessions/peek': ['GET', (req, res, q) => sessions.peek(q.get('s'), q.get('lines'))],
    '/sessions/kill': ['POST', async (req) => sessions.kill((await body(req)).s)],
    '/sessions/rename': ['POST', async (req) => { const j = await body(req); return sessions.rename(j.s, j.to); }],
    '/sessions/send': ['POST', async (req) => sessions.send(await body(req))],
    '/fs/list': ['GET', (req, res, q) => fsList(cfg, q.get('path'))],
    '/fs/read': ['GET', (req, res, q) => fsRead(cfg, req, res, q)],
    '/fs/upload': ['PUT', async (req, res, q) => {
      const dir = await resolveDir(root, q.get('path'));
      const name = safeName(q.get('name'));
      if (Number(req.headers['content-length']) > cfg.maxUpload) { req.resume(); throw new HttpError(413, 'file too large'); }
      return Object.assign({ ok: true }, await storeStream(req, dir, name, cfg.maxUpload, q.get('overwrite') === '1'));
    }],
    '/fs/save': ['POST', async (req) => {
      const j = await readJson(req, SAVE_BODY);
      if (typeof j.content !== 'string') throw new HttpError(400, 'content must be a string');
      if (!cleanRel(j.path)) throw new HttpError(400, 'bad path');
      const abs = await resolveIn(root, j.path);
      const old = await lstatOrNull(abs);
      if (old && !old.isFile()) throw new HttpError(400, 'not a regular file');
      if (old) await fsp.access(abs, fs.constants.W_OK); // rename would bypass a read-only mode
      const tmp = tempPath(P.dirname(abs), P.basename(abs));
      try {
        await fsp.writeFile(tmp, j.content, { flag: 'wx' });
        if (old) await fsp.chmod(tmp, old.mode & 0o777);
        await fsp.rename(tmp, abs);
      } finally { await fsp.rm(tmp, { force: true }).catch(() => {}); }
      return ok;
    }],
    '/fs/create': ['POST', async (req) => {
      const j = await body(req), name = safeName(j.name);
      await (await fsp.open(P.join(await resolveDir(root, j.path), name), 'wx')).close();
      return { ok: true, name };
    }],
    '/fs/mkdir': ['POST', async (req) => {
      const j = await body(req), name = safeName(j.name);
      await fsp.mkdir(P.join(await resolveDir(root, j.path), name));
      return { ok: true, name };
    }],
    '/fs/rename': ['POST', async (req) => {
      const j = await body(req), name = safeName(j.to);
      const from = await resolveEntry(root, j.path);
      const to = P.join(P.dirname(from), name);
      await fsp.lstat(from);
      if (to !== from) {
        if (await lstatOrNull(to)) throw new HttpError(409, 'target already exists');
        await fsp.rename(from, to);
      }
      return { ok: true, name };
    }],
    '/fs/move': ['POST', async (req) => {
      const j = await body(req);
      const from = await resolveEntry(root, j.path);
      const to = P.join(await resolveDir(root, j.toDir), P.basename(from));
      const st = await fsp.lstat(from);
      if (to === from) return ok;
      if (await lstatOrNull(to)) throw new HttpError(409, 'target already exists');
      if (st.isDirectory() && inside(from, to)) throw new HttpError(400, 'cannot move a folder into itself');
      try { await fsp.rename(from, to); }
      catch (e) {
        if (e.code !== 'EXDEV') throw e; // another filesystem mounted inside the root
        await fsp.cp(from, to, { recursive: true, verbatimSymlinks: true, errorOnExist: true, force: false, preserveTimestamps: true });
        await fsp.rm(from, { recursive: true });
      }
      return ok;
    }],
    '/fs/delete': ['POST', async (req) => {
      const abs = await resolveEntry(root, (await body(req)).path);
      await fsp.lstat(abs);
      await fsp.rm(abs, { recursive: true }); // removes symlinks, never follows them
      return ok;
    }],
    '/fs/fetch-url': ['POST', async (req, res) => {
      const j = await body(req);
      if (!cfg.fetchUrl) throw new HttpError(403, 'URL fetch is disabled');
      const dir = await resolveDir(root, j.path);
      return Object.assign({ ok: true }, await fetchToDir(cfg, blocked, res, dir, String(j.url || '')));
    }]
  };

  async function handle(req, res) {
    const q = req.url.indexOf('?');
    const path = q < 0 ? req.url : req.url.slice(0, q);
    const query = new URLSearchParams(q < 0 ? '' : req.url.slice(q + 1));
    const reading = req.method === 'GET' || req.method === 'HEAD';

    if (req.headers['sec-fetch-site'] === 'cross-site') throw new HttpError(403, 'cross-site request refused');
    if (!reading && req.headers['x-ghostdev'] !== '1') throw new HttpError(403, 'missing X-Ghostdev header');
    if (!Object.prototype.hasOwnProperty.call(routes, path)) throw new HttpError(404, 'not found');
    const [method, handler] = routes[path];
    if (method === 'GET' ? !reading : req.method !== method) {
      res.setHeader('Allow', method);
      throw new HttpError(405, 'method not allowed');
    }
    if (path.startsWith('/fs/')) {
      if (!cfg.filesEnabled) throw new HttpError(403, 'file explorer disabled');
      if (method !== 'GET' && !cfg.filesRw) throw new HttpError(403, 'read-only mode');
    }
    const result = await handler(req, res, query);
    if (result !== undefined && path !== '/fs/read') sendJson(res, 200, result);
  }

  const server = http.createServer((req, res) => {
    res.on('error', () => {});
    handle(req, res).catch((e) => {
      req.resume(); // discard any unread body
      let status = e.status, message = e.message;
      if (!(e instanceof HttpError)) {
        const known = FS_ERRORS[e.code];
        [status, message] = known || [500, 'internal error'];
        if (!known) console.error(`[error] ${req.method} ${req.url.split('?')[0]}: ${e.stack || e}`);
      }
      sendJson(res, status, { error: message });
    });
  });
  server.headersTimeout = 30 * 1000;
  server.requestTimeout = 60 * 60 * 1000; // big uploads over slow links
  server.keepAliveTimeout = 65 * 1000;
  server.config = cfg;
  return server;
}

function main() {
  process.on('uncaughtException', (e) => console.error('[uncaughtException]', e.stack || e));
  process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', (e && e.stack) || e));
  const server = createServer();
  const cfg = server.config;
  server.on('error', (e) => { console.error(`[listen] ${e.message}`); process.exit(1); });
  server.listen(cfg.port, cfg.bind, () => console.log(`ghostdev-stats ${VERSION} on ${cfg.bind}:${cfg.port} ` +
    `(label=${cfg.label}, host=${cfg.hostModule ? 'module' : cfg.pve.enabled ? 'proxmox' : 'off'}, ` +
    `files=${cfg.filesEnabled ? (cfg.filesRw ? 'rw' : 'ro') + '@' + cfg.filesRoot : 'off'})`));
  const stop = () => {
    server.close(() => process.exit(0));
    if (server.closeIdleConnections) server.closeIdleConnections();
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

module.exports = { createServer, classifyPane, isClaudeArgv, isBlockedAddress, VERSION };
if (require.main === module) main();
