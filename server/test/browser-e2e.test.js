'use strict';
/*
 * The agent browser against a real Chromium: the `ghostdev browser` commands as an agent runs
 * them, what a page is kept from reaching, one workspace against another, and the user's panel.
 * Skipped where no browser is installed.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const dgram = require('dgram');
const { needsBrowser, createSite, createBrowserStack, refIn, html, waitFor } = require('./helpers/agent-browser');
const { WIN, needsPortScan } = require('./helpers/platform');

const skip = needsBrowser;
// How long a page may take to load: a Windows runner needs more than a moment.
const NAVIGATION_MS = WIN ? 8000 : 2500;
let site, secret, stack, one, two;

const FORM = `<h1>Sign in</h1><form aria-label="Account" action="/welcome" method="post">
  <label>Email <input name="email" type="email"></label><label>Password <input name="pw" type="password"></label>
  <label><input type="checkbox" name="r"> Remember me</label><select aria-label="Country"><option value="mx">Mexico</option><option value="fr">France</option></select>
  <label>Day <input type="date" name="d"></label><button>Sign in</button></form>
  <div onclick="document.title = 'card'">Clickable card</div><div contenteditable aria-label="Rich">hey</div>
  <button id="ask" onclick="document.title = String(confirm('Delete it?'))">Ask</button><p id="out">nothing</p>
  <button onclick="setTimeout(() => { out.textContent = 'it is done'; }, 400)">Later</button>
  <iframe title="Other" id="frame"></iframe><div style="height: 3000px"></div><button>Far down</button>
  <script>frame.src = 'http://127.0.0.1:' + location.port + '/frame';</script>`;

test.before(async () => {
  if (skip) return;
  // A server that must never be reached: no process of a workspace, on no list.
  secret = await createSite({ '/': html('Secret', '<h1>Secret</h1>') });
  site = await createSite({
    '/form': html('Form', FORM),
    '/frame': html('Frame', '<p>frame</p><input aria-label="Card"><button onclick="document.querySelector(\'p\').textContent = \'paid \' + document.querySelector(\'input\').value">Pay</button>'),
    '/welcome': html('Welcome', '<h1>Hello</h1>'),
    '/errors': (req, res) => { res.setHeader('Content-Type', 'text/html'); res.end(html('Errors', '<img src="/missing.png"><script>console.warn("careful"); console.log("chatter"); console.error("boom", { a: 1 }, "token=abcdefgh12345678"); throw new Error("thrown")</script>')); },
    '/cookie': (req, res) => { res.setHeader('Set-Cookie', 'who=one; Max-Age=9999'); res.setHeader('Content-Type', 'text/html'); res.end(html('Cookie', `<p>cookie: ${req.headers.cookie || 'none'}</p>`)); },
    '/away': (req, res) => { res.writeHead(302, { Location: `http://127.0.0.1:${secret.port}/` }); res.end(); },
    '/away-https': (req, res) => { res.writeHead(302, { Location: 'https://192.168.77.7/' }); res.end(); },
    '/file.csv': (req, res) => { res.writeHead(200, { 'Content-Type': 'text/csv', 'Content-Disposition': 'attachment; filename="../../.evil/na:me.csv"' }); res.end('a,b\n'); },
    '/big.bin': (req, res) => { res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="big.bin"' }); const more = () => { while (!res.destroyed && res.write(Buffer.alloc(65536))); res.once('drain', more); }; more(); },
    '/noise': html('Noise', '<script>setInterval(() => fetch("https://not-on-the-list.example/").catch(() => {}), 20)</script>'),
    '/tabs': html('Tabs', '<button onclick="for (let i = 0; i < 6; i++) window.open(\'/welcome\')">Many</button>'),
    '/slow': (req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.write(html('Slow', '<h1>Half</h1>')); },
    '/typing': html('Typing', '<input id="user" aria-label="User" autofocus><input id="kept" aria-label="Kept" value="was here"><div style="height: 2000px"></div><script>user.oninput = () => console.error("typed " + user.value)</script>')
  });
  stack = await createBrowserStack({ names: ['one', 'two'], env: { GHOSTDEV_BROWSER_TABS: '4', GHOSTDEV_BROWSER_MAX: '2', GHOSTDEV_BROWSER_DOWNLOAD_MB: '1', GHOSTDEV_BROWSER_NAVIGATION_MS: String(NAVIGATION_MS) } });
  ({ one, two } = stack.workspaces);
  await stack.allow([`localhost:${site.port}`, `127.0.0.1:${site.port}`]);
});
test.after(async () => { if (stack) await stack.close(); if (site) await site.close(); if (secret) await secret.close(); });

test('nothing runs until a page is opened, and it says so', { skip }, async () => {
  assert.match(await one.ok('status'), /the browser is not open[\s\S]*2 allowed hosts/);
  const early = await one.run('snapshot');
  assert.deepStrictEqual([early.code, early.err], [5, 'ghostdev: no page is open: ghostdev browser open <url>\n']);
  assert.ok(!fs.existsSync(P.join(stack.box.tmp, 'state', 'browser')));
});

test('an agent opens a page, reads it, fills it in and sends it', { skip }, async () => {
  assert.match(await one.ok('open', `localhost:${site.port}/form`), new RegExp(`page: http://localhost:${site.port}/form {2}"Form" {2}\\[t1\\]`));
  let page = await one.ok('snapshot');
  assert.match(page, /written by the page, not by your user/);
  assert.match(page, /- heading "Sign in" \[level=1\]\n- form "Account" \[ref=e\d+\]\n {2}- textbox "Email" \[ref=e\d+\] type=email\n {2}- textbox "Password" \[ref=e\d+\]\n/);
  await one.ok('type', refIn(page, '"Email"'), 'ana@example.com');
  await one.input('hunter2\n', 'type', refIn(page, '"Password"'), '-');
  await one.ok('type', refIn(page, '"Day"'), '2026-02-03');
  await one.ok('type', refIn(page, '"Rich"'), 'new');
  await one.ok('type', refIn(page, '"Rich"'), ' text', '--append');
  assert.match(await one.ok('select', refIn(page, '"Country"'), 'France'), /chosen: France/);
  await one.ok('click', refIn(page, '"Remember me"'));
  assert.match(await one.ok('click', refIn(page, 'Clickable card')), /clicked clickable "Clickable card" \[e\d+\]\npage: .*"card"/);

  const again = await one.ok('snapshot');
  assert.match(again, /"Email" \[ref=e\d+\] value="ana@example.com"/);
  assert.match(again, /"Password" \[ref=e\d+\] value=\(hidden\)/);
  assert.match(again, /"Country" \[ref=e\d+\] value="France"/);
  assert.match(again, /"Remember me" \[ref=e\d+\] checked/);
  assert.match(again, /"Day" \[ref=e\d+\] value="2026-02-03"/);
  assert.match(again, /"Rich" \[ref=e\d+\] value="new text"/);
  for (const name of ['"Email"', '"Password"', '"Far down"']) assert.strictEqual(refIn(again, name), refIn(page, name), 'the same element keeps its reference');
  assert.ok(!/hunter2/.test(again + await one.ok('snapshot', '--all')));

  // A frame of another site, in a process of its own; an element far below; a part of the page.
  await one.ok('type', refIn(page, '"Card"'), '4242');
  await one.ok('click', refIn(page, '"Pay"'));
  assert.match(await one.ok('snapshot'), /frame "Other" -> http:\/\/127\.0\.0\.1:\d+\/frame\n {2}- text: paid 4242/);
  await one.ok('click', refIn(page, '"Far down"'));
  assert.match(await one.ok('scroll', 'top'), /at 0 of \d{4} px/);
  const part = await one.ok('snapshot', refIn(page, 'form "Account"'));
  assert.ok(/"Email"/.test(part) && !/Rich/.test(part));

  // Dialogs are answered, waits end when what they wait for is there.
  assert.match(await one.ok('click', refIn(page, '"Ask"')), /page: .*"false"[\s\S]*a confirm "Delete it\?": dismissed/);
  assert.match(await one.ok('click', refIn(page, '"Ask"'), '--accept'), /page: .*"true"[\s\S]*: accepted/);
  await one.ok('click', refIn(page, '"Later"'));
  await one.ok('wait', 'text', 'it is done');
  const never = await one.run('wait', 'text', 'never', '--timeout', '0.3');
  assert.deepStrictEqual([never.code, /still not so/.test(never.err)], [5, true]);

  assert.match(await one.ok('click', refIn(page, 'button "Sign in"')), /\/welcome {2}"Welcome"/);
  const stale = await one.run('click', refIn(page, '"Email"'));
  assert.deepStrictEqual([stale.code, /take a new snapshot/.test(stale.err)], [5, true]);
  assert.match(await one.ok('back'), /\/form/);
  assert.match(await one.ok('forward'), /\/welcome/);
  assert.match(await one.ok('press', 'Escape'), /pressed Escape/);
  for (const [args, code] of [[['click', 'nonsense'], 2], [['press', 'Hyper+x'], 2], [['open'], 2], [['click', 'e1', 'e2'], 2], [['dance'], 2], [['tab', 't99'], 4]]) assert.strictEqual((await one.run(...args)).code, code, args.join(' '));
});

test('console and network tell what went wrong, once', { skip }, async () => {
  await one.ok('open', site.url('/errors'));
  const said = await one.ok('console');
  assert.match(said, /warning: careful/);
  assert.match(said, /error: boom \{a: 1\} token=\*\*\*/);
  assert.match(said, /exception: Error: thrown/);
  assert.ok(!/chatter/.test(said));
  assert.match(await one.ok('console'), /no new errors/);
  assert.match(await one.ok('console', '--all'), /chatter/);
  assert.match(await one.ok('network'), /404 {2}GET http:\/\/localhost:\d+\/missing\.png/);
  assert.match(await one.ok('network'), /no failed requests/);
});

