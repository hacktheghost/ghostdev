'use strict';
// Programs installed and kept up to date by the server itself (lib/software), from the request to
// the files: npm, node, the registry, nodejs.org and the vendors are stand-ins (helpers/fake-npm.js).
// Nothing real is installed or asked.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const { execFileSync } = require('child_process');
const { createHarness, waitFor } = require('./helpers/server-harness');
const { WIN } = require('./helpers/platform');
const { writeMachine, nodeArchive, startSources, publish, vendorSources } = require('./helpers/fake-npm');

const skip = WIN ? 'the stand-ins are POSIX scripts' : false;
const QWEN = '@qwen-code/qwen-code';
let h, app, sources, bin, log, vendors, turns = {};
const control = { hosts: {} };
const tools = (...names) => P.join(h.env.GHOSTDEV_STATE_DIR, 'tools', ...names);
const view = (q = '') => app.get('/software' + q);
const item = async (id, q) => (await view(q)).items.find((i) => i.id === id);
const job = async (id) => (await view()).jobs.find((j) => j.id === id);
const over = (id, key) => waitFor(async () => { const j = await job(id); return j && (!key || j.key === key) && ['done', 'failed', 'cancelled'].includes(j.state) && j; }, { timeout: 30000, what: `the end of ${id}` });
async function install(id, more = {}) {
  const r = await app.post('/software/install', { id, ...more });
  assert.strictEqual(r.status, 200, r.text);
  return over(id, r.json.job.key);
}
const says = (file) => execFileSync(file, ['--version'], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } }).trim();
const folders = (id) => fs.readdirSync(tools('managed', id)).filter((n) => n !== 'versions.json');
const code = (res, status, wanted) => assert.deepStrictEqual([res.status, res.json && res.json.code], [status, wanted], res.text);
const check = () => app.post('/software/check', {});

test.before(async () => {
  if (skip) return;
  h = createHarness('gdsoft-');
  bin = P.join(h.tmp, 'bin');
  log = P.join(h.tmp, 'installs.log');
  fs.mkdirSync(bin);
  writeMachine(bin, log);
  vendors = vendorSources(P.join(h.tmp, 'vendors'));
  vendors.put('1.6.7');
  Object.assign(control, { log, sources: vendors.sources });
  sources = await startSources(nodeArchive(P.join(h.tmp, 'dist'), log), control);
  app = await h.boot({
    PATH: [bin, '/usr/bin', '/bin'].join(':'), GHOSTDEV_AGENT_PATH: bin + ':' + P.join(h.env.HOME, '.local', 'bin'), GHOSTDEV_AGENT_REGISTRY: sources.url, GHOSTDEV_NODE_DIST: sources.url, GHOSTDEV_SOFTWARE_SOURCES: sources.url,
    HTTPS_PROXY: '', https_proxy: '', ALL_PROXY: '', all_proxy: ''
  }, { software: { pumpMs: 100, calmMs: 50, inTurn: async (id) => turns[id] || [] } });
});
test.after(async () => { if (h) { await app.close(); await h.cleanup(); await sources.close(); } });

