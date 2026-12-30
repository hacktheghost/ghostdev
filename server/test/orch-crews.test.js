'use strict';
// Crews as the user defines them: the role catalogue, templates, validation and CRUD.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const P = require('path');
const { createCrewBox, refusal } = require('./helpers/orch-crew');
const { createRoles } = require('../modules/orchestration/roles');
const { templates, TEMPLATES } = require('../modules/orchestration/templates');

let t, roles, stream;

test.before(async () => {
  t = await createCrewBox('gdcrw-', { GHOSTDEV_DELIVERY: 'off' });
  roles = await t.get('/crews/roles');
  stream = t.app().subscribe();
});
test.after(async () => {
  stream.close();
  await t.cleanup();
});

test('the role catalogue is served as it is', () => {
  const file = require('../data/roles.json');
  assert.deepStrictEqual(roles, file);
  assert.ok(roles.roles.length >= 60);
});

test('every template is built from catalogue roles and can be created', async () => {
  const list = await t.get('/crews/templates');
  const ids = new Set(roles.roles.map((r) => r.id));
  const buildable = TEMPLATES.filter((x) => x.members.every(([role]) => ids.has(role))).map((x) => x.id);
  assert.deepStrictEqual(list.map((x) => x.id), buildable);
  for (const id of ['feature-squad', 'bugfix-pair', 'research-docs', 'quality-8d', 'ma-diligence', 'contract-review']) assert.ok(buildable.includes(id), id);
  for (const template of list) {
    assert.strictEqual(template.members.filter((m) => m.lead).length, 1, template.id);
    for (const m of template.members) {
      assert.ok(ids.has(m.role), `${template.id}: ${m.role}`);
      assert.ok(m.instructions.startsWith(roles.roles.find((r) => r.id === m.role).instructions), `${template.id}: ${m.name}`);
    }
    // As the UI would send it, with an agent this machine has.
    const crew = await t.crew(template.members.map((m) => Object.assign({}, m, { agent: 'fake' })),
      { name: template.name, description: template.description, limits: template.limits });
    assert.deepStrictEqual(crew.members.map((m) => m.name), template.members.map((m) => m.name));
    await t.post('/crews/delete', { id: crew.id });
  }
});

test('without the catalogue, roles are free text and no template is offered', () => {
  const none = createRoles('/nonexistent/roles.json');
  assert.deepStrictEqual(none.all(), { version: 0, domains: [], roles: [] });
  assert.strictEqual(none.title('reviewer'), 'reviewer');
  assert.deepStrictEqual(templates(none), []);
});

test('a template naming a role the catalogue lacks is skipped with a warning', () => {
  const every = new Set(TEMPLATES.flatMap((x) => x.members.map(([role]) => role)));
  const stub = (missing) => ({ get: (id) => (every.has(id) && id !== missing ? { id, instructions: `As ${id}.`, canSpawn: false } : null) });
  assert.deepStrictEqual(templates(stub(null)).map((x) => x.id), TEMPLATES.map((x) => x.id));
  assert.strictEqual(TEMPLATES.length, 9);
  const said = [];
  const real = console.error;
  console.error = (line) => said.push(line);
  try {
    const left = templates(stub('pentester')).map((x) => x.id);
    assert.deepStrictEqual(left, TEMPLATES.map((x) => x.id).filter((id) => id !== 'security-assessment'));
    templates(stub('pentester'));
  } finally { console.error = real; }
  assert.deepStrictEqual(said, ['[crews] template security-assessment skipped: the role catalogue has no pentester']);
});

test('the catalogue is read again when the file changes, and a broken write is ignored', () => {
  const dir = fs.mkdtempSync(P.join(os.tmpdir(), 'gdrol-'));
  const file = P.join(dir, 'roles.json');
  let clock = 1000;
  const write = (text) => {
    fs.writeFileSync(file, text);
    fs.utimesSync(file, ++clock, clock);
  };
  const catalogue = (...ids) => JSON.stringify({ version: 1, domains: [], roles: ids.map((id) => ({ id, name: { en: id.toUpperCase() } })) });
  const mine = createRoles(file);
  assert.deepStrictEqual(mine.all().roles, []);
  write(catalogue('one'));
  assert.deepStrictEqual([mine.title('one'), mine.get('two')], ['ONE', null]);
  write(catalogue('one', 'two'));
  assert.strictEqual(mine.title('two'), 'TWO');
  const said = [];
  const real = console.error;
  console.error = (line) => said.push(line);
  try {
    write('{"roles": [');
    assert.strictEqual(mine.title('two'), 'TWO', 'the last good one stays');
    assert.strictEqual(mine.all().roles.length, 2);
  } finally { console.error = real; }
  assert.strictEqual(said.length, 1, 'said once, not on every read');
  fs.rmSync(file);
  assert.deepStrictEqual(mine.all().roles, []);
  fs.rmdirSync(dir);
});

