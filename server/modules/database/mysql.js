'use strict';
/*
 * MySQL and MariaDB through their own command line client.
 *
 * The user's statement never reaches the client's parser, which has commands of its own (\! runs a
 * shell) and cuts text at every ";": it goes as hexadecimal into a variable, and the server
 * prepares it from there. PREPARE takes one statement, so nothing can end the read-only
 * transaction and go on.
 *
 * The password goes in an options file (0600, in a protected folder of the state directory) that
 * is deleted when the client has ended: not on the command line, not in its environment.
 */
const fsp = require('fs').promises;
const P = require('path');
const crypto = require('crypto');
const { which } = require('../../lib/exec');
const { cached } = require('../../lib/util');
const { DbError, textCell, runProgram } = require('./common');

const quoteOption = (s) => `"${String(s).replace(/[\\"\n\r\t]/g, (c) => ({ '\\': '\\\\', '"': '\\"', '\n': '\\n', '\r': '\\r', '\t': '\\t' }[c]))}"`;

function scriptOf(sql, o) {
  const ms = Math.round(o.timeoutMs);
  return [
    `SET SESSION sql_select_limit = ${o.rows + 1};`,
    // MySQL reads the first comment and MariaDB the second; each skips the other's.
    `SET @gd_time = 1 /*!50708 , SESSION max_execution_time = ${ms} */ /*M!100101 , SESSION max_statement_time = ${ms / 1000} */;`,
    // The session as well: whatever ends the transaction leaves a session that cannot write.
    ...(o.write ? [] : ['SET SESSION TRANSACTION READ ONLY;', 'START TRANSACTION READ ONLY;']),
    `SET @gd_sql = CONVERT(0x${Buffer.from(sql, 'utf8').toString('hex')} USING utf8mb4);`,
    'PREPARE gd FROM @gd_sql;',
    'EXECUTE gd;',
    ...(o.write ? ['SELECT ROW_COUNT() AS gd_changes;'] : [])
  ].join('\n') + '\n';
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const plain = (s) => s.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (m, e) => (e[0] === '#' ? String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : ENTITIES[e]));

// The results of `mysql --xml` -> [{ names, rows: [[text | null]] }].
function readXml(text) {
  const results = [];
  for (const part of text.split(/<resultset\b[^>]*>/).slice(1)) {
    const result = { names: [], rows: [] };
    for (const row of part.split(/<row>/).slice(1)) {
      const cells = [];
      for (const m of row.matchAll(/<field name="([^"]*)"(?: xsi:nil="true")?(?:\s*\/>|>([^<]*)<\/field>)/g)) {
        if (!result.rows.length) result.names.push(plain(m[1]));
        cells.push(m[2] === undefined ? null : plain(m[2]));
      }
      result.rows.push(cells);
    }
    results.push(result);
  }
  return results;
}

function errorOf(stderr, code) {
  const text = stderr.split(/\r?\n/).filter((l) => l && !/^(mysql|mariadb)[^:]*: \[?Warning/i.test(l)).join('\n').trim();
  const m = /ERROR (\d+)(?: \([^)]*\))?(?: at line \d+)?: ([\s\S]*)/.exec(text);
  if (!m) return new DbError('engine', text.slice(0, 1000) || `the client ended with status ${code}`);
  const n = Number(m[1]);
  const kind = [1044, 1045, 1698, 1251, 2059].includes(n) ? 'auth' : [1792, 1290, 1836].includes(n) ? 'readOnly' : [3024, 1969, 1317].includes(n) ? 'timeout'
    : [1049, 1040, 1129, 1130, 2002, 2003, 2005, 2006, 2013].includes(n) ? 'connect' : n === 2026 ? 'tls' : n === 1065 ? 'empty' : 'sql';
  return new DbError(kind, m[2].trim().slice(0, 1000));
}

const TLS = {
  mysql: { disable: ['--ssl-mode=DISABLED'], prefer: ['--ssl-mode=PREFERRED'], require: ['--ssl-mode=REQUIRED'], verify: ['--ssl-mode=VERIFY_IDENTITY'] },
  mariadb: { disable: ['--skip-ssl'], prefer: [], require: ['--ssl'], verify: ['--ssl', '--ssl-verify-server-cert'] }
};

function createMysql({ env, resolvePath, dir }) {
  const find = cached(5 * 60 * 1000, async () => {
    const path = await resolvePath();
    for (const name of ['mysql', 'mariadb']) {
      const file = await which(name, path);
      const r = file && await runProgram(file, ['--version'], { baseEnv: env, bytes: 65536, timeoutMs: 8000 }).catch(() => null);
      if (r && r.code === 0) return { file, flavour: /mariadb/i.test(r.out) ? 'mariadb' : 'mysql', version: r.out.trim().slice(0, 120) };
    }
    return { file: null };
  });

  async function one(found, target, { sql }, o) {
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    const file = P.join(dir, `${crypto.randomBytes(12).toString('hex')}.cnf`);
    try {
      await fsp.writeFile(file, `[client]\nuser=${quoteOption(target.user)}\npassword=${quoteOption(target.password || '')}\n`, { mode: 0o600, flag: 'wx' });
      const socket = target.host.startsWith('/');
      const args = [`--defaults-file=${file}`, '--batch', '--xml', '--quick', '--binary-mode', '--no-auto-rehash', '--skip-reconnect', '--local-infile=0', '--default-character-set=utf8mb4', '--connect-timeout=8', '--loose-binary-as-hex',
        ...(socket ? [`--socket=${target.host}`] : [`--host=${target.host}`, `--port=${target.port}`, '--protocol=tcp']), `--user=${target.user}`, ...TLS[found.flavour][target.tls], `--database=${target.database}`];
      const r = await runProgram(found.file, args, {
        input: scriptOf(sql, o), baseEnv: env, bytes: o.bytes * 2, timeoutMs: o.timeoutMs + 1500, signal: o.signal,
        // Nothing of the account ghostdev runs as is used instead of what the connection says.
        env: { MYSQL_PWD: undefined, MYSQL_HOST: undefined, MYSQL_TCP_PORT: undefined, MYSQL_UNIX_PORT: undefined, MYSQL_TEST_LOGIN_FILE: P.join(dir, 'none') }
      });
      if (r.full) throw new DbError('tooLarge', 'the result is too large: ask for fewer columns or rows');
      if (r.code !== 0) throw errorOf(r.err, r.code);
      const results = readXml(r.out);
      const counted = o.write ? results.pop() : null;
      const changes = counted && counted.rows.length ? Number(counted.rows[0][0]) : -1;
      const { names, rows } = results[0] || { names: [], rows: [] };
      return {
        columns: names.map((name, i) => ({ name, type: '', num: rows.some((row) => row[i] !== null) && rows.every((row) => row[i] === null || /^-?\d+(\.\d+)?(e[+-]?\d+)?$/i.test(row[i])) })),
        rows: rows.slice(0, o.rows).map((row) => row.map((v) => (v === null ? null : textCell(v, o.cell)))), truncated: rows.length > o.rows, changes: changes >= 0 ? changes : null
      };
    } finally { await fsp.rm(file, { force: true }).catch(() => {}); }
  }

  return {
    find,
    // Left by a server that was killed.
    clean: () => fsp.rm(dir, { recursive: true, force: true }),
    async run(target, statements, options) {
      const found = await find();
      if (!found.file) throw new DbError('engine', 'neither the mysql nor the mariadb client is installed');
      const results = [];
      for (const s of statements) results.push(await one(found, target, s, options));
      return results;
    }
  };
}

module.exports = { createMysql, scriptOf, readXml, errorOf, quoteOption };
