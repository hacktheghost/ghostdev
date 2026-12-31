'use strict';
/*
 * Databases of a workspace: SQLite files, PostgreSQL, MySQL and MariaDB. Guide: docs/database-panel.md;
 * what holds and what does not: docs/SECURITY.md, "Databases".
 *
 *   database/vault.js     the connections and their passwords    database/sqlite.js    files, in a process of their own
 *   database/schema.js    ghostdev's own statements, CSV         database/postgres.js  a client for its protocol
 *   database/common.js    what the drivers share                 database/mysql.js     through the mysql or mariadb client
 *
 * For the interface (agent tokens are refused):
 *   GET  /db?ws                                 -> { scope, engines, connections, limits }
 *   GET  /db/files?ws                           -> { files }        SQLite files found in the workspace
 *   POST /db/save   { ws, id?, name, engine, file | host, port, database, user, password?, tls, writes, agents } -> connection
 *   POST /db/test   the same                    -> { ok }           nothing is saved
 *   POST /db/remove { ws, id }
 *   POST /db/tables { ws, id }                  -> { tables: [{ schema, name, kind }] }
 *   POST /db/table  { ws, id, schema, name }    -> { columns, indexes }
 *   POST /db/rows   { ws, id, schema, name, order?, offset?, limit? } -> result
 *   POST /db/query  { ws, id, sql }             -> result
 *   POST /db/export { ws, id, sql | schema, name, order? } -> { csv, rows, truncated }   always read only
 *   result: { columns: [{ name, type, num }], rows, truncated, changes, ms }
 * For agents: GET /agent/db, POST /agent/db/schema, POST /agent/db/query.
 */
const fsp = require('fs').promises;
const P = require('path');
const crypto = require('crypto');
const { allows, expand } = require('../lib/roots');
const { isPrivate, relIn, resolveIn } = require('../lib/paths');
const { coded, oneLine, createValidators } = require('./orchestration/common');
const { createVault } = require('./database/vault');
const { createSqlite } = require('./database/sqlite');
const { createMysql } = require('./database/mysql');
const postgres = require('./database/postgres');
const { TABLES, readTables, describe, readTable, rowsOf, csvOf } = require('./database/schema');

const ENGINES = ['sqlite', 'postgres', 'mysql'];
const PORTS = { postgres: 5432, mysql: 3306 };
const TLS = ['prefer', 'require', 'verify', 'disable'];
const MAX_CONNECTIONS = 50;      // of one project
const BODY = 512 * 1024, SQL_MAX = 100000;
const PAGE = 100, PAGE_MAX = 500, CELL = 2000;
const TABLES_MAX = 5000;
const AGENT_ROWS = 100;
const RUNNING = 4;               // statements at once, for the whole server
const SQLITE_NAME = /\.(db|db3|sqlite|sqlite3|s3db)$/i;
const SKIP = new Set(['node_modules', '.git', 'vendor', 'target', '__pycache__', '.venv', 'venv']);

const STATUS = { auth: 409, connect: 409, tls: 409, engine: 501, timeout: 504, tooLarge: 409, readOnly: 409, cancelled: 409 };

function settingsOf(env) {
  const num = (key, fallback, min, max) => { const n = Number(env[key]); return env[key] !== undefined && env[key] !== '' && Number.isFinite(n) && n >= min ? Math.min(max, n) : fallback; };
  return {
    timeoutMs: num('GHOSTDEV_DB_TIMEOUT', 15, 0.1, 600) * 1000,
    rows: Math.floor(num('GHOSTDEV_DB_MAX_ROWS', 1000, 1, 10000)),
    bytes: num('GHOSTDEV_DB_MAX_MB', 4, 0.01, 64) * 1048576,
    exportRows: Math.floor(num('GHOSTDEV_DB_EXPORT_ROWS', 50000, 1, 1000000)),
    exportBytes: 32 * 1048576
  };
}

