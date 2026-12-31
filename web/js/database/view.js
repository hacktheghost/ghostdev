// The Database panel's view, also as a tab next to the terminal: connections, tables with their
// rows and structure, and a statement with its result. Narrow, one thing at a time; wide, the
// tables stay on the left.
import { h, icon, iconButton } from '../core/dom.js';
import { get, post } from '../core/api.js';
import { subscribe } from '../core/live.js';
import { isOwner } from '../core/role.js';
import { t } from '../i18n/index.js';
import { fail, sayError, toast } from '../ui/toast.js';
import { connectionDialog, missing } from './dialog.js';
import { cell, filterTables, firstOrder, nextOrder, resultText, sameTable, schemaText, selectOf, tableName, where } from './model.js';

const PAGE = 100;
// What each workspace was looking at, for as long as the page lives: shared by panel and tab.
const remembered = new Map();
const memory = (ws) => { if (!remembered.has(ws)) remembered.set(ws, { connection: null, show: 'tables', sql: {} }); return remembered.get(ws); };

// Below this role it is not shown (css/people.css).
const needs = (least, el) => { el.dataset.needs = least; return el; };
const button = (text, name, onclick, cls = '') => h('button', { type: 'button', class: ('btn ' + cls).trim(), onclick }, name ? icon(name) : null, h('span', { text }));
const seg = (text, onclick) => h('button', { type: 'button', class: 'seg', 'aria-pressed': 'false', text, onclick });
const press = (el, on) => el.setAttribute('aria-pressed', String(on));
const number = (n) => Number(n).toLocaleString();

