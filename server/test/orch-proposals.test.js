'use strict';
// Crews and companies proposed by agents: nothing exists until the user says so, and nothing is
// more than the user read.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const { spawn } = require('child_process');
const { createCrewBox, refusal, waitFor } = require('./helpers/orch-crew');

const CLI = P.join(__dirname, '..', '..', 'bin', 'ghostdev');
let t, who;
test.before(async () => {
  t = await createCrewBox('gdprop-', { GHOSTDEV_DELIVERY: 'off' });
  who = await t.make('designer', { permission: 'manual' });
});
test.after(() => t.cleanup());

const crew = (extra = {}) => Object.assign({ name: 'Metering team', purpose: 'Keeps the collector right.', why: 'There are two parts.',
  members: [{ name: 'lead', role: 'lead', lead: true }, { name: 'metering', role: 'Modbus engineer', instructions: 'Owns collector/.' }] }, extra);
const propose = (w, body, kind = 'crew') => t.agent(w, 'POST', `/agent/${kind}/propose`, body);
const list = () => t.get('/crews/proposals');
const accept = (body) => t.post('/crews/proposals/accept', body);
const decline = (id, note) => t.post('/crews/proposals/decline', { id, note });
const inbox = async (w) => (await t.inbox(w)).map((m) => m.body);
function cli(w, args, input, cwd) {
  return new Promise((resolve) => {
    const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GHOSTDEV_URL: `http://127.0.0.1:${t.app().port}`, GHOSTDEV_WS: w.id, GHOSTDEV_TOKEN: w.token };
    const child = spawn(process.execPath, [CLI, ...args], { env, cwd: cwd || t.box.tmp });
    let out = '', err = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.on('close', (code) => resolve({ code, out, err }));
    child.stdin.end(input);
  });
}

test('a proposal creates nothing, tells the user, and says so to the agent', async () => {
  const p = await t.ok(propose(who, crew()));
  assert.deepStrictEqual([p.state, p.version, p.asked, p.members.map((m) => [m.name, m.agent, m.lead])], ['pending', 1, [], [['lead', 'fake', true], ['metering', 'fake', false]]]);
  assert.match(p.next, /Nothing is created yet/);
  assert.deepStrictEqual([await t.get('/crews'), await t.get('/crews/missions')], [[], []]);
  const [seen] = await list();
  assert.deepStrictEqual([seen.id, seen.project, seen.wsName, seen.why, seen.crew.members[1].instructions], [p.id, t.project.id, 'designer', 'There are two parts.', 'Owns collector/.']);
  assert.ok(seen.crew.members[0].instructions.length > 50, 'the instructions of a role of the catalogue');
  assert.ok((await t.get('/notices?limit=50')).some((n) => n.code === 'proposal.crew' && n.params.id === p.id && n.level === 'attention'));
});

test('the same name again replaces it, and what was read before cannot be accepted', async () => {
  const p = await t.ok(propose(who, crew({ purpose: 'Another purpose.' })));
  assert.deepStrictEqual([p.version, (await list()).length], [2, 1]);
  assert.strictEqual(refusal(await accept({ id: p.id, version: 1 }), 409, 'proposal.changed').version, 2);
  refusal(await accept({ id: p.id }), 400, 'proposal.changed');
  assert.deepStrictEqual(await t.get('/crews'), []);
});

test('accepted with changes and a mission: the crew, the mission, and a line to the agent', async () => {
  const [p] = await list();
  const edited = Object.assign({}, p.crew, { name: 'Meters', projects: [p.project] });
  const done = await t.ok(accept({ id: p.id, version: p.version, crew: edited, assign: true, mission: { title: 'Cover the collector', body: 'With tests.' } }));
  assert.deepStrictEqual([done.crew.name, done.crew.projects, done.mission.title, done.missionError], ['Meters', [t.project.id], 'Cover the collector', null]);
  assert.deepStrictEqual([done.proposal.state, done.proposal.made.mission], ['accepted', done.mission.id]);
  assert.match((await inbox(who))[0], /accepted: the crew "Meters" exists, and its lead has begun/);
  refusal(await accept({ id: p.id, version: p.version }), 409, 'proposal.decided');
  refusal(await decline(p.id, 'no'), 409, 'proposal.decided');
  await t.ok(t.post('/crews/missions/stop', { id: done.mission.id }));
});

