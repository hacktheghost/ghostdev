'use strict';
/*
 * Images pasted or dropped on a terminal. The image is in the browser and the agent runs here:
 * it is stored where the agent can read it, and its path is pasted into the terminal.
 *   POST /pastes/upload?s=SESSION | ?ws=ID   raw image bytes
 *        -> { id, path, name, size, type, width?, height? }
 *   POST /pastes/insert { s, ids }           -> { inserted: true, text } | { inserted: false, reason }
 *   POST /pastes/remove { id }               -> { ok: true, path }
 * Kept in <workspace>/.ghostdev/pastes (excluded from git in .git/info/exclude), or under the
 * state directory for sessions without a workspace; for 7 days or until the workspace goes.
 */
const fs = require('fs');
const P = require('path');
const crypto = require('crypto');
const { resolveIn } = require('../lib/paths');
const { typingHazard } = require('../lib/typing-guard');
const { SESS_RE } = require('../lib/tmux');

const fsp = fs.promises;
const MAX_BYTES = 32 << 20;                  // and never more than GHOSTDEV_MAX_UPLOAD_MB
const MAX_AGE = 7 * 24 * 60 * 60 * 1000;
const SWEEP_EVERY = 60 * 60 * 1000;
const MAX_IDS = 20;
const FOLDER = '.ghostdev/pastes';
const EXCLUDE = '**/.ghostdev/pastes/';
// Answering one of these with a paste could press a button in it. A draft or a busy agent is
// fine: the user is the one typing.
const BLOCKING = new Set(['dialog', 'approval', 'perms']);

