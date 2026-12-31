'use strict';
// Who a request says it is can only be believed when it came through the authenticating proxy,
// whose addresses or CIDRs GHOSTDEV_TRUSTED_PROXIES lists. The address that reached an nginx on
// this machine is the last entry of X-Forwarded-For; without one it is the socket's.
const net = require('net');

const LOOPBACK = new Set(['127.0.0.1', '::1']);
const plain = (address) => String(address || '').trim().replace(/^::ffff:(?=\d+\.)/i, '');
const familyOf = (address) => (net.isIP(address) === 6 ? 'ipv6' : 'ipv4');

function createOrigin(list) {
  const trusted = new net.BlockList();
  for (const entry of String(list || '').split(',').map((s) => s.trim()).filter(Boolean)) {
    const [address, bits] = entry.split('/');
    try {
      if (bits === undefined) trusted.addAddress(address, familyOf(address));
      else trusted.addSubnet(address, Number(bits), familyOf(address));
    } catch (e) { console.error(`[harness] GHOSTDEV_TRUSTED_PROXIES: ignoring "${entry}"`); }
  }
  const listed = (address) => net.isIP(address) !== 0 && trusted.check(address, familyOf(address));

  // -> { user, address, via: 'proxy' | 'local' }. `user` is null unless via the proxy.
  return (req) => {
    const header = (name) => (typeof req.headers[name] === 'string' ? req.headers[name] : '');
    const socket = plain(req.socket.remoteAddress);
    const chain = header('x-forwarded-for').split(',').map(plain).filter(Boolean);
    // Only what a proxy on this machine appended says who connected to it.
    const relayed = LOOPBACK.has(socket) && chain.length > 0;
    const peer = relayed ? chain.pop() : socket;
    if (!listed(peer)) return { user: null, address: peer.slice(0, 100), via: 'local' };
    const user = header('x-authentik-username') || header('x-forwarded-user');
    return { user: user.slice(0, 100) || null, address: (chain.pop() || peer).slice(0, 100), via: 'proxy' };
  };
}

module.exports = { createOrigin };
