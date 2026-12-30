'use strict';
/*
 * Where the agent browser may connect. Every connection of a workspace's browser goes through
 * ghostdev's own proxy (proxy.js), which asks check() with the host and port and then connects to
 * exactly the address check() approved: a name cannot mean one thing when it is checked and
 * another when it is used, and redirects, subresources and WebSockets are asked about like any
 * page. See docs/SECURITY.md, "Agent browser".
 */
const net = require('net');
const os = require('os');
const dns = require('dns');

const MODES = ['workspace', 'allowlist', 'anywhere'];
const MAX_RULES = 200;
const LOOKUP_MS = 8000;

// What an installation starts with: documentation and the hosts those pages load from.
const DEFAULT_ALLOW = [
  'developer.mozilla.org', '*.mdn.mozilla.net', 'devdocs.io', '*.devdocs.io', '*.readthedocs.io', '*.readthedocs.org',
  'nodejs.org', '*.nodejs.org', 'www.npmjs.com', 'docs.npmjs.com', 'docs.python.org', 'pypi.org', 'docs.rs', 'doc.rust-lang.org', 'crates.io',
  'go.dev', 'pkg.go.dev', 'www.typescriptlang.org', 'react.dev', 'vuejs.org', '*.vuejs.org', 'svelte.dev', 'angular.dev', 'nextjs.org', 'vite.dev',
  'tailwindcss.com', 'docs.docker.com', 'kubernetes.io', 'www.postgresql.org', 'sqlite.org', 'git-scm.com', 'docs.github.com', 'www.w3.org',
  'web.dev', 'caniuse.com', 'example.com',
  'cdn.jsdelivr.net', 'unpkg.com', 'cdnjs.cloudflare.com', 'esm.sh', 'fonts.googleapis.com', 'fonts.gstatic.com'
];

const list = (entries) => {
  const block = new net.BlockList();
  for (const [address, bits, family = 'ipv4'] of entries) block.addSubnet(address, bits, family);
  return block;
};
// Never, whatever the settings say: link-local (cloud metadata services live there), multicast,
// broadcast, and the IPv6 forms that carry an IPv4 address of somebody else's choosing.
const NEVER = list([['169.254.0.0', 16], ['224.0.0.0', 4], ['240.0.0.0', 4], ['100.100.100.200', 32], ['192.0.0.0', 24],
  ['fe80::', 10, 'ipv6'], ['ff00::', 8, 'ipv6'], ['64:ff9b::', 96, 'ipv6'], ['64:ff9b:1::', 48, 'ipv6'], ['2002::', 16, 'ipv6'],
  ['2001::', 32, 'ipv6'], ['fd00:ec2::254', 128, 'ipv6']]);
const LOOPBACK = list([['127.0.0.0', 8], ['0.0.0.0', 8], ['::1', 128, 'ipv6'], ['::', 128, 'ipv6']]);
const PRIVATE = list([['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['100.64.0.0', 10], ['198.18.0.0', 15],
  ['192.0.2.0', 24], ['198.51.100.0', 24], ['203.0.113.0', 24], ['fc00::', 7, 'ipv6'], ['fec0::', 10, 'ipv6'], ['::', 96, 'ipv6']]);

// "::ffff:7f00:1" and "::ffff:127.0.0.1" are 127.0.0.1.
function plain(address) {
  const text = String(address).replace(/^\[|\]$/g, '').replace(/%.*$/, '').toLowerCase();
  if (net.isIP(text) !== 6) return text;
  let short = text;
  try { short = new URL(`http://[${text}]/`).hostname.slice(1, -1); } catch (e) { /* as it is */ }
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(short);
  if (!mapped) return short;
  const [a, b] = [parseInt(mapped[1], 16), parseInt(mapped[2], 16)];
  return [a >> 8, a & 255, b >> 8, b & 255].join('.');
}

const ownAddresses = () => Object.values(os.networkInterfaces()).flatMap((l) => (l || []).map((a) => plain(a.address)));

// 'self' (this machine), 'never', 'private' or 'public'.
function classify(address, own = ownAddresses()) {
  const text = plain(address);
  const family = net.isIP(text) === 6 ? 'ipv6' : 'ipv4';
  if (!net.isIP(text)) return 'never';
  if (LOOPBACK.check(text, family)) return 'self';
  if (NEVER.check(text, family)) return 'never';
  if (own.includes(text)) return 'self';
  return PRIVATE.check(text, family) ? 'private' : 'public';
}

const hostText = (host) => String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
const isLocalName = (host) => host === 'localhost' || host.endsWith('.localhost');

/*
 * One line of the allowlist -> a rule, or null:
 *   example.com   *.example.com (and example.com itself)   either with :port   10.0.0.0/8   [::1]:3000
 */
function parseRule(line) {
  const text = String(line || '').trim().toLowerCase();
  const range = /^([0-9a-f.:]+)\/(\d{1,3})$/.exec(text);
  if (range) {
    const family = net.isIP(range[1]);
    const bits = Number(range[2]);
    // "Everything" is a mode, not a line that hides among the others.
    if (!family || bits < 8 || bits > (family === 6 ? 128 : 32)) return null;
    return { text, range: list([[range[1], bits, family === 6 ? 'ipv6' : 'ipv4']]), family };
  }
  const parts = /^(\*\.)?(\[[0-9a-f:.]+\]|[^\s:/[\]*]+)(?::(\d{1,5}))?$/.exec(text);
  if (!parts) return net.isIP(text) === 6 ? { text, host: plain(text), wild: false, port: 0 } : null;
  const port = parts[3] ? Number(parts[3]) : 0;
  if (parts[3] && (port < 1 || port > 65535)) return null;
  let host = hostText(parts[2]);
  if (net.isIP(host)) { if (parts[1]) return null; host = plain(host); }
  else {
    try { host = new URL(`http://${host}/`).hostname.replace(/\.$/, ''); } catch (e) { return null; }
    if (!/^[a-z0-9_-]+(\.[a-z0-9_-]+)*$/.test(host)) return null;
    if (parts[1] && !host.includes('.')) return null; // "*.com" is not a site
  }
  return { text, host, wild: !!parts[1], port };
}

const matches = (rule, host, port, addresses) => {
  if (rule.range) return addresses.length > 0 && addresses.every((a) => net.isIP(a) === rule.family && rule.range.check(a, rule.family === 6 ? 'ipv6' : 'ipv4'));
  if (rule.port && rule.port !== port) return false;
  return host === rule.host || (rule.wild && host.endsWith('.' + rule.host));
};

class Blocked extends Error {
  constructor(code, message, host, port) {
    super(message);
    this.blocked = true;
    this.code = code;
    this.host = host;
    this.port = port;
  }
}

const systemLookup = (host) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(Object.assign(new Error('the name lookup took too long'), { code: 'ETIMEOUT' })), LOOKUP_MS);
  dns.lookup(host, { all: true, verbatim: true }, (e, found) => { clearTimeout(timer); if (e) reject(e); else resolve(found.map((f) => f.address)); });
});

