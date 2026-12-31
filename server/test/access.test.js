'use strict';
// Sharing with other people (docs/sharing.md): lib/access.js decides by role and by project,
// lib/people.js holds who they are, lib/shared-tty.js is their only way to a terminal.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const { execFile, spawn } = require('child_process');
const auth = require('../lib/auth');
const People = require('../lib/people');
const audit = require('../lib/audit');
const { KINDS, RULES, routesFor } = require('../lib/access');
const { viewerFilter } = require('../lib/shared-tty');
const { connect } = require('../modules/relay/ws');
const { whichSync } = require('../lib/exec');
const { WIN, HOST_BACKEND, assertMode } = require('./helpers/platform');
const { createHarness, waitFor } = require('./helpers/server-harness');
const { needsSqlite, sqlitePath, sqliteExec, sqliteAll } = require('./helpers/databases');

const h = createHarness('gdaccess-');
const STATE = h.env.GHOSTDEV_STATE_DIR;
const CLI = P.join(__dirname, '..', '..', 'bin', 'ghostdev');
const OWNER = 'dani', PASSWORD = 'correct horse battery staple';
const HOUR = 3600 * 1000;
const needsTtyd = (WIN || HOST_BACKEND || !whichSync('ttyd', process.env.PATH)) && 'needs tmux and ttyd';

let offset = 0;
const now = () => Date.now() + offset;
let app, owner, mine, other, ws, foreign, session, foreignSession, task, foreignTask;
let host = 0; // each sign-in from an address of its own, unless a test is about that

const cookieOf = (res) => String((res.headers['set-cookie'] || [])[0] || '').split(';')[0];
const login = (user, password = PASSWORD, address = `203.0.113.${++host % 250}`) => app.api('POST', '/auth/login', { body: { user, password }, headers: { 'X-Forwarded-For': address } });
// As somebody: { get, post, api }
function as(cookie) {
  const api = (method, path, body) => app.api(method, path, { body, headers: { Cookie: cookie } });
  return { cookie, api, get: (path) => api('GET', path), post: (path, body = {}) => api('POST', path, body) };
}
async function invite(user, role, projects = [mine.id], more = {}) {
  const res = await owner.post('/people/invite', Object.assign({ user, role, projects }, more));
  assert.strictEqual(res.status, 200, res.text);
  return res.json;
}
async function join(user, role, projects) {
  const { token } = await invite(user, role, projects);
  const res = await app.api('POST', '/auth/accept', { body: { token, password: PASSWORD } });
  assert.strictEqual(res.status, 200, res.text);
  return Object.assign(as(cookieOf(res)), { user, id: (await owner.get('/people')).json.people.find((p) => p.user === user).id });
}
const gone = (person) => owner.post('/people/remove', { id: person.id });
const denied = (res, code, what) => assert.deepStrictEqual([res.status, res.json && res.json.code], [403, code], `${what}: ${res.status} ${res.text.slice(0, 200)}`);

test.before(async () => {
  await auth.setPassword(STATE, { user: OWNER, password: PASSWORD, scrypt: { N: 1 << 14 } });
  app = await h.boot({ GHOSTDEV_AUTH: 'password', PATH: `${process.env.PATH}${P.delimiter}${sqlitePath()}` }, { authNow: now });
  owner = as(cookieOf(await login(OWNER)));
  h.repo('mine', { 'README.md': 'shared\n', '.env': 'K=1\n' });
  h.repo('other', { 'README.md': 'private\n' });
  const need = async (path, body) => { const res = await owner.post(path, body); assert.strictEqual(res.status, 200, `${path}: ${res.text}`); return res.json; };
  mine = await need('/projects/add', { path: 'mine' });
  other = await need('/projects/add', { path: 'other' });
  const make = async (project) => {
    const made = await need('/workspaces/create', { projectId: project.id, kind: 'main', agent: 'shell' });
    const view = await waitFor(async () => (await owner.get('/workspaces')).json.find((w) => w.id === made.id && w.status === 'ready'), { what: 'the workspace' });
    const s = await waitFor(async () => (await owner.get('/sessions')).json.find((x) => x.workspaceId === made.id), { what: 'its session' });
    return [view, s.name];
  };
  [ws, session] = await make(mine);
  [foreign, foreignSession] = await make(other);
  task = await need('/tasks/create', { project: mine.id, title: 'shared task' });
  foreignTask = await need('/tasks/create', { project: other.id, title: 'private task' });
});
// One of everything a module keeps, in a workspace: published, offered and asked for by its agent,
// given by the owner, and a mission of a crew that is for that project only.
let features = null;
const featured = () => { features = features || (async () => ({ ours: await everything(mine, ws, session), theirs: await everything(other, foreign, foreignSession) }))(); return features; };
async function everything(project, w, s) {
  const need = async (promise) => { const res = await promise; assert.strictEqual(res.status, 200, res.text); return res.json; };
  const token = fs.readFileSync(P.join(STATE, 'run', s, 'env', 'GHOSTDEV_TOKEN'), 'utf8');
  const agent = (path, body) => need(app.api('POST', path, { body, headers: { 'X-Ghostdev-Agent': token, 'X-Ghostdev': '0' } }));
  const made = { ws: w.id, project: project.id, session: s, task: (project === mine ? task : foreignTask).id, agent };
  made.artifact = (await agent('/agent/artifacts/publish', { path: 'README.md' })).id;
  made.offer = (await agent('/agent/files/offer', { paths: ['README.md'], note: `of ${project.name}` })).id;
  made.request = (await agent('/agent/files/request', { what: `a file for ${project.name}` })).id;
  made.drop = await give(owner, { ws: w.id }, 'dropped.txt');
  made.upload = (await need(owner.post('/drops/begin', { ws: w.id, items: [{ path: 'waiting.txt', size: 5 }] }))).id;
  made.crew = (await need(owner.post('/crews/create', { name: `Crew of ${project.name}`, projects: [project.id], members: [{ name: 'lead', role: 'lead', agent: 'fake', lead: true, instructions: 'what only the owner reads' }] }))).id;
  const mission = await need(owner.post('/crews/assign', { crew: made.crew, project: project.id, title: `Mission of ${project.name}`, body: 'Say hello.' }));
  made.mission = mission.id;
  made.company = (await need(owner.post('/companies/create', { name: `Company of ${project.name}`, projects: [project.id], chief: { crew: made.crew }, departments: [{ crew: made.crew, name: 'All', remit: 'everything' }] }))).id;
  await waitFor(async () => (await owner.get('/workspaces')).json.some((x) => x.id === mission.lead && x.status === 'ready'), { what: 'the lead' });
  return made;
}
async function give(person, where, name, text = 'hello') {
  const begun = await person.post('/drops/begin', Object.assign({ items: [{ path: name, size: text.length }] }, where));
  assert.strictEqual(begun.status, 200, begun.text);
  const { id } = begun.json;
  assert.strictEqual((await person.api('PUT', `/drops/chunk?id=${id}&n=0&at=0`, text)).status, 200);
  const done = await person.post('/drops/finish', { id });
  assert.strictEqual(done.status, 200, done.text);
  return id;
}