test('one request installs an agent, with the Node it needs, and says each step', { skip }, async () => {
  const plan = await app.get('/software/plan?id=qwen');
  assert.deepStrictEqual([plan.method, plan.from, plan.what, plan.version, plan.node.major, plan.blocked], ['managed', 'registry.npmjs.org', QWEN, '0.34.0', 24, []]);
  assert.strictEqual(plan.where, tools('managed', 'qwen'));
  assert.ok(plan.others.includes('script'));

  const stream = app.subscribe();
  const done = await install('qwen');
  assert.deepStrictEqual([done.state, done.method, done.from, done.to], ['done', 'managed', null, '0.34.0'], JSON.stringify(done));
  assert.deepStrictEqual(done.steps.map((s) => [s.id, s.state]), [['node', 'done'], ['download', 'done'], ['install', 'done'], ['check', 'done']]);
  assert.ok(done.facts.some((f) => f.kind === 'command' && f.text.includes(`${QWEN}@0.34.0`)), 'the command is shown');
  assert.match(done.output, /added 1 package/);
  assert.ok(stream.events.some((e) => e.type === 'software' && e.data.job && e.data.job.state === 'running'));
  stream.close();

  const now = await item('qwen');
  assert.deepStrictEqual([now.version, now.by, now.mine, now.keep, now.update, now.node, now.previous], ['0.34.0', 'ghostdev', true, true, false, true, null]);
  assert.strictEqual(now.path, tools('bin', 'qwen'));
  assert.strictEqual(says(tools('bin', 'qwen')), '0.34.0', 'without the PATH of the user');
  const launcher = fs.readFileSync(tools('bin', 'qwen'), 'utf8');
  assert.match(launcher, /QWEN_CODE_SYSTEM_DEFAULTS_PATH/, 'and it does not update itself behind our back');
  assert.strictEqual((await app.get('/agents')).find((a) => a.id === 'qwen').available, true);
  assert.ok(!fs.existsSync(tools('work', 'npm-cache')));
});

test('a new version is seen, put in beside the old one, and can be taken back', { skip }, async () => {
  publish(log, { [QWEN]: { version: '0.35.0' } });
  await app.post('/software/settings', { keep: false });
  await new Promise((r) => setTimeout(r, 50));
  // The answer of the registry is kept for a minute: ask as if that had passed.
  const real = Date.now;
  Date.now = () => real() + 7 * 3600 * 1000;
  try {
    const seen = await item('qwen');
    assert.deepStrictEqual([seen.latest, seen.update, seen.keep], ['0.35.0', true, false]);
    assert.strictEqual(await job('qwen').then((j) => j.state), 'done');
    const done = await install('qwen', { action: 'update' });
    assert.deepStrictEqual([done.state, done.from, done.to], ['done', '0.34.0', '0.35.0'], JSON.stringify(done));
    assert.strictEqual(says(tools('bin', 'qwen')), '0.35.0');
    assert.strictEqual(folders('qwen').length, 2, 'the one before stays');
    assert.strictEqual((await item('qwen')).previous, '0.34.0');

    const r = await app.post('/software/rollback', { id: 'qwen' });
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual((await over('qwen', r.json.job.key)).state, 'done');
    assert.strictEqual(says(tools('bin', 'qwen')), '0.34.0');
    const back = await item('qwen');
    assert.deepStrictEqual([back.version, back.skipped, back.update], ['0.34.0', true, true], 'and that version is not put in again by itself');
  } finally { Date.now = real; }
});

test('kept up to date: an agent in a turn is waited for, a version that does not start is not kept', { skip }, async () => {
  const real = Date.now;
  let hours = 8;
  Date.now = () => real() + hours * 3600 * 1000;
  try {
    await app.post('/software/settings', { keep: true });
    await check();
    assert.strictEqual((await job('qwen')).action, 'rollback', 'the skipped version was not taken');

    publish(log, { [QWEN]: { version: '0.36.0' } });
    hours++;
    turns = { qwen: ['g-abc12345-1'] };
    await check();
    const waiting = await waitFor(async () => { const j = await job('qwen'); return j.action === 'update' && j.wait && j; }, { what: 'the update to wait' });
    assert.deepStrictEqual([waiting.state, waiting.by, waiting.wait.code], ['queued', 'schedule', 'busy']);
    turns = {};
    assert.strictEqual((await over('qwen', waiting.key)).state, 'done');
    assert.strictEqual(says(tools('bin', 'qwen')), '0.36.0');
    const told = (await app.get('/notices')).find((n) => n.code === 'software.updated');
    assert.deepStrictEqual([told.level, told.params.from, told.params.to], ['info', '0.34.0', '0.36.0']);

    publish(log, { [QWEN]: { version: '0.37.0', broken: ['0.37.0'] } });
    hours++;
    await check();
    const failed = await waitFor(async () => { const j = await job('qwen'); return j.state === 'failed' && j; }, { timeout: 20000, what: 'the failure' });
    assert.deepStrictEqual([failed.to, failed.kept, failed.steps.find((s) => s.state === 'failed').id], ['0.37.0', '0.36.0', 'check']);
    assert.strictEqual(says(tools('bin', 'qwen')), '0.36.0');
    assert.strictEqual(folders('qwen').length, 2, 'nothing of it is left');
    assert.strictEqual((await app.get('/notices')).find((n) => n.code === 'software.updateFailed').level, 'attention');
    const { history } = await view();
    assert.deepStrictEqual(history.slice(0, 2).map((e) => [e.to, e.ok, e.by]), [['0.37.0', false, 'schedule'], ['0.36.0', true, 'schedule']]);
    // Three times, and then only a newer one.
    for (let i = 0; i < 3; i++) { hours += 24; await check(); await waitFor(async () => (await job('qwen')).state === 'failed', { what: 'the next try' }); }
    assert.strictEqual((await view()).history.filter((e) => e.to === '0.37.0').length, 3);
  } finally { Date.now = real; turns = {}; }
});

