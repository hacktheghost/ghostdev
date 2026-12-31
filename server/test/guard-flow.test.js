'use strict';
// The guard put together, on a machine made of text and a fake clock: what it does at each
// level, whom it freezes first and whom never, and how it goes back.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const P = require('path');
const { createGuard } = require('../lib/guard');
const { createStore } = require('../lib/store');
const { MB, GB } = require('../lib/guard/levels');

const stat = (pid, comm, ppid, { state = 'S', sid = pid, rss = 0, ticks = 0 } = {}) => `${pid} (${comm}) ${state} ${ppid} ${pid} ${sid} 0 -1 0 0 0 0 0 ${ticks} 0 0 0 20 0 1 0 ${pid} 0 ${Math.round(rss / 4096)} 0`;

// sessions: [{ name, ws, agent, rss, state, typed, watched, role, owner }]
function world(t, sessions, { env = {}, platform = 'linux' } = {}) {
  const stateDir = fs.mkdtempSync(P.join(os.tmpdir(), 'gdflow-'));
  t.after(async () => { await w.store.close(); await new Promise((r) => setTimeout(r, 30)); fs.rmSync(stateDir, { recursive: true, force: true }); });
  const w = { at: 1e12, available: 10 * GB, load: 2, log: [], notices: [], events: [], files: {}, killed: [], slept: [], sleepers: new Set(), sessions, dead: new Set() };
  const pidOf = (i) => 100 + i * 10;
  const alive = () => sessions.filter((s) => !w.dead.has(s.name));
  const stopped = new Set();
  const proc = () => {
    const out = { 1: stat(1, 'init', 0) };
    sessions.forEach((s, i) => {
      if (w.dead.has(s.name)) return;
      const pid = pidOf(i);
      out[pid] = stat(pid, 'bash', 1);
      out[pid + 1] = stat(pid + 1, 'claude', pid, { rss: s.rss || 0, state: stopped.has(pid + 1) ? 'T' : 'S' });
      if (s.heavy) out[pid + 2] = stat(pid + 2, 'cargo', pid + 1, { state: stopped.has(pid + 2) ? 'T' : 'S' });
    });
    return out;
  };
  const read = (p) => {
    let m;
    if (p === '/proc/meminfo') return `MemTotal: ${16 * GB / 1024} kB\nMemAvailable: ${Math.round(w.available / 1024)} kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n`;
    if (p === '/proc/loadavg') return `${w.load} 1 1 1/1 1\n`;
    if ((m = /^\/proc\/(\d+)\/stat$/.exec(p))) return proc()[m[1]] || '';
    return w.files[p] || '';
  };
  const records = new Map(sessions.map((s) => [s.name, { session: s.name, workspaceId: s.ws, agent: s.agent || 'claude', argc: 1, exitCode: null, created: 0 }]));
  const nameOf = (pid) => sessions[Math.floor((pid - 100) / 10)].name;
  w.stateDir = stateDir;
  w.make = () => {
    w.store = createStore(stateDir);
    const guard = createGuard({
      cfg: { env, stateDir }, store: w.store, events: { emit: (type, data) => w.events.push([type, data]) }, notices: { add: (n) => w.notices.push(n) },
      launches: { get: (s) => records.get(s), runDir: (s) => `/run/${s}` }, workspaces: { get: (id) => { const s = sessions.find((x) => x.ws === id); return s && { id, name: `ws ${id}`, role: s.role }; } },
      terminal: { list: async () => alive().map((s) => ({ name: s.name, attached: false, panes: [{ pid: String(pidOf(sessions.indexOf(s))) }] })), panePids: async () => new Map(alive().map((s) => [s.name, [pidOf(sessions.indexOf(s)) + 1]])),
        ...(platform === 'linux' ? { typedAt: async () => new Map(sessions.filter((s) => s.typed).map((s) => [s.name, w.at / 1000 - 5])) } : {}) },
      sessions: () => ({ list: async () => alive().map((s) => ({ name: s.name, state: s.state || 'busy' })), kill: async (s) => { w.killed.push(s); w.dead.add(s); } }),
      watched: (s) => !!sessions.find((x) => x.name === s && x.watched), sleep: async (s) => { if (!w.sleepers.has(s)) return false; w.slept.push(s); w.dead.add(s); return true; }
    }, {
      timers: false, now: () => w.at, uptime: () => 1000, exec: async () => ({ code: 1 }), protection: { exists: () => false },
      source: { platform, read: async (p) => read(p), readdir: async () => Object.keys(proc()), statfs: async () => { throw new Error('none'); }, cpus: () => new Array(20).fill({ times: { user: 1, nice: 0, sys: 0, idle: 1, irq: 0 } }), freemem: () => w.available, totalmem: () => 16 * GB },
      ops: { self: 99999, read, exists: () => true, list: () => [], write: () => {}, rename: () => {}, remove: () => {}, setPriority: () => {},
        kill: (pid, signal) => { if (signal === 'SIGSTOP') { stopped.add(pid); if (pid % 10 === 1) w.log.push(`freeze ${nameOf(pid)}`); } else { stopped.delete(pid); } } }
    });
    guard.provide({ owner: (id) => { const s = sessions.find((x) => x.ws === id); return (s && s.owner) || null; } });
    return guard;
  };
  w.guard = w.make();
  w.run = async (seconds, every = 1) => { for (let i = 0; i < seconds; i += every) { w.at += every * 1000; await w.guard.tick(); } return w.guard.level(); };
  w.frozen = () => w.guard.view().sessions.filter((s) => s.frozen).map((s) => s.session);
  return w;
}
const member = (name) => ({ crew: 'Crew', crewId: 'c1', mission: 'm1', name, lead: false });

