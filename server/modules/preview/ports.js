'use strict';
// Which TCP ports the processes below a set of pids are listening on, read from /proc (Linux).
const fsp = require('fs').promises;
const os = require('os');

const LISTEN = '0A';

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

// The loopback address that reaches a socket listening on `address`, or null.
function loopbackFor(address) {
  if (address === '0.0.0.0') return '127.0.0.1';
  if (address === '::' || address === '::1') return '::1';
  if (address.startsWith('127.')) return address;
  if (address.startsWith('::ffff:127.')) return address.slice(7);
  return null;
}

// [{ port, pid, command, address, host }] for ports reachable over loopback, one per port.
// `host` is where to connect. `ownPid`'s own ports and those in `exclude` are never listed.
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
      const known = found.get(socket.port);
      if (known && (known.host.includes('.') || !host.includes('.'))) continue; // prefer IPv4
      const argv = (await readOr(`/proc/${pid}/cmdline`)).split('\0').filter(Boolean);
      found.set(socket.port, { port: socket.port, pid, command: argv.join(' ').slice(0, 200), address: socket.address, host });
    }
  }
  return [...found.values()].sort((a, b) => a.port - b.port);
}

module.exports = { listPorts, listeningSockets, descendants, parseAddress, loopbackFor };
