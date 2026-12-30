'use strict';
// Test support (no tests here): databases that exist only for a test.
//   SQLite: real files, made with a Node that has node:sqlite: the one of the tests, one on the
//   PATH, or GHOSTDEV_TEST_SQLITE_NODE.
//   PostgreSQL: a real cluster in a temporary folder, on loopback, where the server's programs are
//   installed (GHOSTDEV_TEST_PG_BIN, or where Debian puts them). No service is touched.
//   MySQL: a stand-in client that records how it was called. There is no server behind it.
const fs = require('fs');
const os = require('os');
const net = require('net');
const P = require('path');
const { execFileSync, spawn, spawnSync } = require('child_process');
const { nodeProgram, onPath } = require('./programs');
const { rmTree } = require('./platform');

const HAS_SQLITE = "const { StatementSync } = require('node:sqlite'); process.exit(StatementSync.prototype.columns && StatementSync.prototype.setReturnArrays ? 0 : 1)";
const sqliteNode = [process.env.GHOSTDEV_TEST_SQLITE_NODE, process.execPath, onPath('node')].filter(Boolean)
  .find((file) => spawnSync(file, ['-e', HAS_SQLITE], { stdio: 'ignore' }).status === 0) || null;
const needsSqlite = !sqliteNode && 'needs a Node with node:sqlite (22.16 or later): run the tests with one, or name one in GHOSTDEV_TEST_SQLITE_NODE';
// Whether that Node can bound the length of a value.
const hasLimits = !!sqliteNode && spawnSync(sqliteNode, ['-e', "process.exit(new (require('node:sqlite').DatabaseSync)(':memory:').limits ? 0 : 1)"], { stdio: 'ignore' }).status === 0;
// The PATH on which a server of an older Node finds it.
const sqlitePath = () => (sqliteNode && sqliteNode !== process.execPath ? `${P.dirname(sqliteNode)}${P.delimiter}` : '') + (process.env.PATH || process.env.Path || '');

function sqliteExec(file, sql) {
  const script = "const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(process.argv[1]); db.exec(require('fs').readFileSync(0, 'utf8')); db.close();";
  execFileSync(sqliteNode, ['-e', script, file], { input: sql, stdio: ['pipe', 'ignore', 'pipe'] });
}
function sqliteAll(file, sql) {
  const script = "const { DatabaseSync } = require('node:sqlite'); console.log(JSON.stringify(new DatabaseSync(process.argv[1], { readOnly: true }).prepare(process.argv[2]).all()))";
  return JSON.parse(execFileSync(sqliteNode, ['-e', script, file, sql], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
}

const debian = () => { try { return fs.readdirSync('/usr/lib/postgresql').sort((a, b) => b - a).map((v) => P.join('/usr/lib/postgresql', v, 'bin')); } catch (e) { return []; } };
const pgBin = [process.env.GHOSTDEV_TEST_PG_BIN, onPath('initdb') && P.dirname(onPath('initdb')), ...debian()].filter(Boolean)
  .find((dir) => ['initdb', 'postgres'].every((name) => fs.existsSync(P.join(dir, name)))) || null;
const needsPostgres = process.platform === 'win32' ? 'the test cluster is POSIX only'
  : !pgBin ? 'needs the programs of a PostgreSQL server (GHOSTDEV_TEST_PG_BIN)' : process.getuid() === 0 && 'PostgreSQL does not start as root';

const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

// { port, socketDir, password, tls, stop }: users "owner" (SCRAM), "old" (md5), "plain" (the
// password as it is) with that password, database "shop".
async function startPostgres() {
  const dir = fs.mkdtempSync(P.join(os.tmpdir(), 'gdpg-'));
  const data = P.join(dir, 'data'), password = 'pä ss"\\1', port = await freePort();
  fs.writeFileSync(P.join(dir, 'pw'), password, { mode: 0o600 });
  const env = { PATH: process.env.PATH, LC_ALL: 'C', HOME: dir };
  execFileSync(P.join(pgBin, 'initdb'), ['-D', data, '-U', 'owner', '-E', 'UTF8', '--auth=scram-sha-256', `--pwfile=${P.join(dir, 'pw')}`, '--no-sync'], { env, stdio: 'pipe' });
  const hba = P.join(data, 'pg_hba.conf');
  fs.writeFileSync(hba, `host all old 127.0.0.1/32 md5\nhost all plain 127.0.0.1/32 password\nlocal all free trust\n${fs.readFileSync(hba, 'utf8')}`);
  const made = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=localhost', '-keyout', P.join(data, 'server.key'), '-out', P.join(data, 'server.crt')], { stdio: 'ignore' });
  const tls = made.status === 0;
  if (tls) fs.chmodSync(P.join(data, 'server.key'), 0o600);
  const child = spawn(P.join(pgBin, 'postgres'), ['-D', data, '-p', String(port), '-c', 'listen_addresses=127.0.0.1', '-c', `unix_socket_directories=${dir}`, '-c', 'fsync=off', '-c', `ssl=${tls ? 'on' : 'off'}`], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  let log = '';
  child.stderr.on('data', (c) => { log = (log + c).slice(-20000); });
  const ended = new Promise((resolve) => child.once('exit', resolve));
  const stop = async () => { child.kill('SIGINT'); await ended; await rmTree(dir); };
  for (const end = Date.now() + 30000; !/ready to accept connections/.test(log);) {
    if (child.exitCode !== null || Date.now() > end) { await stop(); throw new Error(`PostgreSQL did not start: ${log}`); }
    await new Promise((r) => setTimeout(r, 50));
  }
  return { port, socketDir: dir, password, tls, stop, log: () => log };
}

// A `mysql` that writes { args, options, mode, script, env } of every call to `log` and answers
// from `answer.json` in its folder: { out, err, code }.
function fakeMysql(dir, { flavour = 'mysql  Ver 8.4.3 for Linux on x86_64 (stand-in)' } = {}) {
  const log = P.join(dir, 'mysql-calls.jsonl'), answer = P.join(dir, 'answer.json');
  nodeProgram(dir, 'mysql', `
const fs = require('fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log(${JSON.stringify(flavour)}); process.exit(0); }
const file = (args.find((a) => a.startsWith('--defaults-file=')) || '').slice(16);
const call = { args, file, options: fs.readFileSync(file, 'utf8'), mode: fs.statSync(file).mode & 0o777, script: fs.readFileSync(0, 'utf8'), env: Object.keys(process.env).filter((k) => k.startsWith('MYSQL')) };
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(call) + '\\n');
const said = JSON.parse(fs.readFileSync(${JSON.stringify(answer)}, 'utf8'));
if (said.hang) setInterval(() => {}, 1000);
else { process.stderr.write(said.err || ''); process.stdout.write(said.out || ''); process.exitCode = said.code || 0; }
`);
  return {
    say: (value) => fs.writeFileSync(answer, JSON.stringify(value)),
    calls: () => { try { return fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch (e) { return []; } },
    sql: (call) => { const m = /CONVERT\(0x([0-9a-f]*) /.exec(call.script); return m && Buffer.from(m[1], 'hex').toString('utf8'); }
  };
}

module.exports = { sqliteNode, hasLimits, needsSqlite, sqlitePath, sqliteExec, sqliteAll, needsPostgres, startPostgres, fakeMysql };