const TEAM = () => [
  { name: 'gw-lead0000-1', ws: 'lead', rss: 900 * MB, owner: { ...member('Lead'), lead: true } },
  { name: 'gw-small000-1', ws: 'small', rss: 300 * MB, owner: member('Small') },
  { name: 'gw-heavy000-1', ws: 'heavy', rss: 2 * GB, heavy: true, owner: member('Heavy') },
  { name: 'gw-typing00-1', ws: 'typing', rss: 3 * GB, typed: true },
  { name: 'gw-screen00-1', ws: 'screen', rss: 2 * GB, watched: true },
  { name: 'gw-idle0000-1', ws: 'idle', rss: GB, state: 'input' },
  { name: 'gw-assist00-1', ws: 'assist', rss: GB, role: 'assistant' },
  { name: 'gw-shell000-1', ws: 'shellws', rss: GB, agent: 'shell' }
];

test('normal to contain and back: nothing starts, one notice each way', async (t) => {
  const w = world(t, TEAM());
  await w.guard.start();
  assert.strictEqual(w.guard.admit({ kind: 'agent' }).ok, true);
  w.available = 1500 * MB;
  assert.strictEqual(await w.run(12), 'contain');
  assert.deepStrictEqual(w.notices.map((n) => [n.code, n.level]), [['machine.contain', 'attention']]);
  assert.match(w.notices[0].body, /^1\.5 GB of memory available of 16\. Nothing new/);
  assert.throws(() => w.guard.require({ kind: 'mission' }), (e) => e.status === 409 && e.extra.code === 'machine.contain' && e.extra.machine.force === true && e.extra.params.reasons[0].code === 'memory');
  await w.guard.as({ force: true }, async () => { await null; assert.strictEqual(w.guard.require({ kind: 'mission' }).ok, true); });
  assert.strictEqual(w.guard.admit({}).ok, false, 'the word was for one request');
  assert.deepStrictEqual([w.guard.paused(), w.frozen()], [false, []], 'nobody is stopped before an emergency');
  w.available = 9 * GB;
  assert.strictEqual(await w.run(100), 'normal');
  assert.deepStrictEqual(w.notices.map((n) => n.code), ['machine.contain', 'machine.recovered']);
  assert.strictEqual(w.guard.incidents()[0].level, 'contain');
  assert.deepStrictEqual(w.guard.incidents()[0].actions.map((a) => a.type), ['level', 'favour', 'forced', 'level', 'unfavour']);
});

