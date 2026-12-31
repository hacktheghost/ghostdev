'use strict';
// The database drivers by themselves: SQLite on real files, PostgreSQL on a real cluster made for
// the test, MySQL and the sqlite3 program with what they print written down here.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const net = require('net');
const P = require('path');
const { createSqlite, readQuoted, severalStatements } = require('../modules/database/sqlite');
const { createMysql, scriptOf, readXml, errorOf, quoteOption } = require('../modules/database/mysql');
const postgres = require('../modules/database/postgres');
const { TABLES, readTables, describe, readTable, rowsOf, csvOf } = require('../modules/database/schema');
const { rmTree, posixOnly } = require('./helpers/platform');
const { nodeProgram } = require('./helpers/programs');
const { hasLimits, needsSqlite, sqlitePath, sqliteExec, sqliteAll, needsPostgres, startPostgres, fakeMysql } = require('./helpers/databases');

const O = { rows: 1000, bytes: 4 << 20, cell: 2000, timeoutMs: 15000 };
const kind = (k) => (e) => { assert.strictEqual(e.kind, k, `${e.kind}: ${e.message}`); return true; };
let tmp;
test.before(() => { tmp = fs.realpathSync(fs.mkdtempSync(P.join(os.tmpdir(), 'gddb-'))); });
test.after(() => rmTree(tmp));

// ---- SQLite ------------------------------------------------------------------------------------------