test.after(async () => { if (app) await app.close(); await h.cleanup(); });

// ---- the table ----

test('every browser route says which role it needs, and the table names no route that is gone', () => {
  const routes = app.server.app.routes().filter((r) => r.kind === 'browser').map((r) => `${r.method} ${r.path}`);
  assert.ok(routes.length > 200);
  assert.deepStrictEqual(routes.filter((r) => !RULES.has(r)), [], 'declare these in lib/access.js');
  assert.deepStrictEqual([...RULES.keys()].filter((r) => !routes.includes(r)), [], 'no such routes');
});

// What a viewer posts, and changes nothing: a ticket to watch, an address to read, what a table holds.
const LOOKS = ['POST /shared/ticket', 'POST /artifacts/open', 'POST /db/tables', 'POST /db/table', 'POST /db/rows'];
test('below the owner every rule says what it is about, and a viewer changes nothing', () => {
  for (const [route, rule] of RULES) {
    if (rule.least === 'owner' || rule.least === 'anybody') continue;
    assert.ok(rule.open || rule.files || rule.q || rule.b, `${route} has no scope`);
    if (rule.least === 'viewer') assert.ok(route.startsWith('GET ') || LOOKS.includes(route), `${route} for a viewer`);
  }
  assert.strictEqual(routesFor('owner'), null);
  assert.ok(!routesFor('viewer').includes('POST /sessions/send') && routesFor('editor').includes('POST /sessions/send'));
});

test('a route nobody declared is the owner\'s', async () => {
  const { createAccess } = require('../lib/access');
  const access = createAccess({ cfg: { stateDir: STATE }, projects: { get: () => null }, workspaces: { get: () => null, list: () => [] } });
  const asked = (role) => access.authorize({ person: { role, projects: [] } }, 'GET', '/brand/new', new URLSearchParams());
  await assert.rejects(asked('viewer'), { status: 403 });
  await assert.rejects(asked('editor'), { status: 403 });
  await assert.rejects(asked('admin'), { status: 403 });
  assert.strictEqual(await asked('owner'), null);
});

test('over the wire: each role is refused every route above it', async () => {
  for (const role of ['viewer', 'editor']) {
    const person = await join(`walk-${role}`, role);
    let count = 0;
    for (const [route, rule] of RULES) {
      if (rule.least !== 'owner' && !(rule.least === 'editor' && role === 'viewer')) continue;
      const [method, path] = route.split(' ');
      denied(await person.api(method, `${path}?ws=${ws.id}&project=${mine.id}&s=${session}`, method === 'GET' ? undefined : { ws: ws.id, id: ws.id, project: mine.id, s: session }), 'auth.role', `${role} ${route}`);
      count += 1;
    }
    assert.ok(count > 100);
    await gone(person);
  }
  // Nothing of that happened.
  assert.ok((await owner.get('/sessions')).json.some((s) => s.name === session));
});

test('over the wire: what is not shared is refused on every route, and so is saying nothing', async () => {
  const person = await join('scoped', 'editor');
  const { ours, theirs } = await featured();
  // An upload is of whoever began it: the owner's own, in a shared workspace, is not theirs either.
  const mineToo = Object.assign({}, ours, { upload: (await person.post('/drops/begin', { ws: ws.id, items: [{ path: 'x', size: 1 }] })).json.id });
  for (const kind of KINDS) assert.ok(typeof mineToo[kind] === 'string' && typeof theirs[kind] === 'string', kind);
  let count = 0;
  for (const [route, rule] of RULES) {
    if (rule.least === 'owner' || (!rule.q && !rule.b)) continue;
    const [method, path] = route.split(' ');
    const ask = (values) => {
      const pairs = Object.entries(values);
      return rule.q ? person.api(method, `${path}?${new URLSearchParams(pairs)}`, method === 'GET' ? undefined : {}) : person.api(method, path, Object.fromEntries(pairs));
    };
    const keys = Object.entries(rule.q || rule.b).map(([key, kind]) => [key, kind === 'any' ? 'ws' : kind.replace('?', '')]);
    denied(await ask({}), 'auth.notShared', `${route} about nothing`);
    // One that is not shared among others that are.
    for (const [wrong] of keys) denied(await ask(Object.fromEntries(keys.map(([key, kind]) => [key, (key === wrong ? theirs : mineToo)[kind]]))), 'auth.notShared', `${route} with ${wrong} of another project`);
    if (rule.b) for (const bad of [[ws.id], { id: ws.id }, 7, true]) denied(await ask(Object.fromEntries(keys.map(([key]) => [key, bad]))), 'auth.notShared', `${route} with ${JSON.stringify(bad)}`);
    count += 1;
  }
  assert.ok(count > 90);
  denied(await person.get(`/drops/state?id=${ours.upload}`), 'auth.notShared', 'what the owner is sending');
  assert.strictEqual((await person.get(`/drops/state?id=${mineToo.upload}`)).status, 200);
  assert.strictEqual((await person.post('/drops/cancel', { id: mineToo.upload })).status, 200);
  denied(await person.post('/messages/send', { to: 'all', body: 'x' }), 'auth.notShared', 'a message to everybody');
  denied(await person.post('/messages/send', { to: 'all', project: other.id, body: 'x' }), 'auth.notShared', 'a message to another project');
  denied(await person.post('/workspaces/create', { projectId: mine.id, kind: 'dir', path: 'other', agent: 'shell' }), 'auth.role', 'a plain folder');
  await gone(person);
});

