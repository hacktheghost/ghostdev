'use strict';
// Router, JSON helpers and the cross-site / CSRF guard.

const SMALL_BODY = 64 * 1024;

// `extra` fields are merged into the JSON error body, e.g. { dirty: true }.
class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    if (extra) this.extra = extra;
  }
}

const FS_ERRORS = {
  ENOENT: [404, 'not found', 'fs.notFound'], EEXIST: [409, 'already exists', 'fs.exists'], ENOTEMPTY: [409, 'target not empty', 'fs.notEmpty'],
  ENOTDIR: [400, 'not a directory', 'fs.notDirectory'], EISDIR: [400, 'is a directory', 'fs.isDirectory'], EACCES: [403, 'permission denied', 'fs.denied'],
  EPERM: [403, 'permission denied', 'fs.denied'], EROFS: [403, 'read-only filesystem', 'fs.readOnly'], ENOSPC: [507, 'no space left', 'fs.noSpace'],
  ENAMETOOLONG: [400, 'name too long', 'fs.nameTooLong'], EINVAL: [400, 'invalid operation', 'fs.invalid'], ELOOP: [400, 'symlink loop', 'fs.loop']
};

function sendJson(res, code, obj) {
  if (res.headersSent || res.destroyed) return res.destroy();
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(obj));
}

// Answer with an error, whatever its type. Unexpected errors are logged and hidden.
function sendError(req, res, err) {
  req.resume(); // discard any unread body
  if (err instanceof HttpError) {
    const { status, extra, ...own } = err; // other own fields set by a module are included too
    return sendJson(res, status, Object.assign({ error: err.message }, own, extra));
  }
  const known = FS_ERRORS[err && err.code];
  if (!known) console.error(`[error] ${req.method} ${req.url.split('?')[0]}: ${(err && err.stack) || err}`);
  const [status, message, code] = known || [500, 'internal error', 'server.internal'];
  sendJson(res, status, { error: message, code, params: {} });
}

const tooLarge = () => new HttpError(413, 'body too large', { code: 'request.tooLarge', params: {} });

function readBody(req, cap) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const tooBig = () => { chunks.length = 0; reject(tooLarge()); };
    if (Number(req.headers['content-length']) > cap) { req.resume(); return tooBig(); }
    req.on('data', (c) => {
      if (size > cap) return; // drain the rest
      size += c.length;
      if (size > cap) tooBig(); else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
    req.on('close', () => { if (!req.complete) reject(new HttpError(400, 'request aborted', { code: 'request.aborted', params: {} })); });
  });
}

// Read the body before its handler does, which then finds it in readJson(): access.js looks at
// the very text the handler acts on.
async function bufferBody(req, cap) {
  if (!req.bodyRead) req.bodyRead = await readBody(req, cap);
}

async function readJson(req, cap = SMALL_BODY) {
  const raw = req.bodyRead || await readBody(req, cap);
  if (raw.length > cap) throw tooLarge();
  let body;
  try { body = JSON.parse(raw.toString('utf8')); } catch (e) { body = null; }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'invalid JSON', { code: 'request.invalidJson', params: {} });
  req.jsonBody = body; // what the request was about, for the list of who did what (auth.js)
  return body;
}

const METHODS = new Set(['GET', 'POST', 'PUT', 'DELETE', 'PATCH']);

// options.gate(req, res, path, match): asked before every route; throws to refuse (lib/auth.js).
// options.authorize(req, method, path, query): asked before the handler of a browser route whether
// this person may; throws to refuse, or returns what the answer goes through (lib/access.js).
// options.around(req, match, run): calls the handler, in a context of its own (lib/app.js).
function createRouter({ gate = null, authorize = null, around = (req, options, run) => run() } = {}) {
  const table = new Map(); // path -> Map(method -> { handler, options })
  const open = new Map();  // prefix -> handler, see publicRoute()

  // options.hook: machine-to-machine endpoint, exempt from the X-Ghostdev header.
  // options.agent: auth(req) for agent routes; it replaces that header and sets req.agent.
  function route(method, path, handler, options = {}) {
    method = String(method).toUpperCase();
    if (!METHODS.has(method)) throw new Error(`unsupported method ${method}`);
    if (typeof path !== 'string' || path[0] !== '/') throw new Error(`invalid route path ${path}`);
    if (typeof handler !== 'function') throw new Error(`handler for ${path} is not a function`);
    const entry = table.get(path) || new Map();
    if (entry.has(method)) throw new Error(`route already registered: ${method} ${path}`);
    entry.set(method, { handler, options });
    table.set(path, entry);
  }

  // Reading what lies below a prefix, for whoever asks: no session, and also from a page of
  // another origin. handler(req, res, rest) must find in `rest` a secret that names what may be
  // read, or serve only what is meant for everybody (modules/updates.js), and answers everything
  // else alike. Only GET and HEAD, and only this exact prefix.
  function publicRoute(prefix, handler) {
    if (!/^\/([a-z0-9-]+\/)+$/.test(prefix)) throw new Error(`invalid public prefix ${prefix}`);
    if (open.has(prefix)) throw new Error(`route already registered: ${prefix}`);
    open.set(prefix, handler);
  }

  // A handler's return value is sent as JSON; return undefined only after writing to `res`.
  async function dispatch(req, res) {
    const q = req.url.indexOf('?');
    const path = q < 0 ? req.url : req.url.slice(0, q);
    const query = new URLSearchParams(q < 0 ? '' : req.url.slice(q + 1));
    const reading = req.method === 'GET' || req.method === 'HEAD';
    const entry = table.get(path);
    const match = entry && entry.get(reading ? 'GET' : req.method);
    if (reading) for (const [prefix, handler] of open) if (path.startsWith(prefix)) { await handler(req, res, path.slice(prefix.length)); return; }

    if (req.headers['sec-fetch-site'] === 'cross-site') throw new HttpError(403, 'cross-site request refused', { code: 'request.crossSite', params: {} });
    if (gate) gate(req, res, path, match);
    if (!reading && !(match && (match.options.hook || match.options.agent)) && req.headers['x-ghostdev'] !== '1') {
      throw new HttpError(403, 'missing X-Ghostdev header', { code: 'request.header', params: {} });
    }
    if (!entry) throw new HttpError(404, 'not found', { code: 'request.notFound', params: {} });
    if (!match) {
      res.setHeader('Allow', [...entry.keys()].join(', '));
      throw new HttpError(405, 'method not allowed', { code: 'request.method', params: {} });
    }
    if (match.options.agent) req.agent = match.options.agent(req); // throws unless the token is good
    const shape = authorize && !match.options.agent && !match.options.hook ? await authorize(req, reading ? 'GET' : req.method, path, query) : null;
    let result = await around(req, match.options, () => match.handler(req, res, query));
    if (shape && result !== undefined) result = shape(result);
    if (result !== undefined && !res.headersSent && !res.writableEnded) sendJson(res, 200, result);
  }

  // Every route with what recognises its caller: 'agent', 'hook', 'browser' or 'public'.
  const routes = () => [...table].flatMap(([path, entry]) => [...entry].map(([method, { options }]) => (
    { method, path, kind: options.agent ? 'agent' : options.hook ? 'hook' : 'browser' })))
    .concat([...open.keys()].map((prefix) => ({ method: 'GET', path: `${prefix}*`, kind: 'public' })));

  return { route, publicRoute, dispatch, routes };
}

module.exports = { HttpError, sendJson, sendError, readJson, bufferBody, createRouter, SMALL_BODY };
