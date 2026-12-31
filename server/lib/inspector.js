'use strict';
// What the server asks the operating system about processes: is Claude Code running in a pane
// (for sessions we did not start ourselves), and which TCP ports the processes of a set of
// sessions listen on. createInspector() picks the implementation: /proc, or for the ports the
// session host where the terminals are its own (it knows the processes of a session on every
// system; Windows has no /proc).
const fsp = require('fs').promises;
const os = require('os');
const { HttpError } = require('./http');
const { readText } = require('./util');
const { isClaudeArgv } = require('./procs');

const LISTEN = '0A';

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

async function readOr(path, fallback = '') {
  try { return await fsp.readFile(path, 'utf8'); } catch (e) { return fallback; }
}

// The kernel prints each 32 bit word of an address in host byte order.
function parseAddress(hex) {
  const bytes = [];
  for (let i = 0; i < hex.length; i += 8) {
    const word = hex.slice(i, i + 8).match(/../g);
    if (os.endianness() === 'LE') word.reverse();
    bytes.push(...word.map((b) => parseInt(b, 16)));
  }
  if (bytes.length === 4) return bytes.join('.');
  const zeros = (from, to) => bytes.slice(from, to).every((b) => b === 0);
  if (zeros(0, 10) && bytes[10] === 255 && bytes[11] === 255) return `::ffff:${bytes.slice(12).join('.')}`;
  if (zeros(0, 15) && bytes[15] <= 1) return bytes[15] ? '::1' : '::';
  const groups = [];
  for (let i = 0; i < 16; i += 2) groups.push(((bytes[i] << 8) | bytes[i + 1]).toString(16));
  return groups.join(':');
}

// socket inode -> { port, address } of every listening TCP socket.
async function listeningSockets() {
  const sockets = new Map();
  for (const table of ['/proc/net/tcp', '/proc/net/tcp6']) {
    for (const line of (await readOr(table)).split('\n').slice(1)) {
      const f = line.trim().split(/\s+/);
      if (f.length < 10 || f[3] !== LISTEN) continue;
      const [address, port] = f[1].split(':');
      sockets.set(f[9], { port: parseInt(port, 16), address: parseAddress(address) });
    }
  }
  return sockets;
}

// The pids in `roots` and everything below them.
async function descendants(roots) {
  const children = new Map(); // pid -> [pid]
  const entries = (await fsp.readdir('/proc').catch(() => [])).filter((n) => /^\d+$/.test(n));
  await Promise.all(entries.map(async (name) => {
    const stat = await readOr(`/proc/${name}/stat`);
    // "pid (comm) state ppid ...": comm may contain spaces and parentheses.
    const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
    if (!ppid) return;
    if (!children.has(ppid)) children.set(ppid, []);
    children.get(ppid).push(Number(name));
  }));
  const found = new Set();
  const queue = roots.map(Number).filter((p) => p > 1);
  while (queue.length) {
    const pid = queue.pop();
    if (found.has(pid)) continue;
    found.add(pid);
    queue.push(...(children.get(pid) || []));
  }
  return [...found];
}

// Inodes of the sockets a process holds (empty for processes of other users).
async function socketInodes(pid) {
  const dir = `/proc/${pid}/fd`;
  const fds = await fsp.readdir(dir).catch(() => []);
  const links = await Promise.all(fds.map((fd) => fsp.readlink(`${dir}/${fd}`).catch(() => '')));
  return links.filter((l) => l.startsWith('socket:[')).map((l) => l.slice(8, -1));
}

// When a process started, in clock ticks since boot: with the pid, it names one process.
async function startTime(pid) {
  const stat = await readOr(`/proc/${pid}/stat`);
  return stat ? stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] || '' : '';
}

// Is the socket of a listPorts() entry still held by the process that held it? A socket cannot
// change its port once it listens, so true means the port is still that listener's.
async function sameListener({ pid, start, inode } = {}) {
  if (!pid || !start || !inode) return false;
  if (await startTime(pid) !== start) return false;
  return (await socketInodes(pid)).includes(inode);
}

// The loopback address that reaches a socket listening on `address`, or null.
function loopbackFor(address) {
  if (address === '0.0.0.0') return '127.0.0.1';
  if (address === '::' || address === '::1') return '::1';
  if (address.startsWith('127.')) return address;
  if (address.startsWith('::ffff:127.')) return address.slice(7);
  return null;
}

// One entry per port: an IPv4 address before an IPv6 one, else the first.
const better = (host, known) => !known || (!known.host.includes('.') && host.includes('.'));

const commandLine = async (pid) => (await readOr(`/proc/${pid}/cmdline`)).split('\0').filter(Boolean).join(' ').slice(0, 200);