test('lists and events hold the shared projects only', async () => {
  const person = await join('lists', 'viewer');
  const theirs = (await featured()).theirs;
  const ids = async (path, key) => (await person.get(path)).json.map((x) => x[key]);
  assert.deepStrictEqual(await ids('/projects', 'id'), [mine.id]);
  const all = (await owner.get('/workspaces')).json; // the leads of the missions have theirs
  const own = all.filter((w) => w.projectId === mine.id).map((w) => w.id);
  assert.ok(own.includes(ws.id) && own.length < all.length);
  assert.deepStrictEqual((await ids('/workspaces', 'id')).sort(), own.sort());
  const names = await ids('/sessions', 'workspaceId');
  assert.ok(names.includes(ws.id) && names.every((id) => own.includes(id)));
  assert.ok((await ids(`/tasks?project=${mine.id}`, 'id')).includes(task.id));
  assert.strictEqual((await person.get(`/tasks/get?id=${task.id}`)).json.title, 'shared task');
  assert.strictEqual((await person.get(`/sessions/peek?s=${session}`)).status, 200);
  assert.strictEqual((await person.get(`/git/status?ws=${ws.id}`)).status, 200);
  const stats = (await person.get('/stats')).json;
  assert.strictEqual(stats.filesRw, false);
  for (const key of ['ips', 'tmuxSocket', 'host', 'machine']) assert.strictEqual(stats[key], undefined, key);

  const events = [];
  let raw = '';
  const req = require('http').get({ host: '127.0.0.1', port: app.port, path: '/events', headers: { Cookie: person.cookie } }, (res) => res.on('data', (c) => { raw += c; }));
  req.on('error', () => events.push('closed'));
  req.on('close', () => events.push('closed'));
  await waitFor(() => raw.includes('event: sessions'), { what: 'the first event' });
  await owner.post('/workspaces/update', { id: foreign.id, note: 'secret-note' });
  await owner.post('/tasks/create', { project: other.id, title: 'secret-task' });
  await owner.post('/workspaces/update', { id: ws.id, note: 'public-note' });
  await owner.post('/tasks/create', { project: mine.id, title: 'public-task' });
  await waitFor(() => raw.includes('public-note') && raw.includes('public-task'), { what: 'the shared events' });
  assert.doesNotMatch(raw, /secret-|event: usage/);
  assert.ok(!raw.includes(foreign.id) && !raw.includes(foreignSession));
  for (const kind of ['artifact', 'offer', 'request', 'drop', 'crew', 'mission']) assert.ok(!raw.includes(theirs[kind]), kind);
  // Removed: the stream ends by itself.
  await gone(person);
  await waitFor(() => events.includes('closed'), { what: 'the stream to end' });
});

// ---- what modules keep ----

// The events of a page of theirs, as text.
async function listen(person) {
  const s = { raw: '' };
  const req = require('http').get({ host: '127.0.0.1', port: app.port, path: '/events', headers: { Cookie: person.cookie } }, (res) => res.on('data', (c) => { s.raw += c; }));
  req.on('error', () => {});
  s.close = () => req.destroy();
  await waitFor(() => s.raw.includes('event: sessions'), { what: 'the first event' });
  return s;
}

test('artifacts: a viewer reads those of the shared projects, an editor comments, links stay the owner\'s', async () => {
  const { ours, theirs } = await featured();
  const viewer = await join('art-viewer', 'viewer'), editor = await join('art-editor', 'editor');
  assert.strictEqual((await owner.post('/artifacts/links', { enabled: true })).status, 200);
  const link = (await owner.post('/artifacts/share', { id: ours.artifact })).json;
  const words = await owner.post('/artifacts/comment', { id: ours.artifact, version: 1, text: 'by the owner' });
  const seen = await viewer.get('/artifacts');
  assert.deepStrictEqual(seen.json.artifacts.map((a) => a.id), [ours.artifact]);
  assert.ok(!seen.text.includes(link.path.split('/')[2]) && !seen.text.includes(theirs.artifact));
  assert.deepStrictEqual([seen.json.artifacts[0].links, seen.json.links.enabled], [[], false]);
  assert.deepStrictEqual((await viewer.get(`/artifacts?ws=${foreign.id}`)).json.artifacts, []);
  const { path } = (await viewer.post('/artifacts/open', { id: ours.artifact })).json;
  assert.match((await app.api('GET', `/${path}`)).text, /shared/);
  assert.strictEqual((await viewer.get(`/artifacts/download?id=${ours.artifact}`)).text, 'shared\n');
  denied(await viewer.post('/artifacts/comment', { id: ours.artifact, version: 1, text: 'x' }), 'auth.role', 'a comment of a viewer');

  const stream = await listen(viewer);
  const said = (await editor.post('/artifacts/comment', { id: ours.artifact, version: 1, text: 'by the editor', by: { id: 'x', user: OWNER } })).json;
  await waitFor(() => stream.raw.includes('event: artifacts'), { what: 'the event' });
  stream.close();
  assert.deepStrictEqual((await editor.get('/artifacts')).json.artifacts[0].comments.map((c) => [c.text, c.by]), [['by the owner', undefined], ['by the editor', 'art-editor']]);
  // Theirs they take back, the owner's they do not.
  denied(await editor.post('/artifacts/comment/remove', { id: ours.artifact, comment: words.json.id }), 'artifacts.notYours', 'the owner\'s comment');
  assert.strictEqual((await editor.post('/artifacts/comment/remove', { id: ours.artifact, comment: said.id })).status, 200);
  // The address of a page ends with who asked for it.
  await gone(viewer);
  assert.strictEqual((await app.api('GET', `/${path}`)).status, 404);
  await gone(editor);
});

test('files for agents: an editor gives, answers and fetches in the shared projects, and nowhere else', async () => {
  const { ours, theirs } = await featured();
  const editor = await join('drop-editor', 'editor'), second = await join('drop-second', 'editor');
  const { requests, offers } = (await editor.get('/drops')).json;
  assert.deepStrictEqual([requests.map((r) => r.id), offers.map((o) => o.id)], [[ours.request], [ours.offer]]);
  assert.strictEqual((await editor.get(`/drops/offer?id=${ours.offer}&n=0`)).text, 'shared\n');
  const mineRoot = P.join(app.server.config.filesRoot, 'mine'), otherRoot = P.join(app.server.config.filesRoot, 'other');
  const stream = await listen(second);
  const id = await give(editor, { ws: ws.id }, 'from-editor.txt');
  assert.ok(fs.existsSync(P.join(mineRoot, '.ghostdev', 'inbox', 'from-editor.txt')));
  // Into a folder of the file explorer: theirs only, whatever else the request names.
  await give(editor, { dir: 'mine' }, 'into-folder.txt');
  assert.ok(fs.existsSync(P.join(mineRoot, 'into-folder.txt')));
  for (const where of [{ dir: 'other' }, { dir: 'other', ws: ws.id }, { dir: 'mine/../other' }, { dir: '' }, { dir: P.dirname(STATE) }]) {
    const res = await editor.post('/drops/begin', Object.assign({ items: [{ path: 'x.txt', size: 1 }] }, where));
    assert.ok(res.status >= 400 && res.status < 500, `${JSON.stringify(where)}: ${res.status}`);
  }
  // An upload is of whoever began it.
  const begun = (await editor.post('/drops/begin', { ws: ws.id, items: [{ path: 'half.txt', size: 5 }] })).json.id;
  for (const res of [await second.api('PUT', `/drops/chunk?id=${begun}&n=0&at=0`, 'evil!'), await second.post('/drops/finish', { id: begun }), await second.post('/drops/cancel', { id: begun })]) denied(res, 'auth.notShared', 'the upload of somebody else');
  assert.strictEqual((await editor.post('/drops/cancel', { id: begun })).status, 200);
  // Named to a session: what is theirs, and files of their folders.
  assert.match((await editor.post('/drops/insert', { s: session, id, draft: true })).json.text, /from-editor\.txt/);
  assert.strictEqual((await editor.post('/drops/insert', { s: session, paths: ['mine/README.md'], draft: true })).status, 200);
  assert.ok((await editor.post('/drops/insert', { s: session, paths: ['other/README.md'], draft: true })).status >= 400);
  denied(await editor.post('/drops/insert', { s: session, id: theirs.drop, draft: true }), 'auth.notShared', 'files of another project');
  assert.strictEqual((await editor.post('/drops/decline', { request: ours.request, reason: 'no' })).status, 200);
  assert.strictEqual((await editor.post('/drops/remove', { id })).status, 200);
  await waitFor(() => stream.raw.includes('event: drops'), { what: 'the event' });
  stream.close();
  assert.ok(!fs.existsSync(P.join(mineRoot, '.ghostdev', 'inbox', 'from-editor.txt')));
  assert.deepStrictEqual(fs.readdirSync(otherRoot).filter((n) => n.endsWith('.txt')), []);
  await gone(editor);
  await gone(second);
});

