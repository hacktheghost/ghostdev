'use strict';
// Test support for the git module (no tests here): a minimal implementation of the Module API
// served over real HTTP, and throwaway repositories with their own HOME and git configuration.
// Pass `lib: require('../../lib/http')` to createSandbox to run against the server's router.
const fs = require('fs');
const os = require('os');
const P = require('path');
const http = require('http');
const { EventEmitter } = require('events');
const { execFileSync, execFile } = require('child_process');
const { WIN, canSymlink, rmTree } = require('./platform');
const { nodeProgram, onPath } = require('./programs');

// ---------------------------------------------------------------------------------------------
// Module API
// ---------------------------------------------------------------------------------------------
class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    if (extra) this.extra = extra;
  }
}

function sendJson(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(value));
}

function sendError(req, res, err) {
  req.resume();
  if (!(err instanceof HttpError)) console.error(err);
  sendJson(res, err.status || 500, Object.assign({ error: err.status ? err.message : 'internal error' }, err.extra));
}

function readJson(req, cap) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => { size += c.length; if (size <= cap) chunks.push(c); });
    req.on('end', () => {
      if (size > cap) return reject(new HttpError(413, 'body too large'));
      try {
        const body = JSON.parse(Buffer.concat(chunks));
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('not an object');
        resolve(body);
      } catch (e) { reject(new HttpError(400, 'invalid JSON')); }
    });
    req.on('error', reject);
  });
}

function createRouter() {
  const routes = new Map();
  return {
    route(method, path, handler) { routes.set(`${method} ${path}`, handler); },
    async dispatch(req, res) {
      const url = new URL(req.url, 'http://localhost');
      if (req.method !== 'GET' && req.headers['x-ghostdev'] !== '1') throw new HttpError(403, 'missing X-Ghostdev header');
      const handler = routes.get(`${req.method} ${url.pathname}`);
      if (!handler) throw new HttpError(404, 'not found');
      const result = await handler(req, res, url.searchParams);
      if (result !== undefined && !res.headersSent) sendJson(res, 200, result);
    }
  };
}

const minimalLib = { HttpError, createRouter, readJson, sendError };

function createApp(env, workspaces, lib) {
  const router = lib.createRouter();
  const bus = new EventEmitter();
  const state = new Map();
  const emitted = [];
  return {
    emitted,
    bus,
    router,
    route: router.route,
    HttpError: lib.HttpError,
    readJson: lib.readJson,
    cfg: { env, stateDir: P.join(env.HOME, '.ghostdev') },
    store: { get: (k) => state.get(k), set: (k, v) => { state.set(k, v); }, update: (k, fn) => { state.set(k, fn(state.get(k))); } },
    events: {
      emit: (type, payload) => { emitted.push({ type, payload }); bus.emit(type, payload); },
      on: (type, fn) => { bus.on(type, fn); return () => bus.off(type, fn); }
    },
    workspaces: { get: (id) => workspaces.get(id) || null, list: () => [...workspaces.values()], path: (id) => (workspaces.get(id) || {}).path },
    projects: { get: () => null, list: () => [] },
    sessions: { list: async () => [], send: async () => ({ ok: true }), peek: async () => ({ text: '' }) },
    exec: (cmd, args, options = {}) => new Promise((resolve, reject) => {
      const child = execFile(cmd, args, options, (err, stdout, stderr) => {
        if (err && typeof err.code !== 'number') return reject(err);
        resolve({ stdout, stderr, code: err ? err.code : 0 });
      });
      if (options.input !== undefined) child.stdin.end(options.input);
    })
  };
}

// ---------------------------------------------------------------------------------------------
// Stand-ins for external programs. Behaviour comes from a JSON file, calls are logged.
// ---------------------------------------------------------------------------------------------
const FAKE_GH = `
const fs = require('fs');
const args = process.argv.slice(2);
const stdin = args.includes('--body-file=-') ? fs.readFileSync(0, 'utf8') : '';
fs.appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify({ args, stdin }) + '\\n');
const reply = JSON.parse(fs.readFileSync(process.env.FAKE_GH_STATE, 'utf8'))[args.slice(0, 2).join(' ')] || { code: 1, stderr: 'no reply set' };
process.stdout.write(reply.stdout || '');
process.stderr.write(reply.stderr || '');
process.exit(reply.code || 0);
`;

const FAKE_AI = `
const fs = require('fs');
const prompt = fs.readFileSync(0, 'utf8');
fs.appendFileSync(process.env.FAKE_AI_LOG, JSON.stringify({ args: process.argv.slice(2), prompt }) + '\\n');
const reply = JSON.parse(fs.readFileSync(process.env.FAKE_AI_STATE, 'utf8'));
setTimeout(() => { process.stdout.write(reply.stdout || ''); process.stderr.write(reply.stderr || ''); process.exit(reply.code || 0); }, reply.sleep || 0);
`;

