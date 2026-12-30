#!/usr/bin/env node
// Signs in as an owner, an editor and a viewer, each in a browser context of its own, against
// real terminals (ttyd, tmux), and fails when a role can do more, or see more, than it should.
//
//   scripts/ui-stack.sh --auth --open --ttyd -- node scripts/ui-roles-check.mjs [--out PREFIX]
//   scripts/ui-stack.sh --sso --open -- node scripts/ui-roles-check.mjs [--out PREFIX]
//
// The owner invites both from Settings, People; both accept in the page. Then the editor types
// into a terminal and tmux shows it; the viewer sees that, presses real keys, and sends input
// straight over the websocket and the API: nothing of it reaches the shell. A change of role
// closes an open terminal. With --sso the same people are signed in by a stand-in identity proxy
// in front of a real nginx, are added by name instead of invited, and a client that reaches nginx
// by itself with the right headers gets nothing. Screenshots: PREFIX-NAME.png.
// Exit status: 0 clean, 1 findings, 2 the run itself failed.
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const require = createRequire(import.meta.url);
const { launchBrowser, pressKey } = require('../server/lib/cdp.js');
const { UI_STACK_ORIGIN: origin, UI_STACK_WORK: work, UI_STACK_USER: user, UI_STACK_PASSWORD: password, UI_STACK_SSO_SECRET: ssoSecret, UI_STACK_SSO_HEADER: ssoHeader, UI_STACK_NGINX: nginx } = process.env;
const sso = !!ssoSecret;
if (!origin || !work || !(password || sso) || !fs.existsSync(path.join(work, 'ttyd.log'))) {
  console.error('ui-roles-check: run it through scripts/ui-stack.sh --auth --open --ttyd (or --sso --open) -- ...');
  process.exit(2);
}
const args = process.argv.slice(2);
const out = args.includes('--out') ? args[args.indexOf('--out') + 1] : '/tmp/ghostdev-roles';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let failures = 0;
const expect = (what, ok, more = '') => { if (!ok) failures++; console.log(`${ok ? 'ok    ' : 'FAIL  '}${what}${ok || !more ? '' : `: ${more}`}`); };