test('databases: a viewer browses what is read only, an editor asks, and nobody else sees a password', { skip: needsSqlite }, async () => {
  const viewer = await join('db-viewer', 'viewer'), editor = await join('db-editor', 'editor');
  const file = P.join(app.server.config.filesRoot, 'mine', 'shop.db');
  sqliteExec(file, "CREATE TABLE items (name TEXT); INSERT INTO items VALUES ('lamp');");
  const save = async (body) => { const res = await owner.post('/db/save', body); assert.strictEqual(res.status, 200, res.text); return res.json.id; };
  const reads = await save({ ws: ws.id, name: 'reads', engine: 'sqlite', file: 'shop.db' });
  const writes = await save({ ws: ws.id, name: 'writes', engine: 'sqlite', file: 'shop.db', writes: true });
  const secret = await save({ ws: ws.id, name: 'far', engine: 'postgres', host: '127.0.0.1', port: 1, database: 'x', user: 'sam', password: 'pg-password' });
  const hidden = await save({ ws: foreign.id, name: 'hidden', engine: 'postgres', host: '127.0.0.1', port: 1, database: 'x', user: 'sam', password: 'pg-password' });
  const list = await viewer.get(`/db?ws=${ws.id}`);
  assert.deepStrictEqual(list.json.connections, [{ id: reads, name: 'reads', engine: 'sqlite', writes: false }, { id: secret, name: 'far', engine: 'postgres', writes: false }]);
  const asked = await editor.get(`/db?ws=${ws.id}`);
  assert.deepStrictEqual(asked.json.connections.map((c) => c.name), ['reads', 'writes', 'far']);
  assert.ok(!asked.text.includes('pg-password'));
  const rows = (person, id, more) => person.post('/db/rows', Object.assign({ ws: ws.id, id, name: 'items' }, more));
  assert.deepStrictEqual((await rows(viewer, reads)).json.rows, [['lamp']]);
  assert.strictEqual((await viewer.post('/db/tables', { ws: ws.id, id: reads })).json.tables[0].name, 'items');
  for (const path of ['/db/tables', '/db/table', '/db/rows']) assert.strictEqual((await viewer.post(path, { ws: ws.id, id: writes, name: 'items' })).status, 404, path);
  // Why it does not answer says where it is: for the editor.
  assert.match((await editor.post('/db/tables', { ws: ws.id, id: secret })).text, /127\.0\.0\.1/);
  const why = await viewer.post('/db/tables', { ws: ws.id, id: secret });
  assert.deepStrictEqual([why.status, why.json.code], [409, 'db.unreachable']);
  assert.doesNotMatch(why.text, /127\.0\.0\.1|sam/);
  denied(await viewer.post('/db/query', { ws: ws.id, id: reads, sql: 'SELECT 1' }), 'auth.role', 'a statement of a viewer');
  // The connection of another project, named with a workspace of this one.
  assert.strictEqual((await rows(editor, hidden)).status, 404);
  assert.strictEqual((await editor.post('/db/query', { ws: ws.id, id: writes, sql: "INSERT INTO items VALUES ('chair')" })).status, 200);
  assert.ok((await editor.post('/db/query', { ws: ws.id, id: reads, sql: "INSERT INTO items VALUES ('table')" })).status >= 400);
  assert.strictEqual(sqliteAll(file, 'SELECT count(*) AS n FROM items')[0].n, 2);
  for (const path of ['/db/save', '/db/test', '/db/remove']) denied(await editor.post(path, { ws: ws.id, id: reads }), 'auth.role', path);
  const stream = await listen(viewer);
  await owner.post('/db/remove', { ws: foreign.id, id: hidden });
  for (const id of [reads, writes, secret]) await owner.post('/db/remove', { ws: ws.id, id });
  await waitFor(() => stream.raw.includes('event: database'), { what: 'the event' });
  stream.close();
  assert.ok(!stream.raw.includes(other.id));
  await gone(viewer);
  await gone(editor);
});

