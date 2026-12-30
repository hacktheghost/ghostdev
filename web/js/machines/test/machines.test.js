import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createLimiter, localId, machineOf, mapAnswer, mapEvent, route } from '../ids.js';
import { hueOf, initialOf, machineRows, sshText, stateKey, unknownSession } from '../model.js';
import strings from '../../i18n/machines.js';

const M = 'mk3v9x2pq', N = 'mzzzzzzz1';

test('ids: only the suffix of a machine counts', () => {
  assert.equal(machineOf(`gw-ab12cd34-1@${M}`), M);
  assert.equal(localId(`gw-ab12cd34-1@${M}`), 'gw-ab12cd34-1');
  for (const id of ['gw-ab12cd34-1', 'me@example', '@' + M, 'a@m123', null, undefined, 7]) assert.equal(machineOf(id), null);
});

test('a request goes where its ids say, without the suffix', () => {
  assert.equal(route('git/status', { ws: 'ab12cd34' }), null);
  assert.equal(route('sessions'), null);
  assert.deepEqual(route('git/diff', { ws: `ab12cd34@${M}`, path: `a@${M}` }), { machine: M, call: 'git/diff', shared: true, query: { ws: 'ab12cd34', path: `a@${M}`, machine: M, call: '/git/diff' }, body: undefined });
  const sent = route('/api/workspaces/create', null, { projectId: `p1p1p1p1@${M}`, prompt: `write to x@${M}`, agent: 'claude' });
  assert.deepEqual(sent.body, { projectId: 'p1p1p1p1', prompt: `write to x@${M}`, agent: 'claude' });
  assert.deepEqual(route('sessions', { machine: M }).query, { machine: M, call: '/sessions' });
  assert.deepEqual(route('workspaces/create', null, { machine: M, projectId: null, path: '.' }).body, { projectId: null, path: '.' });
  assert.deepEqual(route('pastes/insert', null, { s: `g-a@${M}`, ids: [`x1@${M}`, `x2@${M}`] }).body, { s: 'g-a', ids: ['x1', 'x2'] });
  assert.equal(route('checks?project=p1p1p1p1%40' + M).query.project, 'p1p1p1p1');
  // Its own routes, what is not shared, and two machines in one request.
  assert.equal(route('machines/call', { machine: M }), null);
  assert.equal(route('fs/list', { ws: `ab12cd34@${M}` }).shared, false);
  assert.equal(route('sessions/x', { ws: `a@${M}`, s: `b@${N}` }).shared, false);
});

test('answers and events come back with the suffix, and only on ids', () => {
  assert.deepEqual(mapAnswer('sessions', [{ name: 'gw-a-1', workspaceId: 'a', cwd: '/a' }, { name: 'g-x' }], M), [{ name: `gw-a-1@${M}`, workspaceId: `a@${M}`, cwd: '/a' }, { name: `g-x@${M}` }]);
  assert.deepEqual(mapAnswer('workspaces/create', { id: 'a', projectId: null, parentId: 'b', name: 'n', sessions: ['gw-a-1'] }, M), { id: `a@${M}`, projectId: null, parentId: `b@${M}`, name: 'n', sessions: [`gw-a-1@${M}`] });
  assert.deepEqual(mapAnswer('workspaces/terminal', { session: 'gw-a-2' }, M), { session: `gw-a-2@${M}` });
  assert.deepEqual(mapAnswer('chat/steps', { steps: [{ session: 'x' }] }, M), { steps: [{ session: 'x' }] });
  assert.deepEqual(mapAnswer('checks/status', { ws: 'a', checks: [{ id: 'lint', last: { ws: 'a' } }] }, M), { ws: `a@${M}`, checks: [{ id: 'lint', last: { ws: `a@${M}` } }] });
  assert.deepEqual(mapEvent('chat', { s: 'gw-a-1', cursor: 4 }, M), { s: `gw-a-1@${M}`, cursor: 4 });
  assert.deepEqual(mapEvent('git', { ws: 'a' }, M), { ws: `a@${M}` });
  assert.deepEqual(mapEvent('notice', { id: 'n', session: null, workspaceId: 'a', title: 't' }, M), { id: `n@${M}`, session: null, workspaceId: `a@${M}`, title: 't' });
});

test('one machine that hangs leaves connections for the rest', async () => {
  const limited = createLimiter();
  let started = 0;
  const stuck = [];
  for (let i = 0; i < 5; i++) limited(M, () => { started += 1; return new Promise((r) => stuck.push(r)); });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(started, 2);
  assert.equal(await limited(N, async () => 'other'), 'other');
  await assert.rejects(limited(N, async () => { throw new Error('no'); }), /no/);
  stuck.splice(0).forEach((r) => r());
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(started, 4);
});

const open = () => ({ collapsed: new Set(), groups: new Set(), parents: new Set(), archived: false });
const input = (extra) => ({
  machines: [{ id: M, name: 'attic', state: 'online', hue: 1 }, { id: N, name: 'cellar', state: 'offline', reason: 'timeout', hue: 2 }],
  projects: [{ id: 'local1', name: 'here' }, { id: `p1@${M}`, name: 'shop' }],
  workspaces: [{ id: `w1@${M}`, projectId: `p1@${M}`, name: 'till', status: 'ready' }, { id: `w2@${M}`, projectId: null, name: 'notes', status: 'ready' }, { id: `w3@${M}`, projectId: null, name: 'old', status: 'archived' }, { id: 'w9', projectId: 'local1', name: 'mine', status: 'ready' }],
  sessionsOf: (id) => (id === `w1@${M}` ? [{ name: 'x', state: 'perms', attention: 'needs-you' }] : []),
  loose: [{ name: `g-a@${N}`, label: 'a', info: { state: 'unknown' } }, { name: 'g-b', label: 'b' }],
  open: open(), ...extra,
});

