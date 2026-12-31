'use strict';
/*
 * Who is asking, when a reverse proxy signs people in (GHOSTDEV_AUTH=proxy): the user name it
 * puts in a request header. Anybody can send a header, so it counts only when all of this holds:
 *
 *   1. the request came from a proxy GHOSTDEV_TRUSTED_PROXIES lists (this machine unless it
 *      says otherwise): the socket's address or, behind an nginx on this machine, the address
 *      that nginx saw, which is the last entry of X-Forwarded-For
 *   2. it carries the secret that only the identity proxy and this server know, once
 *   3. the header is there once, and holds a user name
 *
 * The address alone is not enough: other programs can share it (containers of one Docker host),
 * and every program of this machine has the loopback one. nginx takes the headers away from
 * everybody else as well (install/nginx-ghostdev.conf.tmpl), but nothing here relies on it: a
 * site that was not rendered again fails closed. Threat model: docs/reverse-proxy.md.
 */
const crypto = require('crypto');
const net = require('net');
const { logLimited } = require('./util');

const HEADER = 'x-authentik-username';
const SECRET_HEADER = 'x-ghostdev-proxy-secret';
const SECRET_RE = /^[A-Za-z0-9_-]{32,256}$/;
const LOOPBACK = new Set(['127.0.0.1', '::1']);
// Headers with a meaning of their own, which a browser or a proxy writes for other reasons.
const TAKEN = /^(host|cookie|authorization|origin|referer|connection|upgrade|forwarded|content-.*|sec-.*|accept.*|user-agent|x-forwarded-(for|host|proto|port)|x-real-ip|x-original-.*|x-ghostdev.*)$/;

const sha = (text) => crypto.createHash('sha256').update(String(text)).digest();
const same = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));
const plain = (address) => String(address || '').trim().replace(/^::ffff:(?=\d+\.)/i, '');
const familyOf = (address) => (net.isIP(address) === 6 ? 'ipv6' : 'ipv4');

// "10.0.0.5, 10.1.0.0/24" -> (address) -> boolean. Throws on anything it does not understand,
// and on a range so wide that it says nothing.
function trustedList(text) {
  const list = new net.BlockList();
  const entries = String(text || '').split(/[\s,]+/).filter(Boolean);
  for (const entry of entries.length ? entries : [...LOOPBACK]) {
    const [address, bits, more] = entry.split('/');
    const family = net.isIP(address);
    const size = bits === undefined ? null : Number(bits);
    if (!family || more !== undefined || (bits !== undefined && !/^\d{1,3}$/.test(bits)) || size > (family === 6 ? 128 : 32)) throw new Error(`GHOSTDEV_TRUSTED_PROXIES: "${entry}" is not an address or CIDR`);
    if (size !== null && size < (family === 6 ? 32 : 8)) throw new Error(`GHOSTDEV_TRUSTED_PROXIES: "${entry}" is nearly everybody: name the address of the proxy`);
    if (size === null) list.addAddress(address, familyOf(address)); else list.addSubnet(address, size, familyOf(address));
  }
  return (address) => net.isIP(address) !== 0 && list.check(address, familyOf(address));
}

// The settings, or an Error that stops the server: with half of them it would let in nobody, or
// somebody it should not.
function proxyConfig(env, checkUser) {
  const value = (name) => String(env[name] || '').trim();
  const header = (value('GHOSTDEV_AUTH_PROXY_HEADER') || HEADER).toLowerCase();
  if (!/^[a-z][a-z0-9-]{1,63}$/.test(header) || TAKEN.test(header)) throw new Error(`GHOSTDEV_AUTH_PROXY_HEADER cannot be "${header}": name the header the proxy puts the user name in, such as X-authentik-username or Remote-User`);
  const owner = value('GHOSTDEV_AUTH_PROXY_OWNER');
  if (!owner) throw new Error('GHOSTDEV_AUTH=proxy needs GHOSTDEV_AUTH_PROXY_OWNER: the user name, at the identity proxy, of the owner of this server');
  try { checkUser(owner); } catch (e) { throw new Error(`GHOSTDEV_AUTH_PROXY_OWNER: ${e.message}`); }
  const secret = value('GHOSTDEV_AUTH_PROXY_SECRET');
  if (!SECRET_RE.test(secret)) throw new Error('GHOSTDEV_AUTH=proxy needs GHOSTDEV_AUTH_PROXY_SECRET: 32 or more letters, digits, "-" and "_" that the identity proxy sends as X-Ghostdev-Proxy-Secret (make one with: openssl rand -hex 32)');
  const arrivals = value('GHOSTDEV_AUTH_PROXY_NEW_USERS').toLowerCase() || 'refuse';
  if (!['refuse', 'viewer'].includes(arrivals)) throw new Error('GHOSTDEV_AUTH_PROXY_NEW_USERS must be refuse or viewer');
  const signOutUrl = value('GHOSTDEV_AUTH_PROXY_LOGOUT_URL');
  if (signOutUrl && !/^(https?:\/\/[^\s/]|\/(?![/\\]))[^\s"'<>\\]*$/i.test(signOutUrl)) throw new Error('GHOSTDEV_AUTH_PROXY_LOGOUT_URL must be an http(s) address, or a path that starts with one /');
  return { header, owner, secret, arrivals, signOutUrl, trusted: trustedList(env.GHOSTDEV_TRUSTED_PROXIES) };
}

// The value of a header that was sent exactly once; null otherwise. Two of them would mean that
// a proxy added its own to the client's.
function once(req, name) {
  let found = null, times = 0;
  const raw = req.rawHeaders || [];
  for (let i = 0; i < raw.length; i += 2) if (raw[i].toLowerCase() === name) { times += 1; found = raw[i + 1]; }
  return times === 1 ? found : null;
}

// Who connected to the front of this server.
function peerOf(req) {
  const socket = plain(req.socket.remoteAddress);
  const chain = String(req.headers['x-forwarded-for'] || '').split(',').map(plain).filter(Boolean);
  // Only what a proxy on this machine appended counts, and that is the last one.
  return LOOPBACK.has(socket) && chain.length ? chain[chain.length - 1] : socket;
}

// (req) -> { user } or { problem: 'untrusted' | 'secret' | 'missing' | 'name' }. `isUser`: the
// names this server knows how to keep.
function createProxyIdentity({ header, secret, trusted }, { isUser, log = logLimited }) {
  return (req) => {
    const says = req.headers[header] !== undefined, proves = req.headers[SECRET_HEADER] !== undefined;
    const peer = peerOf(req);
    if (!trusted(peer)) {
      if (says || proves) log('auth proxy address', `a user name from ${peer.slice(0, 60)} is ignored: that is not a proxy of GHOSTDEV_TRUSTED_PROXIES`);
      return { problem: 'untrusted' };
    }
    const sent = once(req, SECRET_HEADER);
    if (sent === null || !same(sent, secret)) {
      if (says) log('auth proxy secret', `a user name through ${peer.slice(0, 60)} is ignored: ${proves ? 'the X-Ghostdev-Proxy-Secret it came with is wrong or repeated' : 'it came without X-Ghostdev-Proxy-Secret'}`);
      return { problem: 'secret' };
    }
    if (!says || req.headers[header] === '') return { problem: 'missing' };
    const user = once(req, header);
    return user !== null && isUser(user) ? { user } : { problem: 'name' };
  };
}

module.exports = { proxyConfig, createProxyIdentity, trustedList, peerOf, HEADER, SECRET_HEADER };
