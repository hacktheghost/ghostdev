'use strict';
// Test support for the orchestration tests: a project with agent workspaces, their tokens,
// and a stand-in for Claude Code's input box.
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const { createHarness, waitFor, FAKE_AGENT } = require('./server-harness');

// Draws an input box like Claude Code's, logs the lines it is given, and reports each as a turn
// through the hooks it was configured with. "dialog" asks for permission instead; a line with
// "noturn" starts no turn. Typed text is echoed into the box by the terminal.
const BOXED = `
const fs = require('fs');
const http = require('http');
const readline = require('readline');
const flag = process.argv.indexOf('--settings');
const hooks = flag < 0 ? null : JSON.parse(fs.readFileSync(process.argv[flag + 1], 'utf8')).hooks;
const hook = (name, fields) => new Promise((resolve) => {
  if (!hooks) return resolve();
  const config = hooks[name][0].hooks[0];
  const req = http.request(config.url, { method: 'POST', headers: config.headers }, (res) => { res.resume(); res.on('end', resolve); });
  req.on('error', resolve);
  req.end(JSON.stringify(Object.assign({ hook_event_name: name }, fields)));
});
const log = process.env.GHOSTDEV_FAKE_LOG_DIR + '/' + process.env.GHOSTDEV_SESSION + '.typed';
const rule = '─'.repeat(40);
const draw = () => process.stdout.write('\\x1b[2J\\x1b[H● ready\\n\\n' + rule + '\\n❯ \\n' + rule + '\\n  ? for shortcuts\\x1b[2A\\r\\x1b[2C');
draw();
async function turn(line) {
  fs.appendFileSync(log, line + '\\n');
  if (line === 'dialog') {
    process.stdout.write('\\x1b[2J\\x1b[H Do you want to proceed?\\n ❯ 1. Yes\\n   2. No\\n');
    return hook('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'ls' } });
  }
  draw();
  if (line.includes('noturn')) return;
  await hook('UserPromptSubmit', { prompt: line });
  await hook('Stop', {});
}
// One turn after the other: the end of the last one is never reported over the next one's dialog.
let last = Promise.resolve();
readline.createInterface({ input: process.stdin, terminal: false }).on('line', (line) => { last = last.then(() => turn(line)); });
`;

async function createProjectBox(prefix, env = {}, options = {}) {
  const box = createHarness(prefix);
  const script = P.join(box.tmp, 'boxed-agent.js');
  fs.writeFileSync(script, BOXED);
  const settings = Object.assign({ GHOSTDEV_DELIVERY_RETRY_MS: '150', GHOSTDEV_DELIVERY_COOLDOWN_MS: '300' }, env);
  let app = await box.boot(settings, options);
  const ctx = { box, script, project: null };

  ctx.app = () => app;
  ctx.restart = async (extra = {}) => {
    await app.close();
    app = await box.boot(Object.assign({}, settings, extra), options);
    return app;
  };
  ctx.addProject = async (name) => {
    box.repo(name);
    const res = await app.post('/projects/add', { path: name });
    assert.strictEqual(res.status, 200, res.text);
    return res.json;
  };
  ctx.project = await ctx.addProject('demo');
  await app.post('/agents/save', { id: 'boxed', name: 'Boxed', command: process.execPath, args: [script], detect: 'claude-hooks', promptArg: 'none' });

  const envFile = (session, name) => {
    try { return fs.readFileSync(P.join(app.server.config.stateDir, 'run', session, 'env', name), 'utf8'); } catch (e) { return null; }
  };
  ctx.envFile = envFile;
  // A ready workspace with its first session and that session's agent token.
  ctx.make = async (name, fields = {}) => {
    const res = await app.post('/workspaces/create', Object.assign({ projectId: ctx.project.id, name, agent: 'fake' }, fields));
    assert.strictEqual(res.status, 200, res.text);
    const ws = await app.status(res.json.id, 'ready');
    const session = ws.sessions[0];
    return { id: ws.id, name: ws.name, branch: ws.branch, session, token: envFile(session, 'GHOSTDEV_TOKEN') };
  };
  // A call as the CLI makes it: the token and no X-Ghostdev header.
  ctx.agent = (who, method, path, body, headers = {}) => app.api(method, path, {
    body, headers: Object.assign({ 'X-Ghostdev-Agent': who.token, 'X-Ghostdev': '0' }, headers)
  });
  ctx.ok = async (promise) => {
    const res = await promise;
    assert.strictEqual(res.status, 200, res.text);
    return res.json;
  };
  ctx.typed = (session) => {
    try { return fs.readFileSync(P.join(box.fakeDir, `${session}.typed`), 'utf8').split('\n').filter(Boolean); } catch (e) { return []; }
  };
  ctx.cleanup = async () => {
    await app.close().catch(() => {});
    await box.cleanup();
  };
  return ctx;
}

module.exports = { createProjectBox, waitFor, FAKE_AGENT };