// [{ port, pid, command, address, host, inode, start }] for ports reachable over loopback, one
// per port. `host` is where to connect; `inode` and `start` identify the socket and its process
// for sameListener(). `ownPid`'s own ports and those in `exclude` are never listed.
async function listPorts(roots, { exclude = [], ownPid = process.pid, minPort = 1024 } = {}) {
  if (!roots.length) return [];
  const sockets = await listeningSockets();
  const banned = new Set(exclude);
  for (const inode of await socketInodes(ownPid)) if (sockets.has(inode)) banned.add(sockets.get(inode).port);

  const found = new Map(); // port -> entry
  for (const pid of (await descendants(roots)).sort((a, b) => a - b)) {
    if (pid === ownPid) continue;
    for (const inode of await socketInodes(pid)) {
      const socket = sockets.get(inode);
      if (!socket || socket.port < minPort || banned.has(socket.port)) continue;
      const host = loopbackFor(socket.address);
      if (!host) continue;
      if (!better(host, found.get(socket.port))) continue;
      found.set(socket.port, {
        port: socket.port, pid, command: await commandLine(pid), address: socket.address, host, inode, start: await startTime(pid)
      });
    }
  }
  return [...found.values()].sort((a, b) => a.port - b.port);
}

function procInspector() {
  const cache = new Map(); // pane pid -> { at, cmd, value }
  return {
    // pane = { pid, cmd }. The answer is kept per pane for a few seconds.
    async hasClaude(pane) {
      if (pane.cmd === 'claude') return true;
      const hit = cache.get(pane.pid);
      if (hit && Date.now() - hit.at < 3000 && hit.cmd === pane.cmd) return hit.value;
      let value = await procHasClaude(pane.pid, 0, { n: 64 });
      if (value === null) value = pane.cmd === 'node';
      cache.set(pane.pid, { at: Date.now(), cmd: pane.cmd, value });
      return value;
    },
    // Forget the panes that are not in `pids` (a Set of pane pids).
    prune(pids) {
      for (const pid of cache.keys()) if (!pids.has(pid)) cache.delete(pid);
    },
    listeningPorts: (sessions, options) => listPorts([...sessions.values()].flat(), options),
    sameListener
  };
}

// The ports as the session host tells them: `terminal` is its driver (host-driver.js). An entry
// is listPorts()'s with `session` in place of `inode` and `start`.
function hostPorts(terminal) {
  const asking = new Map(); // session -> the question under way: the requests of a page share it
  function ask(session) {
    if (!asking.has(session)) {
      asking.set(session, terminal.ports(session)
        .catch((e) => { if (e.status === 404) return []; throw e; }) // it ended meanwhile
        .finally(() => asking.delete(session)));
    }
    return asking.get(session);
  }

  async function listeningPorts(sessions, { exclude = [], ownPid = process.pid, minPort = 1024 } = {}) {
    const names = [...sessions.keys()];
    const all = (await Promise.all(names.map(ask))).flatMap((ports, i) => ports.map((p) => Object.assign({ session: names[i] }, p)));
    const banned = new Set(exclude);
    for (const p of all) if (p.pid === ownPid) banned.add(p.port);
    const found = new Map(); // port -> entry
    for (const p of all.sort((a, b) => a.pid - b.pid)) {
      const host = loopbackFor(p.address);
      if (host && p.port >= minPort && !banned.has(p.port) && better(host, found.get(p.port))) {
        found.set(p.port, { port: p.port, pid: p.pid, command: '', address: p.address, host, session: p.session });
      }
    }
    if (!found.size) return [];
    // Without /proc, the name of the program is all that is known of its command.
    const tree = await terminal.tree().catch(() => ({}));
    for (const entry of found.values()) {
      const proc = (tree[entry.session] || []).find((p) => p.pid === entry.pid);
      entry.command = await commandLine(entry.pid) || (proc ? proc.image : '');
    }
    return [...found.values()].sort((a, b) => a.port - b.port);
  }

  // Asked again: the answer is about the processes the session has now, so a listener that is
  // still in it is the session's, whatever happened in between.
  async function sameListener({ session, port, pid, address } = {}) {
    return !!session && (await ask(session)).some((p) => p.port === port && p.pid === pid && p.address === address);
  }

  return { listeningPorts, sameListener };
}

// Windows: the pane's own program name. Its terminals are always the session host's, which
// brings the ports; without it there is no scan.
function win32Inspector() {
  return {
    hasClaude: async (pane) => pane.cmd === 'claude.exe' || pane.cmd === 'claude',
    prune() {},
    listeningPorts: async () => {
      throw new HttpError(501, 'listing ports is not supported on this platform', { code: 'preview.unsupported', params: {} });
    },
    sameListener: async () => false
  };
}

// -> { hasClaude(pane), prune(pids), listeningPorts(sessions, { exclude }), sameListener(entry) }
// sessions: Map of session name -> the pids of its panes, as terminal.panePids() answers.
function createInspector({ platform = process.platform, terminal = null } = {}) {
  const base = platform === 'win32' ? win32Inspector() : procInspector();
  return terminal && terminal.kind === 'pty' ? Object.assign(base, hostPorts(terminal)) : base;
}

module.exports = { createInspector, listPorts, sameListener, listeningSockets, descendants, parseAddress, loopbackFor };
