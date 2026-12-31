'use strict';
/*
 * SQLite files. In order: node:sqlite of the Node that runs the server, of another Node on the
 * PATH (both through sqlite-runner.js), and the `sqlite3` program in its safe mode.
 */
const P = require('path');
const { which, whichAll } = require('../../lib/exec');
const { cached } = require('../../lib/util');
const { DbError, ONE, textCell, blobCell, runProgram } = require('./common');

const RUNNER = P.join(__dirname, 'sqlite-runner.js');
// columns() and setReturnArrays(): Node 22.16 and later, 23.11 and later.
const PROBE = "const { DatabaseSync, StatementSync } = require('node:sqlite'); if (StatementSync.prototype.columns && StatementSync.prototype.setReturnArrays) console.log(new DatabaseSync(':memory:').prepare('select sqlite_version() v').get().v)";
const QUIET = { NODE_NO_WARNINGS: '1', NODE_OPTIONS: undefined };
const SAFE_SINCE = [3, 37]; // sqlite3 -safe

// ---- what the sqlite3 program prints in its "quote" mode: SQL literals ---------------------

// -> { rows: [[cell]], whole } ; `whole` is false when the text ends inside a row.
function readQuoted(text, max) {
  const rows = [];
  let row = [], i = 0;
  const quoted = () => { // i is at the opening quote
    let s = '';
    for (let from = i + 1; ;) {
      const end = text.indexOf("'", from);
      if (end < 0) return null;
      s += text.slice(from, end);
      if (text[end + 1] !== "'") { i = end + 1; return s; }
      s += "'";
      from = end + 2;
    }
  };
  while (i < text.length) {
    let value;
    if (text[i] === "'") { const s = quoted(); if (s === null) break; value = textCell(s, max); }
    else if (/^[xX]'/.test(text.substr(i, 2))) { i++; const s = quoted(); if (s === null) break; value = blobCell(Buffer.from(s, 'hex'), max); }
    else if (text.startsWith("unistr('", i)) { // control characters, since 3.50
      i += 7;
      const s = quoted();
      if (s === null || text[i] !== ')') break;
      i++;
      value = textCell(s.replace(/\\(?:\\|u([0-9a-fA-F]{4})|\+([0-9a-fA-F]{6})|U([0-9a-fA-F]{8})|([0-9a-fA-F]{4}))/g, (m, a, b, c, d) => (m === '\\\\' ? '\\' : String.fromCodePoint(parseInt(a || b || c || d, 16)))), max);
    } else {
      const m = /[,\r\n]/.exec(text.slice(i, i + 400));
      if (!m) break;
      const word = text.substr(i, m.index);
      i += m.index;
      value = word === 'NULL' ? null : Number.isFinite(Number(word)) && !(/^-?\d+$/.test(word) && !Number.isSafeInteger(Number(word))) ? Number(word) : word;
    }
    row.push(value);
    if (text[i] === ',') { i++; continue; }
    if (text[i] === '\r') i++;
    if (text[i] !== '\n') break;
    i++;
    rows.push(row);
    row = [];
  }
  return { rows, whole: i >= text.length && !row.length };
}

// Only so that two results are not read as one: what may be written is not decided here.
function severalStatements(sql) {
  if (/^\s*create\s+(temp\w*\s+)?trigger\b/i.test(sql)) return false;
  const bare = sql.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|`[^`]*`|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/g, ' ');
  return /;[\s;]*[^\s;]/.test(bare);
}

// ---- the driver ------------------------------------------------------------------------------

function createSqlite({ env, resolvePath, home }) {
  const find = cached(5 * 60 * 1000, async () => {
    const path = await resolvePath();
    const nodes = [process.execPath, ...await whichAll('node', path)];
    for (const file of [...new Set(nodes)]) {
      const r = await runProgram(file, ['-e', PROBE], { env: QUIET, baseEnv: env, bytes: 65536, timeoutMs: 8000 }).catch(() => null);
      if (r && r.code === 0 && /^3\./.test(r.out)) return { via: 'node', file, version: r.out.trim() };
    }
    const file = await which('sqlite3', path);
    const r = file && await runProgram(file, ['-version'], { env: { HOME: home }, baseEnv: env, bytes: 65536, timeoutMs: 8000 }).catch(() => null);
    const version = r && /^(\d+)\.(\d+)[.\d]*/.exec(r.out);
    if (version && (Number(version[1]) > SAFE_SINCE[0] || Number(version[2]) >= SAFE_SINCE[1])) return { via: 'sqlite3', file, version: version[0] };
    return { via: null, reason: version ? 'old' : 'missing' };
  });

  async function withNode(found, file, statements, o) {
    const input = JSON.stringify({ file, statements, write: !!o.write, rows: o.rows, bytes: o.bytes, cell: o.cell });
    const r = await runProgram(found.file, [RUNNER], { input, env: QUIET, baseEnv: env, bytes: o.bytes * 4 + (1 << 20), timeoutMs: o.timeoutMs, signal: o.signal });
    if (r.full) throw new DbError('tooLarge', 'the result is too large');
    let said;
    try { said = JSON.parse(r.out); } catch (e) { throw new DbError('engine', `SQLite ended with status ${r.code}: ${r.err.trim().slice(0, 300)}`); }
    if (said.error) throw new DbError(said.error.kind, said.error.message);
    return said.results;
  }

  async function withProgram(found, file, { sql }, o) {
    if (severalStatements(sql)) throw new DbError('oneStatement', ONE);
    // As an argument, and not starting with ".", text is only ever SQL to the program.
    const args = ['-batch', '-bail', '-safe', ...(o.write ? [] : ['-readonly']), '-quote', '-header', '-cmd', '.timeout 2000', file, `\n${sql}`];
    const r = await runProgram(found.file, args, { env: { HOME: home, XDG_CONFIG_HOME: home }, baseEnv: env, bytes: o.bytes, timeoutMs: o.timeoutMs, signal: o.signal });
    if (r.code !== 0 && !r.full) {
      const message = r.err.trim().replace(/^(Parse |Runtime )?error( near line \d+| in )?:?\s*/i, '').slice(0, 1000) || `sqlite3 ended with status ${r.code}`;
      throw new DbError(/readonly database/i.test(message) ? 'readOnly' : /safe mode/i.test(message) ? 'attach' : 'sql', message);
    }
    const { rows } = readQuoted(r.out, o.cell);
    const names = rows.shift() || [];
    const truncated = r.full || rows.length > o.rows;
    const kept = rows.slice(0, o.rows);
    return {
      columns: names.map((name, i) => ({ name: String(name && name.text ? name.text : name), type: '', num: kept.some((row) => row[i] !== null) && kept.every((row) => row[i] === null || typeof row[i] === 'number') })),
      rows: kept, truncated, changes: null
    };
  }

  return {
    find,
    async run(file, statements, options) {
      const found = await find();
      if (!found.via) throw new DbError('engine', 'SQLite is not available on this machine');
      if (found.via === 'node') return withNode(found, file, statements, options);
      const results = [];
      for (const s of statements) results.push(await withProgram(found, file, s, options));
      return results;
    }
  };
}

module.exports = { createSqlite, readQuoted, severalStatements };
