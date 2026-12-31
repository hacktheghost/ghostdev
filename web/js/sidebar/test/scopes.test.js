// Each thing in its scope: what the user made, plain sessions, missions, companies.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildSidebar } from '../model.js';
import { buildScopes } from '../scopes.js';
import { machineRows } from '../../machines/model.js';
import { isAgents, isUsers, partOf, scopeOf, whereOf } from '../../workspaces/scope.js';
import strings from '../../i18n/scopes.js';

const NOW = 1e12, HOUR = 3600e3;
const ASKS = { state: 'busy', attention: 'needs-you' }, BUSY = { state: 'busy' };
const mine = (id, extra = {}) => ({ id, name: id, projectId: 'p', status: 'ready', created: 1, ...extra });
const agent = (id, mission, role = 'member', extra = {}) => mine(id, { origin: { mission, title: 'Mission ' + mission, crew: 'k', crewName: 'Crew', name: id, role, company: null }, ...extra });
const inCompany = (id, mission, role, cycle, n, extra = {}) => { const w = agent(id, mission, role, extra); w.origin.company = { id: 'acme', cycle, name: 'Acme', n }; return w; };
const mission = (id, status, more = {}) => ({ id, title: 'Mission ' + id, status, crewName: 'Crew', project: 'p', createdAt: NOW - HOUR, updatedAt: NOW - HOUR, members: [], requests: [], ...more });
const company = (more = {}) => ({ id: 'acme', name: 'Acme', state: 'running', createdAt: 1, objectives: [], departments: [], budget: { active: 1 }, cycle: null, ...more });
const build = (workspaces, more = {}) => {
  const { sessions = {}, ...rest } = more;
  return buildScopes({ workspaces: workspaces.filter(isAgents), sessionsOf: (id) => sessions[id] || [], roleText: (m, o) => o.role, now: NOW, ...rest });
};
const keys = (rows) => rows.map((r) => `${r.level} ${r.key}`);

test('whose a workspace is: its origin says it, the user has the last word', () => {
  assert.deepEqual([mine('a'), agent('b', 'm'), inCompany('c', 'm', 'chief', 'y', 1), agent('d', 'm', 'member', { adopted: true })].map(scopeOf), ['workspaces', 'missions', 'companies', 'workspaces']);
  assert.equal(partOf(mine('a')), null);
  assert.equal(whereOf(agent('d', 'm', 'member', { adopted: true })), '', 'kept: it lives with the user\'s');
  assert.match(partOf(agent('b', 'm')).title, /Mission m.*Crew/);
  assert.equal(partOf(inCompany('c', 'm', 'chief', 'y', 3)).name, 'Acme · Cycle 3');
  assert.match(partOf({ ...inCompany('c', 'm', 'lead', 'y', 3), origin: { ...inCompany('c', 'm', 'lead', 'y', 3).origin, company: { id: 'x', name: null, n: 3 } } }).name, /^A company · /, 'not shared: no name');
});

test('a mission under way: its lead, whom it started and their helpers, and nothing of the user\'s', () => {
  const list = [mine('mine'), agent('helper', 'm', 'helper', { parentId: 'dev' }), agent('dev', 'm', 'member', { parentId: 'lead' }), agent('lead', 'm', 'lead'), agent('kept', 'm', 'member', { adopted: true, parentId: 'lead' }), mine('child', { parentId: 'lead' })];
  const out = build(list, { missions: [mission('m', 'running', { members: [{ ws: 'dev', name: 'builder', released: { at: 1 } }] })] });
  assert.deepEqual(keys(out.missions.rows), ['1 x:m', '2 w:lead', '3 w:dev', '4 w:helper']);
  assert.deepEqual([out.missions.count, out.missions.rows[2].agent.name, out.missions.rows[2].rest, out.missions.rows[1].rest], [1, 'builder', true, false]);
  const user = buildSidebar({ projects: [{ id: 'p', name: 'P' }], workspaces: list.filter(isUsers), sessionsOf: () => [], loose: [], open: { collapsed: new Set(), groups: new Set(), parents: new Set() } });
  assert.deepEqual(user.workspaces.map((r) => r.key).sort(), ['p:p', 'w:child', 'w:kept', 'w:mine'], 'also what the user made under an agent\'s');
});

