'use strict';
/*
 * "Pick element" of the preview browser. The app cannot look into a preview: it is a frame of
 * another origin, on purpose. So when, and only when, the user turns the mode on, the proxy
 * appends one small script to the one document that loads next in that frame. The script lets
 * the user point at an element and tells the app, with postMessage addressed to the app's
 * origin, which one: a selector, its text and a bounded excerpt of its HTML.
 *
 * Nothing here trusts the previewed page. The script runs in the page's own world, where the
 * page can read it, change it or imitate it, and a framed page could always post messages to
 * its parent. The app therefore treats what arrives as untrusted text (web/js/orch/preview-pick.js)
 * and sends nothing to an agent until the user has seen it and confirmed. See docs/SECURITY.md.
 */
const crypto = require('crypto');
const { Transform } = require('stream');

const ARM_MS = 20 * 1000; // from the ticket being redeemed to the document being asked for
const MAX_WAITING = 64;

/*
 * Which frame load gets the script. issue() when the app asks for a ticket with `pick`;
 * redeemed() when that very ticket lets a frame in; take() by the next document request of that
 * workspace and port, once. A redirect gives it back, so that it reaches the page the program
 * sends the browser to.
 */
function createPicks({ now = Date.now, armMs = ARM_MS } = {}) {
  const waiting = new Map(); // ticket -> { ws, port, origin, nonce, until }
  const armed = new Map();   // "ws:port" -> { origin, nonce, until }
  const key = (ws, port) => `${ws}:${port}`;
  const sweep = (map) => { for (const [k, grant] of map) if (grant.until <= now()) map.delete(k); };

  return {
    // -> the nonce the script will sign its messages with, for the app to compare.
    // `until`: when the ticket itself stops working.
    issue(ticket, ws, port, origin, until) {
      sweep(waiting);
      while (waiting.size >= MAX_WAITING) waiting.delete(waiting.keys().next().value);
      const nonce = crypto.randomBytes(18).toString('base64url');
      waiting.set(ticket, { ws, port, origin, nonce, until });
      return nonce;
    },
    redeemed(ticket) {
      const grant = waiting.get(ticket);
      if (!grant) return false;
      waiting.delete(ticket);
      if (grant.until <= now()) return false;
      sweep(armed);
      armed.set(key(grant.ws, grant.port), { origin: grant.origin, nonce: grant.nonce, until: now() + armMs });
      return true;
    },
    take(ws, port) {
      const grant = armed.get(key(ws, port));
      if (!grant) return null;
      armed.delete(key(ws, port));
      return grant.until > now() ? grant : null;
    },
    giveBack(ws, port, grant) {
      if (grant.until > now() && !armed.has(key(ws, port))) armed.set(key(ws, port), grant);
    },
    size: () => waiting.size + armed.size
  };
}

// A request for a page to show in the frame, as far as the browser says.
function documentRequest(req) {
  if (req.method !== 'GET') return false;
  const dest = req.headers['sec-fetch-dest'];
  if (dest !== undefined) return dest === 'iframe';
  return /\btext\/html\b/i.test(String(req.headers.accept || '')); // plain http: no Sec-Fetch-*
}

// The script can be appended only to HTML that arrives as it is: not compressed, in a charset
// where ASCII is ASCII.
function injectable(reply) {
  const type = String(reply.headers['content-type'] || '');
  const encoding = String(reply.headers['content-encoding'] || 'identity').trim().toLowerCase();
  return reply.statusCode === 200 && /^\s*text\/html\s*(;|$)/i.test(type) && !/charset\s*=\s*"?utf-(16|32)/i.test(type) &&
    (encoding === 'identity' || encoding === '');
}

/*
 * The picker, as it runs inside the previewed page. It is sent as its own source text, so it
 * must stand alone: no reference to anything outside the function, and ASCII only.
 * config: { nonce, origin (the app's), base ("/<ws>/<port>") }; { helpers: true } returns the
 * pure parts for the tests instead of starting.
 */