test('crews: a viewer sees the missions of the shared projects, and not what the crews are told', async () => {
  const { ours, theirs } = await featured();
  const viewer = await join('crew-viewer', 'viewer'), editor = await join('crew-editor', 'editor');
  const everywhere = (await owner.post('/crews/create', { name: 'For all', members: [{ name: 'lead', role: 'lead', agent: 'fake', lead: true, instructions: 'what only the owner reads' }] })).json;
  const crews = await viewer.get('/crews');
  assert.deepStrictEqual(crews.json.map((c) => c.id), [ours.crew, everywhere.id]);
  assert.deepStrictEqual(Object.keys(crews.json[0].members[0]).sort(), ['avatar', 'canSpawn', 'id', 'lead', 'name', 'role']);
  assert.ok(!crews.text.includes('what only the owner reads'));
  assert.ok(!(await viewer.get(`/crews/get?id=${ours.crew}`)).text.includes('what only the owner reads'));
  const missions = await viewer.get('/crews/missions');
  assert.deepStrictEqual(missions.json.map((m) => m.id), [ours.mission]);
  assert.deepStrictEqual((await viewer.get(`/crews/missions?project=${other.id}`)).json, []);
  assert.strictEqual((await viewer.get(`/crews/missions/get?id=${ours.mission}`)).json.title, 'Mission of mine');
  assert.ok((await viewer.get(`/crews/missions/activity?id=${ours.mission}`)).json.entries.length > 0);
  for (const person of [viewer, editor]) {
    for (const [path, body] of [['/crews/assign', { crew: ours.crew, project: mine.id, title: 'x' }], ['/crews/missions/stop', { id: ours.mission }], ['/crews/update', { id: ours.crew, name: 'x' }]]) denied(await person.post(path, body), 'auth.role', path);
  }
  // Closing agents: a whole mission is the Owner's; one agent, or one not in use, is for who may end sessions there.
  const lead = (await owner.get(`/crews/missions/get?id=${ours.mission}`)).json.lead;
  for (const person of [viewer, editor]) denied(await person.post('/crews/missions/release', { id: ours.mission, which: 'all' }), 'auth.role', 'a whole mission');
  for (const path of ['/crews/members/release', '/crews/members/wake']) denied(await viewer.post(path, { id: ours.mission, ws: lead }), 'auth.role', path);
  denied(await viewer.get('/sessions/unused'), 'auth.role', 'the list');
  assert.strictEqual((await editor.post('/crews/members/release', { id: ours.mission, ws: lead })).json.code, 'crew.stillNeeded');
  assert.deepStrictEqual((await editor.get('/sessions/unused')).json.sessions, []);
  denied(await editor.post('/sessions/unused/close', { sessions: [session, foreignSession] }), 'auth.notShared', 'a session of another project');
  assert.strictEqual((await editor.post('/sessions/unused/close', { sessions: [session] })).json.skipped[0].reason, 'inUse');
  const stream = await listen(viewer);
  for (const one of [theirs, ours]) assert.strictEqual((await owner.post('/crews/missions/stop', { id: one.mission })).status, 200);
  for (const one of [theirs, ours]) assert.strictEqual((await owner.post('/crews/missions/remove', { id: one.mission })).status, 200);
  await owner.post('/crews/update', { id: ours.crew, description: 'told to all' });
  await waitFor(() => /event: mission-removed/.test(stream.raw) && stream.raw.includes('told to all'), { what: 'the events' });
  stream.close();
  assert.ok(stream.raw.includes('event: mission-activity') && stream.raw.includes(ours.mission));
  assert.ok(!stream.raw.includes(theirs.mission) && !stream.raw.includes(theirs.crew) && !stream.raw.includes('what only the owner reads'));
  await gone(viewer);
  await gone(editor);
});

test('companies: read only, without the owner\'s usage, and only when every project of it is shared', async () => {
  const { ours, theirs } = await featured();
  const viewer = await join('co-viewer', 'viewer'), editor = await join('co-editor', 'editor');
  await owner.post('/companies/message', { id: ours.company, text: 'only for the chief' });
  for (const person of [viewer, editor]) {
    const list = await person.get('/companies');
    assert.deepStrictEqual(list.json.map((c) => c.id), [ours.company]);
    assert.deepStrictEqual([list.json[0].notes, list.json[0].ceilings, list.json[0].budget.meters], [[], null, []]);
    assert.ok(!list.text.includes('only for the chief') && !list.text.includes('what only the owner reads'));
    assert.deepStrictEqual((await person.get(`/companies/cycles?id=${ours.company}`)).json, { cycles: [], digests: [] });
    denied(await person.get(`/companies/get?id=${theirs.company}`), 'auth.notShared', 'another company');
    for (const path of ['/companies/pause', '/companies/resume', '/companies/kill', '/companies/cycle', '/companies/plan/decide', '/companies/message', '/companies/update', '/companies/objectives/save']) {
      denied(await person.post(path, { id: ours.company, company: ours.company }), 'auth.role', path);
    }
  }
  const stream = await listen(viewer);
  await owner.post('/companies/update', { id: theirs.company, purpose: 'not for them' });
  await owner.post('/companies/update', { id: ours.company, purpose: 'for them too' });
  await waitFor(() => stream.raw.includes('for them too'), { what: 'the event' });
  // One more project, which is not shared: nothing of the company is shown any more.
  await owner.post('/crews/update', { id: ours.crew, projects: [mine.id, other.id] });
  await owner.post('/companies/update', { id: ours.company, projects: [mine.id, other.id] });
  assert.deepStrictEqual((await viewer.get('/companies')).json, []);
  await owner.post('/companies/update', { id: ours.company, projects: [mine.id] });
  await owner.post('/crews/update', { id: ours.crew, projects: [mine.id] });
  stream.close();
  assert.ok(!stream.raw.includes('not for them') && !stream.raw.includes(theirs.company) && !stream.raw.includes('only for the chief'));
  await gone(viewer);
  await gone(editor);
});

test('files: the folders of the shared projects, whatever the path says', async () => {
  const person = await join('files', 'editor');
  fs.symlinkSync(P.join(app.server.config.filesRoot, 'other'), P.join(app.server.config.filesRoot, 'mine', 'way-out'), 'junction');
  assert.strictEqual((await person.get('/fs/read?path=mine/README.md')).text, 'shared\n');
  assert.strictEqual((await person.get('/fs/list?path=mine')).status, 200);
  assert.deepStrictEqual((await person.get('/fs/list?path=')).json.entries, []);
  for (const path of ['.', '/', 'other', 'other/README.md', 'mine/../other/README.md', 'mine/way-out/README.md', 'nothing-here', 'mineral']) {
    for (const route of ['/fs/list', '/fs/read']) {
      const res = await person.get(`${route}?path=${encodeURIComponent(path)}`);
      assert.ok(res.status >= 400 && res.status < 500 && !res.text.includes('private'), `${route} ${path}: ${res.status} ${res.text}`);
    }
  }
  // What exists elsewhere is not told apart from what does not.
  assert.strictEqual((await person.get('/fs/read?path=other/README.md')).text, (await person.get('/fs/read?path=other/none')).text);
  assert.strictEqual((await person.post('/fs/create', { path: 'mine', name: 'new.txt' })).status, 200);
  assert.ok((await person.post('/fs/move', { path: 'mine/new.txt', toDir: 'other' })).status >= 400);
  assert.ok((await person.post('/fs/delete', { path: 'mine', recursive: true })).status >= 400);
  assert.ok((await person.post('/fs/rename', { path: 'mine', to: 'taken' })).status >= 400);
  assert.ok(fs.existsSync(P.join(app.server.config.filesRoot, 'mine', 'new.txt')));
  await gone(person);
});

test('a project that holds ghostdev\'s own folder is not shared', async () => {
  const { createAccess } = require('../lib/access');
  const project = { id: 'p1', name: 'home', path: P.dirname(STATE) };
  const access = createAccess({ cfg: { stateDir: STATE }, projects: { get: () => project }, workspaces: { get: () => ({ projectId: 'p1' }), list: () => [] } });
  const view = access.viewOf({ role: 'viewer', projects: ['p1'] });
  assert.deepStrictEqual([access.shareable(project), view.project('p1'), view.ws('w1')], [false, false, false]);
});