test('over: one line; a day later in the history; with something to answer, never', () => {
  const list = [agent('a', 'new', 'lead'), agent('b', 'old', 'lead'), agent('c', 'asks', 'lead'), agent('d', 'gone', 'lead'), agent('e', 'arch', 'lead', { status: 'archived' })];
  const old = { updatedAt: NOW - 48 * HOUR };
  const missions = [mission('new', 'done'), mission('old', 'done', old), mission('asks', 'done', old), mission('arch', 'stopped')];
  const input = { missions, sessions: { c: [ASKS] } };
  let out = build(list, input);
  assert.deepEqual(keys(out.missions.rows).sort(), ['1 h:missions', '1 x:asks', '1 x:new', '2 w:c'], 'what needs the user is open and in sight');
  assert.deepEqual([out.missions.asks, out.missions.first, out.missions.count, out.missions.rows.at(-1).count], [1, { type: 'workspace', id: 'c' }, 2, 3]);
  assert.deepEqual(out.missions.past.sort(), ['a', 'b', 'd'], 'what can be archived');
  out = build(list, { ...input, folds: new Map([['h:missions', true], ['x:arch', true], ['x:new', true]]) });
  assert.deepEqual(keys(out.missions.rows).slice(-5).sort(), ['2 x:arch', '2 x:gone', '2 x:old', '3 a:arch', '1 h:missions'].sort(), 'archived per mission');
  assert.equal(build(list, { ...input, known: false }).missions.rows.some((r) => r.gone), false, 'not over because the list has not come');
  assert.deepEqual(build([], { missions: [mission('empty', 'done')] }).missions.rows, [], 'nothing left of it: the Crews view has it');
});

test('what waits for the user is counted while everything is shut', () => {
  const missions = [mission('m', 'review', { requests: [{}], leadGone: true })];
  const out = build([agent('a', 'm', 'lead')], { missions, sessions: { a: [ASKS] }, folds: new Map([['x:m', false]]) });
  assert.deepEqual([out.missions.rows.length, out.missions.rows[0].asks, out.missions.asks, out.missions.rows[0].state], [1, 4, 4, 'perms']);
  assert.deepEqual(build([], { missions: [mission('m', 'planning', { requests: [{}] })] }).missions.first, { type: 'mission', id: 'm' });
});

test('a company: its cycle, the chief and the missions of that cycle; before that, the earlier ones', () => {
  const list = [inCompany('chief1', 'c1', 'chief', 'y1', 1), inCompany('old', 'm1', 'lead', 'y1', 1), inCompany('chief2', 'c2', 'chief', 'y2', 2), inCompany('lead', 'm2', 'lead', 'y2', 2), inCompany('dev', 'm2', 'member', 'y2', 2, { parentId: 'lead' })];
  const of = (cycle, more) => ({ company: { id: 'acme', cycle, ...more }, updatedAt: NOW - 48 * HOUR });
  const missions = [mission('c1', 'done', of('y1', { chief: true })), mission('m1', 'done', of('y1')), mission('c2', 'done', of('y2', { chief: true })), mission('m2', 'running', of('y2'))];
  const plan = { id: 'y2', n: 2, status: 'proposed', items: [{ state: 'proposed' }] };
  const input = { missions, companies: [company({ cycle: plan })] };
  let out = build(list, input);
  assert.deepEqual(out.missions.rows, [], 'a company\'s mission is not listed twice');
  assert.deepEqual(keys(out.companies.rows), ['1 c:acme', '2 y:y2', '3 w:chief2', '3 x:m2', '4 w:lead', '5 w:dev', '2 h:acme']);
  assert.deepEqual([out.companies.asks, out.companies.first, out.companies.past], [1, { type: 'company', id: 'acme' }, ['chief1', 'old']]);
  out = build(list, { ...input, folds: new Map([['h:acme', true], ['y:y1', true]]) });
  assert.deepEqual(keys(out.companies.rows).slice(6), ['2 h:acme', '3 y:y1', '4 w:chief1', '4 x:m1']);
  out = build(list, { missions, companies: [] });
  assert.deepEqual([out.companies.rows[0].gone, out.companies.rows[0].name], [true, 'Acme'], 'deleted: its workspaces stay under its name');
  assert.deepEqual(build([], { companies: [company()] }).companies.rows.map((r) => [r.key, r.expanded]), [['c:acme', undefined]]);
});

test('a filter finds things in every scope, shut or over, and says under what', () => {
  const list = [agent('lead', 'm', 'lead'), agent('painter', 'm', 'member', { parentId: 'lead' }), agent('z', 'old', 'lead'), inCompany('chief1', 'c1', 'chief', 'y1', 1)];
  const missions = [mission('m', 'running'), mission('old', 'done', { updatedAt: 1, title: 'Paint the wall' })];
  const folds = new Map([['x:m', false]]);
  let out = build(list, { missions, folds, filter: 'paint' });
  assert.deepEqual(keys(out.missions.rows), ['1 x:m', '2 w:lead', '3 w:painter', '1 h:missions', '2 x:old', '3 w:z']);
  assert.equal(out.missions.hits, 2);
  out = build(list, { missions, companies: [company()], folds, filter: 'acme' });
  assert.deepEqual([out.missions.rows.length, keys(out.companies.rows)], [0, ['1 c:acme', '2 h:acme', '3 y:y1', '4 w:chief1']]);
  assert.deepEqual(build(list, { missions, filter: 'nothing' }).missions, { rows: [], count: 1, asks: 0, first: null, hits: 0, past: ['z'], any: true });
});