test('emergency: members by weight, then what is on screen after the lead; never who is typing', async (t) => {
  const w = world(t, TEAM());
  await w.guard.start();
  w.available = 500 * MB;
  assert.strictEqual(await w.run(5), 'emergency');
  assert.strictEqual(w.log.length, 1, 'one at a time, to see what it gives');
  assert.strictEqual(w.guard.paused(), true);
  assert.throws(() => w.guard.as({ force: true }, () => w.guard.require({ kind: 'agent' })), (e) => e.extra.code === 'machine.emergency' && e.extra.machine.force === false);
  await w.run(30);
  assert.deepStrictEqual(w.log, ['freeze gw-heavy000-1', 'freeze gw-small000-1', 'freeze gw-lead0000-1', 'freeze gw-screen00-1']);
  assert.deepStrictEqual(w.killed.concat(w.slept), [], 'nothing is closed while there was somebody to freeze');

  // Better: the most important first, one by one; the missions go on when all are back.
  w.available = 9 * GB;
  await w.run(29);
  assert.strictEqual(w.frozen().length, 4);
  const order = [];
  let before = w.frozen();
  for (let i = 0; i < 80; i++) { await w.run(1); const now = w.frozen(); for (const s of before) if (!now.includes(s)) order.push(s); before = now; }
  assert.deepStrictEqual(order, ['gw-screen00-1', 'gw-lead0000-1', 'gw-small000-1', 'gw-heavy000-1']);
  assert.strictEqual(w.guard.paused(), false);
  await w.run(80);
  assert.strictEqual(w.guard.level(), 'normal');
  assert.deepStrictEqual(w.notices.map((n) => n.code), ['machine.emergency', 'machine.recovered']);
});

test('when freezing is not enough: idle agents sleep, then what the user gave up; nothing else', async (t) => {
  const team = TEAM();
  const w = world(t, team);
  await w.guard.start();
  await w.run(31);
  w.guard.configure({ session: 'gw-small000-1', expendable: true });
  w.sleepers.add('gw-idle0000-1');
  w.available = 400 * MB;
  await w.run(60);
  assert.deepStrictEqual([w.slept, w.killed], [[], []]);
  await w.run(20);
  assert.deepStrictEqual(w.slept, ['gw-idle0000-1']);
  await w.run(200);
  assert.deepStrictEqual(w.killed, ['gw-small000-1']);
  assert.ok(w.notices.some((n) => n.code === 'machine.closed' && n.params.session === 'gw-small000-1'));
  assert.deepStrictEqual(w.guard.incidents()[0].actions.filter((a) => ['sleep', 'close'].includes(a.type)).map((a) => [a.type, a.why]), [['sleep', undefined], ['close', 'expendable']]);
});

test('a server started again takes over what was frozen, and says how the last one ended', async (t) => {
  const w = world(t, TEAM());
  await w.guard.start();
  w.available = 500 * MB;
  await w.run(6);
  const held = w.frozen();
  assert.ok(held.length >= 1);
  await w.store.flush();
  await new Promise((r) => setTimeout(r, 50)); // the last readings are on the disk
  w.guard = w.make(); // no stop(): it was killed
  w.available = 9 * GB;
  await w.guard.start();
  const notice = w.notices.at(-1);
  assert.deepStrictEqual([notice.code, notice.params.what, notice.params.available], ['machine.unclean', 'server', 0.5]);
  await w.run(60);
  assert.deepStrictEqual(w.frozen(), []);
  await w.guard.stop();
  await w.store.flush();
  const said = w.notices.length;
  w.guard = w.make();
  await w.guard.start();
  assert.strictEqual(w.notices.length, said, 'after a clean stop there is nothing to say');
});