// ---------------------------------------------------------------------------------------------
// Sandbox
// ---------------------------------------------------------------------------------------------
function createSandbox({ lib = minimalLib } = {}) {
  const tmp = fs.realpathSync(fs.mkdtempSync(P.join(os.tmpdir(), 'gdgit-')));
  const home = P.join(tmp, 'home');
  const bin = P.join(tmp, 'bin');
  for (const dir of [home, bin, P.join(home, '.config')]) fs.mkdirSync(dir);
  const gitconfig = P.join(home, 'gitconfig');
  fs.writeFileSync(gitconfig, ['[user]', 'name = Test User', 'email = test@example.com', '[init]', 'defaultBranch = main',
    '[protocol "file"]', 'allow = always', '[advice]', 'detachedHead = false',
    // Git for Windows checks links out as text files unless told otherwise; the tests that make
    // links (only where this user may) are about links.
    ...(WIN && canSymlink() ? ['[core]', 'symlinks = true'] : []), ''].join('\n'));

  nodeProgram(bin, 'gh', FAKE_GH);
  const fakeAi = nodeProgram(bin, 'fake-ai', FAKE_AI);

  const baseEnv = Object.assign({}, process.env, {
    HOME: home, XDG_CONFIG_HOME: P.join(home, '.config'), GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: '1',
    PATH: `${bin}${P.delimiter}${process.env.PATH}`, LANG: 'C.UTF-8',
    // Tests must never reach a real model or GitHub.
    GHOSTDEV_AI_CMD: `${fakeAi} --flag`,
    FAKE_GH_LOG: P.join(tmp, 'gh.log'), FAKE_GH_STATE: P.join(tmp, 'gh.json'),
    FAKE_AI_LOG: P.join(tmp, 'ai.log'), FAKE_AI_STATE: P.join(tmp, 'ai.json')
  });
  for (const name of Object.keys(baseEnv)) {
    if (/^(GIT_(DIR|WORK_TREE|INDEX_FILE|SSH|SSH_COMMAND|ASKPASS|AUTHOR_|COMMITTER_)|SSH_AUTH_SOCK|GH_|GITHUB_|EMAIL$)/.test(name)) delete baseEnv[name];
  }

  const workspaces = new Map();
  const servers = [];
  let nextId = 0;

  const sandbox = {
    tmp, home, bin, env: baseEnv, workspaces,

    path: (...parts) => P.join(tmp, ...parts),
    git: (dir, ...args) => execFileSync('git', args, { cwd: dir, env: baseEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }),
    write(dir, path, content) {
      const file = P.join(dir, path);
      fs.mkdirSync(P.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    },
    read: (dir, path) => fs.readFileSync(P.join(dir, path), 'utf8'),
    // What the index holds for a path, byte for byte.
    staged: (dir, path) => execFileSync('git', ['cat-file', 'blob', `:0:${path}`], { cwd: dir, env: baseEnv }),
    porcelain: (dir) => sandbox.git(dir, 'status', '--porcelain', '--untracked-files=all'),
    commitAll(dir, message) {
      sandbox.git(dir, 'add', '-A');
      sandbox.git(dir, 'commit', '-q', '-m', message);
    },
    // Makes a tracked file executable and commits that. A work tree on Windows has no such bit
    // (git keeps core.fileMode false there), so there the index is told directly.
    commitExecutable(dir, path, message) {
      if (WIN) sandbox.git(dir, 'update-index', '--chmod=+x', path);
      else fs.chmodSync(P.join(dir, path), 0o755);
      sandbox.commitAll(dir, message);
    },
    // A stand-in program in the sandbox's bin folder (first on PATH), written in Node.
    program: (name, source) => nodeProgram(bin, name, source),
    // The stand-in AI command under another name, and taking it away again.
    aiProgram: (name) => nodeProgram(bin, name, FAKE_AI),
    removeProgram(name) {
      for (const ext of ['', '.exe', '.cmd', '.js', '.runtime']) fs.rmSync(P.join(bin, name + ext), { force: true });
    },
    // A PATH that has git and nothing else of this sandbox: "gh is not installed".
    gitOnlyPath() {
      const git = onPath('git');
      if (WIN) return P.dirname(git); // Git for Windows finds its own files from where git.exe is
      const tools = P.join(tmp, 'tools');
      if (!fs.existsSync(tools)) { fs.mkdirSync(tools); fs.symlinkSync(git, P.join(tools, 'git')); }
      return tools;
    },

    // A repository with one commit holding `files` (none: no commit at all).
    repo(name, files = { 'a.txt': 'one\ntwo\nthree\n' }) {
      const dir = P.join(tmp, name);
      fs.mkdirSync(dir, { recursive: true });
      sandbox.git(dir, 'init', '-q');
      if (files) {
        for (const [path, content] of Object.entries(files)) sandbox.write(dir, path, content);
        sandbox.commitAll(dir, 'initial');
      }
      return dir;
    },
    // A bare repository set up as `origin` of `dir`, with the current branch published.
    remote(dir, name = `${P.basename(dir)}.git`) {
      const bare = P.join(tmp, name);
      sandbox.git(tmp, 'init', '-q', '--bare', bare);
      sandbox.git(dir, 'remote', 'add', 'origin', bare);
      sandbox.git(dir, 'push', '-q', '-u', 'origin', 'HEAD');
      return bare;
    },
    clone(bare, name) {
      const dir = P.join(tmp, name);
      sandbox.git(tmp, 'clone', '-q', bare, dir);
      return dir;
    },
    hook(dir, name, body) {
      const path = P.join(P.resolve(dir, sandbox.git(dir, 'rev-parse', '--git-common-dir').trim()), 'hooks', name);
      fs.mkdirSync(P.dirname(path), { recursive: true });
      fs.writeFileSync(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    },

    workspace(dir, extra = {}) {
      const id = `ws${++nextId}`;
      workspaces.set(id, Object.assign({ id, projectId: null, name: id, kind: 'main', path: dir, branch: null, base: null, status: 'ready' }, extra));
      return id;
    },

    ghReplies(replies) { fs.writeFileSync(baseEnv.FAKE_GH_STATE, JSON.stringify(replies)); },
    aiReply(reply) { fs.writeFileSync(baseEnv.FAKE_AI_STATE, JSON.stringify(reply)); },
    calls(log) {
      try { return fs.readFileSync(baseEnv[log], 'utf8').trim().split('\n').map((l) => JSON.parse(l)); }
      catch (e) { return []; }
    },

    // Registers the module on a fresh app and listens on an ephemeral port. `extraApi` adds
    // optional members to the Module API.
    async boot(extraEnv = {}, extraApi = {}) {
      const env = Object.assign({}, baseEnv, extraEnv);
      for (const [key, value] of Object.entries(env)) if (value === undefined) delete env[key];
      const app = Object.assign(createApp(env, workspaces, lib), extraApi);
      require('../../modules/git.js').register(app);
      const server = http.createServer((req, res) => app.router.dispatch(req, res).catch((e) => lib.sendError(req, res, e)));
      servers.push(server);
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      return client(app, server.address().port);
    },

    cleanup() {
      for (const server of servers) { server.close(); server.closeAllConnections(); }
      return rmTree(tmp);
    }
  };
  return sandbox;
}

function client(app, port) {
  const request = (method, path, { body, headers = {}, raw } = {}) => new Promise((resolve, reject) => {
    const payload = raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : null;
    const h = Object.assign(method === 'GET' ? {} : { 'X-Ghostdev': '1' }, headers);
    if (payload !== null) h['Content-Length'] = Buffer.byteLength(payload);
    const req = http.request({ host: '127.0.0.1', port, method, path, headers: h, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buffer = Buffer.concat(chunks);
        const json = /json/.test(res.headers['content-type'] || '') ? JSON.parse(buffer) : undefined;
        resolve({ status: res.statusCode, headers: res.headers, buffer, body: json });
      });
    });
    req.on('error', reject);
    req.end(payload === null ? undefined : payload);
  });

  const get = (route, query = {}) => request('GET', `/git/${route}?${new URLSearchParams(query)}`);
  const post = (route, body) => request('POST', `/git/${route}`, { body });
  return {
    app, request, get, post,
    // The same calls, asserting success and returning just the body.
    async fetch(route, query) { return unwrap(await get(route, query), route); },
    async send(route, body) { return unwrap(await post(route, body), route); }
  };
}