test('only what is at work, only what needs the user', () => {
  const list = [agent('a', 'one', 'lead'), agent('b', 'one', 'member', { parentId: 'a' }), agent('c', 'two', 'lead')];
  const input = { missions: [mission('one', 'running'), mission('two', 'done')], sessions: { a: [{ state: 'input' }], b: [BUSY] } };
  assert.deepEqual(keys(build(list, { ...input, view: { missions: 'work' } }).missions.rows), ['1 x:one', '2 w:a', '3 w:b']);
  assert.deepEqual(build(list, { ...input, view: { missions: 'needs' } }).missions.rows, []);
  const side = (view, sessions = {}) => buildSidebar({ projects: [{ id: 'p', name: 'P' }], workspaces: [mine('x'), mine('y'), mine('z', { status: 'archived' })], sessionsOf: (id) => sessions[id] || [], loose: [], view, open: { collapsed: new Set(), groups: new Set(), parents: new Set() } });
  assert.deepEqual(side('needs', { y: [ASKS] }).workspaces.map((r) => r.key), ['p:p', 'w:y']);
  assert.deepEqual([side('needs').workspaces, side('needs').archived], [[], []]);
  assert.equal(side('all').archived.length, 1);
});

test('another machine: the same rule inside it, from what its workspaces say', () => {
  const M = 'mk3v9x2pq', at = (w) => ({ ...w, id: w.id + '@' + M, projectId: 'p@' + M });
  const rows = machineRows({ machines: [{ id: M, name: 'Laptop', state: 'online', hue: 1 }], projects: [{ id: 'p@' + M, name: 'P' }], workspaces: [at(mine('w')), at(agent('l', 'm', 'lead'))], sessionsOf: (id) => (id.startsWith('l') ? [BUSY] : []), loose: [], open: { collapsed: new Set(), groups: new Set(), parents: new Set(), folds: new Map() } });
  assert.deepEqual(keys(rows), [`1 m:${M}`, `2 p:p@${M}`, `3 w:w@${M}`, `2 x:m@${M}`, `3 w:l@${M}`]);
  assert.ok(rows.every((r) => !r.gone && !r.live));
});

test('every text in four languages with the same values; every key that is used has one', () => {
  const vars = (text) => (text.match(/\{\w+\}/g) || []).sort().join();
  for (const [key, row] of Object.entries(strings)) {
    assert.equal(row.length, 4, key);
    for (const text of row) assert.ok(text && vars(text) === vars(row[0]), `${key}: ${text}`);
  }
  const web = new URL('../../', import.meta.url);
  for (const f of ['sidebar/index.js', 'sidebar/rows.js', 'sidebar/heads.js', 'sidebar/tidy.js', 'workspaces/scope.js', 'workbench/index.js', 'workbench/states.js', 'topbar/index.js', 'sessions/labels.js']) {
    for (const [, key] of fs.readFileSync(new URL(f, web), 'utf8').matchAll(/'(scp_\w+[a-zA-Z])'/g)) assert.ok(strings[key], `${f}: ${key}`);
  }
  for (const s of ['held', 'starting', 'thinking', 'proposed', 'running', 'closed', 'failed', 'cancelled', 'skipped']) assert.ok(strings['scp_cy_' + s], s);
  const html = fs.readFileSync(new URL('../index.html', web), 'utf8');
  for (const [, key] of html.matchAll(/data-i18n(?:-aria)?="(scp_\w+)"/g)) assert.ok(strings[key], key);
});

test('a session of an agent without a workspace: under Sessions, with its state, and nowhere else', () => {
  const list = [mine('mine'), mine('ds', { projectId: null, kind: 'dir', loose: true, agent: 'deepseek', name: 'DeepSeek', path: '/srv/notes' }), agent('lead', 'm', 'lead')];
  assert.deepEqual([scopeOf(list[1]), isUsers(list[1]), isAgents(list[1]), whereOf(list[1])], ['sessions', false, false, '']);
  const open = { collapsed: new Set(), groups: new Set(), parents: new Set() };
  const side = (more) => buildSidebar({ projects: [], workspaces: [], agents: [list[1]], loose: [{ name: 'g-dev-1', label: 'dev-1', info: BUSY }], sessionsOf: (id) => (id === 'ds' ? [ASKS] : []), open, ...more });
  assert.deepEqual(side().sessions.map((r) => [r.key, r.type, r.level, r.state]), [['w:ds', 'workspace', 1, 'perms'], ['s:g-dev-1', 'session', 1, undefined]]);
  assert.deepEqual([side({ filter: 'notes' }), side({ filter: 'deepseek' }), side({ view: 'needs' })].map((x) => x.sessions.map((r) => r.key)), [['w:ds'], ['w:ds'], ['w:ds']]);
  assert.deepEqual(keys(build(list).missions.rows).filter((k) => /ds/.test(k)), []);
  const there = list.map((w) => ({ ...w, id: w.id + '@mk3v9x2pq', projectId: w.projectId && w.projectId + '@mk3v9x2pq' }));
  const rows = machineRows({ machines: [{ id: 'mk3v9x2pq', name: 'Far', state: 'online' }], projects: [], workspaces: there, loose: [], sessionsOf: () => [], stoppedOf: () => [], roleText: () => '', open: { ...open, folds: new Map() } });
  assert.equal(rows.filter((r) => r.key === 'w:ds@mk3v9x2pq').length, 1, 'once, inside its machine');
});
