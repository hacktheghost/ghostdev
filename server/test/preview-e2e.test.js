'use strict';
/*
 * Preview against the real server: a dev server typed into a workspace terminal is detected and,
 * once the preview port and origin are configured, opened through the proxy's own listener.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const net = require('net');
const http = require('http');
const { createHarness, waitFor } = require('./helpers/server-harness');
const { needsPortScan } = require('./helpers/platform');

const box = createHarness('gdpree-');
test.after(box.cleanup);

const DEV_SERVER = `
  const http = require('http');
  const server = http.createServer((q, r) => r.end('dev server ' + q.url));
  server.on('listening', () => require('fs').writeFileSync(process.argv[2], String(server.address().port)));
  server.on('upgrade', (q, s) => { s.on('error', () => {}); s.end('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\n\\r\\nhi'); });
  server.listen(0, '127.0.0.1');
`;

// A port that is free at this moment. The kernel picks it: a fixed range shared with the other
// test files, which run at the same time, had them take each other's ports (docs/qa/flaky-tests.md).
async function freePort() {
  const probe = http.createServer();
  const port = await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => resolve(probe.address().port));
  });
  await new Promise((r) => probe.close(r));
  return port;
}

// Send an upgrade request and collect everything until the connection ends.
const upgrade = (port, path, cookie) => new Promise((resolve, reject) => {
  const socket = net.connect(port, '127.0.0.1', () => socket.write(`GET ${path} HTTP/1.1\r\nHost: localhost:${port}\r\n` +
    `Upgrade: websocket\r\nConnection: Upgrade\r\n${cookie ? `Cookie: ${cookie}\r\n` : ''}\r\n`));
  let text = '';
  socket.on('data', (c) => { text += c; });
  socket.on('close', () => resolve(text));
  socket.on('error', reject);
  socket.setTimeout(5000, () => socket.destroy());
});

test('a dev server started in a workspace terminal is listed, then opened on the preview origin', { skip: needsPortScan }, async () => {
  let app = await box.boot();
  for (const name of ['front', 'other']) fs.mkdirSync(P.join(box.root, name));
  const create = async (name) => {
    const ws = (await app.post('/workspaces/create', { kind: 'dir', path: name, name })).json;
    return app.status(ws.id, 'ready');
  };
  const front = await create('front');
  const other = await create('other');
  const script = P.join(box.tmp, 'dev-server.js');
  const portFile = P.join(box.tmp, 'port');
  fs.writeFileSync(script, DEV_SERVER);
  await app.post('/sessions/send', { s: front.sessions[0], text: `'${process.execPath}' '${script}' '${portFile}'`, enter: true });
  const port = await waitFor(() => { try { return Number(fs.readFileSync(portFile, 'utf8')); } catch (e) { return 0; } }, { what: 'dev server' });

  // Nothing configured: the port is listed, nothing is proxied.
  const find = async (ws) => (await app.get(`/preview/ports?ws=${ws.id}`)).ports.find((p) => p.port === port);
  const listed = await waitFor(() => find(front), { what: 'the port' });
  assert.strictEqual(listed.address, '127.0.0.1');
  assert.ok(listed.command.includes('dev-server.js'), listed.command);
  assert.strictEqual(listed.url, null);
  assert.strictEqual((await app.get(`/preview/ports?ws=${front.id}`)).proxy, false);
  assert.strictEqual(await find(other), undefined);
  assert.strictEqual((await app.post('/preview/ticket', { ws: front.id, port })).status, 409);
  assert.strictEqual((await app.api('GET', `/preview/${front.id}/${port}/`)).status, 404, 'never on the app origin');
  await app.close();

  const previewPort = await freePort();
  const origin = `http://127.0.0.1:${previewPort}`;
  app = await box.boot({ GHOSTDEV_PREVIEW_PORT: String(previewPort), GHOSTDEV_PREVIEW_ORIGIN: origin });
  const browse = (path, options) => box.request(previewPort, (options && options.method) || 'GET', path, options);
  const opened = await waitFor(async () => { const p = await find(front); return p && p.url && p; }, { what: 'the proxy' });
  assert.strictEqual(opened.url, `${origin}/${front.id}/${port}/`);

  const issued = await app.post('/preview/ticket', { ws: front.id, port });
  assert.strictEqual(issued.status, 200, issued.text);
  const entry = await browse(issued.json.url.slice(origin.length));
  assert.strictEqual(entry.status, 303);
  const cookie = entry.headers['set-cookie'][0].split(';')[0];
  const signedIn = { headers: { Cookie: cookie } };
  const page = await browse(`/${front.id}/${port}/a?b=1`, signedIn);
  assert.deepStrictEqual([page.status, page.text], [200, 'dev server /a?b=1']);
  assert.strictEqual((await browse(`/${front.id}/${port}/form`, { method: 'POST', body: 'x', headers: { Cookie: cookie, Origin: origin } })).status, 200);
  assert.strictEqual((await browse(`/${front.id}/${port}/`)).status, 401);
  assert.strictEqual((await browse(`/${other.id}/${port}/`, signedIn)).status, 401);
  assert.strictEqual((await browse('/sessions', signedIn)).status, 404, 'the API is not served there');
  for (const [ws, refused] of [[other.id, port], [front.id, app.port], [front.id, previewPort]]) {
    assert.strictEqual((await app.post('/preview/ticket', { ws, port: refused })).status, 403);
  }
  assert.match(await upgrade(previewPort, `/${front.id}/${port}/ws`, cookie), /^HTTP\/1\.1 101[\s\S]*hi$/);
  assert.match(await upgrade(previewPort, `/${front.id}/${port}/ws`), /^HTTP\/1\.1 401/);

  await app.close();
  await assert.rejects(browse('/'), /ECONNREFUSED/);
});