test('a catalogue role fills what a member does not say, and yields to what it does', async () => {
  const lead = roles.roles.find((r) => r.id === 'lead');
  const review = roles.roles.find((r) => r.id === 'reviewer');
  const crew = await t.crew([
    { role: 'lead', agent: 'fake', lead: true },
    { role: 'reviewer', agent: 'fake' },
    { role: 'reviewer', agent: 'fake' },
    { role: 'reviewer', agent: 'fake', name: 'picky', instructions: 'Only style.', avatar: 'av-7', canSpawn: true },
    { role: 'Data wrangler', name: 'dee', agent: 'fake' }
  ]);
  assert.deepStrictEqual(crew.members.map((m) => m.name), ['Crew lead', 'Code reviewer', 'Code reviewer 2', 'picky', 'dee']);
  const [first, second, , picky, free] = crew.members;
  assert.deepStrictEqual([first.instructions, first.canSpawn, first.avatar], [lead.instructions, true, 'lead']);
  assert.deepStrictEqual([second.instructions, second.canSpawn, second.avatar], [review.instructions, false, 'reviewer']);
  assert.deepStrictEqual([picky.instructions, picky.canSpawn, picky.avatar], ['Only style.', true, 'av-7']);
  assert.deepStrictEqual([free.instructions, free.canSpawn, free.avatar], ['', false, '']);
  assert.deepStrictEqual(crew.limits, { maxActive: 4, maxDepth: 1, maxSpawnsPerMission: 8 });
  assert.deepStrictEqual([crew.projects, crew.paused, crew.approveSpawns], ['all', false, false]);
  await t.post('/crews/delete', { id: crew.id });
});

test('validation names the field and gives a code', async () => {
  const lead = t.member('lead', { lead: true });
  const create = (body) => t.post('/crews/create', Object.assign({ name: 'X', members: [lead] }, body));
  const cases = [
    [{ name: '' }, 'crew.required', 'name'],
    [{ name: 'n'.repeat(61) }, 'crew.tooLong', 'name'],
    [{ members: [] }, 'crew.members', 'members'],
    [{ members: Array.from({ length: 13 }, (_, i) => t.member(`m${i}`, { lead: i === 0 })) }, 'crew.members', 'members'],
    [{ members: [t.member('solo')] }, 'crew.lead', 'members'],
    [{ members: [lead, t.member('two', { lead: true })] }, 'crew.lead', 'members'],
    [{ members: [lead, t.member('Lead')] }, 'crew.nameTaken', 'members.1.name'],
    [{ members: [lead, t.member('human')] }, 'crew.nameReserved', 'members.1.name'],
    [{ members: [lead, { name: 'x', agent: 'fake' }] }, 'crew.required', 'members.1.role'],
    [{ members: [lead, { role: 'free text', agent: 'fake' }] }, 'crew.required', 'members.1.name'],
    [{ members: [t.member('lead', { lead: true, agent: 'nope' })] }, 'crew.agent', 'members.0.agent'],
    [{ members: [t.member('lead', { lead: true, agent: 'shell' })] }, 'crew.agent', 'members.0.agent'],
    [{ members: [t.member('lead', { lead: true, permission: 'root' })] }, 'crew.permission', 'members.0.permission'],
    [{ members: [t.member('lead', { lead: true, instructions: 'x'.repeat(8001) })] }, 'crew.tooLong', 'members.0.instructions'],
    [{ members: [t.member('lead', { lead: 'yes' })] }, 'crew.boolean', 'members.0.lead'],
    [{ limits: { maxActive: 13 } }, 'crew.range', 'limits.maxActive'],
    [{ limits: { maxDepth: 3 } }, 'crew.range', 'limits.maxDepth'],
    [{ limits: { maxSpawnsPerMission: 41 } }, 'crew.range', 'limits.maxSpawnsPerMission'],
    [{ projects: ['zzzzzzzz'] }, 'crew.project', 'projects'],
    [{ projects: 7 }, 'crew.projects', 'projects'],
    [{ projects: [] }, 'crew.projects', 'projects'] // nothing could be assigned to it
  ];
  for (const [body, code, field] of cases) {
    const out = refusal(await create(body), 400, code);
    assert.strictEqual(out.field, field, JSON.stringify(body).slice(0, 80));
  }
  assert.deepStrictEqual(await t.get('/crews'), []);
  refusal(await t.app().api('GET', '/crews/get?id=nope'), 404, 'crew.notFound');
  refusal(await t.post('/crews/update', { id: 'nope' }), 404, 'crew.notFound');
  refusal(await t.post('/crews/delete', { id: 'nope' }), 404, 'crew.notFound');
});