test('the company a workspace was made for is named only to whom it is shared with', () => {
  const { RULES, EVENTS } = require('../lib/access');
  const w = { id: 'w1', projectId: 'p1', origin: { mission: 'm1', title: 'Acme: cycle 1', role: 'chief', company: { id: 'c1', cycle: 'y1', name: 'Acme', n: 1 } } };
  const view = (shared) => ({ project: () => true, company: () => shared });
  const { only } = RULES.get('GET /workspaces');
  assert.deepStrictEqual([only([w], view(true)), EVENTS.workspace(w, view(true))], [[w], w]);
  for (const seen of [only([w], view(false))[0], EVENTS.workspace(w, view(false))]) assert.ok(!JSON.stringify(seen).includes('Acme') && seen.origin.company.n === 1);
  assert.strictEqual(w.origin.company.name, 'Acme');
});

// ---- invitations and sessions ----

test('an invitation works once, for a while, and only its hash is kept', async () => {
  const { token, invite: made } = await invite('ana', 'viewer');
  const file = P.join(STATE, People.FILE);
  assert.ok(!fs.readFileSync(file, 'utf8').includes(token));
  assertMode(file, 0o600);
  const seen = await app.api('POST', '/auth/invite', { body: { token } });
  assert.deepStrictEqual([seen.json.user, seen.json.role, seen.json.expires], ['ana', 'viewer', made.expires]);
  assert.strictEqual((await app.api('POST', '/auth/accept', { body: { token, password: 'short' } })).json.code, 'people.password');
  // Twice at the same time: one of them.
  const both = await Promise.all([1, 2].map(() => app.api('POST', '/auth/accept', { body: { token, password: PASSWORD } })));
  assert.deepStrictEqual(both.map((r) => r.status).sort(), [200, 410]);
  const { people, invites } = (await owner.get('/people')).json;
  assert.strictEqual(people.filter((p) => p.user === 'ana').length, 1);
  assert.strictEqual(invites.length, 0);
  assert.ok(!JSON.stringify(people).includes('hash'));
  assert.strictEqual((await app.api('POST', '/auth/invite', { body: { token } })).status, 410);
  // A name is taken once, the owner's too, whatever the capitals.
  for (const user of ['ana', 'ANA', OWNER, 'Dani']) assert.strictEqual((await owner.post('/people/invite', { user, role: 'viewer', projects: [mine.id] })).json.code, 'people.taken');
  await gone({ id: people.find((p) => p.user === 'ana').id });

  const late = await invite('late', 'viewer', [mine.id], { hours: 1 });
  offset += HOUR + 1000;
  assert.strictEqual((await app.api('POST', '/auth/accept', { body: { token: late.token, password: PASSWORD } })).status, 410);
  offset -= HOUR + 1000;
  await owner.post('/people/remove', { id: late.invite.id });
  assert.strictEqual((await app.api('POST', '/auth/accept', { body: { token: late.token, password: PASSWORD } })).status, 410);

  for (const [body, code] of [[{ role: 'owner' }, 'people.role'], [{ role: undefined }, 'people.role'], [{ projects: [] }, 'people.projects'], [{ projects: ['nope'] }, 'project.notFound'],
    [{ hours: 100000 }, 'people.hours'], [{ user: 'a b' }, 'people.user']]) {
    assert.strictEqual((await owner.post('/people/invite', Object.assign({ user: 'x', role: 'viewer', projects: [mine.id] }, body))).json.code, code, JSON.stringify(body));
  }
});

test('a new password: the old one and its sessions stop at once, and a link sets another, once', async () => {
  const ada = await join('ada', 'viewer');
  try {
    assert.strictEqual((await ada.post('/people/reset', { id: ada.id })).status, 403, 'only the owner makes one');
    assert.strictEqual((await owner.post('/people/reset', { id: 'nobody' })).status, 404);
    const first = (await owner.post('/people/reset', { id: ada.id })).json;
    assert.deepStrictEqual([first.invite.user, first.invite.reset, first.invite.person], ['ada', true, ada.id]);
    assert.strictEqual((await ada.get('/projects')).status, 401, 'signed out');
    assert.strictEqual((await login('ada')).status, 401, 'the old password');
    assert.strictEqual((await login('ada', '')).status, 401, 'nor none');
    const people = (await owner.get('/people')).json;
    assert.strictEqual(people.people.find((p) => p.id === ada.id).hasPassword, false);
    assert.ok(!fs.readFileSync(P.join(STATE, People.FILE), 'utf8').includes(first.token), 'only its hash is kept');
    // Another link replaces the one before.
    const { token } = (await owner.post('/people/reset', { id: ada.id, hours: 1 })).json;
    const open = (path, body) => app.api('POST', path, { body, headers: { 'X-Forwarded-For': `203.0.113.${++host % 250}` } });
    assert.strictEqual((await open('/auth/invite', { token: first.token })).status, 410);
    // The role is the one they have when they use it, not the one of the day the link was made.
    assert.strictEqual((await owner.post('/people/update', { id: ada.id, role: 'viewer', projects: [other.id] })).status, 200);
    assert.strictEqual((await open('/auth/invite', { token })).json.reset, true);
    assert.strictEqual((await open('/auth/accept', { token, password: 'short' })).status, 400);
    const entered = await open('/auth/accept', { token, password: 'another long password' });
    assert.strictEqual(entered.status, 200, entered.text);
    assert.deepStrictEqual((await as(cookieOf(entered)).get('/projects')).json.map((p) => p.id), [other.id]);
    assert.strictEqual((await open('/auth/accept', { token, password: 'another long password' })).status, 410, 'once');
    assert.strictEqual((await login('ada')).status, 401);
    assert.strictEqual((await login('ada', 'another long password')).status, 200);
    // It lapses, and goes with the person.
    const late = (await owner.post('/people/reset', { id: ada.id, hours: 1 })).json.token;
    offset += 2 * HOUR;
    assert.strictEqual((await open('/auth/invite', { token: late })).status, 410);
    const last = (await owner.post('/people/reset', { id: ada.id })).json.token;
    await gone(ada);
    assert.strictEqual((await open('/auth/accept', { token: last, password: PASSWORD })).status, 410);
    // From the command line.
    const bob = await join('bob', 'viewer');
    const made = await new Promise((resolve) => execFile(process.execPath, [CLI, 'auth', 'reset', 'bob'], { env: h.env }, (e, stdout, stderr) => resolve(stdout + stderr)));
    const cli = /#invite=([\w-]+)/.exec(made);
    assert.ok(cli, made);
    await waitFor(async () => (await bob.get('/projects')).status === 401, { what: 'the server to notice' });
    assert.strictEqual((await open('/auth/accept', { token: cli[1], password: PASSWORD })).status, 200);
    await gone(bob);
  } finally {
    for (const p of (await owner.get('/people')).json.people) await gone(p);
  }
});