test('cancelling stops it and leaves nothing; a failure says why and what else there is', { skip }, async () => {
  publish(log, { '@google/gemini-cli': { slow: 20000 } });
  const r = await app.post('/software/install', { id: 'gemini' });
  await waitFor(async () => { const s = (await job('gemini')).steps.find((x) => x.id === 'download'); return s && s.received > 0; }, { what: 'the download to move' });
  const second = await app.post('/software/install', { id: 'gemini' });
  assert.strictEqual(second.json.job.key, r.json.job.key, 'one at a time');
  const c = await app.post('/software/cancel', { id: 'gemini' });
  assert.strictEqual(c.json.job.state, 'cancelled', c.text);
  assert.deepStrictEqual(folders('gemini'), []);
  assert.ok(!fs.existsSync(tools('work', 'npm-cache')));
  assert.strictEqual((await item('gemini')).available, false);
  code(await app.post('/software/cancel', { id: 'gemini' }), 409, 'software.noJob');

  publish(log, { '@google/gemini-cli': { fails: 'ENOSPC' } });
  const failed = await install('gemini');
  assert.deepStrictEqual([failed.state, failed.cause, failed.kept], ['failed', 'noSpace', null]);
  assert.match(failed.detail, /ENOSPC/);
  assert.deepStrictEqual(folders('gemini'), []);
  await app.post('/software/dismiss', { id: 'gemini' });
  assert.strictEqual(await job('gemini'), undefined);
  publish(log, {});
});

test("the vendor's build is checked against the vendor's checksum", { skip }, async () => {
  const done = await install('antigravity');
  assert.deepStrictEqual([done.state, done.to], ['done', '1.6.7'], JSON.stringify(done));
  assert.ok(done.facts.some((f) => /^[0-9a-f]{128}$/.test(f.sha512 || '')));
  assert.match(says(tools('bin', 'agy')), /1\.6\.7/);
  assert.match(fs.readFileSync(tools('bin', 'agy'), 'utf8'), /AGY_CLI_DISABLE_AUTO_UPDATE/);

  const real = Date.now;
  Date.now = () => real() + 200 * 3600 * 1000;
  try {
    vendors.put('1.6.8');
    vendors.sources['storage.example/agy/1.6.8/agy.tar.gz'] = Buffer.from('something else');
    const failed = await install('antigravity', { action: 'update' });
    assert.deepStrictEqual([failed.state, failed.cause, failed.kept], ['failed', 'checksum', '1.6.7']);
    assert.match(says(tools('bin', 'agy')), /1\.6\.7/);
    assert.strictEqual(folders('antigravity').length, 1);
  } finally { Date.now = real; }
  const gone = await app.post('/software/remove', { id: 'antigravity' });
  assert.strictEqual(gone.status, 200, gone.text);
  assert.ok(!fs.existsSync(tools('bin', 'agy')) && !fs.existsSync(tools('managed', 'antigravity')));
});