/*
 * createPolicy({ settings, ownPort, reserved, ownOrigins, lookup, own }) -> { check(host, port) }
 * settings(): { mode, allow }. ownPort(port): where a port that a process of the workspace
 * listens on right now is reached, or null. reserved(port): is it one of ghostdev's own.
 * ownOrigins(): "host:port" of the addresses ghostdev itself is reached at.
 * check resolves with the address to connect to, or rejects with Blocked (or a lookup error).
 */
function createPolicy({ settings, ownPort, reserved = () => false, ownOrigins = () => new Set(), lookup = systemLookup, own = ownAddresses }) {
  async function check(rawHost, rawPort) {
    const host = net.isIP(hostText(rawHost)) ? plain(hostText(rawHost)) : hostText(rawHost);
    const port = Number(rawPort);
    const refuse = (code, message) => new Blocked(code, message, host, port);
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) throw refuse('address', 'that is not an address');
    const { mode, allow } = settings();
    if (ownOrigins().has(`${host}:${port}`)) throw refuse('ghostdev', `${host}:${port} is ghostdev itself`);

    const literal = net.isIP(host) !== 0;
    const local = isLocalName(host);
    const rules = mode === 'workspace' ? [] : allow.map(parseRule).filter(Boolean);
    // Refused by its name alone where possible: even asking the DNS for a name tells its owner
    // something ("<secret>.example.net").
    if (!literal && !local && mode !== 'anywhere' && !rules.some((r) => r.range || matches(r, host, port, []))) {
      throw mode === 'workspace' ? refuse('mode', `${host} is outside this workspace, and the settings allow its own ports only`)
        : refuse('allowlist', `${host} is not on the list of allowed hosts`);
    }
    const addresses = literal ? [host] : local ? ['127.0.0.1'] : (await lookup(host)).map(plain);
    if (!addresses.length) throw refuse('address', `${host} has no address`);
    const rule = rules.filter((r) => matches(r, host, port, addresses)).sort((a, b) => (b.port || 0) - (a.port || 0))[0] || null;
    const mine = own();
    const kinds = new Set(addresses.map((a) => classify(a, mine)));

    if (kinds.has('never')) throw refuse('never', `${host} is a link-local, metadata or multicast address`);
    if (kinds.has('self')) {
      // A name that answers with this machine and something else is playing tricks.
      if (kinds.size > 1) throw refuse('private', `${host} answers with an address of this machine among others`);
      if (reserved(port)) throw refuse('ghostdev', `port ${port} belongs to ghostdev itself`);
      const reach = literal || local || rule ? await ownPort(port) : null;
      if (reach) return { address: reach, host, port };
      // A server outside the workspace (a container's published port) needs its port spelled out.
      if (rule && rule.port === port) return { address: LOOPBACK.check(addresses[0], net.isIP(addresses[0]) === 6 ? 'ipv6' : 'ipv4') ? addresses[0].replace(/^0\.0\.0\.0$/, '127.0.0.1') : addresses[0], host, port };
      if (!literal && !local && !rule) throw refuse('private', `${host} is an address of this machine`);
      throw refuse('port', `no process of this workspace listens on port ${port}`);
    }
    if (kinds.has('private')) {
      if (!rule) throw refuse('private', `${host} is on a private network`);
      return { address: addresses[0], host, port };
    }
    if (mode === 'workspace') throw refuse('mode', `${host} is outside this workspace, and the settings allow its own ports only`);
    if (mode !== 'anywhere' && !rule) throw refuse('allowlist', `${host} is not on the list of allowed hosts`);
    return { address: addresses[0], host, port };
  }
  return { check };
}

module.exports = { createPolicy, parseRule, classify, plain, Blocked, MODES, DEFAULT_ALLOW, MAX_RULES };