exports.register = (app) => {
  const { cfg, HttpError } = app;
  const env = cfg.env || {};
  const settings = settingsOf(env);
  const off = env.GHOSTDEV_DB === 'off';
  const dir = P.join(cfg.stateDir, 'database');
  const vault = createVault(dir);
  const check = createValidators(HttpError);
  const refuse = (status, code, message, params = {}) => new HttpError(status, message, { code: `db.${code}`, params });
  const common = { env, resolvePath: () => app.resolvePath() };
  const sqlite = createSqlite(Object.assign({ home: dir }, common));
  const mysql = createMysql(Object.assign({ dir: P.join(dir, 'tmp') }, common));
  mysql.clean().catch(() => {});
  let running = 0;

  // ---- which connections ----------------------------------------------------------------------

  // Those of a project are shared by its workspaces; a workspace without one has its own.
  function scopeOf(ws) {
    const found = typeof ws === 'string' ? app.workspaces.get(ws) : null;
    if (!found) throw refuse(404, 'noWorkspace', 'no such workspace');
    return { ws: found, key: found.projectId ? `p:${found.projectId}` : `w:${found.id}` };
  }
  const inScope = (key) => vault.list().filter((c) => c.scope === key);
  function connectionOf(key, id) {
    const found = inScope(key).find((c) => c.id === id);
    if (!found) throw refuse(404, 'noConnection', 'no such connection');
    return found;
  }
  // Never the password: whether there is one.
  const view = ({ scope, password, ...c }) => Object.assign(c, c.engine === 'sqlite' ? {} : { hasPassword: !!password });
  const changed = (key) => app.events.emit('database', { scope: key });

  // ---- SQLite files: in the workspace, or in another allowed folder ------------------------------

  async function fileOf(ws, typed, { write = false } = {}) {
    if (!cfg.filesEnabled) throw refuse(403, 'filesOff', 'files are disabled on this server');
    if (write && !cfg.filesRw) throw refuse(403, 'filesReadOnly', 'files are read-only on this server');
    const wanted = expand(typed, { home: env.HOME || require('os').homedir() });
    const root = await fsp.realpath(app.workspaces.path(ws.id));
    const missing = () => refuse(404, 'noFile', `there is no file ${typed}`, { path: typed });
    let real;
    try {
      // Links are followed, and where they lead is what has to be allowed.
      real = P.isAbsolute(wanted) ? await fsp.realpath(wanted)
        : await resolveIn(root, process.platform === 'win32' ? wanted.replace(/\\/g, '/') : wanted, { allowed: (path) => allows(cfg, path) || path === root || path.startsWith(root + P.sep) });
      if (!(await fsp.stat(real)).isFile()) throw refuse(400, 'notFile', `${typed} is not a file`, { path: typed });
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') throw missing();
      throw e;
    }
    if (isPrivate(real) || !(allows(cfg, real) || real.startsWith(root + P.sep))) throw refuse(403, 'outside', `${typed} is outside the folders ghostdev may use`, { path: typed });
    return real;
  }

  async function isSqlite(path) {
    const handle = await fsp.open(path, 'r');
    try {
      const { bytesRead, buffer } = await handle.read(Buffer.alloc(16), 0, 16, 0);
      return bytesRead === 16 && buffer.toString('latin1') === 'SQLite format 3\0';
    } finally { await handle.close(); }
  }
  async function findFiles(ws) {
    const root = await fsp.realpath(app.workspaces.path(ws.id));
    const files = [], queue = [[root, 0]];
    for (let seen = 0; queue.length && seen < 5000 && files.length < 30;) {
      const [folder, depth] = queue.shift();
      for (const e of await fsp.readdir(folder, { withFileTypes: true }).catch(() => [])) {
        seen++;
        const path = P.join(folder, e.name);
        if (e.isDirectory()) { if (depth < 5 && !SKIP.has(e.name) && !isPrivate(path)) queue.push([path, depth + 1]); }
        else if (e.isFile() && SQLITE_NAME.test(e.name) && files.length < 30 && await isSqlite(path).catch(() => false)) files.push(relIn(root, path));
      }
    }
    return files.sort();
  }

  // ---- running ---------------------------------------------------------------------------------------

  async function run(ws, conn, statements, options = {}) {
    if (off) throw refuse(403, 'off', 'databases are turned off on this server');
    if (running >= RUNNING) throw refuse(429, 'busy', 'too many statements are running: try again in a moment');
    running++;
    const o = Object.assign({ write: false, rows: TABLES_MAX, bytes: settings.bytes, cell: CELL, timeoutMs: settings.timeoutMs }, options);
    try {
      if (conn.engine === 'sqlite') return await sqlite.run(await fileOf(ws, conn.file, { write: o.write }), statements, o);
      return await (conn.engine === 'postgres' ? postgres : mysql).run(conn, statements, o);
    } catch (e) {
      if (e.kind) throw refuse(STATUS[e.kind] || 400, e.kind, e.message, { message: e.message, seconds: Math.round(o.timeoutMs / 1000) });
      throw e;
    } finally { running--; }
  }

  // A page that is closed, or its "Cancel", ends the statement.
  function gone(res) {
    const control = new AbortController();
    res.on('close', () => { if (!res.writableFinished) control.abort(); });
    return control.signal;
  }

  function sqlOf(value) {
    if (typeof value !== 'string' || !value.trim()) throw refuse(400, 'empty', 'there is no statement');
    if (value.length > SQL_MAX || value.includes('\0')) throw refuse(400, 'sqlTooLong', `at most ${SQL_MAX} characters`, { max: SQL_MAX });
    return value;
  }
  function tableOf({ schema, name }) {
    const ok = (s) => typeof s === 'string' && s.length <= 512 && !s.includes('\0');
    if (!ok(name) || !name || !(schema === undefined || ok(schema))) throw refuse(400, 'noTable', 'which table?');
    return { schema: schema || '', name };
  }
  function orderOf(value) {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > 16 || !value.every((o) => o && typeof o.column === 'string' && o.column && o.column.length <= 512 && !o.column.includes('\0'))) throw refuse(400, 'badOrder', 'order is a list of columns');
    return value.map((o) => ({ column: o.column, desc: o.desc === true }));
  }
  const whole = (value, fallback, min, max) => (Number.isInteger(value) ? Math.min(max, Math.max(min, value)) : fallback);

  async function tables(ws, conn, signal) {
    const [found] = await run(ws, conn, [{ sql: TABLES[conn.engine] }], { signal });
    return { tables: readTables(conn.engine, found), truncated: found.truncated };
  }
  async function table(ws, conn, which, signal) {
    const read = readTable(conn.engine, await run(ws, conn, describe(conn.engine, which), { signal }));
    if (!read.columns.length) throw refuse(404, 'noTable', `there is no table ${which.name}`, { name: which.name });
    return read;
  }
  async function timed(work) {
    const at = Date.now();
    const [result] = await work;
    return Object.assign(result, { ms: Date.now() - at });
  }

  // ---- a connection as it is given ---------------------------------------------------------------------

  async function read(body, ws, before) {
    const { engine } = body;
    if (!ENGINES.includes(engine) || (before && before.engine !== engine)) throw refuse(400, 'badEngine', `engine is one of ${ENGINES.join(', ')}`);
    const conn = { engine, name: check.title(body.name, 'name', 60), writes: body.writes === true, agents: body.agents !== false };
    if (engine === 'sqlite') {
      conn.file = check.title(body.file, 'file', 1000);
      await fileOf(ws, conn.file, { write: conn.writes });
      return conn;
    }
    conn.host = check.title(body.host, 'host', 255);
    if (!(conn.host.startsWith('/') ? process.platform !== 'win32' : /^[A-Za-z0-9._:%-]+$/.test(conn.host) && !conn.host.startsWith('-'))) throw refuse(400, 'badHost', 'that is not a host name or address');
    conn.port = body.port === undefined || body.port === '' ? PORTS[engine] : Number(body.port);
    if (!Number.isInteger(conn.port) || conn.port < 1 || conn.port > 65535) throw refuse(400, 'badPort', 'the port is a number from 1 to 65535');
    conn.database = check.title(body.database, 'database', 255);
    conn.user = check.title(body.user, 'user', 255);
    conn.tls = body.tls === undefined ? 'prefer' : body.tls;
    if (!TLS.includes(conn.tls)) throw refuse(400, 'badTls', `tls is one of ${TLS.join(', ')}`);
    if (typeof body.password === 'string') {
      if (body.password.length > 1000 || body.password.includes('\0')) throw refuse(400, 'badPassword', 'that password is too long');
      conn.password = body.password;
    } else if (before && before.password) {
      // A stored password goes only where the user sent it: another address asks for it again.
      if (['host', 'port', 'user', 'tls'].some((k) => before[k] !== conn[k])) throw refuse(409, 'passwordAgain', 'the address, the user or the encryption changed: type the password again');
      conn.password = before.password;
    }
    return conn;
  }

  // ---- the interface --------------------------------------------------------------------------------------

  const guard = (handler) => coded(HttpError, async (req, res, query) => {
    if (req.headers['x-ghostdev-agent'] !== undefined) throw refuse(403, 'agent', 'agents use "ghostdev db"');
    return handler(req, res, query);
  });
  // A route about one connection: handler(body, ws, conn, signal)
  const about = (path, handler) => app.route('POST', path, guard(async (req, res) => {
    const signal = gone(res);
    const body = await app.readJson(req, BODY);
    const { ws, key } = scopeOf(body.ws);
    const conn = connectionOf(key, body.id);
    // Somebody who only looks sees the connections that can only be read (lib/access.js cuts the list too).
    const looks = !!req.person && req.person.role === 'viewer';
    if (conn.writes && looks) throw refuse(404, 'noConnection', 'no such connection');
    if (!looks) return handler(body, ws, conn, signal);
    try { return await handler(body, ws, conn, signal); } catch (e) {
      // What the others say names the server, the user or the file, which a Viewer is not told.
      if (['db.noTable', 'db.badOrder', 'db.busy', 'db.off', 'db.timeout', 'db.tooLarge', 'db.cancelled'].includes(e.extra && e.extra.code)) throw e;
      throw refuse(409, 'unreachable', 'the database does not answer: its owner can see why');
    }
  }));

  async function engines() {
    const [file, client] = await Promise.all([sqlite.find(), mysql.find()]);
    return {
      sqlite: { available: !off && !!file.via && cfg.filesEnabled, via: file.via, version: file.version || null, reason: !cfg.filesEnabled ? 'files' : file.reason || null },
      postgres: { available: !off, via: 'ghostdev' },
      mysql: { available: !off && !!client.file, via: client.flavour || null, version: client.version || null, reason: client.file ? null : 'missing' }
    };
  }

  app.route('GET', '/db', guard(async (req, res, query) => {
    const { ws, key } = scopeOf(query.get('ws'));
    return {
      off, scope: ws.projectId ? 'project' : 'workspace', engines: await engines(), connections: inScope(key).map(view),
      limits: { rows: settings.rows, page: PAGE, seconds: settings.timeoutMs / 1000, exportRows: settings.exportRows }
    };
  }));
  app.route('GET', '/db/files', guard(async (req, res, query) => {
    const { ws } = scopeOf(query.get('ws'));
    return { files: cfg.filesEnabled ? await findFiles(ws) : [] };
  }));

  app.route('POST', '/db/save', guard(async (req) => {
    const body = await app.readJson(req);
    const { ws, key } = scopeOf(body.ws);
    const before = body.id === undefined ? null : connectionOf(key, body.id);
    const conn = await read(body, ws, before);
    const others = inScope(key).filter((c) => c !== before);
    if (others.some((c) => c.name.toLowerCase() === conn.name.toLowerCase())) throw refuse(409, 'nameTaken', `there is a connection named ${conn.name} already`, { name: conn.name });
    if (!before && others.length >= MAX_CONNECTIONS) throw refuse(409, 'tooMany', `at most ${MAX_CONNECTIONS} connections`, { max: MAX_CONNECTIONS });
    const saved = Object.assign({ id: before ? before.id : crypto.randomBytes(5).toString('hex'), scope: key }, conn);
    vault.set(before ? vault.list().map((c) => (c.id === before.id ? saved : c)) : [...vault.list(), saved]);
    changed(key);
    return view(saved);
  }));
  app.route('POST', '/db/test', guard(async (req, res) => {
    const signal = gone(res);
    const body = await app.readJson(req);
    const { ws, key } = scopeOf(body.ws);
    const conn = await read(Object.assign({ name: 'test' }, body), ws, body.id === undefined ? null : connectionOf(key, body.id));
    // Something that reads the file: SQLite opens anything.
    await run(ws, conn, [{ sql: TABLES[conn.engine] }], { signal });
    return { ok: true };
  }));
  app.route('POST', '/db/remove', guard(async (req) => {
    const body = await app.readJson(req);
    const { key } = scopeOf(body.ws);
    const { id } = connectionOf(key, body.id);
    vault.set(vault.list().filter((c) => c.id !== id));
    changed(key);
    return { ok: true };
  }));

  about('/db/tables', (body, ws, conn, signal) => tables(ws, conn, signal));
  about('/db/table', (body, ws, conn, signal) => table(ws, conn, tableOf(body), signal));
  about('/db/rows', (body, ws, conn, signal) => {
    const limit = whole(body.limit, PAGE, 1, PAGE_MAX), offset = whole(body.offset, 0, 0, Number.MAX_SAFE_INTEGER);
    // One more than is shown: whether there is a next page.
    const sql = rowsOf(conn.engine, Object.assign(tableOf(body), { order: orderOf(body.order), limit: limit + 1, offset }));
    return timed(run(ws, conn, [{ sql }], { rows: limit, signal }));
  });
  about('/db/query', (body, ws, conn, signal) => timed(run(ws, conn, [{ sql: sqlOf(body.sql) }], { rows: settings.rows, write: conn.writes, signal })));
  about('/db/export', async (body, ws, conn, signal) => {
    const sql = body.sql !== undefined ? sqlOf(body.sql) : rowsOf(conn.engine, Object.assign(tableOf(body), { order: orderOf(body.order) }));
    const [result] = await run(ws, conn, [{ sql }], { rows: settings.exportRows, bytes: settings.exportBytes, cell: 0, signal });
    return { csv: csvOf(result), rows: result.rows.length, truncated: result.truncated };
  });

  // ---- agents --------------------------------------------------------------------------------------------------

  const agentRoute = (method, path, handler) => app.agentRoute(method, path, coded(HttpError, handler));
  const forAgents = (key) => inScope(key).filter((c) => c.agents);
  function named(key, name) {
    const wanted = oneLine(name === undefined ? '' : name).toLowerCase();
    const found = forAgents(key).find((c) => c.id === wanted || c.name.toLowerCase() === wanted);
    if (!found) throw refuse(404, 'noConnection', wanted ? `no connection "${wanted}" for agents here: see "ghostdev db list"` : 'which connection? See "ghostdev db list"');
    return found;
  }
  const brief = ({ id, name, engine, file, host, port, database, writes }) => ({ id, name, engine, where: engine === 'sqlite' ? file : `${host}:${port}/${database}`, writes });

  agentRoute('GET', '/agent/db', (req, res, query, agent) => ({ connections: off ? [] : forAgents(scopeOf(agent.workspaceId).key).map(brief) }));
  agentRoute('POST', '/agent/db/schema', async (req, res, query, agent) => {
    const signal = gone(res);
    const body = await app.readJson(req);
    const { ws, key } = scopeOf(agent.workspaceId);
    const conn = named(key, body.name);
    const found = await tables(ws, conn, signal);
    if (body.table === undefined) return Object.assign({ connection: brief(conn) }, found);
    const wanted = String(body.table).toLowerCase();
    const which = found.tables.find((t) => (t.schema ? `${t.schema}.${t.name}` : t.name).toLowerCase() === wanted) || found.tables.find((t) => t.name.toLowerCase() === wanted);
    if (!which) throw refuse(404, 'noTable', `there is no table ${oneLine(body.table)}`, { name: oneLine(body.table) });
    return Object.assign({ connection: brief(conn), table: which }, await table(ws, conn, which, signal));
  });
  agentRoute('POST', '/agent/db/query', async (req, res, query, agent) => {
    const signal = gone(res);
    const body = await app.readJson(req, BODY);
    const { ws, key } = scopeOf(agent.workspaceId);
    const conn = named(key, body.name);
    const write = body.write === true;
    if (write && !conn.writes) throw refuse(409, 'readOnly', `the user has not allowed writes on "${conn.name}"`);
    return timed(run(ws, conn, [{ sql: sqlOf(body.sql) }], { rows: whole(body.max, Math.min(AGENT_ROWS, settings.rows), 1, settings.rows), write, signal }));
  });

  // Names of tables and columns, never rows: a query follows the session's permission mode.
  app.agents.allowCommands(() => ['db list', 'db schema']);

  // ---- what goes away ------------------------------------------------------------------------------------------

  const forget = (key) => {
    if (!inScope(key).length) return;
    try { vault.set(vault.list().filter((c) => c.scope !== key)); } catch (e) { console.error(`[database] ${e.message}`); }
  };
  app.events.on('workspace-removed', ({ id }) => forget(`w:${id}`));
  app.events.on('project-removed', ({ id }) => forget(`p:${id}`));
};

exports.settingsOf = settingsOf;