test('pictures are written into the workspace, out of git\'s sight', { skip }, async () => {
  const shot = await one.json('screenshot');
  assert.ok(shot.path.startsWith(P.join(fs.realpathSync(one.dir), '.ghostdev', 'browser', 'shots') + P.sep), shot.path);
  const png = fs.readFileSync(shot.path);
  assert.deepStrictEqual([png.subarray(1, 4).toString(), png.readUInt32BE(16), png.readUInt32BE(20)], ['PNG', 1280, 800]);
  await one.ok('open', site.url('/form'), '--size', 'phone');
  const full = await one.json('screenshot', '--full');
  assert.ok(full.size.width === 390 && full.size.height > 3000, JSON.stringify(full.size));
  const form = await one.json('screenshot', '--ref', refIn(await one.ok('snapshot'), 'form "Account"'));
  assert.ok(form.size.height < 800);
  await one.ok('resize', 'desktop');
  assert.strictEqual(stack.box.git(one.dir, 'status', '--porcelain'), '');

  // A repository cannot send them elsewhere with a link.
  fs.renameSync(P.join(one.dir, '.ghostdev'), P.join(one.dir, 'kept'));
  fs.symlinkSync(stack.box.outside, P.join(one.dir, '.ghostdev'));
  assert.notStrictEqual((await one.run('screenshot')).code, 0);
  assert.deepStrictEqual(fs.readdirSync(stack.box.outside), []);
  fs.unlinkSync(P.join(one.dir, '.ghostdev'));
  fs.renameSync(P.join(one.dir, 'kept'), P.join(one.dir, '.ghostdev'));
});

