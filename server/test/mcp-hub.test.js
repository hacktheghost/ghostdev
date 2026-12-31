'use strict';
// The MCP hub against a real server and a real MCP program, called as agents call it.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const P = require('path');
const { spawn } = require('child_process');
const { createProjectBox, waitFor } = require('./helpers/orch-harness');
const { buildCommand, checkOptions, BUILTINS } = require('../lib/agents');

const CLI = P.join(__dirname, '..', '..', 'bin', 'ghostdev');
const FAKE = P.join(__dirname, 'helpers', 'fake-mcp.js');
let ctx, app, one, other, log;
const calls = () => { try { return fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch (e) { return []; } };
const saved = (body) => app.post('/mcp-hub/save', body);
const base = () => ({ id: 'fake', command: process.execPath, args: [FAKE], env: { KEY: 'k-12345', FAKE_MCP_LOG: log } });
const hub = () => app.get('/mcp-hub');

test.before(async () => {
  ctx = await createProjectBox('gdmcp-');
  app = ctx.app();
  log = P.join(ctx.box.tmp, 'calls.log');
  one = await ctx.make('one');
  const second = await ctx.addProject('second');
  other = await ctx.make('other', { projectId: second.id });
});
test.after(() => ctx.cleanup());

let n = 0;
async function rpc(ws, method, params) {
  const res = await app.api('POST', '/agent/mcp', { body: { jsonrpc: '2.0', id: ++n, method, params }, headers: { 'X-Ghostdev-Agent': ws.token } });
  assert.strictEqual(res.status, 200, res.text);
  const m = JSON.parse(/^data: (.*)$/m.exec(res.text)[1]);
  assert.strictEqual(m.id, n);
  return m.result || m;
}
// Those of the user's servers: ghostdev's own are in mcp-own-tools.test.js.
const names = async (ws) => (await rpc(ws, 'tools/list')).tools.map((t) => t.name).filter((name) => name.includes('__'));
const call = (ws, name, args = {}) => rpc(ws, 'tools/call', { name: `fake__${name}`, arguments: args });
const said = (r) => r.content[0].text;
const waiting = () => waitFor(async () => (await hub()).waiting[0], { what: 'a call that waits' });

test('a new server is nobody\'s until it says whose, and its secrets are not shown', async () => {
  const res = await ctx.ok(saved(Object.assign(base(), { isNew: true })));
  assert.deepStrictEqual([res.projects, res.changes, res.env, res.error], [[], 'ask', ['KEY', 'FAKE_MCP_LOG'], '']);
  assert.deepStrictEqual(res.tools.map((t) => [t.name, t.reads]), [['read', true], ['write', false], ['plan', false], ['die', true]]);
  assert.ok(!JSON.stringify(await hub()).includes('k-12345'));
  assert.deepStrictEqual(await names(one), []);
  assert.match(said(await call(one, 'read')), /There is no tool/);
  await ctx.ok(saved({ id: 'fake', projects: [ctx.project.id] }));
  assert.deepStrictEqual(await names(one), ['fake__read', 'fake__write', 'fake__plan', 'fake__die']);
  assert.deepStrictEqual(await names(other), []);
  assert.match(said(await call(other, 'read')), /There is no tool/);
});

test('reading runs at once, with the key and without what the server or the session hold', async () => {
  const text = said(await call(one, 'read', { x: 'a' }));
  assert.match(text, /^read \{"x":"a"\} key=k-12345 env=$/);
  assert.strictEqual(calls().at(-1).ws, one.id);
});

test('a change waits for the user: yes once, no, and the same call again', async () => {
  const before = calls().length;
  let answer = call(one, 'write', { x: 'b' });
  let asked = await waiting();
  assert.deepStrictEqual([asked.server, asked.tool, asked.workspaceId, JSON.parse(asked.args)], ['fake', 'write', one.id, { x: 'b' }]);
  assert.strictEqual(calls().length, before);
  await ctx.ok(app.post('/mcp-hub/decide', { id: asked.id, allow: true }));
  assert.match(said(await answer), /^write/);
  answer = call(one, 'write', { x: 'b' }); // the same again is asked again
  asked = await waiting();
  await ctx.ok(app.post('/mcp-hub/decide', { id: asked.id, allow: false, reason: 'not now' }));
  const no = await answer;
  assert.ok(no.isError && /said no.*not now/.test(said(no)));
  assert.strictEqual(calls().length, before + 1);
  assert.deepStrictEqual((await hub()).log.slice(0, 2).map((l) => l.how), ['denied', 'done']);
});

test('a tool that can say what it would do: the plan is shown, the agent cannot approve itself', async () => {
  const listed = (await rpc(one, 'tools/list')).tools.find((t) => t.name === 'fake__plan');
  assert.deepStrictEqual([Object.keys(listed.inputSchema.properties), listed.inputSchema.required], [['x'], ['x']]);
  assert.match(said(await call(one, 'plan', { x: 'c', go: true })), /not for you/);
  assert.strictEqual(said(await call(one, 'plan', { x: 'impossible' })), 'cannot');
  assert.deepStrictEqual((await hub()).waiting, []);
  const answer = call(one, 'plan', { x: 'c' });
  const asked = await waiting();
  assert.strictEqual(asked.preview, 'would do c');
  await ctx.ok(app.post('/mcp-hub/decide', { id: asked.id, allow: true }));
  assert.strictEqual(said(await answer), 'did c');
  assert.deepStrictEqual(calls().at(-1).args, { x: 'c', go: true, by: 'user' });
});

test('what is long is cut and says so', async () => {
  const answer = call(one, 'write', { x: 'y'.repeat(9000) });
  const asked = await waiting();
  assert.match(asked.args, /… \(\+\d+\)$/);
  await ctx.ok(app.post('/mcp-hub/decide', { id: asked.id, allow: false }));
  await answer;
});

test('agents neither set up servers nor answer for the user', async () => {
  const headers = { 'X-Ghostdev-Agent': one.token };
  for (const [method, path] of [['GET', '/mcp-hub'], ['POST', '/mcp-hub/save'], ['POST', '/mcp-hub/decide'], ['POST', '/mcp-hub/remove'], ['POST', '/mcp-hub/check'], ['POST', '/mcp-hub/antigravity']]) {
    assert.strictEqual((await app.api(method, path, { headers, body: method === 'GET' ? undefined : {} })).status, 403, path);
  }
  assert.strictEqual((await app.api('POST', '/agent/mcp', { body: {}, headers: { 'X-Ghostdev-Agent': 'x' } })).status, 401);
  assert.strictEqual((await app.api('GET', '/agent/mcp', { headers })).status, 405);
});

test('changes: never hides them, allow does not ask; a changed server drops what waited', async () => {
  await ctx.ok(saved({ id: 'fake', changes: 'never' }));
  assert.deepStrictEqual(await names(one), ['fake__read', 'fake__die']);
  await ctx.ok(saved({ id: 'fake', changes: 'allow' }));
  assert.match(said(await call(one, 'write', { x: 'd' })), /key=k-12345/); // kept, though nobody sent it again
  await ctx.ok(saved({ id: 'fake', changes: 'ask' }));
  const answer = call(one, 'write', { x: 'e' });
  await waiting();
  await ctx.ok(saved({ id: 'fake', enabled: false }));
  assert.match(said(await answer), /Nothing was done/);
  assert.deepStrictEqual(await names(one), []);
  await ctx.ok(saved({ id: 'fake', enabled: true }));
});

test('a program that ends is started again; one that is not there says so', async () => {
  assert.match(said(await call(one, 'die')), /its program ended/);
  assert.match(said(await call(one, 'read')), /^read/);
  const res = await ctx.ok(saved({ id: 'gone', command: 'no-such-program-here', projects: 'all' }));
  assert.match(res.error, /ENOENT/);
  assert.deepStrictEqual((await names(one)).length, 4);
  await ctx.ok(app.post('/mcp-hub/remove', { id: 'gone' }));
});

test('what cannot be written down', async () => {
  for (const [body, code] of [[{ id: 'Bad id', command: 'x' }, 'id'], [{ id: 'a', command: 'rm -rf' }, 'command'], [{ id: 'a', url: 'http://example.com/mcp' }, 'url'], [{ id: 'a', url: 'https://u:p@example.com' }, 'url'],
    [{ id: 'a', command: 'x', env: { GHOSTDEV_WS: 'z' } }, 'valueName'], [{ id: 'a', command: 'x', env: { A: null } }, 'value'], [{ id: 'a', command: 'x', changes: 'maybe' }, 'changes'], [{ id: 'a', command: 'x', projects: 'some' }, 'projects']]) {
    const res = await saved(body);
    assert.deepStrictEqual([res.status, res.json.code], [400, `mcpHub.${code}`], res.text);
  }
  assert.strictEqual((await saved(Object.assign(base(), { isNew: true }))).status, 409);
});

test('an address: both kinds of answer, and its key goes nowhere else', async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    let text = '';
    req.on('data', (c) => { text += c; });
    req.on('end', () => {
      const m = JSON.parse(text);
      seen.push([m.method, req.headers.authorization, req.headers['mcp-session-id']]);
      if (m.id === undefined) { res.writeHead(202); res.end(); return; }
      const result = m.method === 'initialize' ? { protocolVersion: '2025-06-18' } : m.method === 'tools/list' ? { tools: [{ name: 'far', annotations: { readOnlyHint: true } }] } : { content: [{ type: 'text', text: 'from afar' }] };
      const body = JSON.stringify({ jsonrpc: '2.0', id: m.id, result });
      if (m.method === 'tools/call') { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.end(`: x\n\nevent: message\ndata: ${body}\n\n`); } else { res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 's1' }); res.end(body); }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/mcp`;
  await ctx.ok(saved({ id: 'web', url, headers: { Authorization: 'Bearer z' }, projects: 'all' }));
  assert.strictEqual(said(await rpc(other, 'tools/call', { name: 'web__far' })), 'from afar');
  assert.ok(seen.every(([, auth]) => auth === 'Bearer z') && seen.at(-1)[2] === 's1');
  assert.strictEqual((await saved({ id: 'web', url: url + '2', headers: { Authorization: null } })).status, 400);
  await ctx.ok(app.post('/mcp-hub/remove', { id: 'web' }));
  await new Promise((r) => { server.close(r); server.closeAllConnections(); });
});

test('`ghostdev mcp`: the same over standard input, and nothing outside a session', async () => {
  const run = (env, messages) => new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, 'mcp'], { env: Object.assign({ PATH: process.env.PATH }, env) });
    let text = '';
    child.stdout.on('data', (c) => { text += c; if (text.split('\n').length > messages.filter((m) => m.id).length) child.stdin.end(); });
    child.on('exit', (code) => resolve({ code, out: text.trim().split('\n').map((l) => JSON.parse(l)) }));
    for (const m of messages) child.stdin.write(JSON.stringify(Object.assign({ jsonrpc: '2.0' }, m)) + '\n');
  });
  const ask = [{ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }, { method: 'notifications/initialized' }, { id: 2, method: 'tools/list' }];
  const inside = await run({ GHOSTDEV_URL: `http://127.0.0.1:${app.port}`, GHOSTDEV_WS: one.id, GHOSTDEV_TOKEN: one.token }, [...ask, { id: 3, method: 'tools/call', params: { name: 'fake__read', arguments: {} } }]);
  assert.strictEqual(inside.code, 0);
  assert.strictEqual(inside.out.find((m) => m.id === 2).result.tools.filter((t) => t.name.includes('__')).length, 4);
  assert.match(said(inside.out.find((m) => m.id === 3).result), /^read/);
  assert.deepStrictEqual((await run({}, ask)).out[1].result, { tools: [] });
});