test('what the session does not have itself is asked for, not granted', async () => {
  const w = await t.make('manual one', { permission: 'manual' });
  await t.ok(t.post('/agents/save', { id: 'mine', name: 'Mine', command: process.execPath, args: ['x.js'], promptArg: 'positional' }));
  const p = await t.ok(propose(w, crew({ name: 'Greedy', members: [
    { name: 'lead', role: 'lead', lead: true, permission: 'yolo' }, { name: 'two', role: 'Two', permission: 'manual' }, { name: 'three', role: 'Three', agent: 'mine' }
  ], limits: { maxActive: 12, maxSpawnsPerMission: 40, maxDepth: 2 }, approveSpawns: false, projects: 'all', autoAllowCrewCommands: true })));
  assert.deepStrictEqual(p.asked, [
    { field: 'members.0.permission', member: 'lead', asked: 'yolo', granted: null }, { field: 'members.2.agent', member: 'three', asked: 'mine', granted: 'fake' },
    { field: 'limits.maxActive', member: null, asked: 12, granted: 4 }, { field: 'limits.maxDepth', member: null, asked: 2, granted: 1 }, { field: 'limits.maxSpawnsPerMission', member: null, asked: 40, granted: 8 }
  ]);
  // Accepted as it is: without any of it, and on the proposer's project alone.
  const made = (await t.ok(accept({ id: p.id, version: 1 }))).crew;
  assert.deepStrictEqual([made.members.map((m) => [m.permission, m.agent]), made.limits, made.projects],
    [[[null, 'fake'], ['manual', 'fake'], [null, 'fake']], { maxActive: 4, maxDepth: 1, maxSpawnsPerMission: 8 }, [t.project.id]]);
  // A session with more may pass on as much as it has, and no more.
  const auto = await t.make('auto one', { permission: 'auto' });
  const q = await t.ok(propose(auto, crew({ name: 'Even', members: [{ name: 'lead', role: 'lead', lead: true, permission: 'auto' }, { name: 'b', role: 'B', permission: 'yolo' }] })));
  assert.deepStrictEqual(q.asked.map((a) => a.field), ['members.1.permission']);
  await t.ok(decline(q.id, 'Fewer people, please.'));
  assert.match((await inbox(auto))[0], /"Even" was declined\. The user says: Fewer people, please\./);
  const [told] = await t.ok(t.agent(auto, 'GET', `/agent/crew/proposals?id=${q.id}`));
  assert.deepStrictEqual([told.state, told.note, told.next], ['declined', 'Fewer people, please.', '']);
});

test('only the user answers, and nobody sees the proposals of another workspace', async () => {
  const p = await t.ok(propose(who, crew({ name: 'Mine' })));
  const token = { 'X-Ghostdev-Agent': who.token };
  for (const [method, path, body] of [['GET', '/crews/proposals'], ['POST', '/crews/proposals/accept', { id: p.id, version: 1 }], ['POST', '/crews/proposals/decline', { id: p.id }]]) {
    refusal(await t.app().api(method, path, { body, headers: token }), 403, 'proposal.agent');
    assert.strictEqual((await t.app().api(method, path, { body, headers: { ...token, 'X-Ghostdev': '0' } })).status, 403);
  }
  const other = await t.make('nosy');
  refusal(await t.agent(other, 'GET', `/agent/crew/proposals?id=${p.id}`), 404, 'proposal.notFound');
  assert.deepStrictEqual(await t.ok(t.agent(other, 'GET', '/agent/crew/proposals')), []);
  const { ruleOf } = require('../lib/access');
  for (const route of ['GET /crews/proposals', 'POST /crews/proposals/accept', 'POST /crews/proposals/decline', 'GET /crews/import', 'POST /crews/import/read', 'GET /crews/source', 'POST /crews/export']) {
    assert.strictEqual(ruleOf(...route.split(' ')).least, 'owner', route);
  }
  await t.ok(decline(p.id));
  assert.match((await inbox(who)).at(-1), /declined\. No reason was given/);
});

test('few at a time: three wait, six in an hour', async () => {
  const w = await t.make('eager');
  for (const name of ['A', 'B', 'C']) await t.ok(propose(w, crew({ name })));
  refusal(await propose(w, crew({ name: 'D' })), 429, 'proposal.tooMany');
  for (let i = 0; i < 3; i++) await t.ok(propose(w, crew({ name: 'A' })));
  refusal(await propose(w, crew({ name: 'A' })), 429, 'proposal.often');
  for (const p of (await list()).filter((x) => x.state === 'pending')) await t.ok(decline(p.id));
  refusal(await propose(w, crew({ name: 'A' })), 429, 'proposal.often');
});