function picker(config) {
  'use strict';
  var MAX_TEXT = 600, MAX_HTML = 4000, MAX_SELECTOR = 500, MAX_DEPTH = 40;

  function clip(value, max) {
    var text = String(value === null || value === undefined ? '' : value);
    return text.length > max ? text.slice(0, max) + '\u2026' : text;
  }

  // "#id" for an id that is safe to write and names one element only.
  function byId(node, doc) {
    var id = node.id;
    if (typeof id !== 'string' || !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(id)) return null;
    try { return doc.querySelectorAll('#' + id).length === 1 ? '#' + id : null; } catch (e) { return null; }
  }

  // A selector that finds the element again: from the nearest unique id, or from <body>, down
  // through tag names, numbered where a parent has several of one kind.
  function selectorOf(el, doc) {
    var parts = [];
    for (var node = el, depth = 0; node && node.nodeType === 1 && depth < MAX_DEPTH; node = node.parentElement, depth++) {
      var id = byId(node, doc);
      if (id) { parts.unshift(id); break; }
      var tag = String(node.localName || '').toLowerCase();
      if (!/^[a-z][a-z0-9-]*$/.test(tag)) tag = '*';
      if (tag === 'html' || tag === 'body' || !node.parentElement) { parts.unshift(tag); break; }
      var same = 0, index = 0, siblings = node.parentElement.children;
      for (var i = 0; i < siblings.length; i++) {
        if (String(siblings[i].localName || '').toLowerCase() !== tag && tag !== '*') continue;
        same++;
        if (siblings[i] === node) index = same;
      }
      parts.unshift(same > 1 ? tag + ':nth-of-type(' + index + ')' : tag);
    }
    return clip(parts.join(' > '), MAX_SELECTOR);
  }

  function describe(el, doc, loc) {
    var path = String(loc.pathname || '/');
    if (config.base && path.indexOf(config.base) === 0) path = path.slice(config.base.length) || '/';
    return {
      selector: selectorOf(el, doc),
      tag: clip(String(el.localName || '').toLowerCase(), 40),
      text: clip(String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').replace(/^ | $/g, ''), MAX_TEXT),
      html: clip(el.outerHTML || '', MAX_HTML),
      page: clip(path + String(loc.search || ''), 300)
    };
  }

  if (config.helpers) return { clip: clip, selectorOf: selectorOf, describe: describe };

  var win = window, doc = document;
  if (win.parent === win || win.__ghostdevPick) return null; // not in a frame, or already here
  win.__ghostdevPick = true;
  var done = false, current = null;

  // The highlight: one box over the element under the pointer. Styled through the style object,
  // which a page's style policy does not block.
  var box = doc.createElement('div');
  box.setAttribute('aria-hidden', 'true');
  var look = {
    position: 'fixed', zIndex: '2147483647', pointerEvents: 'none', display: 'none', boxSizing: 'border-box', margin: '0', padding: '0',
    border: '2px solid #FCEDB1', borderRadius: '2px', background: 'rgba(252, 237, 177, 0.22)', boxShadow: '0 0 0 1px #23252B, inset 0 0 0 1px #23252B'
  };
  for (var name in look) box.style[name] = look[name];

  function post(type, extra) {
    var message = extra || {};
    message.ghostdevPick = 1;
    message.nonce = config.nonce;
    message.type = type;
    // Addressed to the app's origin: a different page that somehow framed this one gets nothing.
    try { win.parent.postMessage(message, config.origin); } catch (e) { /* the parent is gone */ }
  }
  function under(x, y) {
    var el = doc.elementFromPoint(x, y);
    return el && el !== box && el.nodeType === 1 ? el : null;
  }
  function show(el) {
    current = el;
    if (!el) { box.style.display = 'none'; return; }
    var r = el.getBoundingClientRect();
    box.style.left = r.left + 'px';
    box.style.top = r.top + 'px';
    box.style.width = r.width + 'px';
    box.style.height = r.height + 'px';
    box.style.display = 'block';
  }
  function swallow(e) { e.preventDefault(); e.stopImmediatePropagation(); }
  function onMove(e) { show(under(e.clientX, e.clientY)); }
  function onScroll() { if (current) show(current); }
  function onClick(e) {
    swallow(e);
    // A click made with the keyboard has no position.
    var el = e.detail === 0 ? e.target : under(e.clientX, e.clientY) || current || e.target;
    stop();
    if (el && el.nodeType === 1) post('picked', describe(el, doc, win.location));
    else post('cancel');
  }
  function onKey(e) {
    if (e.key !== 'Escape') return;
    swallow(e);
    stop();
    post('cancel');
  }
  function onMessage(e) {
    var data = e.data;
    if (e.source === win.parent && e.origin === config.origin && data && data.ghostdevPick === 1 && data.nonce === config.nonce && data.type === 'stop') stop();
  }
  // While picking, the page must not act on the press that chooses an element.
  var swallowed = ['mousedown', 'mouseup', 'pointerdown', 'pointerup', 'dblclick', 'auxclick', 'contextmenu'];
  function listen(on) {
    var method = on ? 'addEventListener' : 'removeEventListener';
    for (var i = 0; i < swallowed.length; i++) win[method](swallowed[i], swallow, true);
    win[method]('mousemove', onMove, true);
    win[method]('scroll', onScroll, true);
    win[method]('click', onClick, true);
    win[method]('keydown', onKey, true);
    win[method]('message', onMessage, false);
  }
  function stop() {
    if (done) return;
    done = true;
    listen(false);
    if (box.parentNode) box.parentNode.removeChild(box);
    win.__ghostdevPick = false;
  }

  listen(true);
  (doc.body || doc.documentElement).appendChild(box);
  post('ready');
  return null;
}

const SOURCE = picker.toString();
const json = (value) => JSON.stringify(value).replace(/[<>\u2028\u2029]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));