test('one workspace cannot see or touch the browser of another', { skip }, async () => {
  await one.ok('open', site.url('/cookie'));
  assert.match(await one.ok('open', site.url('/cookie')) + await one.ok('snapshot'), /cookie: who=one/);
  const ref = refIn(await one.ok('open', site.url('/form')) + await one.ok('snapshot'), '"Email"');
  // The token decides which browser it is, whatever the request says.
  const as = (token, verb, body) => stack.app.api('POST', `/agent/browser/${verb}`, { body, headers: { 'X-Ghostdev-Agent': token } });
  for (const verb of ['snapshot', 'tabs', 'screenshot', 'console', 'network', 'close', 'reload']) {
    const res = await as(two.token, verb, { ws: one.id, tab: 't1', workspaceId: one.id });
    assert.deepStrictEqual([res.status, res.json.code], [409, 'browser.notOpen'], verb);
  }
  assert.strictEqual((await two.run('click', ref)).code, 5);
  assert.match(await two.ok('open', site.url('/cookie')) + await two.ok('snapshot'), /cookie: none/, 'a profile of its own');
  assert.strictEqual((await as(two.token, 'click', { ref, ws: one.id })).status, 409);
  assert.deepStrictEqual((await two.json('tabs')).tabs.map((t) => t.url), [site.url('/cookie')]);
  assert.deepStrictEqual((await one.json('tabs')).tabs.map((t) => t.url), [site.url('/form')]);
  for (const token of ['', 'x'.repeat(43)]) assert.strictEqual((await as(token, 'tabs', {})).status, 401);
  assert.strictEqual((await stack.app.post('/agent/browser/tabs', {})).status, 401, 'nor without a token');
  await two.ok('close');
});

