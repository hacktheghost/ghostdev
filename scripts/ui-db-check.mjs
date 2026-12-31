#!/usr/bin/env node
// Uses the Database panel as a person does it, on a real SQLite file: connects it, reads rows and
// structure, runs statements, is refused a write, allows writes, exports, sends to the agent and
// removes it. SQLite needs Node 22.16 or later (or sqlite3) on the PATH of the stack:
//
//   PATH=/path/to/node24/bin:$PATH scripts/ui-stack.sh --open --demo --fake-clis -- node scripts/ui-db-check.mjs [--out PREFIX] [--width 1440,390]
//
// Screenshots PREFIX-STEP-W.png: empty, dialog, rows, structure, query, readonly, written, large.
// What each step left is checked in the file and through the API. Exit status: 0, or 1 when a step
// or a check failed. PostgreSQL and MySQL are not part of it (server/test/database*.test.js).
import { spawnSync } from 'node:child_process';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const { UI_STACK_ORIGIN: origin, UI_STACK_URL: entry, UI_STACK_FILES: files, UI_STACK_WORK: work } = process.env;
if (!origin || !files || !work) {
  console.error('ui-db-check: run it through scripts/ui-stack.sh --open --demo --fake-clis -- ...');
  process.exit(2);
}
const { DatabaseSync } = await import('node:sqlite').catch(() => ({}));
if (!DatabaseSync) {
  console.error('ui-db-check: this Node has no node:sqlite; put Node 22.16 or later first in the PATH');
  process.exit(2);
}
const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const out = option('--out', '/tmp/ghostdev-db');
const widths = option('--width', '1440,390').split(',');

