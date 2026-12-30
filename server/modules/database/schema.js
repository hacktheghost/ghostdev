'use strict';
// ghostdev's own statements: what a database holds. Names never enter as they are: PostgreSQL gets
// them as parameters, the others quoted by the rules of the engine.
const text = (s) => `'${String(s).replace(/'/g, "''")}'`; // SQLite: a backslash is a backslash
const ident = (engine, s) => (engine === 'mysql' ? `\`${String(s).replace(/`/g, '``')}\`` : `"${String(s).replace(/"/g, '""')}"`);
const yes = (v) => v === 1 || v === '1' || v === 'true';
const str = (v) => (v === null || v === undefined ? '' : String(v.text !== undefined ? v.text : v));

const TABLES = {
  sqlite: "SELECT '' AS s, name, type FROM pragma_table_list WHERE schema = 'main' AND type IN ('table', 'view', 'virtual') AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name",
  postgres: `SELECT n.nspname, c.relname, CASE c.relkind WHEN 'v' THEN 'view' WHEN 'm' THEN 'view' WHEN 'f' THEN 'foreign' ELSE 'table' END
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND n.nspname <> 'information_schema' AND n.nspname !~ '^pg_' ORDER BY n.nspname = 'public' DESC, 1, 2`,
  mysql: 'SHOW FULL TABLES'
};
const readTables = (engine, { rows }) => rows.map((r) => (engine === 'mysql'
  ? { schema: '', name: str(r[0]), kind: /view/i.test(str(r[1])) ? 'view' : 'table' }
  : { schema: str(r[0]), name: str(r[1]), kind: str(r[2]) }));

const PG_TABLE = 'pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace AND n.nspname = $1 AND c.relname = $2';
function describe(engine, { schema, name }) {
  if (engine === 'sqlite') return [
    { sql: `SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_xinfo(${text(name)}) WHERE hidden <> 1` },
    { sql: `SELECT il.name, il."unique", il.origin = 'pk', ii.name FROM pragma_index_list(${text(name)}) il, pragma_index_info(il.name) ii ORDER BY il.seq, ii.seqno` }
  ];
  if (engine === 'postgres') return [
    { params: [schema, name], sql: `SELECT a.attname, pg_catalog.format_type(a.atttypid, a.atttypmod), a.attnotnull, pg_catalog.pg_get_expr(d.adbin, d.adrelid),
      COALESCE((SELECT array_position(i.indkey::int2[], a.attnum) + 1 FROM pg_catalog.pg_index i WHERE i.indrelid = c.oid AND i.indisprimary), 0)
      FROM ${PG_TABLE} JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
      LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum ORDER BY a.attnum` },
    { params: [schema, name], sql: `SELECT x.relname, i.indisunique, i.indisprimary, pg_catalog.pg_get_indexdef(i.indexrelid, k, true)
      FROM ${PG_TABLE} JOIN pg_catalog.pg_index i ON i.indrelid = c.oid JOIN pg_catalog.pg_class x ON x.oid = i.indexrelid, generate_series(1, i.indnatts) k ORDER BY 1, k` }
  ];
  const table = ident('mysql', name);
  return [{ sql: `SHOW FULL COLUMNS FROM ${table}` }, { sql: `SHOW INDEX FROM ${table}` }];
}

function readTable(engine, [columns, indexes]) {
  const at = (result, names) => { const place = names.map((n) => result.columns.findIndex((c) => c.name.toLowerCase() === n)); return (row) => place.map((i) => (i < 0 ? null : row[i])); };
  let cols, parts;
  if (engine === 'mysql') {
    let key = 0;
    const col = at(columns, ['field', 'type', 'null', 'key', 'default', 'extra']);
    cols = columns.rows.map(col).map(([name, type, nullable, k, dflt, extra]) => ({
      name: str(name), type: [str(type), str(extra)].filter(Boolean).join(' '), notNull: str(nullable) === 'NO', default: dflt === null ? null : str(dflt), pk: str(k) === 'PRI' ? ++key : 0
    }));
    const ix = at(indexes, ['key_name', 'non_unique', 'column_name', 'expression']);
    parts = indexes.rows.map(ix).map(([name, loose, column, expression]) => [str(name), !yes(loose), str(name) === 'PRIMARY', str(column === null ? expression : column)]);
  } else {
    cols = columns.rows.map(([name, type, notNull, dflt, pk]) => ({ name: str(name), type: str(type), notNull: yes(notNull), default: dflt === null ? null : str(dflt), pk: Number(pk) || 0 }));
    parts = indexes.rows.map(([name, unique, primary, column]) => [str(name), yes(unique), yes(primary), column === null ? '(expression)' : str(column)]);
  }
  const found = new Map();
  for (const [name, unique, primary, column] of parts) {
    if (!found.has(name)) found.set(name, { name, unique, primary, columns: [] });
    found.get(name).columns.push(column);
  }
  return { columns: cols, indexes: [...found.values()] };
}

// The rows of a table: order [{ column, desc }], limit and offset whole numbers.
function rowsOf(engine, { schema, name, order = [], limit, offset = 0 }) {
  const from = (schema ? `${ident(engine, schema)}.` : '') + ident(engine, name);
  const by = order.map((o) => `${ident(engine, o.column)}${o.desc ? ' DESC' : ''}`).join(', ');
  return `SELECT * FROM ${from}${by ? ` ORDER BY ${by}` : ''}${limit === undefined ? '' : ` LIMIT ${limit} OFFSET ${offset}`}`;
}

// ---- a result as text -------------------------------------------------------------------------

const cellText = (v) => (v === null ? '' : typeof v === 'object' ? (v.blob !== undefined ? `0x${v.blob}` : v.text) : String(v));
const csvCell = (v) => { const s = cellText(v); return (s === '' && v !== null) || /[",\r\n]|^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
// RFC 4180, with NULL as nothing and an empty text as "".
const csvOf = ({ columns, rows }) => [columns.map((c) => c.name), ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n';

module.exports = { TABLES, readTables, describe, readTable, rowsOf, ident, csvOf };