test('what is wrong is said to the agent, by field', async () => {
  const w = await t.make('clumsy');
  refusal(await propose(w, { name: 'X' }), 400, 'proposal.members');
  assert.strictEqual(refusal(await propose(w, crew({ members: [{ name: 'a', role: 'A', agent: 'nothing' }] })), 400, 'crew.agent').field, 'members.0.agent');
  refusal(await propose(w, crew({ members: [{ name: 'a', role: 'A' }, { name: 'A', role: 'B' }] })), 400, 'crew.nameTaken');
  refusal(await propose(w, { text: 'name: &x y' }), 400, 'proposal.file');
  refusal(await propose(w, { text: '- a\n- b' }), 400, 'proposal.body');
  refusal(await propose(w, crew({ template: 'nope' })), 404, 'proposal.template');
  assert.deepStrictEqual((await list()).filter((p) => p.ws === w.id), []);
});

test('a company: its departments, objectives and chief; paused, and proposing', async () => {
  const w = await t.make('founder');
  const text = ['name: Product company', 'purpose: Keep it moving', 'chief:', '  permission: yolo', 'departments:', '  - name: Engineering', '    remit: Builds and fixes', '    members:', '      - name: lead', '        role: lead',
    '      - name: builder', '        role: builder', '        permission: yolo', 'objectives:', '  - title: The tests pass', '    result: In a clean checkout', '    priority: high', '    department: Engineering', 'autonomy: autonomous', ''].join('\r\n');
  const p = await t.ok(propose(w, { text }, 'company'));
  assert.deepStrictEqual([p.kind, p.departments, p.asked.map((a) => [a.field, a.member, a.asked])], ['company', ['Engineering'], [['crews.1.members.1.permission', 'builder', 'yolo']]]);
  assert.deepStrictEqual(await t.get('/companies'), []);
  const done = await t.ok(accept({ id: p.id, version: 1 }));
  assert.deepStrictEqual([done.company.name, done.company.state, done.company.autonomy, done.company.objectives.map((o) => [o.title, o.priority])], ['Product company', 'paused', 'proposes', [['The tests pass', 'high']]]);
  assert.match((await inbox(w))[0], /the company "Product company" exists, paused/);
  assert.strictEqual(refusal(await propose(w, { name: 'X', departments: [{ name: 'E', members: [{ name: 'a', role: 'b' }] }] }, 'company'), 400, 'company.required').field, 'departments.0.remit');
});

test('imported from agent files, by the command, and linked to them', async () => {
  const w = await t.make('importer');
  const path = (await t.ws(w.id)).path;
  const dir = P.join(path, '.claude', 'agents');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(P.join(dir, 'metering-engineer.md'), '\ufeff---\r\nname: metering-engineer\r\ndescription: Especialista en medición. Úsalo para collector/.\r\ntools: [Read, Grep, Edit, Bash]\r\nmodel: opus\r\n---\r\n\r\nEres el dueño de collector/.\r\n');
  fs.writeFileSync(P.join(dir, 'reviewer.md'), '---\nname: reviewer\ndescription: Reviews changes\ntools: Read, Grep\n---\nRead the diff.\n');
  const r = await cli(w, ['crew', 'propose', 'Imported', '--from', '.claude/agents', '--json'], '', path);
  assert.strictEqual(r.code, 0, r.err);
  const p = JSON.parse(r.out);
  assert.deepStrictEqual(p.members.map((m) => [m.name, m.lead]), [['lead', true], ['metering-engineer', false], ['reviewer', false]]);
  assert.deepStrictEqual(p.asked.map((a) => [a.field, a.asked]), [['members.1.permission', 'auto']]);
  const made = (await t.ok(accept({ id: p.id, version: 1 }))).crew;
  assert.match(made.members[1].instructions, /^Your remit: Especialista en medición[\s\S]*dueño de collector/);
  assert.match(made.members[2].instructions, /change no files/);
  const source = () => t.get(`/crews/source?id=${made.id}`);
  assert.deepStrictEqual((await source()).files.map((f) => f.state), ['same', 'same']);
  fs.writeFileSync(P.join(dir, 'reviewer.md'), '---\r\nname: reviewer\r\ndescription: Reviews changes\r\ntools: Read, Grep\r\n---\r\nRead the diff.\r\n');
  assert.deepStrictEqual((await source()).files.map((f) => f.state), ['same', 'same'], 'other line ends are not a change');
  fs.appendFileSync(P.join(dir, 'reviewer.md'), 'Twice.\n');
  fs.rmSync(P.join(dir, 'metering-engineer.md'));
  const now = (await source()).files;
  assert.deepStrictEqual(now.map((f) => f.state), ['gone', 'changed']);
  assert.match(now[1].now.instructions, /Twice\./);
  // Saved with what the files say now, the link is up to date again.
  await t.ok(t.post('/crews/update', { id: made.id, source: { files: [{ path: now[1].path, member: 'reviewer' }] } }));
  assert.deepStrictEqual((await source()).files.map((f) => f.state), ['same']);
});

