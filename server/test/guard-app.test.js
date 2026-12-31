'use strict';
// The guard inside a real server with real (sleeping) stand-in agents in a private tmux. The
// readings come from a file: nothing here uses memory or processor to make its point.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const P = require('path');
const { spawn } = require('child_process');
const { createCrewBox, refusal, waitFor } = require('./helpers/orch-crew');
const { WIN, HOST_BACKEND } = require('./helpers/platform');

const CLI = P.join(__dirname, '..', '..', 'bin', 'ghostdev');
const CALM = { cores: 20, cpu: 5, load1: 1, psi: null, swapInRate: 0, pids: null, memTotal: 16384, memAvailable: 12000, swapTotal: 8192, swapUsed: 0, disks: [] };
const file = P.join(fs.mkdtempSync(P.join(os.tmpdir(), 'gdfake-')), 'machine.json');
const NOW = { warning: 0, contain: 0, emergency: 0 };
const skip = WIN || HOST_BACKEND ? 'tmux and Linux signals' : false;

let t, guard;
const set = async (fields) => { fs.writeFileSync(file, JSON.stringify(Object.assign({}, CALM, fields))); for (let i = 0; i < 4; i++) await guard.tick(); }; // down one level at a time
const level = () => guard.level();
const procState = (pid) => { try { return /\) (\S)/.exec(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'))[1]; } catch (e) { return null; } };
const agentPid = (session) => {
  const pane = Number(t.box.tmux('list-panes', '-t', `=${session}`, '-F', '#{pane_pid}').trim());
  return Number(fs.readFileSync(`/proc/${pane}/task/${pane}/children`, 'utf8').trim().split(' ').pop());
};
// Until the guard, which freezes one every 3 s and thaws one every 10 s, has come this far.
const until = (check, what, timeout = 60000) => waitFor(async () => { await guard.tick(); return check(); }, { what, timeout, interval: 400 });

function cli(who, args, { env = {}, cwd } = {}) {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GHOSTDEV_/.test(k)));
  const child = spawn(process.execPath, [CLI, ...args], { cwd, env: Object.assign(clean, { GHOSTDEV_URL: `http://127.0.0.1:${t.app().port}` }, who ? { GHOSTDEV_WS: who.id, GHOSTDEV_TOKEN: who.token } : { GHOSTDEV_STATE_DIR: t.box.tmp }, env) });
  const run = { child, out: '', err: '' };
  child.stdout.on('data', (c) => { run.out += c; });
  child.stderr.on('data', (c) => { run.err += c; });
  run.done = new Promise((resolve) => child.on('close', (code) => resolve(Object.assign(run, { code }))));
  return run;
}

test.before(async () => {
  if (skip) return;
  fs.writeFileSync(file, JSON.stringify(CALM));
  t = await createCrewBox('gdguard-', { GHOSTDEV_GUARD: 'on', GHOSTDEV_GUARD_FAKE: file, GHOSTDEV_GUARD_SCOPES: 'off' },
    { guard: { timers: false, levels: { rise: NOW, fall: NOW } } });
  guard = t.app().server.app.parts.guard;
  await waitFor(() => guard.view().reading, { what: 'the first reading' });
});
test.after(async () => { if (t) await t.cleanup(); fs.rmSync(P.dirname(file), { recursive: true, force: true }); });