test('create, partial update, delete, events and restart', async () => {
  const crew = await t.squad({ description: 'the usual', projects: [t.project.id] });
  await stream.wait('crew', (c) => c.id === crew.id);
  const renamed = await t.ok(t.post('/crews/update', { id: crew.id, name: 'Renamed', paused: true, limits: { maxActive: 2 } }));
  assert.deepStrictEqual([renamed.name, renamed.paused, renamed.limits.maxActive, renamed.limits.maxDepth], ['Renamed', true, 2, 2]);
  assert.deepStrictEqual(renamed.members, crew.members);
  // Members sent with their ids keep them; new ones get one.
  const members = [crew.members[0], Object.assign({}, crew.members[1], { name: 'maker' }), t.member('docs')];
  const changed = await t.ok(t.post('/crews/update', { id: crew.id, members }));
  assert.deepStrictEqual(changed.members.slice(0, 2).map((m) => m.id), crew.members.slice(0, 2).map((m) => m.id));
  assert.ok(!crew.members.some((m) => m.id === changed.members[2].id));
  await t.restart();
  stream.close();
  stream = t.app().subscribe();
  await t.get('/crews');
  assert.deepStrictEqual(await t.get(`/crews/get?id=${crew.id}`), changed);
  await t.ok(t.post('/crews/delete', { id: crew.id }));
  assert.deepStrictEqual(await t.get('/crews'), []);
});

test('a removed project leaves the crews that named it', async () => {
  const extra = await t.addProject('second');
  const crew = await t.squad({ projects: [t.project.id, extra.id] });
  await t.ok(t.post('/projects/remove', { id: extra.id }));
  assert.deepStrictEqual((await t.get(`/crews/get?id=${crew.id}`)).projects, [t.project.id]);
  await t.ok(t.post('/crews/delete', { id: crew.id }));
});

test('changing crews needs the browser header: an agent token alone cannot', async () => {
  const who = await t.make('outsider');
  for (const path of ['/crews/create', '/crews/update', '/crews/delete', '/crews/assign', '/crews/missions/stop', '/crews/requests/approve']) {
    assert.strictEqual((await t.agent(who, 'POST', path, {})).status, 403, path);
  }
  refusal(await t.agent(who, 'GET', '/agent/crew'), 409, 'crew.noMission');
  refusal(await t.delegate(who, 'builder', 'x'), 409, 'crew.noMission');
  refusal(await t.report(who, 'x'), 409, 'crew.noMission');
});

test('refusals of tasks, messages and fan-out carry codes too', async () => {
  const who = await t.make('coder');
  refusal(await t.post('/tasks/create', { project: t.project.id, title: '' }), 400, 'field.required');
  refusal(await t.post('/tasks/create', { project: 'nope', title: 'x' }), 404, 'project.notFound');
  refusal(await t.post('/tasks/claim', { id: 'nope', ws: who.id }), 404, 'task.notFound');
  const task = await t.ok(t.post('/tasks/create', { project: t.project.id, title: 'x', gate: 'human' }));
  refusal(await t.post('/tasks/update', { id: task.id, status: 'done' }), 409, 'task.needsApproval');
  refusal(await t.post('/tasks/approve', { id: task.id }), 409, 'task.notReview');
  refusal(await t.agent(who, 'POST', '/agent/tasks/done', { id: task.id }), 409, 'task.notClaimed');
  refusal(await t.post('/messages/send', { to: 'human', body: 'x' }), 400, 'message.toHuman');
  refusal(await t.post('/messages/send', { to: 'nope', body: 'x' }), 404, 'workspace.notFound');
  refusal(await t.post('/messages/read', {}), 400, 'message.idsRequired');
  refusal(await t.agent(who, 'POST', '/agent/msg/send', { to: 'nobody', body: 'x' }), 404, 'peer.notFound');
  refusal(await t.post('/fanout/create', { project: t.project.id, prompt: 'x', variants: [] }), 400, 'fanout.variants');
  refusal(await t.post('/fanout/create', { project: t.project.id, prompt: 'x', variants: [{ agent: 'fake' }, { agent: 'nope' }] }), 400, 'agent.invalid');
  refusal(await t.post('/fanout/pick', { id: 'nope' }), 404, 'fanout.notFound');
  refusal(await t.app().api('POST', '/messages/send', { body: 'not json' }), 400, 'request.invalidJson');
  refusal(await t.app().api('GET', '/agent/status', { headers: { 'X-Ghostdev-Agent': 'wrong' } }), 401, 'agent.auth');
});
