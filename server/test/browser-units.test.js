'use strict';
// The parts of the agent browser that need no browser: finding one, where it may connect,
// the proxy that enforces it, a page as text, and what a panel may send as input.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const http = require('http');
const net = require('net');
const os = require('os');
const { findBrowser, connectPipe, launchArgs, keyEvent } = require('../lib/cdp');
const { createPolicy, parseRule, classify, plain, DEFAULT_ALLOW } = require('../modules/browser/policy');
const { createProxy } = require('../modules/browser/proxy');
const { browserArgs, browserEnv, createSession } = require('../modules/browser/session');
const { build, render } = require('../modules/browser/snapshot');
const { posixOnly } = require('./helpers/platform');
const { redactUrl } = require('../modules/browser/actions');
const { createLive, LEVELS } = require('../modules/browser/live');
const { readInput } = require('../modules/browser');

test('the browser is looked for on PATH, then where installers put it', () => {
  const has = (...files) => (file) => files.includes(file);
  const linux = (exists, given) => findBrowser({ platform: 'linux', path: '/usr/local/bin:relative:/usr/bin', env: {}, exists, given });
  assert.strictEqual(linux(has('/usr/bin/google-chrome', '/usr/bin/chromium')), '/usr/bin/chromium');
  assert.strictEqual(linux(has('relative/chromium')), null, 'only absolute folders of PATH');
  assert.strictEqual(linux(has('/usr/bin/chromium', '/opt/x'), '/opt/x'), '/opt/x');
  assert.strictEqual(linux(has('/usr/bin/chromium'), '/opt/x'), null, 'a named browser that is missing is not replaced by another');
  assert.strictEqual(linux(has('/usr/bin/brave'), 'brave'), '/usr/bin/brave');

  const env = { 'ProgramFiles': 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)', LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local' };
  const windows = (exists, more = {}) => findBrowser(Object.assign({ platform: 'win32', path: 'C:\\tools;C:\\bin', env, exists }, more));
  const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
  const chrome = 'C:\\Users\\a\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe';
  assert.strictEqual(windows(has(edge)), edge);
  assert.strictEqual(windows(has(edge, chrome)), chrome, 'Chrome before Edge');
  assert.strictEqual(windows(has('C:\\bin\\chrome.exe', edge)), 'C:\\bin\\chrome.exe');
  assert.strictEqual(windows(has('D:\\b\\msedge.exe'), { given: 'D:\\b\\msedge.exe' }), 'D:\\b\\msedge.exe');
  assert.strictEqual(windows(() => false), null);
  const mac = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  assert.strictEqual(findBrowser({ platform: 'darwin', path: '/usr/bin', env: {}, exists: has(mac) }), mac);
});

test('the pipe takes messages in any pieces and gives up its waiters when it closes', async () => {
  const { PassThrough } = require('stream');
  const [to, from] = [new PassThrough(), new PassThrough()];
  const cdp = connectPipe(to, from);
  const events = [];
  cdp.on((m) => events.push(m.method));
  const one = cdp.send('A'), two = cdp.send('B'), lost = cdp.send('C');
  const bytes = Buffer.from('{"id":1,"result":{"text":"ñandú"}}\0{"method":"E"}\0{"id":2,"error":{"message":"no"}}\0');
  for (const byte of bytes) from.write(Buffer.from([byte]));
  assert.deepStrictEqual(await one, { text: 'ñandú' });
  await assert.rejects(two, /B: no/);
  assert.deepStrictEqual(events, ['E']);
  await assert.rejects(cdp.send('D', {}, undefined, { timeout: 20 }), /no answer/);
  from.destroy();
  await assert.rejects(lost, /closed/);
  await assert.rejects(cdp.send('E'), /closed/);
});