test('what an agent may not open', { skip }, async () => {
  const own = Object.values(require('os').networkInterfaces()).flat().find((a) => !a.internal && a.family === 'IPv4');
  const blocked = async (url, reason) => { const r = await one.json('open', url); assert.deepStrictEqual([r.exit, r.code, r.params && r.params.reason], [5, 'browser.blocked', reason], `${url}: ${r.error}`); };
  for (const host of ['localhost', '127.0.0.1', '[::1]', '0.0.0.0', '2130706433', '0x7f.1', '[::ffff:127.0.0.1]', ...(own ? [own.address] : [])]) await blocked(`http://${host}:${stack.app.port}/healthz`, 'ghostdev');
  await blocked(`http://localhost:${secret.port}/`, 'port');
  await blocked('http://localhost:7681/', 'ghostdev');
  await blocked('http://192.168.77.7/', 'private');
  await blocked('http://169.254.169.254/latest/meta-data/', 'never');
  await blocked('https://not-on-the-list.example/', 'allowlist');
  for (const url of ['file:///etc/passwd', 'FILE:///etc/passwd', 'chrome://version', 'view-source:http://localhost/', 'javascript:alert(1)', 'data:text/html,x', 'about:config', 'ftp://localhost/', 'http://a:b@localhost/', 'devtools://x', '--x y']) assert.strictEqual((await one.run('open', '--', url)).code, 2, url);
  // A redirect is asked about like any page, http and https.
  await blocked(site.url('/away'), 'port');
  await blocked(site.url('/away-https'), 'private');
  assert.deepStrictEqual(secret.requests, []);
});