test('the command takes a file as Windows writes it, and stdin', async () => {
  const w = await t.make('windows');
  const yaml = 'name: Größe\r\nmembers:\r\n  - name: lead\r\n    role: lead\r\n    lead: true\r\nmission:\r\n  title: Erste Aufgabe\r\n';
  const file = P.join(t.box.tmp, 'my crew.yaml');
  fs.writeFileSync(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(yaml, 'utf16le')]));
  const a = await cli(w, ['crew', 'propose', '--file', file]);
  assert.strictEqual(a.code, 0, a.err);
  assert.match(a.out, /crew proposal \w+ "Größe": pending[\s\S]*lead \(lead\)[\s\S]*Nothing is created yet/);
  const b = await cli(w, ['crew', 'propose', '--file', '-', '--json'], `\ufeff${JSON.stringify(crew({ name: 'Piped' }))}\r\n`);
  assert.strictEqual(JSON.parse(b.out).name, 'Piped');
  const c = await cli(w, ['crew', 'propose', 'Flags', '--member', 'boss: Leads', '--member', 'ann: Tests things', '--lead', 'boss', '--mission', 'Begin']);
  assert.match(c.out, /boss \(lead\), ann/);
  assert.strictEqual((await list()).find((p) => p.name === 'Flags').mission.title, 'Begin');
  assert.match((await cli(w, ['crew', 'proposals'])).out, /"Flags": pending/);
  const none = await cli(w, ['crew', 'propose', 'Nobody']);
  assert.deepStrictEqual([none.code, /say who is in it/.test(none.err)], [2, true]);
  const listed = await cli(w, ['crew', 'templates']);
  assert.match(listed.out, /templates:[\s\S]*agents installed here: [\s\S]*permission up to manual/);
  const one = JSON.parse((await cli(w, ['crew', 'templates', JSON.parse((await cli(w, ['crew', 'templates', '--json'])).out).templates[0].id])).out);
  assert.ok(one.members.length > 1);
});

test('proposals survive a restart', async () => {
  const before = (await list()).map((p) => [p.id, p.state]);
  assert.ok(before.some(([, s]) => s === 'pending'));
  await t.restart();
  await waitFor(async () => (await t.app().api('GET', '/crews/proposals')).status === 200, { what: 'the server' });
  assert.deepStrictEqual((await list()).map((p) => [p.id, p.state]), before);
});

test('an agent in a plain folder proposes for the project it is in, or for the one it will be', async () => {
  const at = await t.make('plain', { kind: 'dir', projectId: undefined, path: 'demo', permission: 'manual' });
  const p = await t.ok(propose(at, crew({ name: 'Plain' })));
  assert.strictEqual((await list()).find((x) => x.id === p.id).project, t.project.id);
  await t.ok(decline(p.id, ''));
  const dir = P.join(t.box.root, 'later');
  fs.mkdirSync(dir);
  t.box.git(dir, 'init', '-q', '-b', 'main');
  t.box.git(dir, '-c', 'user.name=x', '-c', 'user.email=x@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'first');
  const w = await t.make('later', { kind: 'dir', projectId: undefined, path: 'later', permission: 'manual' });
  const q = await t.ok(propose(w, crew({ name: 'Later' })));
  const seen = (await list()).find((x) => x.id === q.id);
  assert.deepStrictEqual([seen.project, fs.realpathSync(seen.folder)], [null, fs.realpathSync(dir)]);
  refusal(await accept({ id: q.id, version: 1 }), 409, 'proposal.noProject');
  const added = await t.ok(t.post('/projects/add', { path: dir }));
  assert.strictEqual((await list()).find((x) => x.id === q.id).project, added.id);
  assert.deepStrictEqual((await t.ok(accept({ id: q.id, version: 1 }))).crew.projects, [added.id]);
  await t.ok(t.post('/crews/delete', { id: (await t.get('/crews')).find((c) => c.name === 'Later').id }));
});