test('another role, other projects, sign out and removal end the sessions at once', async () => {
  const person = await join('eva', 'editor');
  assert.strictEqual((await person.get('/auth/status')).json.role, 'editor');
  const change = async (path, body) => {
    const res = await owner.post(path, Object.assign({ id: person.id }, body));
    assert.strictEqual(res.status, 200, res.text);
    assert.strictEqual((await person.get('/sessions')).status, 401, `${path} left the session alive`);
    Object.assign(person, as(cookieOf(await login('eva'))));
  };
  await change('/people/update', { role: 'viewer' });
  denied(await person.post('/sessions/send', { s: session, text: 'x' }), 'auth.role', 'typing as a viewer');
  await change('/people/update', { projects: [other.id] });
  assert.deepStrictEqual((await person.get('/projects')).json.map((p) => p.id), [other.id]);
  await change('/people/signout', {});
  // Their "everywhere" is theirs alone.
  assert.strictEqual((await person.post('/auth/logout-all')).status, 200);
  assert.strictEqual((await person.get('/sessions')).status, 401);
  assert.strictEqual((await owner.get('/sessions')).status, 200);
  await gone(person);
  assert.strictEqual((await login('eva')).status, 401);
});

test('sessions outlive a restart in a file of their own, and never as the owner\'s', async () => {
  const person = await join('keep', 'viewer');
  await app.close();
  const owners = fs.readFileSync(P.join(STATE, auth.SESSIONS_FILE), 'utf8');
  const others = JSON.parse(fs.readFileSync(P.join(STATE, 'auth-people-sessions.json'), 'utf8'));
  assertMode(P.join(STATE, 'auth-people-sessions.json'), 0o600);
  assert.ok(!owners.includes('person') && Object.values(others.sessions).some((s) => s.person === person.id));
  // One put in the owner's file by mistake is nobody's.
  const mixed = JSON.parse(owners);
  const forged = 'B'.repeat(43);
  mixed.sessions[require('crypto').createHash('sha256').update(forged).digest('hex')] = { created: now(), seen: now(), expires: now() + HOUR, person: person.id };
  fs.writeFileSync(P.join(STATE, auth.SESSIONS_FILE), JSON.stringify(mixed));
  app = await h.boot({ GHOSTDEV_AUTH: 'password' }, { authNow: now });
  assert.strictEqual((await person.get('/auth/status')).json.role, 'viewer');
  assert.strictEqual((await owner.get('/auth/status')).json.role, 'owner');
  assert.strictEqual((await as(`gd_session=${forged}`).get('/sessions')).status, 401);
  await gone(person);
});

test('a file of people that cannot be read lets nobody in and is not written over', async () => {
  const person = await join('broken', 'editor');
  const file = P.join(STATE, People.FILE), good = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, '{ "people": [');
  offset += 2000;
  assert.strictEqual((await person.get('/sessions')).status, 401);
  assert.strictEqual((await owner.post('/people/invite', { user: 'x', role: 'viewer', projects: [mine.id] })).status, 500);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), '{ "people": [');
  // A role nobody knows is no role.
  const odd = JSON.parse(good);
  odd.people.find((p) => p.user === 'broken').role = 'owner';
  fs.writeFileSync(file, JSON.stringify(odd));
  offset += 2000;
  assert.strictEqual((await login('broken')).status, 401);
  fs.writeFileSync(file, good);
  offset += 2000;
  assert.strictEqual((await login('broken')).status, 200);
  await gone(person);
});

test('failures are counted per user as well, known or not, and do not hold up who is known there', async () => {
  offset += 3 * HOUR; // sessions idle for longer than that still live; earlier failures are forgotten
  const person = await join('slow', 'viewer');
  assert.strictEqual((await login('slow', PASSWORD, '198.51.100.250')).status, 200);
  for (const user of ['slow', 'nobody-at-all']) {
    for (let i = 0; i < 10; i++) assert.strictEqual((await login(user, 'wrong wrong', `198.51.100.${++host % 200}`)).status, 401, `${user} ${i}`);
    const held = await login(user, PASSWORD, `198.51.100.${++host % 200}`);
    assert.deepStrictEqual([held.status, held.json.code], [429, 'auth.throttled'], user);
  }
  assert.strictEqual((await login('slow', PASSWORD, '198.51.100.250')).status, 200);
  assert.strictEqual((await login(OWNER)).status, 200);
  await gone(person);
});

test('ttyd is the owner\'s: nginx is told no for everybody else', async () => {
  const person = await join('nginx', 'editor');
  assert.strictEqual((await owner.get('/auth/check')).status, 204);
  assert.strictEqual((await person.get('/auth/check')).status, 403);
  assert.strictEqual((await app.api('GET', '/auth/check')).status, 401);
  await gone(person);
});

test('who did what is written down, without what was typed', async () => {
  const person = await join('noted', 'viewer');
  await person.post('/sessions/send', { s: session, text: 'my-secret-text' });
  await waitFor(() => audit.list(STATE).some((e) => e.user === 'noted' && e.action === 'POST /sessions/send'), { what: 'the entry' });
  const list = (await owner.get('/people/audit')).json;
  const entry = list.find((e) => e.action === 'POST /sessions/send' && e.user === 'noted');
  assert.deepStrictEqual([entry.role, entry.status], ['viewer', 403]);
  assert.ok(list.some((e) => e.action === 'POST /people/invite' && e.user === OWNER && e.about !== null));
  const text = fs.readFileSync(P.join(STATE, audit.FILE), 'utf8');
  assert.doesNotMatch(text, /my-secret-text|correct horse/);
  assertMode(P.join(STATE, audit.FILE), 0o600);
  await gone(person);
});

// ---- terminals ----

test('of what a viewer sends only sizes go on, written again', () => {
  const pass = viewerFilter();
  assert.strictEqual(String(pass('{"columns":100,"rows":30,"AuthToken":"x","more":1}')), '{"columns":100,"rows":30}');
  for (const data of ['0rm -rf /\r', '0', '', '2', '3', '9', '1', '1nonsense', `1${' '.repeat(500)}{}`, '{"columns":1}']) assert.strictEqual(pass(data), null, data);
  assert.strictEqual(String(pass(Buffer.from('1{"columns":90,"rows":99999,"x":"0ls"}'))), '1{"columns":90,"rows":24}');
  // A first message that is input is not taken for one.
  assert.strictEqual(String(viewerFilter()('0touch x\r')), '{"columns":80,"rows":24}');
});

test('the session host shares no terminals', async () => {
  const { registerSharedTty } = require('../lib/shared-tty');
  let handler;
  registerSharedTty((method, path, fn) => { handler = fn; }, { cfg: {}, auth: { enabled: true, onEnd: () => () => {} }, access: {}, sessions: {}, terminal: { ticket() {} }, upgrades: { on: () => () => {} } });
  await assert.rejects(async () => handler({ bodyRead: Buffer.from('{"s":"gw-abcdefgh-1"}') }), { status: 501 });
});