function saveFile(name, text) {
  const url = URL.createObjectURL(new Blob(['\ufeff', text], { type: 'text/csv;charset=utf-8' }));
  const a = h('a', { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

// A result as a table. `sort`: { order, press(column) } when its headings sort.
function grid(result, sort) {
  const heading = (c) => {
    const by = sort?.order.find((o) => o.column === c.name);
    const inside = [h('span', { class: 'db-col', text: c.name }), c.type ? h('span', { class: 'db-type', text: c.type }) : null];
    return h('th', { scope: 'col', class: c.num ? 'is-num' : '', 'aria-sort': by ? (by.desc ? 'descending' : 'ascending') : null },
      sort ? h('button', { type: 'button', class: 'db-sort', title: t('db_sortBy', { name: c.name }), onclick: () => sort.press(c.name) }, inside, by ? icon(by.desc ? 'down' : 'up') : null) : h('div', { class: 'db-sort' }, inside));
  };
  const td = (value, c) => {
    const { text, kind, size } = cell(value);
    return h('td', { class: [kind && 'is-' + kind, c.num && 'is-num'].filter(Boolean).join(' '), title: size !== undefined ? t('db_cellSize', { n: number(size) }) : text.length > 40 ? text.slice(0, 600) : null, text: text.length > 300 ? text.slice(0, 300) + '…' : text });
  };
  return h('div', { class: 'db-scroll', tabindex: '0' }, h('table', { class: 'db-grid' },
    h('thead', {}, h('tr', {}, result.columns.map(heading))),
    h('tbody', {}, result.rows.map((row) => h('tr', {}, row.map((v, i) => td(v, result.columns[i])))))));
}

export function createView(container, { ctx: first, large = false, openLarge = null }) {
  let ctx = first, ws = null, dead = false;
  let state = null;      // GET /db
  let mem = null;
  let tables = null, tablesError = null;
  let table = null;      // { table, structure, order, chosen, offset, result, error, face }
  let answer = null;     // { sql, result, error } of the last statement
  let running = null;    // AbortController of it
  let looking = null;    // of what is being loaded

  const picker = h('select', { class: 'db-pick', 'aria-label': t('db_connection'), onchange: () => choose(picker.value) });
  const mode = h('span', { class: 'chip db-mode' });
  const edit = needs('owner', iconButton('settings', t('db_edit'), () => change(connection()), 'db-edit'));
  const bar = h('div', { class: 'db-bar' }, picker, h('span', { class: 'spacer' }), edit,
    needs('owner', iconButton('plus', t('db_add'), () => change(null), 'db-add')), iconButton('refresh', t('db_refresh'), () => refresh(), 'db-refresh'),
    openLarge ? iconButton('maximize', t('db_large'), openLarge, 'db-open-large') : null);
  const segTables = seg(t('db_tables'), () => show(table ? 'table' : 'tables'));
  const segQuery = needs('editor', seg(t('db_query'), () => show('query')));
  const nav = h('div', { class: 'db-nav' }, h('div', { class: 'segmented-buttons', role: 'group', 'aria-label': t('db_view') }, segTables, segQuery), h('span', { class: 'spacer' }), mode);

  const filter = h('input', { type: 'search', class: 'db-filter', placeholder: t('db_filter'), 'aria-label': t('db_filter'), spellcheck: 'false', autocapitalize: 'off', oninput: () => paintTables() });
  const list = h('div', { class: 'db-list' });
  const side = h('div', { class: 'db-side' }, filter, list);
  const tablePane = h('div', { class: 'db-pane db-table' });

  const sql = h('textarea', { class: 'db-sql', rows: '5', 'aria-label': t('db_sql'), placeholder: 'SELECT …', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off' });
  const runButton = button(t('db_run'), null, () => run(), 'primary db-run');
  const cancelButton = button(t('cancel'), null, () => running?.abort(), 'db-cancel');
  const output = h('div', { class: 'db-output' });
  const queryPane = h('div', { class: 'db-pane db-query' }, sql, h('div', { class: 'db-actions' }, runButton, cancelButton, h('span', { class: 'field-hint', text: t('db_sqlHint') })), output);

  const main = h('div', { class: 'db-main' }, side, tablePane, queryPane);
  const note = h('div', { class: 'db-note' });
  const el = h('div', { class: 'db-view' + (large ? ' is-large' : '') }, bar, nav, main, note);
  container.append(el);

  const connection = () => state?.connections.find((c) => c.id === mem.connection) || null;
  const body = (extra) => ({ ws, id: mem.connection, ...extra });
  const message = (text, cls = 'muted') => h('p', { class: 'db-message ' + cls, text });
  const problem = (e) => h('p', { class: 'form-error db-problem', role: 'alert', text: sayError(e) });

  // One thing is loaded at a time: asking for another ends the last.
  async function load(path, extra) {
    looking?.abort();
    const mine = looking = new AbortController();
    try { return await post(path, body(extra), { signal: mine.signal }); } finally { if (looking === mine) looking = null; }
  }
  const stale = (e) => e?.name === 'AbortError';

  // ---- connections ------------------------------------------------------------------------

  async function start() {
    const id = ws;
    note.replaceChildren(message(t('db_loading')));
    try {
      const next = await get('db', { ws: id }, { timeout: 30000 });
      if (dead || id !== ws) return;
      state = next;
    } catch (e) {
      if (dead || id !== ws) return;
      state = null;
      paint();
      note.replaceChildren(problem(e));
      return;
    }
    if (!connection()) mem.connection = state.connections[0]?.id || null;
    paint();
    if (connection()) loadTables();
  }
  function choose(id) {
    running?.abort();
    mem.connection = id;
    mem.show = mem.show === 'table' ? 'tables' : mem.show;
    tables = table = answer = null;
    filter.value = '';
    paint();
    loadTables();
  }
  async function change(existing) {
    if (!state) return;
    const at = ws;
    const saved = await connectionDialog(ws, state.engines, existing);
    if (!saved || dead || at !== ws) return;
    if (saved !== 'removed') mem.connection = saved.id;
    tables = table = answer = null;
    if (mem.show === 'table') mem.show = 'tables';
    start();
  }
  function refresh() {
    if (!connection()) { start(); return; }
    loadTables();
    if (mem.show === 'table' && table) open(table.table, table);
  }

  // ---- tables ------------------------------------------------------------------------------------

  let tablesSeq = 0;
  async function loadTables() {
    const seq = ++tablesSeq;
    tablesError = null;
    if (!tables) paintTables();
    try {
      const found = await post('db/tables', body());
      if (dead || seq !== tablesSeq) return;
      tables = found.tables;
    } catch (e) {
      if (dead || seq !== tablesSeq) return;
      tables = null;
      tablesError = e;
    }
    paintTables();
  }
  function paintTables() {
    if (tablesError) { list.replaceChildren(problem(tablesError)); return; }
    if (!tables) { list.replaceChildren(message(t('db_loading'))); return; }
    const found = filterTables(tables, filter.value);
    if (!found.length) { list.replaceChildren(message(t(tables.length ? 'db_noMatch' : 'db_noTables'))); return; }
    list.replaceChildren(...found.map((x) => h('button', { type: 'button', class: 'db-item', 'aria-current': sameTable(x, table?.table) ? 'true' : null, onclick: () => open(x) },
      h('span', { class: 'db-item-name', text: x.schema && x.schema !== 'public' ? tableName(x) : x.name }), x.kind === 'view' ? h('span', { class: 'db-item-kind', text: t('db_viewKind') }) : null)));
  }

  async function open(which, before = null) {
    const mine = table = { table: which, structure: null, order: before?.order || [], chosen: !!before?.chosen, offset: before?.offset || 0, result: null, error: null, face: before?.face || 'rows' };
    show('table');
    paintTables();
    try {
      mine.structure = await load('db/table', { schema: which.schema, name: which.name });
      if (table !== mine) return;
      if (!mine.chosen) mine.order = firstOrder(mine.structure.columns);
      paintTable();
      await page(mine.offset);
    } catch (e) {
      if (dead || stale(e) || table !== mine) return;
      mine.error = e;
      paintTable();
    }
  }
  async function page(offset) {
    const mine = table;
    mine.offset = offset;
    mine.error = null;
    tablePane.classList.add('is-loading');
    try {
      mine.result = await load('db/rows', { schema: mine.table.schema, name: mine.table.name, order: mine.order, offset, limit: PAGE });
    } catch (e) {
      if (stale(e)) return;
      mine.error = e;
    }
    if (!dead && table === mine) paintTable();
  }
  function sortBy(column) {
    const next = nextOrder(table.order, column, table.chosen);
    table.chosen = !!next;
    table.order = next || firstOrder(table.structure.columns);
    page(0);
  }

  function structureOf({ columns, indexes }) {
    const row = (...cells) => h('tr', {}, cells.map((text) => h('td', { text })));
    const head = (...names) => h('thead', {}, h('tr', {}, names.map((name) => h('th', { scope: 'col' }, h('div', { class: 'db-sort', text: name })))));
    return h('div', { class: 'db-scroll', tabindex: '0' },
      h('table', { class: 'db-grid' }, head(t('db_colName'), t('db_colType'), t('db_colNotes'), t('db_colDefault')),
        h('tbody', {}, columns.map((c) => row(c.name, c.type, [c.pk && t('db_pk'), c.notNull && t('db_notNull')].filter(Boolean).join(', '), c.default ?? '')))),
      h('h3', { class: 'db-h', text: t('db_indexes') }),
      indexes.length ? h('table', { class: 'db-grid' }, h('tbody', {}, indexes.map((i) => row(i.name, i.columns.join(', '), i.primary ? t('db_pk') : i.unique ? t('db_unique') : '')))) : message(t('db_noIndexes')));
  }

  function paintTable() {
    tablePane.classList.remove('is-loading');
    if (!table) { tablePane.replaceChildren(message(t('db_pickTable'))); return; }
    const { table: which, structure, result, error, face, offset } = table;
    const onRows = face === 'rows';
    const faces = [seg(t('db_rows'), () => { table.face = 'rows'; paintTable(); }), seg(t('db_structure'), () => { table.face = 'structure'; paintTable(); })];
    press(faces[0], onRows);
    press(faces[1], !onRows);
    const tools = h('div', { class: 'db-tools' },
      h('div', { class: 'segmented-buttons', role: 'group', 'aria-label': tableName(which) }, faces), h('span', { class: 'spacer' }),
      needs('editor', iconButton('edit', t('db_queryTable'), () => { sql.value = selectOf(connection().engine, which); keepSql(); show('query'); sql.focus(); }, 'db-to-query')),
      onRows ? needs('editor', iconButton('download', t('db_csv'), (e) => exportCsv(e.currentTarget, which.name, { schema: which.schema, name: which.name, order: table.order }), 'db-csv')) : null,
      structure ? needs('editor', iconButton('agent', t('db_send'), () => send(table.face === 'rows' && table.result ? resultText(connection(), `table ${tableName(which)}`, table.result) : schemaText(connection(), which, structure)), 'db-send')) : null);
    const parts = [h('div', { class: 'db-head' }, iconButton('left', t('db_back'), () => { show('tables'); }, 'db-back'), h('h2', { class: 'db-h', text: tableName(which) })), tools];
    if (error) parts.push(problem(error));
    else if (!structure || (onRows && !result)) parts.push(message(t('db_loading')));
    else if (!onRows) parts.push(structureOf(structure));
    else {
      parts.push(grid(result, { order: table.order, press: sortBy }));
      const prev = iconButton('left', t('db_prev'), () => page(Math.max(0, offset - PAGE)), 'db-prev');
      const next = iconButton('right', t('db_next'), () => page(offset + PAGE), 'db-next');
      prev.disabled = !offset;
      next.disabled = !result.truncated;
      parts.push(h('div', { class: 'db-pager' }, prev, h('span', { role: 'status', text: result.rows.length ? t('db_range', { from: number(offset + 1), to: number(offset + result.rows.length) }) : t('db_noRows') }), next));
    }
    tablePane.replaceChildren(...parts);
  }

  // ---- a statement ------------------------------------------------------------------------------------

  const keepSql = () => { if (mem.connection) mem.sql[mem.connection] = sql.value; };
  async function run() {
    if (running || !connection()) return;
    const mine = running = new AbortController();
    const text = sql.value;
    answer = null;
    paintAnswer();
    try {
      const result = await post('db/query', body({ sql: text }), { signal: mine.signal });
      if (running === mine) answer = { sql: text, result };
    } catch (e) {
      if (running === mine) answer = { sql: text, error: e };
    }
    if (running === mine) running = null;
    if (!dead) paintAnswer();
  }
  function paintAnswer() {
    runButton.disabled = !!running;
    cancelButton.hidden = !running;
    if (running) { output.replaceChildren(message(t('db_running'))); return; }
    if (!answer) { output.replaceChildren(); return; }
    if (answer.error) { output.replaceChildren(stale(answer.error) ? message(t('db_cancelled')) : problem(answer.error)); return; }
    const { result, sql: text } = answer;
    const ms = number(result.ms);
    const said = !result.columns.length ? (result.changes === null ? t('db_done', { ms }) : t('db_changed', { n: number(result.changes), ms }))
      : t(result.truncated ? 'db_gotFirst' : 'db_gotRows', { n: number(result.rows.length), ms });
    output.replaceChildren(h('div', { class: 'db-said' }, h('p', { class: 'db-status', role: 'status', text: said }),
      result.columns.length ? [iconButton('download', t('db_csv'), (e) => exportCsv(e.currentTarget, 'result', { sql: text }), 'db-csv'),
        iconButton('agent', t('db_send'), () => send(resultText(connection(), text, result)), 'db-send')] : null),
    ...(result.columns.length ? [grid(result)] : []));
  }

  // ---- out of here -------------------------------------------------------------------------------------------

  async function exportCsv(from, name, what) {
    from.disabled = true;
    try {
      const made = await post('db/export', body(what));
      saveFile(`${name.replace(/[^\p{L}\p{N}_.-]+/gu, '_')}.csv`, made.csv);
      toast(t(made.truncated ? 'db_csvCut' : 'db_csvDone', { n: number(made.rows) }));
    } catch (e) { fail(e); }
    from.disabled = false;
  }
  async function send(text) {
    try { await ctx.sendToAgent(text); toast(t('db_sent')); } catch (e) { fail(e); }
  }

  // ---- what is in front ------------------------------------------------------------------------------------------

  function show(what) {
    keepSql();
    mem.show = what;
    paint();
  }
  function paint() {
    const conn = connection();
    const ready = !!state && !state.off && !!conn;
    bar.hidden = !state || state.off || !state.connections.length;
    nav.hidden = main.hidden = !ready;
    note.hidden = ready;
    if (!ws) note.replaceChildren(message(t('db_noWs')));
    else if (state?.off) note.replaceChildren(message(t('db_offText')));
    else if (state && !conn) {
      note.replaceChildren(h('div', { class: 'db-empty' }, h('h2', { class: 'db-h', text: t('db_emptyTitle') }),
        message(t(!isOwner() ? 'db_emptyShared' : state.scope === 'project' ? 'db_emptyProject' : 'db_emptyWorkspace')),
        isOwner() ? [button(t('db_add'), 'plus', () => change(null), 'primary db-first'), missing(state.engines).map((why) => h('p', { class: 'field-hint', text: why }))] : null));
    }
    if (!ready) return;
    picker.replaceChildren(...state.connections.map((c) => h('option', { value: c.id, text: c.name })));
    picker.value = conn.id;
    picker.title = where(conn);
    mode.textContent = t(conn.writes ? 'db_canWrite' : 'db_readOnly');
    mode.classList.toggle('warn', conn.writes);
    el.dataset.show = mem.show;
    press(segTables, mem.show !== 'query');
    press(segQuery, mem.show === 'query');
    if (sql.value !== (mem.sql[conn.id] || '')) sql.value = mem.sql[conn.id] || '';
    paintTables();
    paintTable();
    paintAnswer();
  }

  sql.addEventListener('input', keepSql);
  sql.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); run(); } });
  // Changed on another screen, or in the other view of this page.
  const off = subscribe('database', async () => {
    if (!ws || dead) return;
    const id = ws;
    const next = await get('db', { ws: id }).catch(() => null);
    if (!next || dead || id !== ws) return;
    const had = mem.connection;
    state = next;
    if (!connection()) mem.connection = state.connections[0]?.id || null;
    if (mem.connection !== had) { tables = table = answer = null; if (mem.show === 'table') mem.show = 'tables'; }
    paint();
    if (connection() && !tables) loadTables();
  });

  function setWorkspace(next) {
    ctx = next;
    const id = ctx.workspace && ctx.workspace.status !== 'creating' ? ctx.workspace.id : null;
    if (id === ws && (state || !id)) { if (!id) paint(); return; }
    running?.abort();
    looking?.abort();
    ws = id;
    mem = memory(ws || '');
    if (mem.show === 'table') mem.show = 'tables';
    state = tables = table = answer = null;
    paint();
    if (ws) start();
  }
  setWorkspace(first);
  return {
    setWorkspace,
    destroy() { dead = true; off(); running?.abort(); looking?.abort(); el.remove(); },
  };
}