// ---- the stack's own files and tmux ----
const files = path.join(work, 'files');
for (const name of ['shared', 'private']) {
  const dir = path.join(files, name);
  fs.mkdirSync(dir, { recursive: true });
  const git = (...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=ui', '-c', 'user.email=ui@example.invalid', ...a], { stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'README.md'), `# ${name}\n`);
  git('add', '-A');
  git('commit', '-q', '-m', 'first');
  fs.writeFileSync(path.join(dir, 'README.md'), `# ${name}\n\nchanged\n`);
}
const socket = require('../server/lib/config.js').loadConfig({ HOME: path.join(work, 'home'), GHOSTDEV_STATE_DIR: path.join(work, 'state') }).tmuxSocket;
if (!socket || socket === 'default') { console.error('ui-roles-check: this stack has no tmux socket of its own'); process.exit(2); }
const env = { ...process.env, HOME: path.join(work, 'home'), TMUX_TMPDIR: path.join(work, 'tmux') };
delete env.TMUX;
const tmux = (...a) => execFileSync('tmux', ['-L', socket, ...a], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
const typed = (name) => fs.existsSync(path.join(files, 'shared', name));

// ---- the browser ----
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-roles-'));
const browser = launchBrowser({ binary: process.env.CHROMIUM || 'chromium', profile });
process.on('exit', () => {
  browser.kill();
  for (let i = 0; i < 20; i++) try { fs.rmSync(profile, { recursive: true, force: true }); break; } catch { execFileSync('sleep', ['0.1']); }
});
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(130));

const exceptions = [];
browser.cdp.on((m) => { if (m.method === 'Runtime.exceptionThrown') exceptions.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); });
async function openPage(url, [width, height] = [1280, 800]) {
  const { browserContextId } = await browser.cdp.send('Target.createBrowserContext');
  const { targetId } = await browser.cdp.send('Target.createTarget', { url: 'about:blank', browserContextId });
  const { sessionId } = await browser.cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const send = (method, params) => browser.cdp.send(method, params, sessionId);
  await send('Page.enable');
  await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: width < 500 });
  const evaluate = async (expression) => {
    const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (exceptionDetails) throw new Error(`${exceptionDetails.exception?.description || exceptionDetails.text} in ${expression.slice(0, 120)}`);
    return result.value;
  };
  const until = async (expression, ms = 20000) => {
    for (const end = Date.now() + ms; ;) {
      if (await evaluate(expression).catch(() => false)) return true;
      if (Date.now() > end) throw new Error('never came true: ' + expression);
      await sleep(50);
    }
  };
  const visible = (sel) => evaluate(`!!document.querySelector(${JSON.stringify(sel)})?.checkVisibility()`);
  const page = {
    send, evaluate, until, visible,
    click: async (sel) => { await until(`!!document.querySelector(${JSON.stringify(sel)})?.checkVisibility()`); await evaluate(`document.querySelector(${JSON.stringify(sel)}).click()`); },
    fill: (sel, text) => evaluate(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); el.focus(); el.value = ${JSON.stringify(text)}; for (const type of ['input', 'change']) el.dispatchEvent(new Event(type, { bubbles: true })); })()`),
    ready: () => until('document.documentElement.dataset.ready === "true"'),
    key: (combo) => pressKey(send, combo),
    text: (text) => send('Input.insertText', { text }),
    // The status of a request the page's own code would refuse to send.
    ask: (method, at, body) => evaluate(`fetch(${JSON.stringify('/api/' + at)}, { method: '${method}', headers: { 'X-Ghostdev': '1' }, body: ${body ? JSON.stringify(JSON.stringify(body)) : 'undefined'} }).then((r) => r.status)`),
    json: (at) => evaluate(`fetch(${JSON.stringify('/api/' + at)}).then((r) => r.json())`),
    shot: async (name) => fs.writeFileSync(`${out}-${name}.png`, Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64')),
  };
  await send('Page.navigate', { url });
  return page;
}
const FRAME = 'document.querySelector("iframe.terminal")';
const screenOf = (page) => page.evaluate(`(() => { const b = ${FRAME}.contentWindow.term.buffer.active; return Array.from({ length: b.length }, (_, y) => b.getLine(y).translateToString(true)).join('\\n'); })()`);
const SCREEN_HAS = (text) => `(() => { const b = ${FRAME}.contentWindow.term.buffer.active; return Array.from({ length: b.length }, (_, y) => b.getLine(y).translateToString(true)).join('\\n').includes(${JSON.stringify(text)}); })()`;
const waitFor = async (check, ms = 10000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (check()) return true; return false; };

try {
  // ---- the owner, and two invitations ----
  const as = (name) => `${origin}/sso/as?user=${encodeURIComponent(name)}`;
  const owner = await openPage(sso ? as(user) : origin);
  if (!sso) {
    await owner.until('!!document.querySelector("#login-user")');
    await owner.fill('#login-user', user);
    await owner.fill('#login-password', password);
    await owner.click('.login-form .btn.primary');
  }
  await owner.ready();
  expect('the owner sees no badge and all of the bar', !await owner.visible('#role-badge') && await owner.visible('#stats'));
  // Its first lists are in, so that none of them arrives after what is added next and hides it.
  await owner.until('document.documentElement.dataset.live === "events"');
  await sleep(1000);
  const make = (at, body) => owner.evaluate(`import('/js/core/api.js').then((api) => api.post('${at}', ${JSON.stringify(body)}))`);
  const shared = await make('projects/add', { path: 'shared' });
  const secret = await make('projects/add', { path: 'private' });
  const ws = await make('workspaces/create', { projectId: shared.id, kind: 'main', agent: 'shell' });
  const hidden = await make('workspaces/create', { projectId: secret.id, kind: 'main', agent: 'shell' });
  await owner.until(`fetch('/api/sessions').then((r) => r.json()).then((l) => l.filter((s) => s.workspaceId).length >= 2)`);
  const session = (await owner.json('sessions')).find((s) => s.workspaceId === ws.id).name;

  const invite = async (name, role) => {
    await owner.evaluate(`import('/js/settings/surface.js').then((s) => s.openSettings('people'))`);
    await owner.until(`import('/js/core/store.js').then((s) => !!s.project('${shared.id}'))`);
    await owner.click('#pp-invite');
    await owner.until('!!document.querySelector("#pp-user")');
    await owner.fill('#pp-user', name);
    await owner.fill('.pp-form .pp-role', role);
    await owner.click(`.pp-projects input[value="${shared.id}"]`);
    if (role === 'editor') {
      expect('an editor needs the owner to agree to what it means', await owner.visible('.pp-warning') && await owner.evaluate('document.querySelector(".pp-form button[type=submit]").disabled'));
      await owner.shot('invite-editor');
      await owner.click('.pp-agree');
    }
    if (sso) await owner.shot(`add-${name}`);
    await owner.click('.pp-form button[type=submit]');
    if (sso) { await owner.until(`!!document.querySelector('.pp-row[data-user="${name}"]')`); return as(name); }
    await owner.until('!!document.querySelector("#pp-link")');
    const link = await owner.evaluate('document.querySelector("#pp-link").value');
    await owner.evaluate('document.querySelector("#pp-link").closest("dialog").close()');
    return link;
  };
  const accept = async (link, name, size) => {
    const page = await openPage(link, size);
    if (sso) {
      await page.ready();
      await page.until(`!!${FRAME}?.contentWindow?.term`);
      return page;
    }
    await page.until('!!document.querySelector("#invite-password")');
    expect(`${name}: the invitation says who it is for and leaves the address bar`, (await page.evaluate('document.querySelector("#invite-title").textContent')).includes(name) && await page.evaluate('location.hash') === '');
    await page.shot(`accept-${name}`);
    await page.fill('#invite-password', 'a password of ' + name);
    await page.fill('#invite-again', 'a password of ' + name);
    await page.click('dialog.login button[type=submit]');
    await page.ready();
    await page.until(`!!${FRAME}?.contentWindow?.term`);
    return page;
  };
  if (sso) {
    const stranger = await openPage(as('eva'));
    await stranger.until('!!document.querySelector("#noentry-why")');
    expect('somebody the owner has not added is told so, by name', (await stranger.evaluate('document.querySelector("#noentry-why").textContent')).includes('eva') && await stranger.ask('GET', 'sessions') === 403 && !await stranger.visible('#sidebar'));
    await stranger.shot('noentry');
  }
  const editor = await accept(await invite('eva', 'editor'), 'eva');
  const viewerLink = await invite('vic', 'viewer');
  const viewer = await accept(viewerLink, 'vic');
  if (!sso) {
    const again = await openPage(viewerLink);
    await again.until('!!document.querySelector("#invite-leave")');
    expect('a link that was used says so', /used/.test(await again.evaluate('document.querySelector("#invite-error").textContent')));
  } else {
    // nginx itself, as a client of the same network would reach it, with everything right but the address.
    const forged = { [ssoHeader]: user, 'X-Ghostdev-Proxy-Secret': ssoSecret };
    const ask = (at, headers, localAddress = '127.0.0.1') => new Promise((resolve, reject) => { http.get(nginx + at, { headers, localAddress, agent: false }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); if (res.statusCode < 300) res.destroy(), resolve(res.statusCode); }).on('error', reject); });
    expect('the proxy\'s own address with the secret is the owner', await ask('/api/people', forged, '127.0.0.9') === 200 && await ask('/tty/', forged, '127.0.0.9') === 200);
    for (const [what, more, from] of [['the right headers from another address', {}], ['and X-Forwarded-For of the proxy', { 'X-Forwarded-For': '127.0.0.9' }], ['and X-Real-IP of the proxy', { 'X-Real-IP': '127.0.0.9' }],
      ['the proxy\'s address without the secret', { 'X-Ghostdev-Proxy-Secret': '' }, '127.0.0.9'], ['the proxy\'s address with a wrong secret', { 'X-Ghostdev-Proxy-Secret': 'x'.repeat(64) }, '127.0.0.9']]) {
      const got = [];
      for (const at of ['/api/people', '/api/sessions', '/api/events', '/api/shared/tty', '/api/machines/tty', '/tty/', '/tty/ws']) got.push(await ask(at, { ...forged, ...more }, from));
      expect(`forged: ${what} gets nothing`, got.every((s) => s === 401), got.join());
    }
    const claim = (page) => page.evaluate(`fetch('/api/people', { headers: { ${JSON.stringify(ssoHeader)}: ${JSON.stringify(user)} } }).then((r) => r.status)`);
    expect('forged: a viewer or an editor who sends the owner\'s name stays who they are', await claim(viewer) === 403 && await claim(editor) === 403);
  }

  // ---- what each sees ----
  for (const [name, page, badge] of [['editor', editor, 'Editor'], ['viewer', viewer, 'Viewer']]) {
    expect(`${name}: the badge says ${badge}`, await page.evaluate('document.querySelector("#role-badge").textContent') === badge && await page.visible('#role-badge'));
    expect(`${name}: only the shared project`, JSON.stringify((await page.json('projects')).map((p) => p.name)) === '["shared"]' && !(await page.evaluate('document.body.innerText')).includes('private'));
    expect(`${name}: only its session`, JSON.stringify((await page.json('sessions')).map((s) => s.name)) === JSON.stringify([session]));
    expect(`${name}: not offered what is the owner's`, !await page.visible('#side-add-project') && !await page.visible('#stats') && !await page.visible('#side-new-session'));
    expect(`${name}: ttyd is out of reach`, await page.evaluate(`fetch('/tty/?arg=${session}').then((r) => r.status)`) === 403);
    expect(`${name}: another project is refused`, await page.ask('GET', `git/status?ws=${hidden.id}`) === 403 && await page.ask('GET', 'fs/read?path=private/README.md') === 403);
    expect(`${name}: the owner's routes are refused`, await page.ask('POST', 'projects/add', { path: 'private' }) === 403 && await page.ask('GET', 'people') === 403 && await page.ask('GET', 'accounts') === 403);
  }
  expect('viewer: no way offered to start or type', !await viewer.visible('#side-new-workspace') && !await viewer.visible('.group-add') && await editor.visible('#side-new-workspace'));

  // ---- typing ----
  const type = async (page, text) => {
    await page.evaluate(`${FRAME}.focus(); ${FRAME}.contentWindow.term.focus()`);
    await page.text(text);
    await page.key('Enter');
  };
  await editor.until(`${FRAME}.contentWindow.document.documentElement.dataset.state === 'attached'`);
  await viewer.until(`${FRAME}.contentWindow.document.documentElement.dataset.state === 'attached'`);
  await type(editor, 'echo by-the-editor | tee typed-by-editor');
  expect('the editor types into the real shell', await waitFor(() => typed('typed-by-editor')));
  await viewer.until(SCREEN_HAS('by-the-editor')).then(() => expect('the viewer sees it', true), () => expect('the viewer sees it', false));
  await editor.shot('editor');
  await viewer.shot('viewer');

  await type(viewer, 'touch typed-by-viewer');
  // The page is theirs to change: with its own guard off, and by hand over a socket of its own.
  await viewer.evaluate(`${FRAME}.contentWindow.term.options.disableStdin = false`);
  await type(viewer, 'touch typed-by-viewer');
  const sent = await viewer.evaluate(`(async () => {
    const { ticket, readOnly } = await (await fetch('/api/shared/ticket', { method: 'POST', headers: { 'X-Ghostdev': '1' }, body: JSON.stringify({ s: '${session}', readOnly: false, role: 'editor' }) })).json();
    const ws = new WebSocket(location.origin.replace('http', 'ws') + '/api/shared/tty?arg=${session}&readOnly=false&t=' + ticket);
    await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
    let got = 0;
    ws.onmessage = () => { got += 1; };
    ws.send('{"columns":100,"rows":30}');
    for (const text of ['0touch typed-by-viewer\\r', '0\\u0002(', '0\\u0002:run-shell "touch ${files}/shared/typed-by-viewer"\\r']) { ws.send(text); ws.send(new TextEncoder().encode(text)); }
    await new Promise((r) => setTimeout(r, 1500));
    const open = ws.readyState === 1;
    ws.close();
    return { got, open, readOnly };
  })()`);
  expect('the viewer has a live, read-only socket of their own', sent.got > 0 && sent.open && sent.readOnly === true, JSON.stringify(sent));
  for (const [at, body] of [['sessions/send', { s: session, text: 'touch typed-by-viewer', enter: true }], ['sessions/kill', { s: session }], ['workspaces/terminal', { id: ws.id, agent: 'shell' }],
    ['workspaces/delete', { id: ws.id }], ['fs/create', { path: 'shared', name: 'typed-by-viewer' }], ['git/stage', { ws: ws.id, paths: ['README.md'] }]]) {
    expect(`viewer: POST ${at} is refused`, await viewer.ask('POST', at, body) === 403);
  }
  const ttySocket = await viewer.evaluate(`new Promise((done) => { const ws = new WebSocket(location.origin.replace('http', 'ws') + '/tty/ws?arg=${session}', ['tty']); ws.onopen = () => done('open'); ws.onerror = () => done('refused'); })`);
  expect('viewer: ttyd\'s own websocket is refused', ttySocket === 'refused');
  await sleep(500);
  expect('nothing the viewer typed or sent reached the shell', !typed('typed-by-viewer') && !tmux('capture-pane', '-p', '-S', '-', '-t', `=${session}:`).includes('typed-by-viewer'));
  expect('tmux has the viewer as read-only', tmux('list-clients', '-t', `=${session}`, '-F', '#{client_readonly}').trim().split('\n').includes('1'));

  // ---- the views ----
  await viewer.evaluate(`import('/js/panels/host.js').then((p) => p.open('files'))`);
  await viewer.until('[...document.querySelectorAll("#files-list li")].some((li) => li.textContent.includes("README.md"))');
  expect('viewer: the files are there, and no way to change them', await viewer.until('document.querySelector("#files-list").checkVisibility()') && !await viewer.visible('#files-upload'));
  await viewer.evaluate(`import('/js/panels/host.js').then((p) => p.open('changes'))`);
  await viewer.until('document.querySelector("#panel-changes")?.textContent.includes("README.md")');
  expect('viewer: the changes, without the commit box', !await viewer.visible('.ch-footer'));
  await viewer.shot('viewer-changes');
  await editor.evaluate(`import('/js/panels/host.js').then((p) => p.open('files'))`);
  await editor.until('[...document.querySelectorAll("#files-list li")].some((li) => li.textContent.includes("README.md"))');
  await editor.until('document.querySelector("#files-list").checkVisibility()');
  expect('editor: files can be changed', await editor.visible('#files-upload'));

  // ---- what else a project has: artifacts, files for agents, databases, missions ----
  const token = fs.readFileSync(path.join(work, 'state', 'run', session, 'env', 'GHOSTDEV_TOKEN'), 'utf8');
  // As the agent of that session: straight to the server, with a secret of its own.
  const agent = async (at, body) => {
    const res = await fetch(`${process.env.UI_STACK_SERVER}/agent/${at}`, { method: 'POST', signal: AbortSignal.timeout(15000), headers: { 'X-Ghostdev-Agent': token }, body: JSON.stringify(body) });
    if (res.status !== 200) throw new Error(`agent/${at}: ${res.status} ${await res.text()}`);
    return res.json();
  };
  const artifact = (await agent('artifacts/publish', { path: 'README.md', title: 'The report' })).id;
  await agent('files/request', { what: 'the logo, please' });
  await make('artifacts/comment', { id: artifact, version: 1, text: 'said by the owner' });
  await make('db/save', { ws: ws.id, name: 'Shop', engine: 'postgres', host: 'db.internal.example', port: 1, database: 'x', user: 'sam', password: 'not-for-them' });
  await make('db/save', { ws: ws.id, name: 'Writable', engine: 'postgres', host: 'db.internal.example', port: 1, database: 'y', user: 'sam', password: 'not-for-them', writes: true });
  const standIn = path.join(work, 'stand-in.cjs');
  fs.writeFileSync(standIn, "if (process.argv.includes('--version')) console.log('1.0.0'); else { console.log('at work'); process.stdin.resume(); }\n");
  await make('agents/save', { id: 'stand-in', name: 'Stand-in', command: process.execPath, args: [standIn], detect: 'activity', promptArg: 'positional' });
  const members = [{ name: 'lead', role: 'lead', agent: 'stand-in', lead: true, instructions: 'only the owner reads this' }];
  const crew = await make('crews/create', { name: 'Squad', projects: [shared.id], members });
  const other = await make('crews/create', { name: 'Hidden squad', projects: [secret.id], members });
  const mission = await make('crews/assign', { crew: crew.id, project: shared.id, title: 'Paint the shed', body: 'Green.' });
  const elsewhere = await make('crews/assign', { crew: other.id, project: secret.id, title: 'Out of sight', body: 'x' });

  const panel = (page, id) => page.evaluate(`import('/js/panels/host.js').then((p) => p.open('${id}'))`);
  for (const [name, page] of [['viewer', viewer], ['editor', editor]]) {
    await panel(page, 'artifacts');
    await page.click(`.ar-row[data-artifact="${artifact}"]`);
    await page.until('!!document.querySelector("iframe.ar-frame")');
    await page.until('document.querySelector(".ar-comments")?.textContent.includes("said by the owner")');
    if (!await page.visible('.ar-comments')) await page.click('.ar-toggle');
    expect(`${name}: the artifact, and no way to share it`, !await page.visible('.ar-share-button') && await page.visible('.ar-form') === (name === 'editor'));
    expect(`${name}: what the owner said is not theirs to delete`, !await page.visible('.ar-comment .iconbtn'));
    await page.click('.ar-more');
    await page.until('!!document.querySelector(".menu")');
    expect(`${name}: nor the artifact`, await page.evaluate('document.querySelectorAll(".menu button").length') === 1);
    await page.key('Escape');
  }
  await editor.fill('.ar-form textarea', 'said by the editor');
  await editor.click('.ar-form button[type=submit]');
  await viewer.until('document.querySelector(".ar-comments").textContent.includes("said by the editor")');
  expect('an editor\'s comment names them, and is theirs to delete', await viewer.evaluate('document.querySelector(".ar-comments li:last-child").textContent.includes("eva")') && await editor.visible('.ar-comments li:last-child .iconbtn'));
  await viewer.shot('viewer-artifact');
  await editor.shot('editor-artifact');

  for (const [name, page] of [['viewer', viewer], ['editor', editor]]) {
    await panel(page, 'database');
    await page.until('!!document.querySelector(".db-pick option")');
    await page.until('!!document.querySelector(".db-problem")'); // nothing answers at that address
    const names = await page.evaluate('[...document.querySelectorAll(".db-pick option")].map((o) => o.textContent).join()');
    expect(`${name}: the databases they may see`, names === (name === 'editor' ? 'Shop,Writable' : 'Shop'), names);
    expect(`${name}: ${name === 'editor' ? 'statements, but' : 'no statements and'} no settings`, await page.visible('.db-nav .seg[data-needs="editor"]') === (name === 'editor') && !await page.visible('.db-add') && !await page.visible('.db-edit'));
    const told = JSON.stringify(await page.json(`db?ws=${ws.id}`));
    expect(`${name}: no password${name === 'viewer' ? ', and not where it is' : ''}`, !told.includes('not-for-them') && (name === 'editor' || !(told + await page.evaluate('document.body.innerText')).includes('internal.example')));
    expect(`${name}: another project's databases are refused`, await page.ask('GET', `db?ws=${hidden.id}`) === 403);
  }
  expect('viewer: a statement is refused', await viewer.ask('POST', 'db/query', { ws: ws.id, id: 'x', sql: 'SELECT 1' }) === 403);
  await viewer.shot('viewer-database');

  expect('a request for files is an editor\'s to answer', await editor.until('!!document.querySelector(".dr-ask")').catch(() => false) && !await viewer.evaluate('!!document.querySelector(".dr-ask")') && await viewer.ask('GET', 'drops') === 403);
  await editor.shot('editor-request');
  await editor.evaluate(`import('/js/drop/index.js').then((d) => d.attach({ workspace: '${ws.id}', to: () => 'shared' }, [{ path: 'from-editor.txt', file: new File(['hello'], 'from-editor.txt') }]))`);
  expect('editor: a dropped file arrives in the workspace', await waitFor(() => fs.existsSync(path.join(files, 'shared', '.ghostdev', 'inbox', 'from-editor.txt'))));
  expect('editor: not in another project', await editor.ask('POST', 'drops/begin', { ws: hidden.id, items: [{ path: 'x', size: 1 }] }) === 403 && await editor.ask('POST', 'drops/begin', { dir: 'private', items: [{ path: 'x', size: 1 }] }) >= 400);
  expect('previews are an editor\'s', await editor.ask('GET', `preview/ports?ws=${ws.id}`) === 200 && await viewer.ask('GET', `preview/ports?ws=${ws.id}`) === 403 && await editor.ask('GET', `preview/ports?ws=${hidden.id}`) === 403);
  expect('the agent browser stays the owner\'s', await editor.ask('GET', `browser/status?ws=${ws.id}`) === 403);

  await viewer.evaluate(`import('/js/orch/crews/home.js').then((c) => c.openCrews({ tab: 'missions' }))`);
  await viewer.until('!!document.querySelector(".cr-mission")');
  expect('viewer: the missions of the shared project only', await viewer.evaluate('document.querySelectorAll(".cr-mission").length') === 1 && !(await viewer.evaluate('document.body.innerText')).includes('Out of sight'));
  expect('viewer: no way offered to give one', !await viewer.visible('.cr-home .or-head-tools button'));
  await viewer.shot('viewer-missions');
  await viewer.click('.cr-home [data-tab="crews"]');
  await viewer.until('!!document.querySelector(".cr-crew")');
  expect('viewer: the crew, and nothing to change it with', !await viewer.visible('.cr-crew-actions') && !(await viewer.evaluate('document.body.innerText')).includes('Hidden squad') && !JSON.stringify(await viewer.json('crews')).includes('only the owner reads this'));
  await viewer.evaluate(`import('/js/orch/crews/office.js').then((o) => o.openOffice('${mission.id}'))`);
  await viewer.until('!!document.querySelector(".cr-office .cr-card")');
  expect('viewer: the office, read only', !await viewer.evaluate('[...document.querySelectorAll(".cr-office [data-act=stop], .cr-office [data-act=resume], .cr-office [data-act=remove]")].some((b) => b.checkVisibility())') && await viewer.visible('.cr-office .cr-feed, .cr-office .cr-card'));
  await viewer.shot('viewer-office');
  for (const [name, page] of [['viewer', viewer], ['editor', editor]]) {
    expect(`${name}: a mission is not theirs to stop, nor another project's to see`, await page.ask('POST', 'crews/missions/stop', { id: mission.id }) === 403 && await page.ask('GET', `crews/missions/get?id=${elsewhere.id}`) === 403);
  }
  for (const m of [mission, elsewhere]) await make('crews/missions/stop', { id: m.id });
  // Back to the terminal, which is what the page opens with again.
  await viewer.evaluate(`import('/js/workbench/index.js').then((w) => w.openSession('${session}'))`);

  // ---- the owner changes their mind ----
  await owner.evaluate(`import('/js/settings/surface.js').then((s) => s.openSettings('people'))`);
  await owner.until('document.querySelectorAll(".pp-row").length === 3');
  await owner.shot('people');
  if (!sso) {
    // A new password for the viewer: the one they have stops, and the link sets another.
    await owner.click('.pp-row[data-user="vic"] .pp-actions button:nth-child(2)');
    await owner.click('dialog[open] .ask-actions .btn.danger');
    await owner.until('!!document.querySelector("#pp-link")');
    const link = await owner.evaluate('document.querySelector("#pp-link").value');
    await owner.shot('reset-link');
    await owner.evaluate('document.querySelector("#pp-link").closest("dialog").close()');
    await viewer.until('!!document.querySelector("dialog.login #login-user")');
    const signIn = (word) => viewer.evaluate(`fetch('/api/auth/login', { method: 'POST', headers: { 'X-Ghostdev': '1' }, body: JSON.stringify({ user: 'vic', password: '${word}' }) }).then((r) => r.status)`);
    expect('reset: the old password does not work any more', await signIn('a password of vic') === 401);
    await viewer.send('Page.navigate', { url: 'about:blank' });
    await viewer.send('Page.navigate', { url: link });
    await viewer.until('!!document.querySelector("#invite-password")');
    expect('reset: the page asks for a new password', /new password/i.test(await viewer.evaluate('document.querySelector(".login-notice").textContent')));
    await viewer.shot('reset-page');
    await viewer.fill('#invite-password', 'another password of vic');
    await viewer.fill('#invite-again', 'another password of vic');
    await viewer.click('dialog.login button[type=submit]');
    await viewer.ready();
    await viewer.until(`${FRAME}?.contentWindow?.document.documentElement.dataset.state === 'attached'`);
    expect('reset: with it they are in again', await viewer.ask('GET', 'sessions') === 200);
  }
  const people = (await owner.json('people')).people;
  await make('people/update', { id: people.find((p) => p.user === 'eva').id, role: 'viewer' });
  if (sso) {
    await editor.until('document.querySelector("#role-badge")?.textContent === "Viewer"');
    expect('an editor made a viewer is one at once', await editor.ask('POST', 'sessions/send', { s: session, text: 'x' }) === 403);
  } else {
    await editor.until('!!document.querySelector("dialog.login #login-user")');
    expect('an editor made a viewer is signed out, terminal and all', true);
  }
  await make('people/remove', { id: people.find((p) => p.user === 'vic').id });
  await viewer.until(`!!document.querySelector("dialog.login ${sso ? '#noentry-why' : '#login-user'}")`);
  expect('somebody removed is out', await viewer.ask('GET', 'sessions') === (sso ? 403 : 401));
  // The other one watches as a viewer now: theirs goes with their page.
  if (sso) await editor.send('Page.close');
  expect('their terminals are closed', await waitFor(() => !tmux('list-clients', '-t', `=${session}`, '-F', '#{client_readonly}').includes('1')));
  const audit = await owner.json('people/audit');
  expect('the owner can read who did what', audit.some((e) => e.user === 'vic' && e.status === 403 && e.action === 'POST /sessions/send') && !JSON.stringify(audit).includes('touch typed-by-viewer'));

  // ---- a phone ----
  const phone = await accept(await invite('pia', 'viewer'), 'pia', [390, 844]);
  expect('phone: the badge fits in the bar', await phone.visible('#role-badge') && await phone.evaluate('document.documentElement.scrollWidth <= innerWidth && document.querySelector("#role-badge").getBoundingClientRect().right <= innerWidth'));
  expect('phone: no keys bar for a viewer', !await phone.visible('#keybar'));
  await phone.shot('phone');
  await owner.evaluate(`import('/js/settings/surface.js').then((s) => s.openSettings('people'))`);
  await owner.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await sleep(400);
  await owner.shot('people-phone');
  if (sso) {
    await phone.evaluate(`import('/js/settings/surface.js').then((s) => s.openSettings('security'))`);
    await phone.click('#auth-logout');
    await phone.until('location.pathname === "/sso/login"');
    expect('signing out is the proxy\'s', true);
  }
  expect('no uncaught exception', !exceptions.length, exceptions.join('\n'));
} catch (e) {
  console.error(e.stack || e);
  process.exit(2);
}
console.log(failures ? `${failures} finding(s)` : 'clean');
process.exit(failures ? 1 : 0);
