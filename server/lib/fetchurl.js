'use strict';
// Remote URL download, refusing loopback / link-local / unspecified on every hop
// (private LAN ranges stay allowed on purpose).
const http = require('http');
const https = require('https');
const os = require('os');
const P = require('path');
const net = require('net');
const dns = require('dns');
const { HttpError } = require('./http');
const { safeName } = require('./paths');
const { storeStream } = require('./fsapi');

const MAX_URL_FETCH = 4 * 1024 * 1024 * 1024; // remote URL download cap
const FETCH_DEADLINE = 30 * 60 * 1000;

const BLOCKED = new net.BlockList(); // IPv4-mapped IPv6 addresses match the IPv4 rules
for (const [addr, bits] of [['0.0.0.0', 8], ['127.0.0.0', 8], ['169.254.0.0', 16], ['224.0.0.0', 4]]) BLOCKED.addSubnet(addr, bits, 'ipv4');
BLOCKED.addAddress('255.255.255.255', 'ipv4');
// Cloud metadata services that are not link-local (AWS over IPv6, Alibaba, Oracle): they hand out
// the machine's credentials, and "private addresses are allowed" was never meant for them.
BLOCKED.addAddress('100.100.100.200', 'ipv4');
BLOCKED.addAddress('192.0.0.192', 'ipv4');
BLOCKED.addAddress('fd00:ec2::254', 'ipv6');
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
    try { u = new URL(url); } catch (e) { return reject(new HttpError(400, 'invalid url', { code: 'fetch.badUrl', params: {} })); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return reject(new HttpError(400, 'only http/https', { code: 'fetch.protocol', params: {} }));
    const refused = () => new HttpError(400, 'address not allowed', { code: 'fetch.notAllowed', params: {} });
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
        if (hops >= 5) return reject(new HttpError(400, 'too many redirects', { code: 'fetch.redirects', params: { max: 5 } }));
        let next;
        try { next = new URL(res.headers.location, u).href; } catch (e) { return reject(new HttpError(400, 'bad redirect', { code: 'fetch.badRedirect', params: {} })); }
        return openUrl(next, blocked, signal, hops + 1).then(resolve, reject);
      }
      if (res.statusCode !== 200) { res.destroy(); return reject(new HttpError(400, 'remote returned http ' + res.statusCode, { code: 'fetch.status', params: { status: res.statusCode } })); }
      resolve({ res, url: u });
    });
    req.on('timeout', () => req.destroy(new HttpError(400, 'remote timed out', { code: 'fetch.timeout', params: {} })));
    req.on('error', (e) => reject(e instanceof HttpError ? e : new HttpError(400, 'fetch failed: ' + (e.code || e.message), { code: 'fetch.failed', params: { detail: e.code || e.message } })));
  });
}

function remoteName(res, url) {
  const decode = (s) => { try { return decodeURIComponent(s); } catch (e) { return s; } };
  const cd = res.headers['content-disposition'] || '';
  const m = cd.match(/filename\*\s*=\s*UTF-8''([^;]+)/i) || cd.match(/filename\s*=\s*"?([^";]+)"?/i);
  const raw = m ? decode(m[1]) : decode(P.basename(url.pathname));
  try { return safeName(P.basename(raw)); } catch (e) { return 'download'; }
}

// Download `url` into `dir`; aborts when the requesting client goes away.
async function fetchToDir(blocked, clientRes, dir, url) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), FETCH_DEADLINE);
  const onClose = () => abort.abort();
  clientRes.on('close', onClose);
  try {
    const { res, url: finalUrl } = await openUrl(url, blocked, abort.signal);
    if (Number(res.headers['content-length']) > MAX_URL_FETCH) { res.destroy(); throw new HttpError(413, 'file too large', { code: 'fs.tooLarge', params: {} }); }
    try { return await storeStream(res, dir, remoteName(res, finalUrl), MAX_URL_FETCH, false); }
    finally { if (!res.complete) res.destroy(); }
  } finally {
    clearTimeout(timer);
    clientRes.removeListener('close', onClose);
  }
}

module.exports = { isBlockedAddress, fetchToDir };