test('SQLite, read only and with writes', { skip: needsSqlite }, async (t) => {
  const file = P.join(tmp, 'app.db');
  sqliteExec(file, `CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL DEFAULT 'x', "od""d" REAL, pic BLOB);
    CREATE UNIQUE INDEX by_name ON users (name, "od""d"); CREATE VIEW names AS SELECT name FROM users; CREATE TABLE "it's; odd" (a);
    INSERT INTO users VALUES (1, 'Ana', 1.5, x'00ff'), (2, 'NULL', NULL, NULL), (9007199254740993, '', 2, NULL)`);
  const sqlite = createSqlite({ env: Object.assign({}, process.env, { PATH: sqlitePath() }), resolvePath: async () => sqlitePath(), home: tmp });
  const run = async (sql, options) => (await sqlite.run(file, [{ sql }], Object.assign({}, O, options)))[0];
  const count = () => sqliteAll(file, 'SELECT count(*) AS n FROM users')[0].n;

  await t.test('values keep what they are', async () => {
    const r = await run('SELECT *, id AS id FROM users');
    assert.deepStrictEqual(r.columns.map((c) => [c.name, c.num]), [['id', true], ['name', false], ['od"d', true], ['pic', false], ['id', true]]);
    assert.deepStrictEqual(r.rows, [[1, 'Ana', 1.5, { blob: '00ff', size: 2 }, 1], [2, 'NULL', null, null, 2], ['9007199254740993', '', 2, null, '9007199254740993']]);
    assert.strictEqual(r.truncated, false);
  });

  await t.test('a read-only connection cannot write, whatever is asked', async () => {
    const other = P.join(tmp, 'other.db');
    for (const sql of ['DELETE FROM users', 'DROP TABLE users', 'CREATE TABLE z (a)', 'PRAGMA user_version = 7', 'WITH x AS (SELECT 1) UPDATE users SET name = 1', 'INSERT INTO users (name) VALUES (1) RETURNING id', 'REINDEX', 'VACUUM']) {
      await assert.rejects(run(sql), kind('readOnly'), sql);
    }
    for (const sql of ['PRAGMA query_only = OFF; DELETE FROM users', 'SELECT 1; DELETE FROM users', 'COMMIT; DELETE FROM users']) await assert.rejects(run(sql), kind('oneStatement'), sql);
    for (const sql of [`ATTACH '${other}' AS o`, `; ATTACH '${other}' AS o`, `/* a */ ; ATTACH '${other}' AS o`, `VACUUM INTO '${other}'`, `-- x\nVACUUM main INTO '${other}'`]) {
      await assert.rejects(run(sql), kind('attach'), sql);
      await assert.rejects(run(sql, { write: true }), kind('attach'), sql);
    }
    assert.ok(!fs.existsSync(other));
    assert.strictEqual(count(), 3);
    assert.strictEqual(sqliteAll(file, 'PRAGMA user_version')[0].user_version, 0);
  });

  await t.test('one statement; comments and a last ";" do not count', async () => {
    assert.deepStrictEqual((await run('SELECT 1 AS a; -- done\n')).rows, [[1]]);
    assert.deepStrictEqual((await run("SELECT ';' AS a;;")).rows, [[';']]);
    assert.ok((await run('EXPLAIN QUERY PLAN SELECT * FROM users')).rows.length);
    assert.ok((await run('EXPLAIN SELECT 1')).rows.length);
    await assert.rejects(run('-- nothing'), kind('empty'));
    await assert.rejects(run('SELEC 1'), (e) => kind('sql')(e) && /syntax error/.test(e.message));
  });

  await t.test('limits: rows, bytes, one long cell, time, giving up', async () => {
    const many = 'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT i FROM n';
    const r = await run(many, { rows: 10 });
    assert.deepStrictEqual([r.rows.length, r.truncated], [10, true]);
    const wide = await run('WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT hex(zeroblob(500)) FROM n', { bytes: 20000 });
    assert.ok(wide.truncated && wide.rows.length < 30);
    assert.deepStrictEqual((await run("SELECT printf('%.5000c', 'x') AS a", { cell: 10 })).rows, [[{ text: 'xxxxxxxxxx', size: 5000 }]]);
    const slow = 'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT count(*) FROM n';
    const at = Date.now();
    await assert.rejects(run(slow, { timeoutMs: 700 }), kind('timeout'));
    const control = new AbortController();
    setTimeout(() => control.abort(), 300);
    await assert.rejects(run(slow, { signal: control.signal }), kind('cancelled'));
    assert.ok(Date.now() - at < 10000);
    if (hasLimits) await assert.rejects(run('SELECT length(zeroblob(90000000))'), kind('tooLarge'));
  });

  await t.test('what is in it', async () => {
    const [tables] = await sqlite.run(file, [{ sql: TABLES.sqlite }], O);
    assert.deepStrictEqual(readTables('sqlite', tables).map((x) => [x.name, x.kind]), [["it's; odd", 'table'], ['names', 'view'], ['users', 'table']]);
    const table = readTable('sqlite', await sqlite.run(file, describe('sqlite', { name: 'users' }), O));
    assert.deepStrictEqual(table.columns[1], { name: 'name', type: 'TEXT', notNull: true, default: "'x'", pk: 0 });
    assert.strictEqual(table.columns[0].pk, 1);
    assert.deepStrictEqual(table.indexes, [{ name: 'by_name', unique: true, primary: false, columns: ['name', 'od"d'] }]);
    assert.strictEqual(readTable('sqlite', await sqlite.run(file, describe('sqlite', { name: "it's; odd" }), O)).columns[0].name, 'a');
    const page = await run(rowsOf('sqlite', { name: 'users', order: [{ column: 'od"d', desc: true }], limit: 1, offset: 1 }));
    assert.strictEqual(page.rows[0][1], 'Ana');
  });

  await t.test('with writes it writes, and says how much', async () => {
    assert.strictEqual((await run("UPDATE users SET name = name || '!'", { write: true })).changes, 3);
    const r = await run("INSERT INTO users (name) VALUES ('a'), ('b'), ('c') RETURNING name", { write: true, rows: 1 });
    assert.deepStrictEqual([r.rows.length, r.truncated, count()], [1, true, 6]);
    await run('CREATE TRIGGER tr AFTER DELETE ON users BEGIN SELECT 1; SELECT 2; END', { write: true });
  });

  await t.test('a file that is no database', async () => {
    fs.writeFileSync(P.join(tmp, 'text.db'), 'hello, this is only text and long enough to have a header'.repeat(20));
    await assert.rejects(sqlite.run(P.join(tmp, 'text.db'), [{ sql: TABLES.sqlite }], O), (e) => kind('sql')(e) && /not a database/.test(e.message));
  });
});