const api = async (method, path, body) => {
  const ask = () => fetch(`${origin}/api${path}`, { method, headers: { 'X-Ghostdev': '1', 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const res = await ask().catch(ask);
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text}`);
  return JSON.parse(text);
};
const failures = [];
const expect = (what, ok) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what); };
let status = 0;
function shot(width, steps) {
  const run = spawnSync(process.execPath, [join(here, 'ui-shot.mjs'), entry, '--width', width, '--timeout', '90000', '--allow', 'tty/ticket 501', '--allow', 'status of (409|501)', '--allow', 'db/(query|save) 409', ...steps], { encoding: 'utf8' });
  if (run.status) { process.stdout.write(run.stdout); process.stderr.write(run.stderr); }
  status = Math.max(status, run.status ?? 2);
}
const mod = (path, body) => `import('/js/${path}').then((m) => { ${body} })`;
const eventually = (test, what) => ['--eval', `new Promise((done, fail) => { const end = Date.now() + 15000; (function look() {
  let value; try { value = ${test}; } catch (e) { value = null; }
  if (value) done(true); else if (Date.now() > end) fail(new Error(${JSON.stringify('never: ' + what)})); else setTimeout(look, 100); })(); })`];
const says = (sel, text) => eventually(`[...document.querySelectorAll(${JSON.stringify(sel)})].some((el) => el.checkVisibility() && el.textContent.includes(${JSON.stringify(text)}))`, `${sel} saying ${text}`);
// Nothing sticks out of the page or of the panel; wide tables scroll inside their own box.
const fits = eventually(`document.documentElement.scrollWidth <= innerWidth && [...document.querySelectorAll('.db-view')].every((v) => [...v.querySelectorAll('.db-bar > *, .db-tools > *, .db-actions > *, .db-said > *, .db-pager > *, .db-scroll')].every((x) => !x.checkVisibility() || x.getBoundingClientRect().right <= v.getBoundingClientRect().right + 1))`, 'everything to fit');
const seg = (text) => ['--eval', `(() => { const b = [...document.querySelectorAll('.db-view .seg')].find((x) => x.checkVisibility() && x.textContent === ${JSON.stringify(text)}); if (!b) throw new Error('no ' + ${JSON.stringify(text)}); b.click(); return b.textContent; })()`];
const write = (sql) => ['--eval', `(() => { const s = [...document.querySelectorAll('.db-sql')].find((x) => x.checkVisibility()); s.value = ''; s.focus(); return 'cleared'; })()`, '--type', sql, '--click', '.db-run'];

// An agent that stays, and shows what is typed into it.
const claude = join(work, 'bin', 'claude');
writeFileSync(claude, '#!/bin/sh\ncase "$1" in --version|-v) echo "2.1.0 (Claude Code)"; exit 0;; esac\necho "stand-in agent: waiting"\nexec cat\n');
chmodSync(claude, 0o755);
const ws = await api('POST', '/workspaces/create', { kind: 'dir', path: 'demo', name: 'demo', agent: 'claude' });
let session = null; // it is started after the answer
for (let i = 0; i < 100 && !session; i++) {
  session = (await api('GET', '/workspaces')).find((w) => w.id === ws.id && w.status === 'ready')?.sessions?.[0];
  if (!session) await new Promise((r) => setTimeout(r, 200));
}
// Claude Code's hooks say that it is there, and its turn over.
const { hooks } = JSON.parse(readFileSync(join(work, 'state', 'hooks', `${session}.json`), 'utf8'));
for (const event of ['UserPromptSubmit', 'Stop']) {
  const { url, headers } = hooks[event][0].hooks[0];
  await fetch(url, { method: 'POST', headers, body: JSON.stringify({ hook_event_name: event, session_id: 's1', prompt: 'hello' }) });
}
const { engines } = await api('GET', `/db?ws=${ws.id}`);
expect(`SQLite is offered (${engines.sqlite.via} ${engines.sqlite.version})`, engines.sqlite.available);

for (const width of widths) {
  const file = join(files, 'demo', `shop-${width}.db`);
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL, price REAL, note TEXT); CREATE INDEX by_price ON items (price);
    CREATE VIEW cheap AS SELECT name FROM items WHERE price < 50;
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 250)
    INSERT INTO items (name, price, note) SELECT 'item ' || i, i * 1.5, CASE i % 3 WHEN 0 THEN NULL ELSE 'a rather long note about this item, number ' || i END FROM n`);
  const count = (sql) => db.prepare(sql).get().n;
  const open = ['--eval', mod('workbench/index.js', `m.select(${JSON.stringify(ws.id)}); return 'selected';`), '--eval', mod('panels/host.js', `m.open('database'); return m.activeId();`), '--wait', '#panel-database .db-view'];
  const conns = async () => (await api('GET', `/db?ws=${ws.id}`)).connections;

  shot(width, [...open, '--wait', '.db-first', ...fits, '--shot', `${out}-empty`,
    '--click', '.db-first', '--wait', '#db-dialog[open]', ...eventually(`document.getElementById('db-file').value`, 'a file to be suggested'),
    '--eval', `(() => { document.getElementById('db-file').value = ${JSON.stringify(`shop-${width}.db`)}; return 'file'; })()`,
    '--click', '#db-name', '--type', `Shop ${width}`, '--click', '#db-test', ...says('.db-good', 'It works'), '--shot', `${out}-dialog`, '--click', '#db-save',
    ...says('.db-item', 'items'), ...says('.db-mode', 'Read only'),
    '--eval', `(() => { [...document.querySelectorAll('.db-item')].find((x) => x.textContent === 'items').click(); return 'items'; })()`,
    ...says('.db-pager', '1–100'), ...says('.db-grid td', 'item 1'), ...fits, '--shot', `${out}-rows`,
    '--click', '.db-next', ...says('.db-pager', '101–200'), '--click', '.db-next', ...says('.db-pager', '201–250'), ...eventually(`document.querySelector('.db-next').disabled`, 'the last page'),
    '--eval', `(() => { [...document.querySelectorAll('button.db-sort')].find((x) => x.textContent.startsWith('price')).click(); return 'sorted'; })()`, ...says('.db-pager', '1–100'),
    '--eval', `(() => { [...document.querySelectorAll('button.db-sort')].find((x) => x.textContent.startsWith('price')).click(); return 'sorted down'; })()`, ...eventually(`document.querySelector('.db-grid td:nth-child(2)').textContent === 'item 250'`, 'the dearest first'),
    ...seg('Structure'), ...says('.db-grid td', 'primary key'), ...says('.db-grid td', 'by_price'), ...fits, '--shot', `${out}-structure`,
    '--click', '.db-send', ...says('.toast', 'Put in the agent')]);
  const screen = await api('GET', `/sessions/peek?s=${session}&lines=60`);
  expect(`${width}: the structure is in the agent's terminal`, screen.text.includes(`Shop ${width}`) && screen.text.includes('id INTEGER, primary key'));
  const [conn] = await conns();
  expect(`${width}: connected, read only`, conn?.name === `Shop ${width}` && conn.writes === false);

  shot(width, [...open, ...says('.db-item', 'items'), ...seg('Query'), ...write('SELECT id, name, price FROM items ORDER BY id LIMIT 40'), ...says('.db-status', 'Rows: 40'), ...fits, '--shot', `${out}-query`,
    '--eval', `(() => { const made = URL.createObjectURL; window.csv = null; URL.createObjectURL = (b) => { b.text().then((x) => { window.csv = x; }); return made.call(URL, b); }; return 'watching'; })()`,
    '--click', '.db-output .db-csv', ...eventually(`window.csv && window.csv.includes('id,name,price') && window.csv.trim().split('\\r\\n').length === 41`, 'the CSV'),
    ...write('DELETE FROM items WHERE id = 1'), ...says('.db-output .form-error', 'read only'), ...fits, '--shot', `${out}-readonly`]);
  expect(`${width}: the refused DELETE left every row`, count('SELECT count(*) AS n FROM items') === 250);

  shot(width, [...open, ...says('.db-item', 'items'), '--click', '.db-edit', '--wait', '#db-dialog[open]', '--click', '#db-writes', '--click', '#db-save', ...says('.db-mode', 'Writes allowed'),
    ...seg('Query'), ...write('DELETE FROM items WHERE id = 1'), ...says('.db-status', 'Rows changed: 1'), ...fits, '--shot', `${out}-written`]);
  expect(`${width}: with writes allowed it deleted one`, count('SELECT count(*) AS n FROM items') === 249);

  shot(width, [...open, ...says('.db-item', 'items'), '--click', '.db-open-large', '--wait', '.db-view.is-large', ...says('.is-large .db-item', 'items'),
    '--eval', `(() => { [...document.querySelectorAll('.is-large .db-item')].find((x) => x.textContent === 'items').click(); return 'items'; })()`, ...says('.is-large .db-pager', '1–100'), ...fits, '--shot', `${out}-large`]);

  shot(width, [...open, ...says('.db-item', 'items'), '--click', '.db-edit', '--wait', '#db-dialog[open]', '--click', '#db-remove', '--sleep', '300', '--click', 'dialog[open] .ask .btn.danger', '--wait', '.db-first']);
  expect(`${width}: removed; the file stays`, !(await conns()).length && count('SELECT count(*) AS n FROM items') === 249);
  db.close();
}
console.log(`${failures.length || status ? 'failed' : 'clean'}; screenshots ${out}-*-W.png`);
process.exit(failures.length || status ? 1 : 0);