test("an installer is downloaded to a file and run from there; when it fails, what was there is put back", { skip }, async () => {
  const mine = P.join(h.env.HOME, '.local', 'bin', 'kiro-cli');
  const plan = await app.get('/software/plan?id=kiro');
  assert.deepStrictEqual([plan.method, plan.what, plan.from], ['script', 'https://cli.kiro.dev/install', 'cli.kiro.dev']);
  const done = await install('kiro');
  assert.deepStrictEqual([done.state, done.to], ['done', '1.6.8'], JSON.stringify(done));
  const fact = done.facts.find((f) => f.kind === 'script');
  assert.deepStrictEqual([fact.url, fact.sha256.length], ['https://cli.kiro.dev/install', 64]);
  assert.match(done.output, /--force --no-modify-path/);
  assert.ok(!fs.existsSync(fact.path), 'the file is not left there');
  assert.deepStrictEqual([(await item('kiro')).mine, (await item('kiro')).keep], [true, true]);

  const real = Date.now;
  Date.now = () => real() + 400 * 3600 * 1000;
  try {
    vendors.put('1.7.0', { kiroFails: true });
    const failed = await install('kiro', { action: 'update', method: 'script' });
    assert.deepStrictEqual([failed.state, failed.cause], ['failed', 'network']);
    assert.match(says(mine), /1\.6\.8/, 'the installer had removed it');
    vendors.put('1.7.0');
    assert.strictEqual((await install('kiro', { action: 'update', method: 'script' })).state, 'done');
    assert.match(says(mine), /1\.7\.0/);
    assert.strictEqual((await item('kiro')).previous, '1.6.8');
    const back = await app.post('/software/rollback', { id: 'kiro' });
    assert.strictEqual((await over('kiro', back.json.job.key)).state, 'done');
    assert.match(says(mine), /1\.6\.8/);
  } finally { Date.now = real; }
  code(await app.post('/software/remove', { id: 'kiro' }), 409, 'software.notOurs');
});

test("a copy of the user's is left alone, and offered", { skip }, async () => {
  const theirs = P.join(bin, 'codex');
  fs.writeFileSync(theirs, '#!/bin/sh\n[ "$1" != update ] || { echo "Error: EACCES: permission denied, open \'/opt/x\'" >&2; exit 1; }\necho codex-cli 0.100.0\n', { mode: 0o755 });
  const before = fs.readFileSync(theirs, 'utf8');
  const now = await item('codex', '?refresh=1');
  assert.deepStrictEqual([now.version, now.by, now.mine, now.keep], ['0.100.0', 'vendor', false, false]);
  assert.strictEqual((await app.get('/software/plan?id=codex&action=update')).method, 'own');
  const failed = await install('codex', { action: 'update' });
  assert.deepStrictEqual([failed.method, failed.state, failed.cause, failed.kept], ['own', 'failed', 'permission', '0.100.0']);
  assert.strictEqual(fs.readFileSync(theirs, 'utf8'), before);
  const set = await app.post('/software/settings', { id: 'codex', keep: true });
  assert.strictEqual(set.json.items.find((i) => i.id === 'codex').keep, true);
});

test('who may ask, and for what', { skip }, async () => {
  for (const path of ['/software/install', '/software/remove', '/software/settings', '/software/check']) {
    code(await app.api('POST', path, { body: { id: 'qwen' }, headers: { 'x-ghostdev-relay': '1' } }), 403, 'software.fromPhone');
  }
  code(await app.post('/software/install', { id: '../x' }), 400, 'software.unknown');
  code(await app.post('/software/install', { id: 'pwsh' }), 400, 'software.unknown'); // Windows only
  code(await app.post('/software/install', { id: 'qwen', method: 'rm' }), 400, 'software.method');
  code(await app.post('/software/settings', { keep: 'yes' }), 400, 'software.value');
  code(await app.post('/software/settings', { id: 'qwen', skip: '$(x)' }), 400, 'software.value');
  code(await app.post('/software/rollback', { id: 'gemini' }), 409, 'software.noPrevious');
});