// Only the first bytes decide: the name and the declared type are the client's word.
function sniff(b) {
  const ascii = (from, to) => b.toString('latin1', from, to);
  const image = (type, ext, width, height) => Object.assign({ type, ext }, width > 0 && height > 0 ? { width, height } : {});
  if (b.length >= 8 && b.readUInt32BE(0) === 0x89504e47 && b.readUInt32BE(4) === 0x0d0a1a0a) {
    const sized = b.length >= 24 && ascii(12, 16) === 'IHDR';
    return image('image/png', 'png', sized ? b.readUInt32BE(16) : 0, sized ? b.readUInt32BE(20) : 0);
  }
  if (b.length >= 10 && (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a')) return image('image/gif', 'gif', b.readUInt16LE(6), b.readUInt16LE(8));
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
    // Walk the segments up to the frame header, which holds the size.
    for (let at = 2; at + 9 < b.length && b[at] === 0xff;) {
      const marker = b[at + 1];
      if (marker === 0xff) { at += 1; continue; }
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return image('image/jpeg', 'jpg', b.readUInt16BE(at + 7), b.readUInt16BE(at + 5));
      }
      at += 2 + (marker >= 0xd0 && marker <= 0xd9 || marker === 0x01 ? 0 : b.readUInt16BE(at + 2));
    }
    return image('image/jpeg', 'jpg', 0, 0);
  }
  if (b.length >= 30 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') {
    const chunk = ascii(12, 16);
    if (chunk === 'VP8X') return image('image/webp', 'webp', 1 + b.readUIntLE(24, 3), 1 + b.readUIntLE(27, 3));
    if (chunk === 'VP8L') {
      const bits = b.readUInt32LE(21);
      return image('image/webp', 'webp', (bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
    }
    if (chunk === 'VP8 ') return image('image/webp', 'webp', b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff);
  }
  return null;
}

// As a terminal does for a dropped file: backslashes before what a shell would read. On Windows
// "\\" is the separator, not an escape: there the path goes in as it is, in double quotes (which no
// path can contain) when a shell would read something in it.
const escapePath = (path, platform = process.platform) => (platform === 'win32'
  ? (/[\s'$`!&;()^%=,@[\]{}#~]/.test(path) ? `"${path}"` : path)
  : path.replace(/[\s'"\\$`!&;()<>|*?[\]{}#~]/g, '\\$&'));

exports.register = (app) => {
  const { cfg, HttpError } = app;
  const max = Math.min(cfg.maxUpload, MAX_BYTES);
  // Another user's tmux (a server running as root) has to be able to read the file.
  const mode = cfg.canLaunch ? 0o600 : 0o644;
  const refuse = (status, message, code, params = {}) => { throw new HttpError(status, message, { code, params }); };
  const records = () => app.store.get('files') || [];

  const guard = (handler) => async (req, res, query) => {
    if (req.headers['x-ghostdev-agent'] !== undefined) refuse(403, 'agents cannot use image paste', 'pastes.agent');
    if (!cfg.filesEnabled) refuse(403, 'file explorer disabled', 'files.disabled');
    if (!cfg.filesRw) refuse(403, 'read-only mode', 'files.readOnly');
    return handler(req, res, query);
  };

  async function sessionNamed(name) {
    const found = typeof name === 'string' && SESS_RE.test(name) && (await app.sessions.list()).find((x) => x.name === name);
    if (!found) refuse(404, 'no such session', 'session.notFound');
    return found;
  }

  // Excluded before anything is written, so git never sees the folder. One writer at a time.
  let excluding = Promise.resolve();
  function exclude(root) {
    excluding = excluding.catch(() => {}).then(async () => {
      const found = await app.exec('git', ['rev-parse', '--git-path', 'info/exclude'], { cwd: root });
      if (found.code !== 0) return; // not a repository
      const file = P.resolve(root, found.stdout.replace(/\r?\n$/, ''));
      const old = await fsp.readFile(file, 'utf8').catch((e) => { if (e.code === 'ENOENT') return ''; throw e; });
      if (old.split('\n').includes(EXCLUDE)) return;
      await fsp.mkdir(P.dirname(file), { recursive: true });
      await fsp.appendFile(file, `${old && !old.endsWith('\n') ? '\n' : ''}# Images pasted into ghostdev terminals.\n${EXCLUDE}\n`);
    });
    return excluding;
  }

  // -> { dir, ws, session }
  async function target(query) {
    const s = query.get('s');
    let ws = query.get('ws');
    if (s) ws = (await sessionNamed(s)).workspaceId;
    else if (!ws) refuse(400, 'a session or a workspace is required', 'pastes.noTarget');
    else if (!app.workspaces.get(ws)) refuse(404, 'no such workspace', 'workspace.notFound');
    if (ws && app.workspaces.get(ws)) {
      const root = await fsp.realpath(app.workspaces.path(ws));
      await exclude(root);
      // Symlinks are resolved: a repository cannot point this folder outside its work tree.
      const dir = await resolveIn(root, FOLDER);
      await fsp.mkdir(dir, { recursive: true });
      return { dir, ws, session: s || null };
    }
    const dir = P.join(await fsp.realpath(cfg.stateDir), 'pastes', s);
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    return { dir, ws: null, session: s };
  }

  // The whole body, up to the limit; the rest is drained so that the answer arrives.
  function body(req) {
    const tooLarge = () => new HttpError(413, 'image too large', { code: 'pastes.tooLarge', params: { maxMb: Math.floor(max / 1048576) } });
    return new Promise((resolve, reject) => {
      if (Number(req.headers['content-length']) > max) { req.resume(); return reject(tooLarge()); }
      const chunks = [];
      let size = 0;
      req.on('data', (chunk) => {
        if (size > max) return;
        size += chunk.length;
        if (size > max) { chunks.length = 0; reject(tooLarge()); } else chunks.push(chunk);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
      req.on('close', () => { if (!req.complete) reject(new HttpError(400, 'transfer aborted', { code: 'fs.aborted', params: {} })); });
    });
  }

  async function write(dir, ext, data) {
    const d = new Date();
    const two = (n) => String(n).padStart(2, '0');
    const stamp = `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;
    for (let n = 1; n < 10000; n++) {
      const name = `paste-${stamp}-${n}.${ext}`;
      try { await fsp.writeFile(P.join(dir, name), data, { flag: 'wx', mode }); }
      catch (e) { if (e.code === 'EEXIST') continue; throw e; }
      return name;
    }
    return refuse(409, 'too many files with that name', 'fs.tooManyNames');
  }

  // Only what was recorded here is ever deleted, and not through a folder that has since become
  // a symlink to somewhere else.
  async function unlink(record) {
    const dir = P.dirname(record.path);
    const real = await fsp.realpath(dir).catch(() => null);
    if (real === dir) await fsp.rm(record.path, { force: true });
  }

  async function drop(match) {
    const gone = records().filter(match);
    if (!gone.length) return;
    const ids = new Set(gone.map((r) => r.id));
    app.store.set('files', records().filter((r) => !ids.has(r.id)));
    for (const record of gone) await unlink(record).catch((e) => console.error(`[pastes] ${e.message}`));
  }
  const sweep = () => drop((r) => Date.now() - r.at > MAX_AGE);

  app.route('POST', '/pastes/upload', guard(async (req, res, query) => {
    const data = await body(req);
    const image = sniff(data);
    if (!image) refuse(415, 'not a PNG, JPEG, GIF or WebP image', 'pastes.notImage');
    const where = await target(query);
    const name = await write(where.dir, image.ext, data);
    const record = { id: crypto.randomBytes(8).toString('hex'), path: P.join(where.dir, name), ws: where.ws, s: where.session, at: Date.now() };
    app.store.set('files', [...records(), record]);
    await sweep();
    const { ext, ...meta } = image;
    return Object.assign({ id: record.id, path: record.path, name, size: data.length }, meta);
  }));

  app.route('POST', '/pastes/insert', guard(async (req) => {
    const { s, ids } = await app.readJson(req);
    if (!Array.isArray(ids) || !ids.length || ids.length > MAX_IDS) refuse(400, 'ids required', 'pastes.notFound');
    const session = await sessionNamed(s);
    const all = records();
    const chosen = ids.map((id) => all.find((r) => r.id === id));
    // An image goes only into the sessions of where it was stored.
    if (chosen.some((r) => !r || (r.ws ? r.ws !== session.workspaceId : r.s !== s))) refuse(404, 'no such image', 'pastes.notFound');

    let hazard = session.state === 'perms' ? 'approval' : null;
    const claude = session.agent === 'claude' || session.source === 'hooks'; // its input box, whoever started it
    // Once the agent has left, what remains is a shell: nothing there to answer.
    if (!hazard && session.state !== 'shell' && (claude || (session.agent && session.agent !== 'shell'))) {
      const screen = (await app.sessions.peek(s, 60)).text;
      hazard = typingHazard(claude ? 'claude-hooks' : 'activity', screen);
    }
    if (BLOCKING.has(hazard)) return { inserted: false, reason: hazard };

    // A space keeps the path apart from what the user has already typed. It is typed on its own:
    // Claude Code trims a paste that it turns into an image.
    if (hazard === 'draft') await app.sessions.send({ s, text: ' ' });
    const text = `${chosen.map((r) => escapePath(r.path)).join(' ')} `;
    await app.sessions.send({ s, text, paste: true });
    return { inserted: true, text };
  }));

  app.route('POST', '/pastes/remove', guard(async (req) => {
    const { id } = await app.readJson(req);
    const record = records().find((r) => r.id === id);
    if (!record) refuse(404, 'no such image', 'pastes.notFound');
    await drop((r) => r.id === id);
    return { ok: true, path: record.path };
  }));

  app.events.on('workspace-removed', ({ id }) => drop((r) => r.ws === id));
  const timer = setInterval(sweep, SWEEP_EVERY);
  timer.unref();
  app.events.on('shutdown', () => clearInterval(timer));
  sweep().catch((e) => console.error(`[pastes] ${e.message}`));
};

exports.sniff = sniff;
exports.escapePath = escapePath;