test('what the sqlite3 program prints in quote mode', () => {
  const read = (text, max = 0) => readQuoted(text, max);
  assert.deepStrictEqual(read("'id','a,b'\n1,'it''s\nfine'\n-1.5e3,NULL\n9007199254740993,X'00ff'\n1,''\r\n"), { whole: true, rows: [
    ['id', 'a,b'], [1, "it's\nfine"], [-1500, null], ['9007199254740993', { blob: '00ff', size: 2 }], [1, '']] });
  assert.deepStrictEqual(read("unistr('a\\u001bb\\\\n')\n").rows, [['a\u001bb\\n']]);
  assert.deepStrictEqual(read("'a'\n'cut of"), { rows: [['a']], whole: false });
  assert.deepStrictEqual(read("'abcdef'\n", 3).rows, [[{ text: 'abc', size: 6 }]]);
  assert.ok(severalStatements('SELECT 1; SELECT 2') && severalStatements("SELECT ';' ;\n DROP TABLE a"));
  for (const one of ['SELECT 1;', "SELECT ';a' ; -- b; c", 'SELECT "a;b" /* ; x */ ;;', 'CREATE TEMP TRIGGER t AFTER DELETE ON a BEGIN SELECT 1; END']) assert.ok(!severalStatements(one), one);
});

test('the sqlite3 program is called in its safe, read-only mode (a stand-in: no real one was run)', { skip: posixOnly('the stand-in hides every Node of the PATH') }, async () => {
  const bin = P.join(tmp, 'cli');
  nodeProgram(bin, 'sqlite3', `
if (process.argv[2] === '-version') { console.log(require('fs').readFileSync(${JSON.stringify(P.join(bin, 'version'))}, 'utf8')); process.exit(0); }
require('fs').writeFileSync(${JSON.stringify(P.join(bin, 'args'))}, JSON.stringify(process.argv.slice(2)));
if (process.argv.at(-1).includes('DELETE')) { console.error('Runtime error near line 2: attempt to write a readonly database (8)'); process.exit(1); }
process.stdout.write("'a','b'\\n1,NULL\\n2,'x'\\n");`);
  const make = (version) => {
    fs.writeFileSync(P.join(bin, 'version'), version);
    const old = P.join(tmp, 'no-sqlite-node'); // the Node of the tests, without node:sqlite
    nodeProgram(old, 'node', 'process.exit(1);');
    const exec = process.execPath;
    const sqlite = createSqlite({ env: { PATH: '' }, resolvePath: async () => bin, home: tmp });
    process.execPath = P.join(old, 'node');
    return sqlite.find().finally(() => { process.execPath = exec; }).then((found) => ({ sqlite, found }));
  };
  assert.deepStrictEqual((await make('3.34.1 2021-01-20')).found, { via: null, reason: 'old' });
  const { sqlite, found } = await make('3.46.1 2024-08-13');
  assert.strictEqual(found.via, 'sqlite3');
  const [r] = await sqlite.run('/x/app.db', [{ sql: '.shell id' }], Object.assign({}, O, { rows: 1 }));
  assert.deepStrictEqual([r.columns, r.rows, r.truncated], [[{ name: 'a', type: '', num: true }, { name: 'b', type: '', num: false }], [[1, null]], true]);
  const args = JSON.parse(fs.readFileSync(P.join(bin, 'args'), 'utf8'));
  assert.ok(args.includes('-safe') && args.includes('-readonly'));
  assert.deepStrictEqual(args.slice(-2), ['/x/app.db', '\n.shell id'], 'text that starts with "." is not a command of the program');
  await assert.rejects(sqlite.run('/x/app.db', [{ sql: 'DELETE FROM a' }], O), kind('readOnly'));
  await sqlite.run('/x/app.db', [{ sql: 'SELECT 1' }], Object.assign({}, O, { write: true }));
  assert.ok(!JSON.parse(fs.readFileSync(P.join(bin, 'args'), 'utf8')).includes('-readonly'));
});

