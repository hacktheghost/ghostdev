'use strict';
// Delivery to a push service: where a message may go, one bounded request, and a few retries.
const http = require('http');
const https = require('https');
const net = require('net');
const dns = require('dns');

const TIMEOUT_MS = 10000;        // one request, start to end
const RETRY_DELAYS = [1000, 5000]; // so at most three attempts
const MAX_RETRY_AFTER_MS = 30000;
const MAX_ENDPOINT = 2048;

const fail = (code, message) => Object.assign(new Error(message), { code });

// The URL a browser gave us to post to. It comes from the page, so it is treated as hostile:
// https only, no credentials, and never an address the URL download would refuse either.
// (`insecure`, for tests, accepts http.)
function checkEndpoint(endpoint, { blocked, insecure = false }) {
  let url;
  if (typeof endpoint !== 'string' || !endpoint || endpoint.length > MAX_ENDPOINT) throw fail('push.badEndpoint', 'invalid endpoint');
  try { url = new URL(endpoint); } catch (e) { throw fail('push.badEndpoint', 'invalid endpoint'); }
  if (url.protocol !== 'https:' && !(insecure && url.protocol === 'http:')) throw fail('push.badEndpoint', 'the endpoint must be https');
  if (url.username || url.password) throw fail('push.badEndpoint', 'invalid endpoint');
  const literal = url.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(literal) && blocked(literal)) throw fail('push.notAllowed', 'address not allowed');
  return url;
}

// Retry-After is a number of seconds or an HTTP date (RFC 9110, section 10.2.3). At most an hour.
function retryAfter(value, now = Date.now()) {
  if (typeof value !== 'string' || !value.trim()) return 0;
  const ms = /^\d+$/.test(value.trim()) ? Number(value) * 1000 : Date.parse(value) - now;
  return ms > 0 ? Math.min(ms, 3600 * 1000) : 0;
}

// One POST. Resolves { status, retryAfterMs }; rejects on network errors, timeouts and refused
// addresses. Redirects are not followed, and the name is checked as it is resolved, so a host
// that later points inwards is refused too.
function post(url, { headers, body, blocked, timeout = TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    const lookup = (host, opts, cb) => {
      dns.lookup(host, Object.assign({}, opts, { all: true }), (err, list) => {
        if (err) return cb(err);
        if (!list.length || list.some((a) => blocked(a.address))) return cb(fail('push.notAllowed', 'address not allowed'));
        return opts.all ? cb(null, list) : cb(null, list[0].address, list[0].family);
      });
    };
    const req = (url.protocol === 'https:' ? https : http).request(url, {
      method: 'POST', lookup, agent: false, headers: Object.assign({ 'Content-Length': body.length }, headers)
    }, (res) => {
      const retryAfterMs = retryAfter(res.headers['retry-after']);
      res.resume(); // whatever the service says is not kept
      res.on('end', () => { clearTimeout(timer); resolve({ status: res.statusCode, retryAfterMs }); });
      // A connection cut after the headers ends in 'error' and 'close' without 'end', and the
      // request, already sent, reports nothing: without this the promise would never settle.
      res.on('error', () => {});
      res.on('close', () => { clearTimeout(timer); reject(fail('push.network', 'push service closed the connection')); });
    });
    const timer = setTimeout(() => req.destroy(fail('push.timeout', 'push service timed out')), timeout);
    req.on('error', (e) => { clearTimeout(timer); reject(e); });
    req.end(body);
  });
}

const retriable = (status) => status === 429 || status >= 500;

// Post until the service takes it, says the subscription is gone, or the attempts run out.
// Resolves { ok, status, gone, error }: never rejects. `attempt()` builds the request anew.
async function deliver(url, attempt, { blocked, timeout, retryDelays = RETRY_DELAYS, sleep, stopped = () => false }) {
  let last = { ok: false, status: 0, gone: false, error: 'not sent' };
  for (let n = 0; ; n++) {
    let wait = retryDelays[n];
    try {
      const { status, retryAfterMs } = await post(url, Object.assign({ blocked, timeout }, attempt()));
      if (status >= 200 && status < 300) return { ok: true, status, gone: false, error: null };
      // 404 and 410 are how a service says a subscription expired or was withdrawn (RFC 8030).
      last = { ok: false, status, gone: status === 404 || status === 410, error: `http ${status}` };
      if (!retriable(status)) return last;
      if (retryAfterMs) wait = Math.min(Math.max(wait || 0, retryAfterMs), MAX_RETRY_AFTER_MS);
    } catch (e) {
      last = { ok: false, status: 0, gone: false, error: e.code || e.message };
      if (e.code === 'push.notAllowed') return last;
    }
    if (n >= retryDelays.length || stopped()) return last;
    await sleep(wait);
    if (stopped()) return last;
  }
}

module.exports = { checkEndpoint, post, deliver, retryAfter, TIMEOUT_MS, RETRY_DELAYS };
