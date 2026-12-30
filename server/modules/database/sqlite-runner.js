'use strict';
/*
 * One request to a SQLite file, in a process of its own: node:sqlite is synchronous, so a slow
 * statement would hold the whole server, and only ending the process stops it.
 * Run by sqlite.js with any Node that has node:sqlite; reads the request on standard input.
 *
 * Read only means that the file is opened read only. Two statements reach other files in spite of
 * that, ATTACH and VACUUM INTO, and are refused in both modes: by the program SQLite compiles the
 * statement to, not by its text.
 */
const { DatabaseSync } = require('node:sqlite');
const { DbError, ONE, textCell, blobCell } = require('./common');

const VALUE = 64 * 1024 * 1024; // the longest text or blob, where this Node can say so (24.x); else SQLite's 1 GB
// { statement, length }: the first statement of `sql` and how much of it that is; null when there is
// none, only blanks or a comment. Node 24 says so in prepare(), 22 when the statement is looked at.
function compile(db, sql) {
  try { const statement = db.prepare(sql); return { statement, length: statement.sourceSQL.length }; } catch (e) {
    if (e.code === 'ERR_INVALID_STATE' || e.code === 'ERR_INVALID_ARG_VALUE') return null;
    throw e;
  }
}
function prepare(db, sql) {
  const first = compile(db, sql);
  if (!first) throw new DbError('empty', 'there is no statement');
  const rest = sql.slice(first.length);
  let more = null;
  try { more = compile(db, rest); } catch (e) { more = e; }
  if (more) throw new DbError('oneStatement', ONE);
  return first.statement;
}

function confine(db, sql) {
  const bare = sql.replace(/^[\s;]+/, '');
  let program;
  // Fails for what does not compile, which prepare() then reports, and for an EXPLAIN, which runs nothing.
  try { program = db.prepare(`EXPLAIN ${bare}`).all(); } catch (e) { return { explained: false }; }
  const reaches = program.some((op) => (op.opcode === 'Vacuum' && op.p2 > 0) || /^sqlite_attach\b/.test(String(op.p4 || '')));
  if (reaches) throw new DbError('attach', 'ATTACH and VACUUM INTO reach other files and are not available');
  return { explained: true };
}
const isExplain = (statement) => {
  const names = statement.columns().map((c) => c.name).join();
  return names === 'addr,opcode,p1,p2,p3,p4,p5,comment' || names === 'id,parent,notused,detail';
};

function cell(value, max) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return value >= -9007199254740991n && value <= 9007199254740991n ? Number(value) : String(value);
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  return typeof value === 'string' ? textCell(value, max) : blobCell(value, max);
}

function run(db, { sql }, { rows: most, bytes, cell: max }) {
  const { explained } = confine(db, sql);
  const statement = prepare(db, sql);
  if (!explained && !isExplain(statement)) throw new DbError('attach', 'this statement could not be checked');
  const shape = statement.columns();
  if (!shape.length) {
    const { changes } = statement.run();
    return { columns: [], rows: [], truncated: false, changes: Number(changes) };
  }
  statement.setReturnArrays(true);
  statement.setReadBigInts(true);
  const rows = [], numeric = shape.map(() => null);
  let size = 0, truncated = false;
  for (const row of statement.iterate()) {
    if (rows.length >= most || size > bytes) { truncated = true; break; }
    const out = row.map((v) => cell(v, max));
    row.forEach((v, i) => { if (v !== null) numeric[i] = numeric[i] !== false && (typeof v === 'number' || typeof v === 'bigint'); });
    size += Buffer.byteLength(JSON.stringify(out));
    rows.push(out);
  }
  return { columns: shape.map((c, i) => ({ name: c.name, type: c.type || '', num: numeric[i] === true })), rows, truncated, changes: null };
}

function answer(request) {
  let db = null;
  try {
    db = new DatabaseSync(request.file, { readOnly: !request.write, allowExtension: false });
    db.exec(`PRAGMA busy_timeout=2000; PRAGMA trusted_schema=OFF;${request.write ? ' PRAGMA foreign_keys=ON;' : ' PRAGMA query_only=ON;'}`);
    if (db.limits) db.limits.length = VALUE;
    return { results: request.statements.map((s) => run(db, s, request)) };
  } catch (e) {
    // 8: SQLITE_READONLY, 7: SQLITE_NOMEM, 18: SQLITE_TOOBIG.
    const code = e.errcode & 255;
    const kind = e.kind || (code === 8 ? 'readOnly' : code === 7 || code === 18 ? 'tooLarge' : 'sql');
    return { error: { kind, message: e.message } };
  } finally { if (db) try { db.close(); } catch (e) { /* a statement was cut short */ } }
}

let text = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { text += c; });
process.stdin.on('end', () => { process.stdout.write(JSON.stringify(answer(JSON.parse(text)))); });