// ---- PostgreSQL -----------------------------------------------------------------------------------------

test('PostgreSQL, against a real server', { skip: needsPostgres }, async (t) => {
  const pg = await startPostgres();
  t.after(() => pg.stop());
  const owner = { host: '127.0.0.1', port: pg.port, user: 'owner', password: pg.password, database: 'postgres', tls: 'disable' };
  const run = async (sql, options, target = owner) => (await postgres.run(target, [{ sql }], Object.assign({}, O, options)))[0];
  const w = (sql) => run(sql, { write: true });
  for (const sql of ["CREATE TABLE users (id serial PRIMARY KEY, name text NOT NULL DEFAULT 'x', ok boolean, big bigint, pic bytea, amount numeric(8,2))", 'CREATE UNIQUE INDEX by_name ON users (name, lower(name))',
    'CREATE VIEW names AS SELECT name FROM users', 'CREATE SCHEMA "we""ird"', 'CREATE TABLE "we""ird"."Ta ble" (a int, b int, PRIMARY KEY (b, a))',
    "INSERT INTO users (name, ok, big, pic, amount) VALUES ('Ana', true, 9007199254740993, '\\x00ff', 1.50), ('', NULL, NULL, NULL, NULL)"]) await w(sql);
  const count = async () => (await run('SELECT count(*) FROM users')).rows[0][0];

  await t.test('values', async () => {
    const r = await run('SELECT * FROM users ORDER BY id');
    assert.deepStrictEqual(r.columns.map((c) => [c.name, c.type, c.num]), [['id', 'integer', true], ['name', 'text', false], ['ok', 'boolean', false], ['big', 'bigint', true], ['pic', 'bytea', false], ['amount', 'numeric', true]]);
    assert.deepStrictEqual(r.rows, [['1', 'Ana', 'true', '9007199254740993', '\\x00ff', '1.50'], ['2', '', null, null, null, null]]);
  });

  await t.test('a read-only connection cannot write, whatever is asked, as a superuser', async () => {
    for (const sql of ['INSERT INTO users (name) VALUES (1) RETURNING id', "WITH x AS (DELETE FROM users RETURNING 1) SELECT * FROM x", "SELECT nextval('users_id_seq')", "SELECT setval('users_id_seq', 50)", 'EXPLAIN ANALYZE DELETE FROM users']) await assert.rejects(run(sql), kind('readOnly'), sql);
    for (const sql of ['COMMIT; DELETE FROM users', 'SELECT 1; DELETE FROM users', 'ROLLBACK; BEGIN; DELETE FROM users; COMMIT']) await assert.rejects(run(sql), kind('oneStatement'), sql);
    const out = P.join(pg.socketDir, 'copied');
    for (const sql of ['DELETE FROM users', 'COMMIT', 'SET TRANSACTION READ WRITE', 'DO $$ BEGIN COMMIT; DELETE FROM users; COMMIT; END $$', `COPY users TO '${out}'`, `COPY users TO PROGRAM 'touch ${out}'`]) await assert.rejects(run(sql), kind('noRows'), sql);
    await assert.rejects(run("SELECT set_config('transaction_read_only', 'off', false)"), /before any query|read-write/);
    // A procedure with a result is let through; ending the transaction inside it is not.
    await w('CREATE PROCEDURE sneaky(INOUT n int) LANGUAGE plpgsql AS $$ BEGIN COMMIT; DELETE FROM users; COMMIT; END $$');
    await assert.rejects(run('CALL sneaky(1)'), /invalid transaction termination/);
    assert.ok(!fs.existsSync(out));
    assert.strictEqual(await count(), '2');
  });

  await t.test('limits: rows, bytes, one long cell, time, giving up', async () => {
    const r = await run('SELECT generate_series(1, 100000000)', { rows: 10 });
    assert.deepStrictEqual([r.rows.length, r.rows[9][0], r.truncated], [10, '10', true]);
    assert.strictEqual((await run('SELECT generate_series(1, 10)', { rows: 10 })).truncated, false);
    const wide = await run("SELECT repeat('x', 1000) FROM generate_series(1, 100000)", { rows: 100000, bytes: 50000 });
    assert.ok(wide.truncated && wide.rows.length <= 50);
    assert.deepStrictEqual((await run("SELECT repeat('é', 5000)", { cell: 10 })).rows, [[{ text: 'éééééééééé', size: 10000 }]]);
    await assert.rejects(run("SELECT repeat('x', 5000000)", { bytes: 1000 }), kind('tooLarge'));
    const at = Date.now();
    await assert.rejects(run('SELECT pg_sleep(60)', { timeoutMs: 500 }), kind('timeout'));
    // The server is told to stop also when the statement turned its own limit off.
    const control = new AbortController();
    setTimeout(() => control.abort(), 400);
    await assert.rejects(run('SELECT pg_sleep(61)', { signal: control.signal }), kind('cancelled'));
    assert.ok(Date.now() - at < 8000);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.strictEqual((await run("SELECT count(*) FROM pg_stat_activity WHERE query LIKE 'SELECT pg_sleep%' AND state = 'active'")).rows[0][0], '0');
  });

  await t.test('with writes: committed, counted, also when the result is cut', async () => {
    assert.strictEqual((await w("UPDATE users SET name = name || 'z'")).changes, 2);
    const r = await run("INSERT INTO users (name) SELECT 'n' || i || repeat('y', 500) FROM generate_series(1, 500) i RETURNING name", { write: true, rows: 3, bytes: 5000 });
    assert.deepStrictEqual([r.rows.length, r.truncated], [3, true]);
    assert.strictEqual(await count(), '502');
    await assert.rejects(w('COPY users FROM STDIN'), /COPY/);
    await assert.rejects(w('  '), kind('empty'));
    await assert.rejects(w('SELEC 1'), (e) => kind('sql')(e) && /syntax error[\s\S]*at character 1/.test(e.message));
  });

  await t.test('what is in it', async () => {
    const [tables] = await postgres.run(owner, [{ sql: TABLES.postgres }], O);
    assert.deepStrictEqual(readTables('postgres', tables), [{ schema: 'public', name: 'names', kind: 'view' }, { schema: 'public', name: 'users', kind: 'table' }, { schema: 'we"ird', name: 'Ta ble', kind: 'table' }]);
    const users = readTable('postgres', await postgres.run(owner, describe('postgres', { schema: 'public', name: 'users' }), O));
    assert.deepStrictEqual(users.columns[1], { name: 'name', type: 'text', notNull: true, default: "'x'::text", pk: 0 });
    assert.deepStrictEqual([users.columns[0].pk, users.columns[5].type], [1, 'numeric(8,2)']);
    assert.deepStrictEqual(users.indexes, [{ name: 'by_name', unique: true, primary: false, columns: ['name', 'lower(name)'] }, { name: 'users_pkey', unique: true, primary: true, columns: ['id'] }]);
    const odd = { schema: 'we"ird', name: 'Ta ble' };
    assert.deepStrictEqual(readTable('postgres', await postgres.run(owner, describe('postgres', odd), O)).columns.map((c) => [c.name, c.pk]), [['a', 2], ['b', 1]]);
    assert.deepStrictEqual((await run(rowsOf('postgres', Object.assign({ order: [{ column: 'a' }], limit: 5 }, odd)))).rows, []);
  });

  await t.test('signing in: SCRAM, md5, the password as it is, a socket, and refusals', async () => {
    const literal = pg.password.replace(/'/g, "''");
    await w("SET password_encryption = 'md5'"); // of that connection only: said again below in one statement
    await w(`DO $x$ BEGIN PERFORM set_config('password_encryption', 'md5', true); EXECUTE $q$CREATE ROLE old LOGIN PASSWORD '${literal}'$q$; END $x$`);
    await w(`CREATE ROLE plain LOGIN PASSWORD '${literal}'`);
    await w('CREATE ROLE free LOGIN');
    const who = async (target) => (await run('SELECT current_user', {}, Object.assign({}, owner, target))).rows[0][0];
    for (const user of ['owner', 'old', 'plain']) assert.strictEqual(await who({ user }), user);
    assert.strictEqual(await who({ host: pg.socketDir, user: 'free', password: '' }), 'free');
    for (const user of ['owner', 'old', 'plain']) await assert.rejects(who({ user, password: 'wrong' }), kind('auth'));
    await assert.rejects(who({ password: '' }), kind('auth'));
    await assert.rejects(who({ database: 'nope' }), kind('connect'));
    await assert.rejects(who({ port: 1 }), kind('connect'));
  });

  await t.test('encryption', { skip: !pg.tls && 'needs openssl for a certificate' }, async () => {
    const encrypted = async (tls) => (await run('SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()', {}, Object.assign({}, owner, { tls }))).rows[0][0];
    assert.deepStrictEqual([await encrypted('disable'), await encrypted('prefer'), await encrypted('require')], ['false', 'true', 'true']);
    await assert.rejects(encrypted('verify'), kind('tls')); // nobody vouches for this certificate
  });
});

// A server that says what a test tells it to.
async function impostor(t, onConnection) {
  const sockets = new Set();
  const server = net.createServer((s) => { sockets.add(s); s.on('error', () => {}); onConnection(s); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { for (const s of sockets) s.destroy(); server.close(); });
  return { host: '127.0.0.1', port: server.address().port, user: 'u', password: 'hunter2', database: 'd', tls: 'disable' };
}
const authMessage = (kindOf, rest = '') => { const body = Buffer.from(rest, 'latin1'); const b = Buffer.alloc(9); b.write('R'); b.writeInt32BE(8 + body.length, 1); b.writeInt32BE(kindOf, 5); return Buffer.concat([b, body]); };

test('a hostile PostgreSQL server gets no password and no trust', async (t) => {
  let got = '';
  const listen = (first) => impostor(t, (s) => { s.on('data', (c) => { got += c.toString('latin1'); }); s.once('data', () => s.write(first)); });
  const one = (target) => postgres.run(target, [{ sql: 'SELECT 1' }], Object.assign({}, O, { timeoutMs: 3000 }));

  // Not on this machine by its name, not encrypted: the password is not sent as it is.
  const clear = await listen(authMessage(3));
  await assert.rejects(one(Object.assign({}, clear, { host: 'localhost.' })), (e) => ['auth', 'connect'].includes(e.kind));
  assert.ok(!got.includes('hunter2'));
  assert.deepStrictEqual(['localhost', '127.0.0.1', '127.9.9.9', '::1', 'localhost.evil.com', '127.0.0.1.evil.com', '10.0.0.1'].map(postgres.isLoopback), [true, true, true, true, false, false, false]);

  await assert.rejects(one(await listen(Buffer.from('HTTP/1.1 400 Bad Request\r\n\r\n'))), kind('tooLarge')); // a length that makes no sense
  await assert.rejects(one(Object.assign(await listen(Buffer.from('N')), { tls: 'require' })), kind('tls'));
  await assert.rejects(one(Object.assign(await listen(Buffer.from('Sxx')), { tls: 'prefer' })), kind('tls'));
  // SCRAM: a nonce that is not ours, and a server that skips its own proof.
  const scram = await impostor(t, (s) => { let n = 0; s.on('data', () => { n++; if (n === 1) s.write(authMessage(10, 'SCRAM-SHA-256\0\0')); if (n === 2) s.write(authMessage(11, 'r=other,s=c2FsdA==,i=4096')); }); });
  await assert.rejects(one(scram), kind('auth'));
  const skips = await impostor(t, (s) => { let n = 0; s.on('data', (c) => { n++; if (n === 1) s.write(authMessage(10, 'SCRAM-SHA-256\0\0')); if (n === 2) s.write(authMessage(11, `r=${/r=(.*)$/.exec(c.toString('latin1'))[1]}more,s=c2FsdA==,i=4096`)); if (n === 3) s.write(authMessage(0)); }); });
  await assert.rejects(one(skips), kind('auth'));
  const silent = await impostor(t, () => {});
  await assert.rejects(postgres.run(silent, [{ sql: 'SELECT 1' }], Object.assign({}, O, { timeoutMs: 200 })), kind('timeout'));
});

// ---- MySQL (a stand-in client; no server) -------------------------------------------------------------------

const XML = (body) => `<?xml version="1.0"?>\n\n<resultset statement="EXECUTE gd" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">\n${body}</resultset>\n`;

test('MySQL: how the client is called', async () => {
  const bin = P.join(tmp, 'mysql'), dir = P.join(tmp, 'options');
  const fake = fakeMysql(bin);
  const mysql = createMysql({ env: Object.assign({}, process.env, { MYSQL_PWD: 'of-the-server', MYSQL_HOST: 'elsewhere' }), resolvePath: async () => bin, dir });
  const target = { host: 'db.example', port: 3307, user: 'ann', password: 'p"a\\s#s', database: 'shop', tls: 'require' };
  const sql = "SELECT 1; \\! touch /tmp/x\nDELIMITER //";
  fake.say({ out: XML('  <row>\n\t<field name="id">1</field>\n\t<field name="a &lt;b&gt;">x &amp; y\nz</field>\n\t<field name="n" xsi:nil="true" />\n  </row>\n  <row>\n\t<field name="id">2</field>\n\t<field name="a &lt;b&gt;"></field>\n\t<field name="n">NULL</field>\n  </row>\n') });
  const [r] = await mysql.run(target, [{ sql }], Object.assign({}, O, { rows: 5 }));
  assert.deepStrictEqual([r.columns.map((c) => [c.name, c.num]), r.rows, r.truncated], [[['id', true], ['a <b>', false], ['n', false]], [['1', 'x & y\nz', null], ['2', '', 'NULL']], false]);

  const [call] = fake.calls();
  assert.ok(!JSON.stringify(call.args).includes('p\\"a') && !call.args.some((a) => a.includes(target.password)), 'the password is not an argument');
  assert.deepStrictEqual(call.env, ['MYSQL_TEST_LOGIN_FILE'], 'nor in the environment, and the server\'s own is not used');
  assert.ok(call.options.includes('password="p\\"a\\\\s#s"'));
  if (process.platform !== 'win32') assert.strictEqual(call.mode, 0o600);
  assert.ok(!fs.existsSync(call.file), 'the options file is deleted');
  assert.ok(call.args[0].startsWith('--defaults-file=') && ['--ssl-mode=REQUIRED', '--host=db.example', '--port=3307', '--binary-mode', '--local-infile=0'].every((a) => call.args.includes(a)));
  assert.strictEqual(fake.sql(call), sql);
  assert.ok(!call.script.includes('DELIMITER') && !call.script.includes('\\!'), "the client never sees the user's text");
  assert.ok(call.script.indexOf('START TRANSACTION READ ONLY') < call.script.indexOf('PREPARE gd') && call.script.trim().endsWith('EXECUTE gd;'));
  assert.ok(/sql_select_limit = 6;/.test(call.script));

  fake.say({ out: XML('  <row>\n\t<field name="gd_changes">4</field>\n  </row>\n') });
  const [written] = await mysql.run(target, [{ sql: 'DELETE FROM a' }], Object.assign({}, O, { write: true }));
  assert.deepStrictEqual([written.columns, written.changes], [[], 4]);
  assert.ok(!fake.calls()[1].script.includes('READ ONLY'));

  fake.say({ code: 1, err: "mysql: [Warning] something\nERROR 1792 (25006) at line 7: Cannot execute statement in a READ ONLY transaction.\n" });
  await assert.rejects(mysql.run(target, [{ sql: 'DELETE FROM a' }], O), kind('readOnly'));
  fake.say({ hang: true });
  await assert.rejects(mysql.run(target, [{ sql: 'SELECT SLEEP(100)' }], Object.assign({}, O, { timeoutMs: 100 })), kind('timeout'));
  assert.deepStrictEqual(fs.readdirSync(dir), []);
});

test('MySQL: the client\'s words', () => {
  assert.strictEqual(quoteOption('a"b\\c\n'), '"a\\"b\\\\c\\n"');
  assert.deepStrictEqual(readXml(XML('')), [{ names: [], rows: [] }]);
  for (const [text, k] of [["ERROR 1045 (28000): Access denied for user 'a'@'b' (using password: YES)", 'auth'], ["ERROR 2003 (HY000): Can't connect to MySQL server", 'connect'], ['ERROR 3024 (HY000) at line 7: Query execution was interrupted', 'timeout'], ["ERROR 1146 (42S02) at line 6: Table 'a.b' doesn't exist", 'sql'], ['ERROR 2026 (HY000): SSL connection error', 'tls']]) {
    const e = errorOf(text, 1);
    assert.strictEqual(e.kind, k, text);
    assert.ok(!/^ERROR/.test(e.message));
  }
  assert.ok(scriptOf('x', { rows: 1, timeoutMs: 1500, write: false }).includes('max_statement_time = 1.5 '));
  const col = (names) => names.map((name) => ({ name }));
  assert.deepStrictEqual(readTable('mysql', [
    { columns: col(['Field', 'Type', 'Collation', 'Null', 'Key', 'Default', 'Extra']), rows: [['id', 'int', null, 'NO', 'PRI', null, 'auto_increment'], ['n', 'text', 'x', 'YES', '', 'a', '']] },
    { columns: col(['Table', 'Non_unique', 'Key_name', 'Seq_in_index', 'Column_name']), rows: [['t', '0', 'PRIMARY', '1', 'id'], ['t', '1', 'k', '1', 'n'], ['t', '1', 'k', '2', 'id']] }
  ]), { columns: [{ name: 'id', type: 'int auto_increment', notNull: true, default: null, pk: 1 }, { name: 'n', type: 'text', notNull: false, default: 'a', pk: 0 }],
    indexes: [{ name: 'PRIMARY', unique: true, primary: true, columns: ['id'] }, { name: 'k', unique: false, primary: false, columns: ['n', 'id'] }] });
  assert.strictEqual(rowsOf('mysql', { name: 'a`b', order: [{ column: 'c`d', desc: true }], limit: 3 }), 'SELECT * FROM `a``b` ORDER BY `c``d` DESC LIMIT 3 OFFSET 0');
});

test('CSV: NULL is nothing, an empty text is ""', () => {
  assert.strictEqual(csvOf({ columns: [{ name: 'a' }, { name: 'b,c' }], rows: [[null, ''], [1, 'say "hi"\n'], [{ blob: '00ff', size: 2 }, ' x']] }), 'a,"b,c"\r\n,""\r\n1,"say ""hi""\n"\r\n0x00ff," x"\r\n');
});