function unwrap(response, route) {
  if (response.status !== 200) throw new Error(`/git/${route} answered ${response.status}: ${JSON.stringify(response.body)}`);
  return response.body === undefined ? response.buffer : response.body;
}

// What `content` should become after applying the chosen lines of one hunk to it. `kind` says
// which changes a chosen line stands for: staging applies them, unstaging (and discarding)
// reverts them.
function expected(content, hunk, chosen, kind) {
  const split = (text) => {
    const parts = text.split('\n');
    const complete = parts[parts.length - 1] === '';
    if (complete) parts.pop();
    return parts.map((t, i) => ({ text: t, eol: complete || i < parts.length - 1 }));
  };
  const source = split(content), out = [];
  const side = kind === 'stage' ? 'old' : 'new';
  const [from, count] = side === 'old' ? [hunk.oldStart, hunk.oldLines] : [hunk.newStart, hunk.newLines];
  let at = 0;
  while (at < (count === 0 ? from : from - 1)) out.push(source[at++]);
  hunk.lines.forEach((line, i) => {
    if (line.t === 'ctx') out.push(source[at++]);
    else if (line.t === (side === 'old' ? 'del' : 'add')) { const keep = source[at++]; if (!chosen.includes(i)) out.push(keep); }
    else if (chosen.includes(i)) out.push({ text: line.text, eol: !line.noEol });
  });
  out.push(...source.slice(at));
  return out.map((l, i) => l.text + (l.eol || i < out.length - 1 ? '\n' : '')).join('');
}

module.exports = { createSandbox, expected, HttpError };