test('by hand: freeze, thaw, close; what the user froze stays frozen', async (t) => {
  const w = world(t, TEAM());
  await w.guard.start();
  await w.guard.freeze('gw-small000-1');
  await assert.rejects(w.guard.freeze('gw-shell000-1'), (e) => e.extra.code === 'machine.notFreezable');
  await assert.rejects(w.guard.freeze('nope'), (e) => e.status === 404);
  await w.run(120);
  assert.deepStrictEqual(w.frozen(), ['gw-small000-1']);
  assert.strictEqual(w.guard.paused(), false);
  assert.deepStrictEqual(w.guard.frozen('gw-small000-1').by, 'user');
  w.guard.thaw('gw-small000-1');
  assert.throws(() => w.guard.thaw('gw-small000-1'), (e) => e.extra.code === 'machine.notFrozen');
  await w.guard.close('gw-small000-1');
  assert.deepStrictEqual(w.killed, ['gw-small000-1']);
});

test('settings: thresholds, watching only, off', async (t) => {
  const w = world(t, TEAM(), { env: { GHOSTDEV_GUARD_MEM_MB: '8000,4000,1000', GHOSTDEV_GUARD_HEAVY: '2' } });
  await w.guard.start();
  assert.deepStrictEqual([w.guard.view().limits.memWarning, w.guard.view().settings.heavySlots], [8000, 2]);
  assert.strictEqual(w.guard.configure({ limits: { memWarning: 6000 } }).limits.memWarning, 6000);
  assert.strictEqual(w.guard.configure({ limits: { memWarning: null } }).limits.memWarning, 8000);
  for (const bad of [{ mode: 'x' }, { heavySlots: 0 }, { limits: { memWarning: 100 } }, { limits: { nope: 1 } }, { limits: 'x' }]) assert.throws(() => w.guard.configure(bad), (e) => e.status === 400 && e.extra.code === 'machine.badSetting');
  w.guard.configure({ mode: 'watch' });
  w.available = 500 * MB;
  await w.run(30);
  assert.strictEqual(w.guard.level(), 'emergency');
  assert.deepStrictEqual([w.frozen(), w.guard.paused(), w.guard.admit({}).ok], [[], false, true]);
  assert.match(w.notices[0].body, /only watches/);
  w.guard.configure({ mode: 'off' });
  await w.run(2);
  assert.strictEqual(w.guard.level(), 'normal');
  const off = world(t, TEAM(), { env: { GHOSTDEV_GUARD: 'off' } });
  await off.guard.start();
  assert.throws(() => off.guard.configure({ mode: 'on' }), (e) => e.extra.code === 'machine.locked');
  assert.strictEqual(off.guard.launchOptions('gw-small000-1', 'claude'), null);
});

test('Windows: contain and refuse, never freeze', async (t) => {
  const w = world(t, TEAM(), { platform: 'win32' });
  await w.guard.start();
  w.available = 500 * MB;
  assert.strictEqual(await w.run(30), 'emergency');
  assert.deepStrictEqual([w.log, w.guard.paused(), w.guard.admit({}).code], [[], true, 'machine.emergency']);
  await assert.rejects(w.guard.freeze('gw-small000-1'), (e) => e.extra.code === 'machine.noFreeze');
  w.sleepers.add('gw-idle0000-1');
  await w.run(80);
  assert.deepStrictEqual(w.slept, ['gw-idle0000-1']);
  // A session that is closed: there is nothing to continue, and no signal is sent.
  assert.strictEqual(w.guard.frozen('gw-small000-1'), null);
  w.guard.closed('gw-small000-1');
  assert.ok(!w.guard.view().sessions.some((s) => s.session === 'gw-small000-1'));
  assert.deepStrictEqual(w.log, []);
});