test('contain: refused with a reason, delegations wait and start when it is over, leads are told', { skip }, async () => {
  const crew = await t.squad();
  const { mission, lead } = await t.assign(crew);
  await set({ memAvailable: 1500 });
  assert.strictEqual(level(), 'contain');

  const refused = refusal(await t.post('/workspaces/create', { projectId: t.project.id, name: 'one more', agent: 'fake' }), 409, 'machine.contain');
  assert.deepStrictEqual([refused.machine.level, refused.machine.force], ['contain', true]);
  assert.ok(refused.params.reasons.some((r) => r.code === 'memory'));
  refusal(await t.post('/crews/assign', { crew: crew.id, project: t.project.id, title: 'another' }), 409, 'machine.contain');
  refusal(await t.post('/fanout/create', { project: t.project.id, prompt: 'x', variants: [{ agent: 'fake' }, { agent: 'fake' }] }), 409, 'machine.contain');

  const given = await t.ok(t.delegate(lead, 'builder', 'busy:120 first'));
  assert.deepStrictEqual([given.state, given.machine.code], ['queued', 'machine.contain']);
  const shown = (await t.get('/machine')).waiting;
  assert.deepStrictEqual(shown.map((w) => [w.kind, w.name, w.why.code]), [['delegation', 'builder', 'machine.contain']]);
  assert.match((await t.message(lead, 'crew.machine')).body, /under pressure .*Do not delegate/);
  const told = await cli(lead, ['delegate', 'tester', 'second']).done;
  assert.match(told.out, /queued for tester: it starts by itself when the machine has room \(the machine is under pressure/);

  await set({});
  assert.strictEqual(level(), 'normal');
  await waitFor(async () => (await t.mission(mission.id)).delegations.every((d) => d.state === 'open'), { what: 'the queued delegations to start' });
  assert.strictEqual((await t.get('/messages?limit=500')).filter((m) => m.code === 'crew.machine').length, 2);
});

test('start anyway: the user can, an agent cannot, and in an emergency nobody', { skip }, async () => {
  await set({ memAvailable: 1500 });
  const body = { projectId: t.project.id, name: 'anyway', agent: 'fake' };
  const made = await t.app().api('POST', '/workspaces/create', { body, headers: { 'X-Ghostdev-Start-Anyway': '1' } });
  assert.strictEqual(made.status, 200, made.text);
  await t.app().status(made.json.id, 'ready');

  const crew = await t.squad();
  const forced = await t.app().api('POST', '/crews/assign', { body: { crew: crew.id, project: t.project.id, title: 'Forced', body: 'go' }, headers: { 'X-Ghostdev-Start-Anyway': '1' } });
  assert.strictEqual(forced.status, 200, forced.text);
  const lead = await t.who(forced.json.lead);
  const asked = await t.agent(lead, 'POST', '/agent/crew/delegate', { to: 'builder', brief: 'x' }, { 'X-Ghostdev-Start-Anyway': '1' });
  assert.strictEqual(asked.json.state, 'queued', asked.text);
  const d = (await t.mission(forced.json.id)).delegations[0];
  await t.ok(t.post('/crews/delegations/start', { mission: forced.json.id, id: d.id }));
  await waitFor(async () => (await t.mission(forced.json.id)).delegations[0].state === 'open', { what: 'the delegation the user wanted now' });

  await set({ memAvailable: 500 });
  const never = await t.app().api('POST', '/workspaces/create', { body: Object.assign(body, { name: 'never' }), headers: { 'X-Ghostdev-Start-Anyway': '1' } });
  assert.strictEqual(refusal(never, 409, 'machine.emergency').machine.force, false);
  await set({});
});

test.beforeEach(async () => { if (!skip) await set({}); });

test('emergency: members are stopped before their lead and go on where they were', { skip }, async () => {
  for (const m of await t.get('/crews/missions')) if (['planning', 'running', 'review'].includes(m.status)) await t.post('/crews/missions/stop', { id: m.id });
  for (const w of await t.get('/workspaces')) if (w.status === 'ready') await t.post('/workspaces/archive', { id: w.id, force: true });
  const crew = await t.squad();
  const { mission, lead } = await t.assign(crew, { body: 'busy:600' });
  const { who: builder } = await t.hand(lead, 'builder', 'busy:600');
  await guard.tick();
  const pids = { lead: await waitFor(() => agentPid(lead.session)), builder: await waitFor(() => agentPid(builder.session)) };
  // What it was started with: after the user's typing, before the server when memory runs out.
  assert.strictEqual(os.getPriority(pids.builder), Math.min(19, os.getPriority(0) + 5));
  assert.strictEqual(fs.readFileSync(`/proc/${pids.builder}/oom_score_adj`, 'utf8').trim(), '500');

  await set({ memAvailable: 500 });
  await until(() => guard.frozen(builder.session), 'the member to be frozen');
  assert.strictEqual(guard.frozen(lead.session), null);
  assert.strictEqual(procState(pids.builder), 'T');
  assert.strictEqual((await t.mission(mission.id)).pausedBy, 'machine');
  assert.ok((await t.get('/sessions')).find((s) => s.name === builder.session).frozen);
  await until(() => guard.frozen(lead.session), 'the lead to be frozen');
  // Its terminal has not come back to a shell, and it stays stopped.
  await new Promise((r) => setTimeout(r, 1500));
  assert.deepStrictEqual([procState(pids.lead), procState(pids.builder)], ['T', 'T']);

  await set({});
  await until(() => !guard.frozen(lead.session), 'the lead to go on first');
  assert.ok(guard.frozen(builder.session));
  await until(() => !guard.frozen(builder.session), 'the member to go on');
  await waitFor(() => procState(pids.builder) !== 'T' && procState(pids.lead) !== 'T', { what: 'both to run' });
  assert.strictEqual((await t.mission(mission.id)).paused, false);

  const [incident] = (await t.get('/machine/incidents')).incidents;
  const did = incident.actions.filter((a) => a.type === 'freeze').map((a) => a.session);
  assert.deepStrictEqual(did, [builder.session, lead.session]);
  const codes = (await t.get('/notices')).map((n) => n.code);
  assert.ok(codes.includes('machine.emergency') && codes.includes('machine.recovered'), codes.join());
});

test('a session frozen by hand: it ends with its own status, and wakes up without a server', { skip }, async () => {
  const who = await t.make('by hand', { prompt: 'hello' });
  const pid = await waitFor(() => agentPid(who.session));
  await guard.tick();
  await t.ok(t.post('/machine/freeze', { session: who.session }));
  assert.strictEqual(procState(pid), 'T');
  refusal(await t.post('/machine/freeze', { session: 'nobody' }), 404, 'session.notFound');
  await t.ok(t.post('/machine/thaw', { session: who.session }));
  await waitFor(() => procState(pid) !== 'T', { what: 'it to go on' });

  await t.ok(t.post('/machine/freeze', { session: who.session }));
  assert.strictEqual(procState(pid), 'T');
  // As if the server had gone away and the time it had asked for were over.
  fs.writeFileSync(P.join(t.app().server.config.stateDir, 'run', who.session, 'frozen'), '1');
  await waitFor(() => procState(pid) !== 'T', { what: 'the wrapper to wake it up' });
  await t.box.terminal.type(who.session, 'exit:7');
  const record = P.join(t.app().server.config.stateDir, 'run', who.session, 'exit');
  await waitFor(() => { try { return fs.readFileSync(record, 'utf8').trim() === '7'; } catch (e) { return false; } }, { what: 'exit status 7' });
});

test('run-heavy: one at a time, in order, with the command\'s own status', { skip }, async () => {
  const who = await t.make('builder', { prompt: 'hello' });
  const gate = P.join(t.box.tmp, 'gate');
  const script = (name, code) => ['sh', '-c', `echo ${name} "$(nice)" "$(cat /proc/self/oom_score_adj)"; while [ ! -e ${gate}-${name} ]; do sleep 0.1; done; exit ${code}`];
  const one = cli(who, ['run-heavy', '--', ...script('one', 3)]);
  await waitFor(() => /one/.test(one.out), { what: 'the first to run' });
  assert.match(one.out, /one 1[5-9] 700/);
  const two = cli(who, ['run-heavy', '--', ...script('two', 0)]);
  await waitFor(() => /place 1; before it: sh -c echo one/.test(two.err), { what: 'the second to say its place' });
  const user = cli(null, ['run-heavy', '--', ...script('three', 0)]);
  await waitFor(() => /place 2/.test(user.err), { what: 'the third to say its place' });
  const late = await cli(who, ['run-heavy', '--max-wait', '0', '--', 'true']).done;
  assert.deepStrictEqual([late.code, /not its turn/.test(late.err)], [9, true]);
  // An agent sees how many there are, and only its own.
  const seen = await t.ok(t.agent(who, 'GET', '/agent/machine'));
  assert.deepStrictEqual([seen.jobs.running, seen.jobs.waiting, seen.jobs.mine.length], [1, 2, 2]);
  assert.strictEqual(two.out, '');
  fs.writeFileSync(`${gate}-one`, '');
  assert.strictEqual((await one.done).code, 3);
  await waitFor(() => /two/.test(two.out), { what: 'the second to run' });
  assert.strictEqual(user.out, '');
  // One that is killed holds nothing.
  two.child.kill('SIGKILL');
  fs.writeFileSync(`${gate}-two`, '');
  await two.done;
  await guard.tick();
  await waitFor(() => /three/.test(user.out), { what: 'the third to run' });
  fs.writeFileSync(`${gate}-three`, '');
  assert.strictEqual((await user.done).code, 0);
  assert.strictEqual((await cli(who, ['run-heavy', '--', 'no-such-command-here']).done).code, 127);
});

test('ghostdev machine: what an agent may see, and what is the user\'s', { skip }, async () => {
  const who = await t.make('looker', { prompt: 'hello' });
  const mine = await cli(who, ['machine', 'status']).done;
  assert.strictEqual(mine.code, 0, mine.err);
  assert.match(mine.out, /^normal: enough of everything\nmemory 11\.7 GB available of 16\.0 GB/);
  assert.match(mine.out, /a new agent would be started now/);
  assert.strictEqual((await cli(who, ['machine', 'freeze', who.session]).done).code, 3);
  const all = await cli(null, ['machine', 'status']).done;
  assert.ok(all.out.includes(who.session), all.out + all.err);
  const incidents = await cli(null, ['machine', 'incidents']).done;
  assert.match(incidents.out, /emergency/);
  const id = incidents.out.split('\n').find((l) => /emergency/.test(l)).split(' ')[0];
  assert.match((await cli(null, ['machine', 'incidents', id]).done).out, /freeze builder/);
});

test('released while frozen: closed as it is, nothing of it stays, and it is woken when there is room', { skip }, async () => {
  const { mission, lead } = await t.assign(await t.squad());
  const { who } = await t.hand(lead, 'builder', 'a piece');
  await t.ok(t.report(who, 'built it', { uncommitted: true }));
  const pid = await waitFor(() => agentPid(who.session));
  await waitFor(async () => (await t.row(mission.id, 'builder')).idleSince, { what: 'the end of its turn' });
  await guard.tick();
  await t.ok(t.post('/machine/freeze', { session: who.session }));
  assert.strictEqual(procState(pid), 'T');
  const at = Date.now();
  await t.ok(t.post('/crews/members/release', { id: mission.id, ws: who.id }));
  assert.ok(Date.now() - at < 4000, `nobody waits for what a stopped program cannot answer: ${Date.now() - at} ms`);
  await waitFor(() => procState(pid) === null, { what: 'its program to be gone, not left stopped' });
  assert.strictEqual(guard.frozen(who.session), null);
  assert.ok(!fs.existsSync(P.join(t.app().server.config.stateDir, 'run', who.session, 'frozen')));
  assert.ok(!(await t.get('/machine')).sessions.some((s) => s.session === who.session), 'not counted');
  await guard.tick();
  assert.strictEqual((await t.mission(mission.id)).paused, false);

  await set({ memAvailable: 1500 });
  refusal(await t.post('/crews/members/wake', { id: mission.id, ws: who.id }), 409, 'machine.contain');
  assert.ok((await t.row(mission.id, 'builder')).released, 'as it was');
  await t.ok(t.post('/messages/send', { to: who.id, body: 'one more thing' }));
  const row = await waitFor(async () => { const r = await t.row(mission.id, 'builder'); return r.wakeWaits && r; }, { what: 'why it waits' });
  assert.deepStrictEqual([row.wakeWaits.code, !!row.released], ['machine.contain', true]);
  await set({});
  const back = await waitFor(async () => { const r = await t.row(mission.id, 'builder'); return !r.released && r; }, { what: 'woken when there is room', timeout: 30000 });
  assert.strictEqual(back.wakeWaits, null);
  await waitFor(async () => (await t.get('/messages?limit=500')).find((m) => m.body === 'one more thing').recipients[0].deliveredAt, { what: 'the message typed in', timeout: 30000 });
});

test('a frozen session whose terminal is gone leaves no stopped program behind', { skip }, async () => {
  const who = await t.make('gone', { prompt: 'hello' });
  const pid = await waitFor(() => agentPid(who.session));
  await guard.tick();
  await t.ok(t.post('/machine/freeze', { session: who.session }));
  t.box.tmux('kill-session', '-t', `=${who.session}`); // not by the server
  await until(() => !guard.frozen(who.session), 'the guard to notice');
  await waitFor(() => procState(pid) === null, { what: 'its program to end' });
});

test('an agent that is being released is not frozen', { skip }, async () => {
  await set({ memTotal: 65536, memAvailable: 60000 }); // past what is held for those started before
  const [stays, leaves] = [await t.make('stays', { prompt: 'busy:600' }), await t.make('leaves', { prompt: 'busy:600' })];
  await waitFor(() => agentPid(stays.session) && agentPid(leaves.session));
  let leaving = true;
  guard.provide({ owner: (ws) => (ws === leaves.id ? { leaving } : null) });
  await set({ memAvailable: 500 });
  await until(() => guard.frozen(stays.session), 'the one that stays to be frozen');
  await new Promise((r) => setTimeout(r, 3500)); // the time between two
  await guard.tick();
  assert.strictEqual(guard.frozen(leaves.session), null);
  leaving = false;
  await until(() => guard.frozen(leaves.session), 'the other, once it is not');
  await set({});
  await until(() => !guard.frozen(stays.session) && !guard.frozen(leaves.session), 'both to go on');
});