// -> { html, hash }: the <script> element to append, and the CSP source that allows it alone.
function pickerTag({ nonce, origin, base }) {
  const script = `(${SOURCE})(${json({ nonce, origin, base })});`;
  return {
    html: `<script data-ghostdev="pick">${script}</script>`,
    hash: `'sha256-${crypto.createHash('sha256').update(script).digest('base64')}'`
  };
}

/*
 * The program's Content-Security-Policy with the picker's hash added where its policy for
 * script elements would otherwise refuse the picker. A policy that already runs inline scripts
 * is left alone: a hash next to 'unsafe-inline' would switch the page's own inline scripts off.
 */
function allowScript(policies, hash) {
  return [].concat(policies || []).map((policy) => {
    const directives = String(policy).split(';').map((d) => d.trim()).filter(Boolean);
    const find = (name) => directives.findIndex((d) => d.split(/\s+/)[0].toLowerCase() === name);
    const elem = find('script-src-elem'), script = find('script-src'), fallback = find('default-src');
    const at = elem >= 0 ? elem : script >= 0 ? script : fallback;
    if (at < 0) return policy;
    const sources = directives[at].split(/\s+/).slice(1);
    const lower = sources.map((s) => s.toLowerCase());
    const strict = lower.some((s) => /^'(nonce-|sha(256|384|512)-)/.test(s) || s === "'strict-dynamic'");
    if (lower.includes("'unsafe-inline'") && !strict) return policy;
    const allowed = sources.filter((s) => s.toLowerCase() !== "'none'").concat(hash).join(' ');
    // Scripts get a directive of their own rather than a hash in default-src, which covers more.
    if (at === fallback) directives.push(`script-src ${allowed}`);
    else directives[at] = `${directives[at].split(/\s+/)[0]} ${allowed}`;
    return directives.join('; ');
  });
}

// Passes the page through and adds `html` after its last byte.
const append = (html) => new Transform({
  transform(chunk, encoding, done) { done(null, chunk); },
  flush(done) { this.push(html); done(); }
});

module.exports = { createPicks, documentRequest, injectable, picker, pickerTag, allowScript, append };
