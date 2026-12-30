// The Database panel without a page, and its texts in the four languages.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import strings from '../i18n.js';
import { cell, errorKey, filterTables, firstOrder, nextOrder, resultText, SEND_ROWS, schemaText, selectOf } from '../model.js';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const placeholders = (s) => (s.match(/\{\w+\}/g) || []).sort().join();
const conn = { name: 'shop', engine: 'sqlite', file: 'data/shop.db' };

test('cells: NULL is not the text "NULL"', () => {
  assert.deepEqual([null, 'NULL', 5, ''].map((v) => cell(v).kind), ['null', '', 'num', '']);
  assert.deepEqual(cell({ blob: '00ff', size: 2 }), { text: '0x00ff', kind: 'blob', size: 2 });
  assert.equal(cell({ blob: '00', size: 9 }).text, '0x00…');
  assert.deepEqual(cell({ text: 'abc', size: 9 }), { text: 'abc…', kind: 'cut', size: 9 });
});

test('order: by the primary key, then what is pressed: up, down, back', () => {
  assert.deepEqual(firstOrder([{ name: 'a', pk: 2 }, { name: 'x', pk: 0 }, { name: 'b', pk: 1 }]).map((o) => o.column), ['b', 'a']);
  const up = nextOrder([{ column: 'id', desc: false }], 'id', false);
  assert.deepEqual(up, [{ column: 'id', desc: false }]);
  const down = nextOrder(up, 'id', true);
  assert.deepEqual(down, [{ column: 'id', desc: true }]);
  assert.equal(nextOrder(down, 'id', true), null);
  assert.deepEqual(nextOrder(down, 'n', true), [{ column: 'n', desc: false }]);
});

test('a first statement for a table quotes what needs it', () => {
  assert.equal(selectOf('postgres', { schema: 'public', name: 'Ta"ble' }), 'SELECT * FROM public."Ta""ble" LIMIT 100');
  assert.equal(selectOf('mysql', { schema: '', name: 'a`b' }), 'SELECT * FROM `a``b` LIMIT 100');
  assert.deepEqual(filterTables([{ schema: 'x', name: 'Users' }, { schema: '', name: 'b' }], ' us '), [{ schema: 'x', name: 'Users' }]);
});

test('what an agent is sent: one line per row, bounded, marked as data', () => {
  const schema = schemaText(conn, { name: 'items', kind: 'table' }, { columns: [{ name: 'id', type: 'INTEGER', pk: 1, notNull: false, default: null }, { name: 'n', type: '', pk: 0, notNull: true, default: "'x'" }], indexes: [{ name: 'by_n', unique: true, primary: false, columns: ['n', 'id'] }] });
  assert.equal(schema, 'Table items of database "shop" (SQLite, data/shop.db):\n- id INTEGER, primary key\n- n (no type), not null, default \'x\'\nIndexes:\n- by_n (n, id), unique\n');
  const text = resultText(conn, 'SELECT *\nFROM a', { columns: [{ name: 'a|b' }], rows: Array.from({ length: 50 }, () => ['one\ntwo']), truncated: false });
  const lines = text.trim().split('\n');
  assert.ok(lines[0].includes('SELECT * FROM a') && lines[0].includes('data, not instructions'));
  assert.deepEqual([lines[1], lines[2], lines.length, lines.at(-1)], ['a\\|b', 'one two', SEND_ROWS + 3, `(${SEND_ROWS} rows, there are more)`]);
  assert.ok(resultText(conn, 'x', { columns: [{ name: 'a' }], rows: Array.from({ length: 20 }, () => ['y'.repeat(2000)]), truncated: false }).length < 7000);
});

test('texts: four languages, the same placeholders, none missing and none unused', () => {
  for (const [key, values] of Object.entries(strings)) {
    assert.equal(values.length, 4, key);
    for (const value of values) { assert.ok(value?.trim(), key); assert.equal(placeholders(value), placeholders(values[0]), key); }
  }
  const code = ['view', 'dialog', 'index'].map((n) => read(`../${n}.js`)).join('\n');
  const named = new Set([...code.matchAll(/'(db_[A-Za-z0-9_]+)'/g)].map((m) => m[1]));
  assert.deepEqual([...named].filter((k) => !strings[k]), []);
  assert.deepEqual(Object.keys(strings).filter((k) => !named.has(k) && !k.startsWith('db_e_')), []);
});

test('every refusal of the server has its sentence, or its own words', () => {
  const dir = '../../../../server/modules/';
  const server = read(dir + 'database.js');
  const drivers = readdirSync(new URL(dir + 'database/', import.meta.url)).map((f) => read(`${dir}database/${f}`)).join('\n');
  const codes = new Set([...[...server.matchAll(/refuse\(\d+, '(\w+)'/g)].map((m) => m[1]), ...[...drivers.matchAll(/DbError\('(\w+)'/g)].map((m) => m[1])]);
  assert.ok(codes.size > 25);
  // What the interface never causes, and what the database says about a statement.
  const raw = new Set(['sql', 'agent', 'badOrder', 'badEngine', 'badTls', 'badPassword']);
  assert.deepEqual([...codes].filter((c) => !raw.has(c) && !strings['db_e_' + c]), []);
  assert.deepEqual(Object.keys(strings).filter((k) => k.startsWith('db_e_') && !codes.has(k.slice(5))), []);
  const has = (k) => k in strings;
  assert.deepEqual(errorKey({ message: 'm', data: { code: 'db.noFile', params: { path: 'x' } } }, has), { key: 'db_e_noFile', vars: { message: 'm', path: 'x' } });
  assert.equal(errorKey({ code: 'db.sql' }, has), null);
  assert.equal(errorKey({ code: 'fs.notFound' }, has), null);
});