test('what starts by itself waits for an agent that is being updated', { skip }, async () => {
  const { guard } = app.server.app.parts;
  const real = Date.now;
  Date.now = () => real() + 900 * 3600 * 1000;
  try {
    publish(log, { [QWEN]: { version: '0.38.0', slow: 1500 } });
    const r = await app.post('/software/install', { id: 'qwen', action: 'update' });
    await waitFor(async () => (await job('qwen')).state === 'running', { what: 'the update to run' });
    const held = guard.admit({ kind: 'delegation', agent: 'qwen' });
    assert.deepStrictEqual([held.ok, held.code, held.params.name], [false, 'machine.agentUpdating', 'Qwen Code']);
    assert.strictEqual(guard.admit({ kind: 'delegation', agent: 'claude' }).ok, true);
    assert.strictEqual(guard.admit({ kind: 'agent', agent: 'qwen' }).ok, true, 'the user may start the present version');
    await guard.whenFree('qwen', 20000);
    assert.strictEqual(guard.admit({ kind: 'delegation', agent: 'qwen' }).ok, true);
    assert.strictEqual((await over('qwen', r.json.job.key)).to, '0.38.0');
  } finally { Date.now = real; }
});

test('the same from a terminal: ghostdev agents', { skip }, async () => {
  const cli = (args, env = {}) => new Promise((resolve) => {
    const child = require('child_process').spawn(process.execPath, [P.join(__dirname, '..', '..', 'bin', 'ghostdev'), 'agents', ...args], { env: { PATH: process.env.PATH, HOME: h.env.HOME, GHOSTDEV_URL: `http://127.0.0.1:${app.port}`, GHOSTDEV_STATE_DIR: h.env.GHOSTDEV_STATE_DIR, ...env } });
    let out = '', err = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.on('close', (status) => resolve({ status, out, err }));
  });
  publish(log, {});
  const list = await cli([]);
  assert.strictEqual(list.status, 0, list.err);
  assert.match(list.out, /^qwen +0\.38\.0 +Qwen Code {2}\(by ghostdev; kept up to date\)$/m);
  assert.match(list.out, /^pi +not installed/m);
  const made = await cli(['install', 'pi']);
  assert.deepStrictEqual([made.status, made.out], [0, 'Pi 1.12.0. Sign in: Settings > Agents and accounts\n'], made.err);
  assert.match(made.err, /Pi: /);
  const versions = await cli(['versions', 'qwen']);
  assert.match(versions.out, /can go back to 0\.36\.0/);
  assert.match(versions.out, /0\.37\.0 {2}failed: the new version does not start {2}\(by itself\)|0\.37\.0 {2}failed/);
  assert.match((await cli(['rollback', 'qwen'])).out, /Qwen Code 0\.36\.0 \(was 0\.38\.0\)/);
  assert.strictEqual((await cli(['skip', 'qwen', 'none'])).status, 0);
  assert.strictEqual((await cli(['keep', 'qwen', 'off'])).status, 0);
  assert.strictEqual((await item('qwen')).keep, false);
  assert.strictEqual((await cli(['remove', 'pi'])).status, 0);
  assert.strictEqual((await cli(['install', 'nothing'])).status, 4);
  assert.strictEqual((await cli(['install'])).status, 2);
  assert.strictEqual((await cli(['install', 'pi'], { GHOSTDEV_WS: 'abc12345', GHOSTDEV_TOKEN: 't', GHOSTDEV_WORKSPACE: 'abc12345' })).status, 3, 'not an agent');
});