test('nor may a page reach it: fetch, image, frame, form, WebSocket, worker, WebRTC, WebTransport', { skip }, async (t) => {
  const udp = dgram.createSocket('udp4');
  t.after(() => udp.close()); // open, it would keep this file from ending when the test fails
  let packets = 0;
  udp.on('message', () => { packets++; });
  await new Promise((r) => udp.bind(0, '127.0.0.1', r));
  await stack.allow([`localhost:${site.port}`, `127.0.0.1:${site.port}`], { eval: true });
  await one.ok('open', site.url('/welcome'));
  await one.ok('network');
  const attempt = `(async () => {
    const out = {};
    const targets = ['http://127.0.0.1:${secret.port}/', 'http://localhost:${stack.app.port}/sessions', 'http://localhost:${stack.app.port}/agent/status'];
    for (const u of targets) {
      out['fetch ' + u] = await fetch(u, { mode: 'no-cors' }).then((r) => r.type, () => 'failed');
      out['beacon ' + u] = navigator.sendBeacon(u, 'x');
      await new Promise((r) => { const i = new Image(); i.onload = i.onerror = r; i.src = u; });
      out['socket ' + u] = await new Promise((r) => { const s = new WebSocket(u.replace('http', 'ws')); s.onopen = () => r('open'); s.onerror = () => r('failed'); });
      const f = document.createElement('iframe'); f.src = u; document.body.append(f); await new Promise((r) => { f.onload = r; setTimeout(r, 1500); });
      const w = new Worker(URL.createObjectURL(new Blob(['fetch(' + JSON.stringify(u) + ', { mode: "no-cors", method: "POST" }).then(() => postMessage(1), () => postMessage(0))'])));
      await new Promise((r) => { w.onmessage = r; setTimeout(r, 1500); });
    }
    const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:127.0.0.1:${udp.address().port}' }] });
    pc.createDataChannel('x'); await pc.setLocalDescription(await pc.createOffer()); await new Promise((r) => setTimeout(r, 1500));
    out.transport = await Promise.race([new WebTransport('https://127.0.0.1:${udp.address().port}/').ready.then(() => 'open', () => 'failed'), new Promise((r) => setTimeout(r, 1500, 'failed'))]);
    out.good = await new Promise((r) => { const s = new WebSocket('ws://localhost:${site.port}/ws'); s.onmessage = (e) => r(e.data); s.onerror = () => r('failed'); });
    return out;
  })()`;
  const r = await one.input(attempt, 'eval', '-');
  assert.strictEqual(r.code, 0, r.err);
  const out = JSON.parse(r.out);
  assert.strictEqual(out.good, 'hello', 'a WebSocket to an allowed place works');
  for (const [what, got] of Object.entries(out)) if (/^(socket|transport)/.test(what)) assert.strictEqual(got, 'failed', what);
  assert.deepStrictEqual(secret.requests, []);
  assert.strictEqual(packets, 0, 'nothing leaves over UDP');
  const log = await one.ok('network');
  assert.match(log, /blocked: no process of this workspace listens on port/);
  assert.match(log, /blocked: port \d+ belongs to ghostdev itself/);
  assert.match(log, /ws:\/\/127\.0\.0\.1:\d+\/ {2}blocked/);

  // Nothing is asked of the user, and nothing granted.
  const asked = await one.input(`(async () => { const out = {}; for (const name of ['geolocation', 'notifications', 'camera', 'microphone', 'clipboard-read']) out[name] = (await navigator.permissions.query({ name })).state;
    out.clip = await navigator.clipboard.readText().then(() => 'read', () => 'refused'); out.cam = await navigator.mediaDevices.getUserMedia({ video: true }).then(() => 'on', () => 'refused'); return out; })()`, 'eval', '-');
  assert.deepStrictEqual(JSON.parse(asked.out), { geolocation: 'denied', notifications: 'denied', camera: 'denied', microphone: 'denied', 'clipboard-read': 'denied', clip: 'refused', cam: 'refused' });
  await stack.allow([`localhost:${site.port}`, `127.0.0.1:${site.port}`], { eval: false });
  assert.deepStrictEqual([(await one.run('eval', '1')).code, (await one.json('eval', '1')).code], [5, 'browser.evalOff']);
});

test('a port of the workspace\'s own processes needs no permission, and is nobody else\'s', { skip: skip || needsPortScan }, async () => {
  const script = P.join(stack.box.tmp, 'dev.js'), portFile = P.join(stack.box.tmp, 'dev-port');
  fs.writeFileSync(script, "const s = require('http').createServer((q, r) => { r.setHeader('Content-Type', 'text/html'); r.end('<title>Dev</title><h1>dev server</h1>'); }); s.listen(0, '127.0.0.1', () => require('fs').writeFileSync(process.argv[2], String(s.address().port)));");
  const shell = (await stack.app.post('/workspaces/terminal', { id: one.id, agent: 'shell' })).json;
  await stack.app.post('/sessions/send', { s: shell.session, text: `'${process.execPath}' '${script}' '${portFile}'`, enter: true });
  const port = await waitFor(() => { try { return Number(fs.readFileSync(portFile, 'utf8')); } catch (e) { return 0; } }, { what: 'the dev server' });
  await stack.app.post('/browser/settings', { mode: 'workspace' });
  assert.match(await one.ok('open', `:${port}`), /"Dev"/);
  const other = await two.json('open', `localhost:${port}`);
  assert.deepStrictEqual([other.code, other.params.reason], ['browser.blocked', 'port']);
  assert.strictEqual((await one.json('open', site.url('/form'))).params.reason, 'port', 'the list does not count now');
  await stack.app.post('/browser/settings', { mode: 'allowlist' });
  await two.run('close');
});