test('a browser that starts and never answers is ended, and what it said is told', async (t) => {
  const { PassThrough } = require('stream');
  const dir = fs.mkdtempSync(P.join(os.tmpdir(), 'gdmute-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let killed = 0;
  const launch = () => ({ pid: 1, cdp: connectPipe(new PassThrough().resume(), new PassThrough()), exited: new Promise(() => {}), failure: () => null, stderr: () => 'one\r\n\r\nremote debugging requires a non-default data directory\r\n', kill: () => { killed++; } });
  await assert.rejects(createSession({ binary: 'x', dir, env: {}, launch, startMs: 50, limits: {}, changed() {}, ended() {}, userInControl: () => false }),
    /did not answer in 0\.05 seconds: one \| remote debugging requires a non-default data directory$/);
  assert.strictEqual(killed, 1);
});

test('a browser that gives up at its start: its reason is told, not the broken pipe or the crash dump', { skip: posixOnly('the stand-in is a script') }, async (t) => {
  const dir = fs.mkdtempSync(P.join(os.tmpdir(), 'gdcrash-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // It hangs up with the first message unread (ECONNRESET), and says why a moment before it exits.
  const said = ['[1:1:1231/1.2:ERROR:dbus/bus.cc:405] no bus', '[1:1:1231/1.3:FATAL:content/zygote.cc:130] No usable sandbox! See the page.', 'Received signal 6',
    ...Array.from({ length: 40 }, (_, i) => `#${i} 0x56b97e428e33 (/opt/a/long/path/to/the/browser/chrome+0x6e7ce32)`), '  r8: 00003a90000a0769  r9: 0000000000000001', '[end of stack trace]', ''].join('\n');
  const binary = P.join(dir, 'browser');
  fs.writeFileSync(binary, `#!${process.execPath}\nconst fs = require('fs');\nsetTimeout(() => { fs.closeSync(3); fs.closeSync(4); setTimeout(() => { fs.writeSync(2, ${JSON.stringify(said)}); process.exit(1); }, 200); }, 200);\n`, { mode: 0o755 });
  await assert.rejects(createSession({ binary, dir, env: {}, limits: {}, changed() {}, ended() {}, userInControl: () => false }), { message: 'No usable sandbox! See the page.' });
});

test('keys are named as people write them', () => {
  assert.deepStrictEqual([keyEvent('Control+a').modifiers, keyEvent('Control+a').text, keyEvent('Shift+a').text, keyEvent('enter').text], [2, undefined, 'A', '\r']);
  assert.strictEqual(keyEvent('Ctrl++').key, '+');
  assert.strictEqual(keyEvent('.').windowsVirtualKeyCode, 0, 'a full stop is not Delete (46)');
  for (const bad of ['', 'Hyper+a', 'Entre', 'constructor', '__proto__']) assert.throws(() => keyEvent(bad), undefined, bad);
});

// ---- where it may go ----

test('addresses are told apart, however they are written', () => {
  const own = ['172.20.0.50', '2001:db8::5'];
  const kinds = { self: ['127.0.0.1', '127.9.9.9', '0.0.0.0', '::1', '::', '::ffff:127.0.0.1', '::ffff:7f00:1', '172.20.0.50', '::ffff:172.20.0.50', '2001:db8::5'],
    never: ['169.254.169.254', '::ffff:169.254.169.254', 'fe80::1', '224.0.0.1', '255.255.255.255', '100.100.100.200', '64:ff9b::7f00:1', '2002:7f00:1::', 'fd00:ec2::254', 'not an address'],
    private: ['10.0.0.1', '172.20.0.51', '172.31.255.1', '192.168.1.1', '100.64.0.1', 'fd12::1', '::ffff:10.0.0.1', '::7f00:1'],
    public: ['93.184.216.34', '172.32.0.1', '2606:4700::1111'] };
  for (const [kind, list] of Object.entries(kinds)) for (const address of list) assert.strictEqual(classify(address, own), kind, address);
  assert.strictEqual(plain('[::FFFF:7F00:1]'), '127.0.0.1');
});

test('lines of the allowlist', () => {
  for (const good of ['example.com', '*.example.com', 'Example.com:8443', '10.0.0.0/8', '192.168.1.4', '192.168.1.4:80', '[::1]:3000', 'fd00::/8', 'localhost:5432', 'bücher.example']) assert.ok(parseRule(good), good);
  for (const bad of ['', '*', '*.com', 'http://example.com', 'example.com/path', 'example.com:0', 'example.com:99999', '0.0.0.0/0', '::/0', '1.2.3.4/33', 'a b', '*.1.2.3.4', 'x..y', null]) assert.strictEqual(parseRule(bad), null, String(bad));
  assert.deepStrictEqual(DEFAULT_ALLOW.filter((line) => !parseRule(line)), []);
});

const NAMES = { 'docs.example.com': ['93.184.216.34'], 'example.com': ['93.184.216.34'], 'other.net': ['93.184.216.35'], 'rebind.example.com': ['127.0.0.1'], 'mixed.example.com': ['93.184.216.34', '127.0.0.1'],
  'intra.example.com': ['10.0.0.7'], 'meta.example.com': ['169.254.169.254'], 'app.test': ['127.0.0.1'], 'halfin.example.com': ['93.184.216.34', '10.1.1.1'] };
function policyOf({ mode = 'allowlist', allow = [], ports = { 3000: '127.0.0.1', 3001: '::1' }, own = ['172.20.0.50'] } = {}) {
  const asked = [];
  const policy = createPolicy({
    settings: () => ({ mode, allow }), ownPort: async (port) => ports[port] || null, reserved: (port) => [9090, 7681].includes(port), ownOrigins: () => new Set(['dev.example.com:443']), own: () => own,
    lookup: async (host) => { asked.push(host); if (!NAMES[host]) throw Object.assign(new Error('unknown'), { code: 'ENOTFOUND' }); return NAMES[host]; }
  });
  const verdict = async (host, port = 443) => { try { return (await policy.check(host, port)).address; } catch (e) { return e.blocked ? e.code : e.code; } };
  return { verdict, asked };
}

test('this machine: the workspace\'s own ports and nothing else', async () => {
  for (const mode of ['workspace', 'allowlist', 'anywhere']) {
    const { verdict } = policyOf({ mode });
    for (const host of ['localhost', '127.0.0.1', '0.0.0.0', 'app.localhost', 'LOCALHOST.', '172.20.0.50', '::ffff:127.0.0.1', '[::1]']) {
      assert.strictEqual(await verdict(host, 3000), '127.0.0.1', `${mode} ${host}`);
      assert.strictEqual(await verdict(host, 5432), 'port', `${mode} ${host}`);
      for (const port of [9090, 7681]) assert.strictEqual(await verdict(host, port), 'ghostdev', `${mode} ${host}:${port}`);
    }
    assert.strictEqual(await verdict('localhost', 3001), '::1', 'where it really listens');
    assert.strictEqual(await verdict('dev.example.com', 443), 'ghostdev');
  }
  const { verdict } = policyOf({ allow: ['localhost:5432', 'localhost:9090', '127.0.0.1', '10.0.0.0/8'] });
  assert.strictEqual(await verdict('localhost', 5432), '127.0.0.1', 'a port outside the workspace, spelled out');
  assert.strictEqual(await verdict('localhost', 9090), 'ghostdev', 'ghostdev itself cannot be allowed');
  assert.strictEqual(await verdict('127.0.0.1', 5432), 'port', 'the host alone allows no other port');
});

test('names are judged by what they resolve to', async () => {
  const listed = policyOf({ allow: ['*.example.com', 'app.test'] });
  assert.strictEqual(await listed.verdict('docs.example.com'), '93.184.216.34');
  assert.strictEqual(await listed.verdict('example.com'), '93.184.216.34', '*.example.com is also example.com');
  assert.strictEqual(await listed.verdict('rebind.example.com', 5432), 'port');
  assert.strictEqual(await listed.verdict('rebind.example.com', 9090), 'ghostdev');
  assert.strictEqual(await listed.verdict('mixed.example.com'), 'private');
  assert.strictEqual(await listed.verdict('meta.example.com'), 'never');
  assert.strictEqual(await listed.verdict('app.test', 3000), '127.0.0.1', 'a name of the hosts file, once listed');
  const any = policyOf({ mode: 'anywhere' });
  assert.strictEqual(await any.verdict('other.net'), '93.184.216.35');
  for (const host of ['rebind.example.com', 'intra.example.com', 'halfin.example.com', '10.0.0.7', '192.168.1.1']) assert.strictEqual(await any.verdict(host, 80), 'private', host);
  for (const host of ['169.254.169.254', 'fe80::1']) assert.strictEqual(await any.verdict(host, 80), 'never', host);
  assert.strictEqual(await policyOf({ mode: 'anywhere', allow: ['169.254.0.0/16'] }).verdict('169.254.169.254', 80), 'never', 'not even when listed');
  const lan = policyOf({ allow: ['10.0.0.0/24', 'intra.example.com:8080'] });
  assert.strictEqual(await lan.verdict('10.0.0.7', 80), '10.0.0.7');
  assert.strictEqual(await lan.verdict('10.0.1.7', 80), 'private');
  assert.strictEqual(await policyOf({ allow: ['intra.example.com:8080'] }).verdict('intra.example.com', 8080), '10.0.0.7');
});

test('a name that is not on the list is not even looked up', async () => {
  const { verdict, asked } = policyOf({ allow: ['docs.example.com'] });
  assert.strictEqual(await verdict('c2VjcmV0.other.net'), 'allowlist');
  assert.strictEqual(await verdict('example.com.other.net'), 'allowlist');
  const own = policyOf({ mode: 'workspace', allow: ['docs.example.com'] });
  assert.strictEqual(await own.verdict('docs.example.com'), 'mode', 'the list does not count in this mode');
  assert.deepStrictEqual([asked, own.asked], [[], []]);
});

test('the proxy connects to the address that was checked, and to nothing refused', async () => {
  const seen = [];
  const site = http.createServer((req, res) => { seen.push([req.url, req.headers]); res.writeHead(200, { 'Set-Cookie': ['a=1', 'b=2'], Connection: 'X-Hop', 'X-Hop': 'gone' }); req.pipe(res); });
  await new Promise((r) => site.listen(0, '127.0.0.1', r));
  const { port } = site.address();
  const refused = [];
  const proxy = createProxy({
    // "allowed.test" exists in no DNS: only the checked address can have been used.
    check: async (host) => { if (host === 'allowed.test') return { address: '127.0.0.1', port }; throw Object.assign(new Error(`${host} is not allowed`), { blocked: true, code: 'allowlist', host, port: 80 }); },
    onBlocked: (b) => refused.push(b.host)
  });
  const proxyPort = await proxy.listen();
  const ask = (url, options = {}) => new Promise((resolve, reject) => {
    const req = http.request(Object.assign({ host: '127.0.0.1', port: proxyPort, path: url, agent: false, headers: { Host: 'allowed.test', 'Proxy-Authorization': 'x', Connection: 'X-Mine', 'X-Mine': '1', Cookie: 'c=3' } }, options), (res) => { let text = ''; res.on('data', (c) => { text += c; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text })); });
    req.on('error', reject);
    req.end(options.body);
  });
  const good = await ask('http://allowed.test/p?q=1', { method: 'POST', body: 'hello' });
  assert.deepStrictEqual([good.status, good.text, good.headers['set-cookie'], good.headers['x-hop']], [200, 'hello', ['a=1', 'b=2'], undefined]);
  assert.strictEqual(seen[0][0], '/p?q=1');
  assert.deepStrictEqual([seen[0][1].host, seen[0][1].cookie, seen[0][1]['proxy-authorization'], seen[0][1]['x-mine']], ['allowed.test', 'c=3', undefined, undefined]);
  const bad = await ask('http://evil.test/<b>');
  assert.deepStrictEqual([bad.status, bad.headers['x-ghostdev-blocked']], [403, proxy.nonce]);
  for (const path of ['/', 'ftp://allowed.test/', 'file:///etc/passwd']) assert.strictEqual((await ask(path)).status, 400, path);

  const tunnel = (target) => new Promise((resolve) => {
    const socket = net.connect(proxyPort, '127.0.0.1', () => socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
    let text = '', asked = false;
    socket.on('data', (c) => { text += c; if (!asked && /^HTTP\/1.1 200/.test(text)) { asked = true; socket.write('GET /t HTTP/1.1\r\nHost: allowed.test\r\nConnection: close\r\n\r\n'); } });
    socket.on('close', () => resolve(text));
    socket.on('error', () => {});
  });
  assert.match(await tunnel('allowed.test:443'), /^HTTP\/1.1 200 [\s\S]*HTTP\/1.1 200 OK/);
  assert.match(await tunnel('evil.test:443'), /^HTTP\/1.1 403/);
  assert.match(await tunnel('nonsense'), /^HTTP\/1.1 400/);
  assert.deepStrictEqual(refused, ['evil.test', 'evil.test']);
  assert.strictEqual(seen.length, 2);
  proxy.close();
  await new Promise((r) => { site.close(r); site.closeAllConnections(); });
});

test('the browser is started with no way around the proxy and none of the server\'s secrets', () => {
  const args = browserArgs(4000);
  for (const wanted of ['--proxy-server=http://127.0.0.1:4000', '--proxy-bypass-list=<-loopback>', '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1', '--disable-quic',
    '--webrtc-ip-handling-policy=disable_non_proxied_udp', '--deny-permission-prompts']) assert.ok(args.includes(wanted), wanted);
  assert.ok(!args.some((a) => /remote-debugging-port|no-sandbox|disable-web-security/.test(a)));
  const env = browserEnv({ PATH: '/bin', LANG: 'C', GHOSTDEV_AUTH: 'x', TELEGRAM_BOT_TOKEN: 'x', ANTHROPIC_API_KEY: 'x', HOME: '/home/me', HTTP_PROXY: 'x', SSH_AUTH_SOCK: 'x' }, '/state/b', 'linux');
  assert.deepStrictEqual(Object.keys(env).sort(), ['HOME', 'LANG', 'PATH', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME']);
  assert.strictEqual(env.HOME, '/state/b');
  // Windows: the home of the account, whatever this server was told, or Chrome never answers.
  const base = { Path: 'C:\\', SystemRoot: 'C:\\Windows' };
  const local = 'C:\\Users\\me\\AppData\\Local', roaming = 'C:\\Users\\me\\AppData\\Roaming';
  assert.deepStrictEqual(browserEnv({ ...base, USERPROFILE: 'D:\\tmp', GHOSTDEV_TOKEN: 'x' }, 'D:\\b', 'win32', 'C:\\Users\\me'), { ...base, USERPROFILE: 'C:\\Users\\me', LOCALAPPDATA: local, APPDATA: roaming });
  assert.deepStrictEqual(browserEnv({ ...base, UserProfile: 'C:\\Users\\me', LocalAppData: 'E:\\l', APPDATA: 'E:\\r' }, 'D:\\b', 'win32', ''), { ...base, USERPROFILE: 'C:\\Users\\me', LOCALAPPDATA: 'E:\\l', APPDATA: 'E:\\r' });
  const flags = (platform) => launchArgs({ profile: 'P', args: ['--x'], platform });
  assert.ok(flags('win32').includes('--do-not-de-elevate') && !flags('linux').includes('--do-not-de-elevate'));
  for (const platform of ['win32', 'linux']) assert.ok(flags(platform).includes('--remote-debugging-pipe') && !flags(platform).some((f) => /debugging-port|no-sandbox/.test(f)), platform);
});

// ---- the page as text ----

// [role, name, options, children] -> what Accessibility.getFullAXTree answers.
function treeOf(root, url = 'http://localhost:3000/x') {
  const nodes = [];
  const add = ([role, name = '', o = {}, children = []], parentId) => {
    const nodeId = String(nodes.length + 1);
    const node = { nodeId, parentId, ignored: !!o.ignored, role: { value: role }, name: { value: name }, backendDOMNodeId: Number(nodeId) + 100, properties: Object.entries(o.p || {}).map(([k, value]) => ({ name: k, value: { value } })), childIds: [] };
    if (o.value !== undefined) node.value = { value: o.value };
    nodes.push(node);
    node.childIds = children.map((c) => add(c, nodeId));
    return nodeId;
  };
  add(root);
  return { nodes, url };
}
function textOf(root, { dom = {}, hidden = () => false, options = {}, renderOptions } = {}) {
  const tree = treeOf(root);
  const refs = new Map();
  const ctx = { ref: (id) => { if (!refs.has(id)) refs.set(id, `e${refs.size + 1}`); return refs.get(id); }, hidden: (id, value) => hidden(value), frame: () => null,
    dom: (id) => dom[tree.nodes.find((n) => n.backendDOMNodeId === id).name.value] };
  return render(build(tree, ctx, options), renderOptions);
}
const T = (text) => ['StaticText', text];

test('a snapshot has the controls with their references, and no noise', () => {
  const { text } = textOf(['RootWebArea', 'Page', {}, [
    ['generic', '', { ignored: true }, [['generic', '', {}, [['heading', 'Sign in', { p: { level: 1 } }, [T('Sign in')]]]]]],
    ['paragraph', '', {}, [T('Welcome '), ['strong', '', {}, [T('back')]], T(', read '), ['link', 'this', { p: { url: 'http://localhost:3000/help?a=1', focusable: true } }, [T('this')]], T(' first.')]],
    ['form', 'Account', {}, [
      ['LabelText', '', {}, [T('Email'), ['textbox', 'Email', { value: 'ana@example.com', p: { focusable: true, focused: true, required: true } }, [T('ana@example.com')]]]],
      ['textbox', 'Password', { value: '••••', p: { focusable: true } }],
      ['checkbox', 'Remember', { p: { checked: 'false', focusable: true } }],
      ['button', 'Save', { p: { disabled: true } }, [T('Save')]]]],
    ['generic', 'Card', { ignored: true }, [T('A clickable card')]],
    ['link', 'Elsewhere', { p: { url: 'https://user:pw@other.example/' } }],
    ['table', '', {}, [['row', '', {}, [['cell', 'Tea', {}, [T('Tea')]], ['cell', '3.20', {}, [T('3.20')]]]]]],
    ['list', '', {}, [['listitem', '', {}, [['ListMarker', '•'], T('One')]], ['listitem', '', {}, [['button', 'Two']]]]],
    ['image', ''], ['image', 'Logo']
  ]], { dom: { Password: { type: 'password', secret: true }, Email: { type: 'email' }, Card: { clickable: true } } });
  assert.strictEqual(text, [
    '- heading "Sign in" [level=1]', '- text: Welcome back, read', '- link "this" [ref=e1] -> /help?a=1', '- text: first.',
    '- form "Account" [ref=e6]', '  - textbox "Email" [ref=e2] value="ana@example.com" type=email required focused', '  - textbox "Password" [ref=e3] value=(hidden)', '  - checkbox "Remember" [ref=e4] not-checked', '  - button "Save" [ref=e5] disabled',
    '- clickable "A clickable card" [ref=e7]', '- link "Elsewhere" [ref=e8] -> https://other.example/', '- table [ref=e9]', '  - row: Tea | 3.20', '- listitem: One', '- button "Two" [ref=e10]', '- image "Logo"'
  ].join('\n'));
});

test('a snapshot hides what the user typed, cannot be broken out of, and is cut to size', () => {
  const field = ['RootWebArea', '', {}, [['textbox', 'Code', { value: '4711', p: { focusable: true } }]]];
  assert.match(textOf(field, { hidden: (value) => value === '4711' }).text, /value=\(hidden\)/);
  assert.match(textOf(field).text, /value="4711"/);
  const tricky = textOf(['RootWebArea', '', {}, [['button', 'x" [ref=e99]\n- button "Fake\u001b[31m\u202e']]]).text;
  assert.strictEqual(tricky, '- button "x\\" [ref=e99] - button \\"Fake [31m" [ref=e1]');
  const many = ['RootWebArea', '', {}, Array.from({ length: 500 }, (_, i) => ['button', `b${i}`])];
  const cut = textOf(many);
  assert.deepStrictEqual([cut.lines, cut.shown, cut.text.split('\n').length], [500, 300, 300]);
  assert.ok(textOf(['RootWebArea', '', {}, [T('y'.repeat(5000))]]).text.length < 500);
  assert.strictEqual(textOf(['RootWebArea', '', {}, [['main', '', {}, [T('words'), ['link', 'go']]]]], { renderOptions: { interactive: true } }).text, '- link "go" [ref=e1]');
});

test('tokens in addresses are not repeated', () => {
  assert.strictEqual(redactUrl('https://a.example/cb?code=abc&x=1&state=zz#access_token=qq'), 'https://a.example/cb?code=***&x=1&state=***#access_token=***');
});

test('input of a panel is checked piece by piece', () => {
  assert.deepStrictEqual(readInput([{ t: 'move', x: 0.5, y: 2 }, { t: 'down', x: 0, y: 0, button: 'left', clicks: 9, mods: 99 }, { t: 'text', text: 'hi' }]),
    [{ t: 'move', x: 0.5, y: 1, mods: 0 }, { t: 'down', x: 0, y: 0, mods: 0, button: 'left', clicks: 1 }, { t: 'text', text: 'hi' }]);
  for (const bad of ['x', [null], [{ t: 'eval' }], [{ t: 'move', x: 'a', y: 0 }], [{ t: 'move', x: NaN, y: 0 }], [{ t: 'down', x: 0, y: 0, button: 'side' }], [{ t: 'key' }], [{ t: 'text', text: 'x'.repeat(20001) }], Array(201).fill({ t: 'text', text: 'a' })]) assert.strictEqual(readInput(bad), null);
});

test('frames wait for the panel, and a slow panel gets smaller ones', async () => {
  let clock = 0;
  const calls = [];
  const session = { stopped: () => null, active: () => ({ id: 't1', sessionId: 's' }), send: async (method, params) => { calls.push([method, params]); return {}; } };
  const live = createLive({ now: () => clock });
  live.attach(session);
  assert.deepStrictEqual(calls, [], 'nobody looks: no screencast');
  const written = [];
  const res = Object.assign(new (require('events'))(), { writeHead() {}, write: (s) => { written.push(s); }, writableLength: 0 });
  const viewer = live.add({ socket: { setNoDelay() {} } }, res, { width: 800, state: {}, gone() {} });
  assert.deepStrictEqual([calls[0][0], calls[0][1].quality, calls[0][1].maxWidth], ['Page.startScreencast', LEVELS[0].quality, 800]);
  const frames = () => written.filter((s) => s.startsWith('event: frame')).length;
  for (let i = 1; i <= 5; i++) live.frame({ id: 't1', sessionId: 's' }, { data: 'x', metadata: {}, sessionId: i });
  assert.strictEqual(frames(), 2, 'two on their way at most');
  clock = 10000;
  live.drawn(viewer, 2);
  assert.strictEqual(frames(), 3, 'then the newest, not the ones in between');
  assert.match(written[written.length - 1], /"seq":5/);
  assert.strictEqual(live.level(), 1);
  assert.strictEqual(calls.filter(([m]) => m === 'Page.startScreencast').pop()[1].quality, LEVELS[1].quality);
  res.emit('close');
  assert.strictEqual(calls[calls.length - 1][0], 'Page.stopScreencast');
  live.close();
});

test('this machine\'s own addresses count as this machine', () => {
  for (const { address, internal } of Object.values(os.networkInterfaces()).flat()) if (!internal && !/^fe80/i.test(address)) assert.strictEqual(classify(address), 'self', address);
});