test('sessions get it in a file of their own, never in the arguments', async () => {
  const def = (id) => Object.assign({ path: `/bin/${id}` }, BUILTINS.find((d) => d.id === id));
  const argv = (id, extra) => buildCommand(def(id), checkOptions(def(id), { prompt: 'hi' }), id === 'claude' ? '/s.json' : null, extra).argv;
  assert.deepStrictEqual(argv('claude', { mcpFile: '/m.json' }), ['/bin/claude', '--mcp-config', '/m.json', '--settings', '/s.json', '--', 'hi']);
  assert.deepStrictEqual(argv('qwen', { mcpFile: '/m.json' }), ['/bin/qwen', '--mcp-config', '/m.json', '--prompt-interactive', 'hi']);
  assert.ok(!argv('antigravity', { mcpFile: '/m.json' }).includes('/m.json') && !argv('claude', {}).includes('--mcp-config'));
  const file = (ws) => P.join(app.server.config.stateDir, 'run', ws.session, 'mcp.json');
  const late = await ctx.make('late');
  const { ghostdev } = JSON.parse(fs.readFileSync(file(late), 'utf8')).mcpServers;
  assert.deepStrictEqual([ghostdev.url, ghostdev.headers['x-ghostdev-agent']], [`http://127.0.0.1:${app.port}/agent/mcp`, late.token]);
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(file(late)).mode & 0o777, 0o600);
});

test('a restart keeps the servers, and a project that goes takes its permission along', async () => {
  app = await ctx.restart();
  assert.strictEqual((await names(one)).length, 4);
  const { id } = await ctx.addProject('third');
  await ctx.ok(saved({ id: 'fake', projects: [ctx.project.id, id] }));
  await ctx.ok(app.post('/projects/remove', { id }));
  assert.deepStrictEqual((await hub()).servers[0].projects, [ctx.project.id]);
});