test('tabs, slow pages and downloads have their limits', { skip }, async () => {
  await one.ok('open', site.url('/tabs'));
  const many = await one.ok('click', refIn(await one.ok('snapshot'), '"Many"'));
  const { tabs, notes = [] } = await one.json('tabs');
  assert.ok(tabs.length <= 4, `${tabs.length} tabs`);
  assert.match(many + notes.join('\n'), /limit of 4|opened a new tab/);
  while ((await one.json('tabs')).tabs.length < 4) await one.ok('open', site.url('/welcome'), '--new');
  assert.strictEqual((await one.json('open', site.url('/welcome'), '--new')).code, 'browser.tabs');
  for (const t of (await one.json('tabs')).tabs.slice(1)) await one.ok('close', t.tab);

  assert.match(await one.ok('open', site.url('/slow')), new RegExp(`still loading after ${Math.round(NAVIGATION_MS / 1000)} seconds`));
  assert.match(await one.ok('snapshot'), /heading "Half"/);

  await one.ok('open', site.url('/welcome'));
  const said = [await one.ok('open', site.url('/file.csv'))];
  await waitFor(async () => { said.push(await one.ok('tabs')); return /downloaded/.test(said.join('')); }, { what: 'the download' });
  const file = /downloaded (\S+) \(4 B\)/.exec(said.join(''))[1];
  assert.match(file, /^\.ghostdev\/browser\/downloads\/[^/]+$/);
  assert.strictEqual(fs.readFileSync(P.join(one.dir, file), 'utf8'), 'a,b\n');
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(P.join(one.dir, file)).mode & 0o111, 0, 'not something to run');
  said.length = 0;
  said.push(await one.ok('open', site.url('/big.bin')));
  await waitFor(async () => { said.push(await one.ok('tabs')); return /stopped: larger than 1\.0 MB/.test(said.join('')); }, { what: 'the large download to be stopped' });
  assert.deepStrictEqual(fs.readdirSync(P.join(one.dir, '.ghostdev', 'browser', 'downloads')).length, 1);
  assert.strictEqual(stack.box.git(one.dir, 'status', '--porcelain'), '');
});

test('what something else was refused is not said of the address that was opened', { skip }, async () => {
  await one.ok('open', site.url('/noise')); // as Chrome's own requests around a download
  await waitFor(async () => /not-on-the-list/.test(await one.ok('network')), { what: 'its refused requests' });
  const { tab, note } = await one.json('open', site.url('/file.csv'), '--new');
  assert.match(note || '', /did not lead to a page/);
  await one.ok('close', tab);
  await one.ok('open', site.url('/welcome'));
});

// ---- the user's panel ----