test('a real terminal: an editor types, a viewer only watches, and it ends with the role', { skip: needsTtyd }, async () => {
  const child = spawn(P.join(__dirname, '..', '..', 'config', 'ghostdev-ttyd'), [], { env: Object.assign({}, h.env, { GHOSTDEV_TTYD_PORT: '0' }), stdio: ['ignore', 'ignore', 'pipe'] });
  let said = '';
  child.stderr.on('data', (c) => { said += c; });
  try {
    const port = await waitFor(() => (/Listening on port: (\d+)/.exec(said) || [])[1], { what: 'ttyd' });
    app.server.config.env.GHOSTDEV_TTYD_PORT = port;
    const editor = await join('typing', 'editor'), viewer = await join('watching', 'viewer');
    const ticketOf = async (person, s = session) => (await person.post('/shared/ticket', { s })).json;
    const dial = (ticket, cookie, extra = '') => connect(`ws://127.0.0.1:${app.port}/shared/tty?t=${ticket}${extra}`, { protocols: ['tty'], headers: { cookie } });
    const openAs = async (person, extra) => {
      const { ticket, readOnly } = await ticketOf(person);
      const conn = await dial(ticket, person.cookie, extra);
      const t = { conn, readOnly, text: '', closed: false };
      conn.on('message', (data) => { t.text += String(data); });
      conn.on('close', () => { t.closed = true; });
      conn.send('{"columns":100,"rows":30}');
      return t;
    };
    const file = (name) => P.join(app.server.config.filesRoot, 'mine', name);

    const e = await openAs(editor);
    assert.strictEqual(e.readOnly, false);
    await waitFor(() => e.text.length > 0, { what: 'the editor\'s screen' });
    e.conn.send('0echo made > typed-by-editor; echo seen-by-all\r');
    await waitFor(() => fs.existsSync(file('typed-by-editor')), { what: 'what the editor typed' });

    const v = await openAs(viewer, '&arg=rw&readOnly=false&role=owner');
    assert.strictEqual(v.readOnly, true);
    await waitFor(() => v.text.includes('seen-by-all'), { what: 'the viewer\'s screen' });
    // The page's question whether the connection lives is answered here, and goes no further.
    for (const t of [e, v]) {
      t.conn.send('?');
      await waitFor(() => t.text.includes('?'), { what: 'the echo' });
    }
    // Typing, tmux keys, and a frame made to look like a size.
    for (const data of ['0echo x > typed-by-viewer\r', Buffer.from('0echo x > typed-by-viewer\r'), '0\u0002:run-shell "touch typed-by-viewer"\r', '0\u0002(', '0\u0002d', '1{"columns":90,"rows":25}0echo x > typed-by-viewer\r']) v.conn.send(data);
    e.conn.send('0echo after-the-viewer > second\r');
    await waitFor(() => fs.existsSync(file('second')), { what: 'the editor again' });
    await new Promise((r) => setTimeout(r, 500));
    assert.ok(!fs.existsSync(file('typed-by-viewer')));
    assert.strictEqual(v.closed, false);
    const clients = h.tmux('list-clients', '-F', '#{session_name} #{client_readonly}').trim().split('\n').sort();
    assert.deepStrictEqual(clients, [`${session} 0`, `${session} 1`]);

    // A ticket is for one use, for whoever asked, and for what is shared.
    denied(await viewer.post('/shared/ticket', { s: foreignSession }), 'auth.notShared', 'a terminal of another project');
    denied(await viewer.post('/shared/ticket', { s: 'main' }), 'auth.notShared', 'a personal terminal');
    const once = (await ticketOf(editor)).ticket;
    await assert.rejects(dial(once, viewer.cookie), { status: 403 });
    await assert.rejects(dial(once, editor.cookie), { status: 403 }, 'spent by the attempt above');
    await assert.rejects(dial('nope', editor.cookie), { status: 403 });
    const old = (await ticketOf(editor)).ticket;
    offset += 31000;
    await assert.rejects(dial(old, editor.cookie), { status: 403 });

    // An editor who becomes a viewer loses the terminal that could type.
    await owner.post('/people/update', { id: editor.id, role: 'viewer' });
    await waitFor(() => e.closed, { what: 'the editor\'s terminal to end', timeout: 3000 });
    assert.strictEqual(v.closed, false);
    await gone(viewer);
    await waitFor(() => v.closed, { what: 'the viewer\'s terminal to end', timeout: 3000 });
    await gone(editor);
  } finally { child.kill(); }
});

// ---- the command line ----

test('ghostdev auth: invites, lists, changes and revokes, and a running server follows', async () => {
  const run = (...words) => new Promise((resolve) => execFile(process.execPath, [CLI, 'auth', ...words], { env: h.env }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr })));
  const made = await run('invite', 'cli-user', '--role', 'editor', '--project', 'mine', '--hours', '48');
  assert.strictEqual(made.code, 0, made.stderr);
  assert.match(made.stdout, /every file and program/); // what an editor can really do
  const token = /#invite=([\w-]{43})/.exec(made.stdout)[1];
  offset += 1100;
  const joined = await app.api('POST', '/auth/accept', { body: { token, password: PASSWORD } });
  assert.strictEqual(joined.status, 200, joined.text);
  const person = as(cookieOf(joined));
  assert.match((await run('people')).stdout, /cli-user +editor +mine/);
  assert.strictEqual((await run('role', 'cli-user', 'viewer')).code, 0);
  offset += 1100;
  assert.strictEqual((await person.get('/sessions')).status, 401);
  const again = as(cookieOf(await login('cli-user')));
  assert.strictEqual((await again.get('/auth/status')).json.role, 'viewer');
  assert.strictEqual((await run('revoke', 'cli-user')).code, 0);
  offset += 1100;
  assert.strictEqual((await again.get('/sessions')).status, 401);
  assert.match((await run('audit')).stdout, /cli-user/);
  for (const words of [['invite', 'x', '--role', 'owner', '--project', 'mine'], ['invite', 'x', '--role', 'viewer'], ['invite', 'x', '--role', 'viewer', '--project', 'nope'], ['revoke', 'nobody'], ['role', 'nobody', 'viewer']]) {
    assert.notStrictEqual((await run(...words)).code, 0, words.join(' '));
  }
  // The owner cannot take the name of somebody else.
  await invite('named', 'viewer').then(({ token: t }) => app.api('POST', '/auth/accept', { body: { token: t, password: PASSWORD } }));
  await assert.rejects(auth.setPassword(STATE, { user: 'Named', password: PASSWORD }), /needs another name/);
});