test('the sidebar groups by machine, with keys of their own and nothing of this one', () => {
  const rows = machineRows(input());
  assert.deepEqual(rows.map((r) => [r.key, r.level]), [[`m:${M}`, 1], [`p:p1@${M}`, 2], [`w:w1@${M}`, 3], [`p:folders@${M}`, 2], [`w:w2@${M}`, 3], [`a:${M}`, 2], [`m:${N}`, 1], [`s:g-a@${N}`, 2]]);
  assert.deepEqual([rows[0].state, rows[0].count, rows[0].note], ['perms', 2, null]);
  assert.deepEqual([rows[6].state, rows[6].note], ['unknown', 'mc_offline_timeout']);
  const shut = open();
  shut.collapsed.add(M);
  assert.deepEqual(machineRows(input({ open: shut })).map((r) => r.key), [`m:${M}`, `m:${N}`, `s:g-a@${N}`]);
  shut.collapsed = new Set([`folders@${M}`]);
  assert.ok(!machineRows(input({ open: shut })).some((r) => r.key === `w:w2@${M}`));
  assert.deepEqual(machineRows(input({ filter: 'till' })).map((r) => r.key), [`m:${M}`, `p:p1@${M}`, `w:w1@${M}`]);
});

test('an unknown state claims nothing', () => {
  const s = unknownSession({ name: 'a', state: 'perms', attention: 'needs-you', detail: 'rm', agent: 'claude' });
  assert.deepEqual([s.state, s.attention, s.detail, s.agent], ['unknown', null, '', 'claude']);
  assert.equal(unknownSession(s), s);
  assert.equal(initialOf(' ñandú'), 'Ñ');
  assert.notEqual(hueOf(0), hueOf(1));
});

test('every text in four languages with the same values; every state, code and key used has one', () => {
  const vars = (text) => (text.match(/\{\w+\}/g) || []).sort().join();
  for (const [key, row] of Object.entries(strings)) {
    assert.equal(row.length, 4, key);
    for (const text of row) assert.ok(text && vars(text) === vars(row[0]), `${key}: ${text}`);
  }
  for (const [state, reasons] of Object.entries({ online: [''], connecting: [''], asleep: [''], offline: ['unreachable', 'timeout', 'name', 'tls', 'gateway', 'silent'], refused: ['revoked', 'closed', 'other'], blocked: ['proxy'], incompatible: ['older', 'newer', ''] })) {
    for (const reason of reasons) assert.ok(strings[stateKey({ state, reason })], `${state} ${reason}`);
  }
  const root = new URL('../../../../', import.meta.url);
  const server = ['server/modules/machines.js', 'server/modules/machines/link.js', 'server/modules/machines/ssh-jobs.js'].map((f) => fs.readFileSync(new URL(f, root), 'utf8')).join('');
  // The insecure address is asked about, not told; a bad ticket is the terminal's business.
  for (const [, code] of server.matchAll(/'machine\.(\w+)'/g)) assert.ok(['insecure', 'badTicket'].includes(code) || strings['mc_e_' + code], code);
  for (const f of ['machines/index.js', 'machines/dialog.js', 'machines/ssh.js', 'workspaces/new-dialog.js', 'app/commands.js', 'panels/ctx.js', 'panels/info.js']) {
    for (const [, key] of fs.readFileSync(new URL('web/js/' + f, root), 'utf8').matchAll(/t\('(mc_\w+)'/g)) assert.ok(strings[key], `${f}: ${key}`);
  }
});

test('every reason and step of a machine added by SSH has its words', () => {
  const read = (f) => fs.readFileSync(new URL('../../../../server/modules/machines/' + f, import.meta.url), 'utf8');
  const code = ['ssh.js', 'ssh-tunnel.js', 'ssh-jobs.js'].map(read).join('\n');
  const reasons = new Set([...code.matchAll(/(?:'(?:attention|offline)', |reason: )'(\w+)'/g)].map((m) => m[1]).filter((r) => !['attention', 'offline', 'refused'].includes(r)));
  for (const more of ['nodeOld', 'tmux', 'script', 'newer', 'older', 'tooMany']) reasons.add(more);
  assert.ok(reasons.size > 18, [...reasons].join());
  for (const r of reasons) assert.ok(!/^mc_/.test(sshText(r)) && !/\{(?!version|max|name)/.test(sshText(r)), r);
  assert.equal(stateKey({ state: 'attention', reason: 'auth' }), 'mc_attention');
  const steps = /const STEPS = \[(.*?)\]/.exec(code)[1].match(/\w+/g);
  for (const s of steps) assert.ok(strings['mc_step_' + s], s);
  for (const s of ['waiting', 'running', 'done', 'failed', 'asking']) assert.ok(strings['mc_is_' + s], s);
});