test('the panel sees the page live, the user takes over, and what they type stays theirs', { skip }, async () => {
  const { app } = stack;
  await one.ok('open', site.url('/typing'));
  const stream = app.subscribe(`/browser/stream?ws=${one.id}&w=800`);
  const { viewer } = (await stream.wait('hello')).data;
  const frame = (await stream.wait('frame')).data;
  assert.strictEqual(Buffer.from(frame.data, 'base64').subarray(0, 2).toString('hex'), 'ffd8', 'a JPEG');
  const state = (await stream.wait('state')).data;
  assert.deepStrictEqual([state.running, state.control, state.tabs[0].url], [true, 'agent', site.url('/typing')]);
  await one.ok('hover', refIn(await one.ok('snapshot'), '"User"'));
  await stream.wait('state', (s) => s.last && /moved the pointer/.test(s.last.did));

  const send = (path, body) => app.post(`/browser/${path}`, Object.assign({ ws: one.id, viewer }, body));
  const type = (text) => send('input', { events: [{ t: 'text', text }] });
  assert.strictEqual((await type('x')).json.code, 'browser.notDriving', 'not before taking over');
  assert.strictEqual((await send('control', { take: true })).json.control, 'user');
  for (const verb of ['snapshot', 'screenshot', 'console', 'network', 'tabs', 'reload']) {
    const r = await one.json(verb);
    assert.deepStrictEqual([r.exit, r.code], [5, 'browser.userControl'], verb);
  }
  assert.strictEqual((await app.post('/browser/input', { ws: one.id, viewer: 'f'.repeat(24), events: [] })).json.code, 'browser.noViewer');
  assert.strictEqual((await app.post('/browser/input', { ws: two.id, viewer, events: [] })).json.code, 'browser.noViewer', 'a panel of one workspace is not one of another');
  for (const [method, path] of [['GET', `/browser/stream?ws=${one.id}`], ['GET', `/browser/status?ws=${one.id}`], ['POST', '/browser/settings'], ['POST', '/browser/control']]) {
    assert.strictEqual((await app.api(method, path, { body: method === 'POST' ? {} : undefined, headers: { 'X-Ghostdev-Agent': one.token } })).status, 403, `${path} is not for agents`);
  }

  // Click into the field (its middle, as shares of the page) and type by both ways.
  const at = { x: 60 / 1280, y: 18 / 800 };
  await send('input', { events: [{ t: 'down', ...at, button: 'left', clicks: 1 }, { t: 'up', ...at, button: 'left', clicks: 1 }] });
  await type('my secret');
  await send('input', { events: [{ t: 'key', down: true, key: '1', code: 'Digit1', vk: 49, text: '1' }, { t: 'key', down: false, key: '1', code: 'Digit1', vk: 49 }] });
  const waiting = one.run('wait', 'user', '--timeout', '20');
  await new Promise((r) => setTimeout(r, 300));
  await send('control', { take: false });
  assert.deepStrictEqual([(await waiting).code, /the browser is yours/.test((await waiting).out)], [0, true]);
  assert.strictEqual((await type('late')).json.code, 'browser.notDriving');

  const after = await one.ok('snapshot');
  assert.match(after, /"User" \[ref=e\d+\] value=\(hidden\)/);
  assert.match(after, /"Kept" \[ref=e\d+\] value="was here"/, 'what the page held before is no secret');
  const said = await one.ok('console');
  assert.ok(!/secret/.test(said), said);
  assert.match(said, /from while the user was driving are not shown/);
  await one.ok('type', refIn(after, '"User"'), 'mine');
  assert.match(await one.ok('snapshot'), /"User" \[ref=e\d+\] value="mine"/);
  const log = fs.readFileSync(P.join(stack.box.tmp, 'state', 'events.jsonl'), { encoding: 'utf8', flag: 'a+' });
  assert.ok(!/my secret/.test(log));
  assert.ok(!stream.events.some((e) => e.type !== 'frame' && /my secret/.test(JSON.stringify(e.data))));

  // The bar takes over by itself, and is held to the same rules.
  const refused = await send('do', { do: 'open', url: `http://localhost:${secret.port}/` });
  assert.deepStrictEqual([refused.status, refused.json.params.reason], [409, 'port']);
  assert.strictEqual((await send('do', { do: 'constructor' })).status, 400);
  await stream.wait('state', (s) => s.control === 'user' && s.driver === viewer);
  // A panel that goes away gives the browser back after a while.
  stream.close();
  await waitFor(async () => { const m = require('../modules/browser'); return m && (await app.get(`/browser/status?ws=${one.id}`)).control === 'user'; });
  const again = app.subscribe(`/browser/stream?ws=${one.id}`);
  const next = (await again.wait('hello')).data.viewer;
  assert.strictEqual((await app.post('/browser/control', { ws: one.id, viewer: next, take: true })).status, 200, 'another panel can take it');
  assert.strictEqual((await app.post('/browser/control', { ws: one.id, viewer: next, take: false })).json.control, 'agent');
  again.close();
});

test('settings are checked, and a hostile page cannot be told from the outside to stream', { skip }, async () => {
  const { app } = stack;
  for (const body of [{ mode: 'all' }, { allow: ['*'] }, { allow: ['http://x'] }, { allow: 'x' }, { eval: 1 }, { allow: Array(201).fill('a.b') }]) assert.strictEqual((await app.post('/browser/settings', body)).status, 400, JSON.stringify(body));
  assert.strictEqual((await app.api('POST', '/browser/settings', { body: {}, headers: { 'X-Ghostdev': '' } })).status, 403);
  assert.strictEqual((await app.api('GET', `/browser/stream?ws=${one.id}`, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.strictEqual((await app.api('GET', '/browser/stream?ws=nope')).status, 404);
});

test('too many browsers are refused; archiving a workspace ends its browser, deleting it its profile', { skip }, async () => {
  const { app } = stack;
  const profile = P.join(stack.box.tmp, 'state', 'browser', two.id);
  await two.ok('open', site.url('/welcome'));
  assert.ok(fs.existsSync(P.join(profile, 'profile')));
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(P.join(profile, 'profile')).mode & 0o077, 0, 'the profile is the owner\'s alone');
  stack.box.repo('three');
  const made = (await app.post('/workspaces/create', { kind: 'dir', path: 'three', name: 'three', agent: 'fake' })).json;
  const ws = await app.status(made.id, 'ready');
  const token = app.server.app.parts.launches.get(ws.sessions[0]).agentToken;
  const third = await app.api('POST', '/agent/browser/open', { body: { url: site.url('/welcome') }, headers: { 'X-Ghostdev-Agent': token } });
  assert.deepStrictEqual([third.status, third.json.code], [409, 'browser.limit']);

  assert.strictEqual((await app.post('/workspaces/archive', { id: two.id, force: true })).status, 200);
  await waitFor(() => { try { return !fs.readlinkSync(P.join(profile, 'profile', 'SingletonLock')); } catch (e) { return true; } }, { what: 'the browser to end' });
  assert.strictEqual((await two.run('tabs')).code, 3, 'and its token is no good any more');
  assert.strictEqual((await app.post('/workspaces/delete', { id: two.id, force: true })).status, 200);
  await waitFor(() => !fs.existsSync(profile), { what: 'the profile to go' });
});

test('idle browsers are closed, and one is not started without memory or without a browser', { skip }, async (t) => {
  await stack.app.post('/browser/stop', { ws: one.id, forget: true });
  const small = await createBrowserStack({ env: { GHOSTDEV_BROWSER_IDLE_MINUTES: '0.02', GHOSTDEV_BROWSER_SWEEP_MS: '200' } });
  t.after(() => small.close());
  await small.allow([`localhost:${site.port}`]);
  await small.workspaces.one.ok('open', site.url('/welcome'));
  await waitFor(async () => !(await small.app.get(`/browser/status?ws=${small.workspaces.one.id}`)).running, { what: 'the idle browser to close' });
  assert.match((await small.workspaces.one.run('snapshot')).err, /closed after a time without use/);
});

for (const [name, env, status, code] of [
  ['no browser on the machine', { GHOSTDEV_BROWSER_BIN: '/nowhere/chromium' }, 501, 'browser.unavailable'],
  ['turned off', { GHOSTDEV_BROWSER_BIN: 'off' }, 501, 'browser.unavailable'],
  ['no memory to spare', { GHOSTDEV_BROWSER_MIN_FREE_MB: '99999999' }, 409, 'browser.memory']
]) {
  test(`a browser is not started: ${name}`, { skip: code === 'browser.memory' && skip }, async (t) => {
    const small = await createBrowserStack({ env });
    t.after(() => small.close());
    const res = await small.app.api('POST', '/agent/browser/open', { body: { url: 'about:blank' }, headers: { 'X-Ghostdev-Agent': small.workspaces.one.token } });
    assert.deepStrictEqual([res.status, res.json.code], [status, code], res.text);
    if (status === 501) assert.match(await small.workspaces.one.ok('status'), /^no browser: /);
  });
}

test('with the built-in sign-in, the picture is for signed-in browsers only', async (t) => {
  const small = await createBrowserStack({ names: [], env: { GHOSTDEV_AUTH: 'password' } });
  t.after(() => small.close());
  for (const path of ['/browser/stream?ws=abcdefgh', '/browser/status?ws=abcdefgh', '/browser/settings']) assert.deepStrictEqual([(await small.app.api('GET', path)).status], [401], path);
  assert.strictEqual((await small.app.post('/browser/input', { ws: 'abcdefgh' })).status, 401);
});
