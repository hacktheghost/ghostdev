'use strict';
// The parts of the resource guard on injected readings and a fake clock: nothing here uses
// memory or processor time of the machine it runs on.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const P = require('path');
const { createReadings, parseMeminfo, parsePressure } = require('../lib/guard/readings');
const { defaultLimits, limitProblems, assess, createLevels, sayReasons, MB, GB } = require('../lib/guard/levels');
const { createProcessTable, parseStat, treeOf, heavyJobs, heavyKind } = require('../lib/guard/processes');
const { createAdmission, COSTS } = require('../lib/guard/admission');
const { createControl, HOLD_S } = require('../lib/guard/control');
const { createProtection, scopeLimits } = require('../lib/guard/protection');
const { createIncidents } = require('../lib/guard/incidents');
const { createHeavyQueue } = require('../lib/guard/heavy');

const calm = (extra = {}) => Object.assign({
  at: 0, cores: 20, cpu: 10, load1: 2, memTotal: 16 * GB, memAvailable: 10 * GB, swapTotal: 8 * GB, swapUsed: 0, swapInRate: 0,
  psi: { cpu: { some: 0, full: 0 }, memory: { some: 0, full: 0 }, io: { some: 0, full: 0 } }, disks: [{ id: 'state', total: 197 * GB, free: 120 * GB }], pids: { used: 900, max: 4194304 }
}, extra);
const limits = defaultLimits(calm());
const levelOf = (extra) => assess(calm(extra), limits).level;

// ---- readings ---------------------------------------------------------------------

const linux = (files, extra = {}) => {
  const clock = { at: 1000000 };
  return { clock, files, source: Object.assign({ platform: 'linux', read: async (p) => files[p] || '', readdir: async () => [], statfs: async () => ({ type: 1, bsize: 4096, blocks: 1000, bavail: 250 }), cpus: () => new Array(20).fill({ times: { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 } }), now: () => clock.at }, extra) };
};
const MEMINFO = 'MemTotal:       16777216 kB\nMemFree:          204800 kB\nMemAvailable:    3250585 kB\nCached: 5000000 kB\nSwapTotal:       8388604 kB\nSwapFree:        6291456 kB\n';

test('Linux: memory available, not free; processor and swap from one reading to the next', async () => {
  const { clock, files, source } = linux({
    '/proc/stat': 'cpu  100 0 100 800 0 0 0 0 0 0\ncpu0 1 1 1 1\n', '/proc/meminfo': MEMINFO, '/proc/loadavg': '31.50 20.00 9.00 2/900 1234\n',
    '/proc/vmstat': 'pswpin 1000\n', '/proc/pressure/memory': 'some avg10=12.50 avg60=1.00 avg300=0.00 total=1\nfull avg10=4.00 avg60=0.10 avg300=0.00 total=1\n'
  });
  const readings = createReadings({ source, dirs: [{ id: 'state', path: '/a' }, { id: 'worktrees', path: '/b' }] });
  const first = await readings.sample();
  assert.strictEqual(first.memAvailable, 3250585 * 1024);
  assert.strictEqual(first.swapUsed, (8388604 - 6291456) * 1024);
  assert.strictEqual(first.load1, 31.5);
  assert.strictEqual(first.cpu, null);
  assert.deepStrictEqual(first.psi, { cpu: null, memory: { some: 12.5, full: 4 }, io: null });
  assert.strictEqual(first.disks.length, 1, 'two folders of one volume are one line');
  clock.at += 10000;
  files['/proc/stat'] = 'cpu  600 0 500 900 0 0 0 0 0 0\n';
  files['/proc/vmstat'] = 'pswpin 26600\n';
  const second = await readings.sample();
  assert.strictEqual(second.cpu, 90);
  assert.strictEqual(second.swapInRate, 25600 * 4096 / 10);
});

test('a container: its own counters, not those of the host', async () => {
  const { clock, files, source } = linux({
    '/proc/meminfo': MEMINFO, '/proc/vmstat': 'pswpin 1\n', '/sys/fs/cgroup/memory.current': `${3 * GB}\n`, '/sys/fs/cgroup/memory.max': `${4 * GB}\n`,
    '/sys/fs/cgroup/memory.stat': `anon 1\ninactive_file ${GB}\npswpin 5\n`, '/sys/fs/cgroup/memory.pressure': 'some avg10=1.00 avg60=0 avg300=0 total=1\nfull avg10=0.50 avg60=0 avg300=0 total=1\n',
    '/proc/pressure/memory': 'some avg10=99.00 avg60=0 avg300=0 total=1\nfull avg10=99.00 avg60=0 avg300=0 total=1\n', '/sys/fs/cgroup/pids.current': '50\n', '/sys/fs/cgroup/pids.max': '100\n'
  });
  const readings = createReadings({ source });
  const first = await readings.sample();
  assert.strictEqual(first.memTotal, 4 * GB);
  assert.strictEqual(first.memAvailable, 2 * GB);
  assert.strictEqual(first.psi.memory.some, 1);
  assert.deepStrictEqual(first.pids, { used: 50, max: 100 });
  clock.at += 1000;
  files['/proc/vmstat'] = 'pswpin 99999\n';
  assert.strictEqual((await readings.sample()).swapInRate, 0);
  files['/sys/fs/cgroup/memory.max'] = 'max\n';
  assert.strictEqual((await readings.sample()).memTotal, 16777216 * 1024, 'without a limit, the machine');
});

test('Windows: processor from os.cpus(), memory from Node, no load average, no /proc', async () => {
  const times = { user: 100, nice: 0, sys: 50, idle: 850, irq: 0 };
  const clock = { at: 5000 };
  const readings = createReadings({ source: { platform: 'win32', read: async (p) => { throw new Error(`read ${p}`); }, cpus: () => [{ times: { ...times } }, { times: { ...times } }], loadavg: () => [0, 0, 0],
    freemem: () => 2 * GB, totalmem: () => 16 * GB, statfs: async () => ({ type: 0, bsize: 4096, blocks: 100, bavail: 50 }), now: () => clock.at } });
  assert.strictEqual((await readings.sample()).cpu, null);
  clock.at += 1000;
  times.user += 990; times.idle += 10;
  const r = await readings.sample();
  assert.deepStrictEqual([r.cpu, r.load1, r.memAvailable, r.psi, r.swapInRate, r.pids], [99, null, 2 * GB, null, null, null]);
  assert.deepStrictEqual(assess(r, defaultLimits(r)).reasons.map((x) => x.code), ['memory', 'cpu']);
});

test('old and odd files', () => {
  assert.strictEqual(parseMeminfo('MemTotal: 100 kB\nMemFree: 10 kB\nCached: 20 kB\n').available, 30 * 1024);
  assert.strictEqual(parseMeminfo(''), null);
  assert.strictEqual(parsePressure(''), null);
  assert.deepStrictEqual(parsePressure('some avg10=3.00 avg60=0 avg300=0 total=0\n'), { some: 3, full: 0 });
});

// ---- levels --------------------------------------------------------------------------

test('the thresholds follow the machine and are in order on any size', () => {
  assert.deepStrictEqual(limits, { memWarning: 3280, memContain: 1968, memEmergency: 976, loadWarning: 1.1, loadContain: 1.6, loadEmergency: 2.4, diskWarning: 10080, diskContain: 3024 });
  for (const gb of [0.5, 1, 2, 4, 8, 16, 32, 64, 256]) assert.deepStrictEqual(limitProblems(defaultLimits({ memTotal: gb * GB, disks: [{ total: 20 * GB }] })), [], `${gb} GB`);
  assert.strictEqual(limitProblems(Object.assign({}, limits, { memContain: 4000 }))[0][0], 'memContain');
  assert.strictEqual(limitProblems(Object.assign({}, limits, { loadContain: 1 }))[0][0], 'loadContain');
  assert.strictEqual(limitProblems(Object.assign({}, limits, { memWarning: 'x' }))[0][0], 'memWarning');
});

test('every threshold', () => {
  assert.strictEqual(levelOf({}), 'normal');
  for (const [mb, level] of [[3300, 'normal'], [3200, 'warning'], [1900, 'contain'], [900, 'emergency']]) assert.strictEqual(levelOf({ memAvailable: mb * MB }), level, `${mb} MB`);
  for (const [load1, level] of [[21, 'normal'], [22, 'warning'], [32, 'contain'], [49, 'emergency']]) assert.strictEqual(levelOf({ load1, cpu: 100 }), level, `load ${load1}`);
  // Of the whole host, or waiting for nothing here: not this machine's trouble.
  assert.strictEqual(levelOf({ load1: 60, cpu: 5 }), 'normal');
  assert.strictEqual(levelOf({ load1: 60, cpu: 5, psi: { cpu: null, memory: null, io: { some: 90, full: 30 } } }), 'emergency');
  const psi = (memory, io = { some: 0, full: 0 }) => ({ psi: { cpu: null, memory, io } });
  assert.strictEqual(levelOf(psi({ some: 16, full: 0 })), 'warning');
  assert.strictEqual(levelOf(psi({ some: 20, full: 21 })), 'contain');
  assert.strictEqual(levelOf(psi({ some: 60, full: 50 })), 'emergency');
  assert.strictEqual(levelOf(psi({ some: 0, full: 0 }, { some: 90, full: 75 })), 'contain');
  assert.strictEqual(levelOf({ swapUsed: 7.9 * GB }), 'normal', 'full of idle pages, with memory to spare');
  assert.strictEqual(levelOf({ swapUsed: 7.9 * GB, memAvailable: 4 * GB }), 'emergency');
  assert.strictEqual(levelOf({ swapInRate: 100 * MB, memAvailable: 4 * GB }), 'contain');
  assert.strictEqual(levelOf({ disks: [{ id: 'state', total: 197 * GB, free: 5 * GB }] }), 'warning');
  assert.strictEqual(levelOf({ disks: [{ id: 'state', total: 197 * GB, free: 1000 }] }), 'contain', 'a full disk freezes nobody');
  assert.strictEqual(levelOf({ pids: { used: 95, max: 100 } }), 'contain');
  assert.strictEqual(sayReasons(assess(calm({ memAvailable: 3.1 * GB, swapInRate: 25 * MB }), limits).reasons), '3.1 GB of memory available of 16, 25 MB/s are read back from swap');
});

test('hysteresis: a level has to hold to be reached, and to be left, one step at a time', () => {
  const levels = createLevels({ limits: () => limits });
  let at = 1000;
  const feed = (extra, seconds, every = 2) => { let s; for (let t = 0; t <= seconds; t += every) { at += every * 1000; s = levels.observe(calm(Object.assign({ at }, extra))); } return s.level; };
  assert.strictEqual(feed({}, 10), 'normal');
  assert.strictEqual(feed({ memAvailable: 1500 * MB }, 2), 'normal', 'a peak of a moment');
  assert.strictEqual(feed({}, 4), 'normal');
  assert.strictEqual(feed({ memAvailable: 1500 * MB }, 10), 'contain');
  assert.strictEqual(feed({ memAvailable: 500 * MB }, 4), 'emergency');
  // Just above the threshold is not better yet.
  assert.strictEqual(feed({ memAvailable: 1000 * MB }, 300), 'emergency');
  assert.strictEqual(feed({ memAvailable: 9 * GB }, 20), 'emergency');
  assert.strictEqual(feed({ memAvailable: 9 * GB }, 12), 'contain');
  assert.strictEqual(feed({ memAvailable: 9 * GB }, 46), 'warning');
  assert.strictEqual(feed({ memAvailable: 9 * GB }, 32), 'normal');
  // Going up and down every few seconds never flaps.
  let changes = 0, last = 'normal';
  for (let i = 0; i < 60; i++) { const level = feed(i % 2 ? { memAvailable: 1900 * MB } : { memAvailable: 2100 * MB }, 2); if (level !== last) { changes++; last = level; } }
  assert.ok(changes <= 2, `${changes} changes`);
});

// ---- processes ------------------------------------------------------------------------

const stat = (pid, comm, ppid, { state = 'S', sid = 1, ticks = 0, nice = 0, start = pid, rss = 0 } = {}) => `${pid} (${comm}) ${state} ${ppid} ${pid} ${sid} 0 -1 0 0 0 0 0 ${ticks} 0 0 0 20 ${nice} 1 0 ${start} 0 ${Math.round(rss / 4096)} 0`;
const world = (rows, args = {}) => {
  const files = {};
  const w = linux(files);
  w.set = (list) => { for (const k of Object.keys(files)) delete files[k]; for (const text of list) files[`/proc/${parseInt(text, 10)}/stat`] = text; for (const [pid, a] of Object.entries(args)) files[`/proc/${pid}/cmdline`] = a.split(' ').join('\0'); };
  w.source.readdir = async () => ['self', ...Object.keys(files).filter((k) => k.endsWith('/stat')).map((k) => k.split('/')[2])];
  w.set(rows);
  return w;
};

test('sessions: the tree below the pane, what it uses, its heavy jobs', async () => {
  const w = world([stat(1, 'init', 0), stat(10, 'bash', 9, { sid: 10 }), stat(11, 'claude (x) y', 10, { sid: 10, rss: 400 * MB, ticks: 100 }), stat(12, 'cargo', 11, { sid: 12, rss: 100 * MB }),
    stat(13, 'rustc', 12, { rss: 900 * MB }), stat(14, 'node', 1, { sid: 10, rss: 50 * MB }), stat(15, 'node', 11), stat(99, 'vim', 1, { sid: 99 })], { 14: 'node server.js', 15: 'node --test --test-concurrency=4' });
  const table = createProcessTable({ source: w.source });
  await table.scan();
  w.clock.at += 10000;
  w.files['/proc/11/stat'] = stat(11, 'claude (x) y', 10, { sid: 10, rss: 400 * MB, ticks: 600 });
  const seen = await table.scan();
  assert.strictEqual(seen.get(11).comm, 'claude (x) y');
  assert.strictEqual(seen.get(11).cpu, 50);
  const tree = treeOf(seen, [10]);
  assert.deepStrictEqual(tree.map((p) => p.pid).sort((a, b) => a - b), [10, 11, 12, 13, 14, 15], 'the orphan of its terminal is found too');
  assert.ok(tree.findIndex((p) => p.pid === 12) < tree.findIndex((p) => p.pid === 13), 'parents first');
  assert.deepStrictEqual(heavyJobs(tree).map((j) => [j.kind, j.pid, j.processes]).sort(), [['rust', 12, 2], ['tests', 15, 1]]);
  assert.strictEqual(parseStat('garbage'), null);
  assert.deepStrictEqual([heavyKind('chrome'), heavyKind('docker', 'docker compose up'), heavyKind('docker', 'docker ps'), heavyKind('node', 'node app.js'), heavyKind('go', 'go test ./...')], ['browser', 'containers', null, null, 'build']);
});

// ---- admission ---------------------------------------------------------------------------

test('admission: by level, by what fits, and what was let in a moment ago counts', () => {
  const clock = { at: 0 };
  const a = createAdmission({ now: () => clock.at });
  const state = (level, availableMb) => ({ level, reading: calm({ memAvailable: availableMb * MB }), limits });
  for (const kind of ['agent', 'workspace', 'delegation', 'mission', 'automation', 'company', 'browser', 'heavy', 'restore']) {
    assert.strictEqual(a.decide({ kind }, state('normal', 9000)).ok, true, kind);
    assert.strictEqual(a.decide({ kind }, state('contain', 9000)).code, 'machine.contain', kind);
    assert.strictEqual(a.decide({ kind, force: true }, state('contain', 9000)).ok, true, `${kind} anyway`);
    const no = a.decide({ kind, force: true }, state('emergency', 9000));
    assert.deepStrictEqual([no.code, no.force], ['machine.emergency', false], `${kind}: nothing overrides an emergency`);
    assert.strictEqual(a.decide({ kind }, state('warning', 2100)).code, 'machine.memory', kind);
  }
  assert.strictEqual(a.decide({ kind: 'preview' }, state('warning', 2100)).ok, true);
  assert.strictEqual(a.decide({ kind: 'preview' }, state('contain', 9000)).ok, false);
  assert.strictEqual(a.decide({ kind: 'agent', agent: 'shell' }, state('emergency', 10)).ok, true, 'a terminal is how one saves the machine');
  assert.strictEqual(a.decide({}, Object.assign(state('emergency', 10), { enforce: false })).ok, true);
  assert.match(a.decide({ kind: 'mission' }, state('contain', 2000)).message, /a mission is not started now/);
  // Room for three: the fourth of the same second has to wait, and a minute later fits again.
  const room = state('normal', 1968 + 3 * 600 + 50);
  let let_in = 0;
  for (let i = 0; i < 6; i++) { const r = a.decide({}, room); if (r.ok) { a.hold(r.bytes); let_in++; } }
  assert.strictEqual(let_in, 3);
  assert.strictEqual(a.decide({ count: 4 }, room).ok, false);
  clock.at += 61000;
  assert.strictEqual(a.decide({}, room).ok, true);
  assert.strictEqual(a.decide({}, Object.assign({ heavy: 8 }, room)).ok, false, 'what compiles now is still growing');
});

test('what an agent costs is learnt from the running ones of that CLI', () => {
  let saved = null;
  const a = createAdmission({ save: (c) => { saved = c; } });
  assert.strictEqual(a.costOf('agent', 'claude'), COSTS.agent);
  a.learn([{ agent: 'claude', rss: 900 * MB, age: 90000 }, { agent: 'claude', rss: 10 * MB, age: 90000 }, { agent: 'claude', rss: 3 * GB, age: 100 }, { agent: 'shell', rss: 900 * MB, age: 90000 }]);
  assert.strictEqual(a.costOf('delegation', 'claude'), 900 * MB);
  assert.deepStrictEqual(Object.keys(saved), ['claude']);
  assert.strictEqual(a.costOf('agent', 'codex'), COSTS.agent);
  a.learn([{ agent: 'claude', rss: 20 * GB, age: 90000 }]);
  assert.ok(a.costOf('agent', 'claude') < 2 * GB, 'one that ran wild does not close the door for all');
});

// ---- control --------------------------------------------------------------------------------

// Processes whose signals, priorities and scores are only written down.
function machine(rows, { freezable = true } = {}) {
  const w = world(rows);
  const log = [], files = new Map(), nice = new Map();
  if (freezable) files.set('/run/s1/freezable', '');
  const set = (pid, state) => { const k = `/proc/${pid}/stat`; w.files[k] = w.files[k].replace(/\) \w /, `) ${state} `); };
  const table = createProcessTable({ source: w.source });
  const ops = {
    self: 5000, now: () => w.clock.at,
    kill: (pid, signal) => { log.push(`${signal === 'SIGSTOP' ? 'stop' : 'cont'} ${pid}`); set(pid, signal === 'SIGSTOP' ? 'T' : 'S'); },
    setPriority: (pid, n) => { nice.set(pid, n); }, list: () => [], exists: (p) => files.has(p), remove: (p) => { if (files.delete(p)) log.push(`rm ${P.basename(p)}`); },
    read: (p) => (files.has(p) ? files.get(p) : p.endsWith('oom_score_adj') ? '0' : w.files[p] || ''),
    write: (p, text) => { files.set(p, text); if (p.startsWith('/proc')) log.push(`${p} ${text}`); else if (p.endsWith('cgroup.freeze')) log.push(`freeze ${text}`); }, rename: (from, to) => { files.set(to, files.get(from)); files.delete(from); if (to.endsWith('frozen')) log.push('marker'); }
  };
  return { w, log, files, nice, table, ops, control: (extra) => createControl(Object.assign({ ops, runDir: (s) => `/run/${s}`, platform: 'linux' }, extra)) };
}
const AGENT_ROWS = [stat(1, 'init', 0), stat(50, 'tmux: server', 1, { sid: 50 }), stat(100, 'bash', 50, { sid: 100 }), stat(101, 'claude', 100, { sid: 100 }), stat(102, 'cargo', 101), stat(103, 'rustc', 102), stat(5000, 'node', 1, { sid: 5000 })];

// Stopping by signal is Linux's (control.js); its stand-in files have Linux paths.
test('freeze: parents first, never the pane itself; thaw: children first, the agent by its wrapper', { skip: process.platform === 'win32' && 'freezing by signal is for Linux' }, async () => {
  const m = machine(AGENT_ROWS);
  const c = m.control();
  let seen = await m.table.scan();
  const target = () => ({ session: 's1', panes: [100], tree: treeOf(seen, [100]) });
  let forked = false;
  const kept = await c.freeze(target(), seen, async () => {
    if (!forked) { forked = true; m.w.files['/proc/104/stat'] = stat(104, 'rustc', 102); } // started while the others were stopped
    seen = await m.table.scan();
    return seen;
  });
  assert.deepStrictEqual(m.log, ['marker', 'stop 101', 'stop 102', 'stop 103', 'stop 104']);
  assert.strictEqual(m.files.get('/run/s1/frozen'), String(Math.floor(m.w.clock.at / 1000) + HOLD_S));
  assert.strictEqual(m.files.get('/run/s1/frozen.pids'), '101 102 103 104');
  // Its number belongs to another program now.
  m.w.files['/proc/103/stat'] = stat(103, 'nginx', 1, { start: 777, state: 'T' });
  m.log.length = 0;
  c.thaw(kept);
  assert.deepStrictEqual(m.log, ['cont 104', 'cont 102', 'rm frozen', 'rm frozen.pids']);
  m.log.length = 0;
  c.settle(kept);
  assert.deepStrictEqual(m.log, ['cont 101'], 'still stopped a while later: woken up directly');
});

test('freeze: a session from before the update keeps its agent awake; what cannot be frozen', async () => {
  const old = machine(AGENT_ROWS, { freezable: false });
  let seen = await old.table.scan();
  const kept = await old.control().freeze({ session: 's1', panes: [100], tree: treeOf(seen, [100]) }, seen, () => old.table.scan());
  assert.deepStrictEqual(old.log, ['stop 102', 'stop 103']);
  assert.strictEqual(kept.whole, false);
  // A server started from inside an agent's terminal never freezes its own ancestors.
  const inside = machine(AGENT_ROWS.slice(0, -1).concat(stat(5000, 'node', 101)));
  seen = await inside.table.scan();
  assert.strictEqual(await inside.control().freeze({ session: 's1', panes: [100], tree: treeOf(seen, [100]) }, seen, () => inside.table.scan()), null);
  // Nothing but the wrapper, or things that are never stopped.
  const bare = machine([stat(1, 'init', 0), stat(100, 'bash', 1, { sid: 100 }), stat(101, 'tmux: server', 100), stat(102, 'ttyd', 100), stat(103, 'nginx', 100)]);
  seen = await bare.table.scan();
  assert.strictEqual(await bare.control().freeze({ session: 's1', panes: [100], tree: treeOf(seen, [100]) }, seen, () => bare.table.scan()), null);
  assert.deepStrictEqual(bare.log, []);
  // With a cgroup of its own the kernel does it.
  const group = machine(AGENT_ROWS);
  const c = group.control({ cgroupOf: () => '/cg/s1' });
  seen = await group.table.scan();
  const held = await c.freeze({ session: 's1', panes: [100], tree: treeOf(seen, [100]) }, seen, () => group.table.scan());
  c.thaw(held);
  assert.deepStrictEqual(group.log, ['freeze 1', 'freeze 0']);
});

test('the kernel ends agents before terminals; heavy jobs step back under pressure', async () => {
  const m = machine(AGENT_ROWS);
  const c = m.control();
  const seen = await m.table.scan();
  const tree = treeOf(seen, [100]);
  m.files.set('/proc/100/oom_score_adj', '-900'); // from a service the kernel spares
  c.shield({ agent: 'claude', tree, panes: [100] }, seen);
  assert.deepStrictEqual(m.log, ['/proc/100/oom_score_adj 0', '/proc/101/oom_score_adj 500', '/proc/102/oom_score_adj 700', '/proc/103/oom_score_adj 700']);
  m.log.length = 0;
  c.shield({ agent: 'claude', tree, panes: [100] }, seen);
  assert.deepStrictEqual(m.log, [], 'once is enough');
  c.shield({ agent: null, tree: treeOf(seen, [5000]), panes: [5000] }, seen);
  assert.deepStrictEqual(m.log, [], 'the server is left as the unit made it');
  c.favourUser({ session: 's1', tree, panes: [100] }, true);
  assert.deepStrictEqual([...m.nice], [[102, 15], [103, 15]]);
  c.favourUser({ session: 's1', tree, panes: [100] }, false);
  assert.deepStrictEqual(m.log, ['/proc/100/autogroup 10', '/proc/100/autogroup 0']);
  // Windows: priority classes, both ways, and no scores.
  const w = machine(AGENT_ROWS);
  const win = w.control({ platform: 'win32' });
  win.favourUser({ session: 's1', tree: [{ pid: 7 }], panes: [] }, true);
  assert.strictEqual(w.nice.get(7), 10);
  win.favourUser({ session: 's1', tree: [{ pid: 7 }], panes: [] }, false);
  assert.strictEqual(w.nice.get(7), 0);
  assert.strictEqual(win.shield({ agent: 'x', tree, panes: [] }, seen), 0);
  assert.strictEqual(await win.freeze({ session: 's1', panes: [100], tree }, seen, () => w.table.scan()), null);
});

// ---- protection ------------------------------------------------------------------------------

test('protection: tried at start, and a clean fallback', async () => {
  const calls = [];
  const make = (over) => createProtection(Object.assign({ env: {}, platform: 'linux', uid: 1000, exists: () => true, read: () => '', access: () => true, exec: async (cmd, args, o) => { calls.push([cmd, args, o]); return { code: 0 }; } }, over));
  const good = make();
  assert.strictEqual(await good.detect(), 'scope');
  assert.strictEqual(calls[0][2].env.XDG_RUNTIME_DIR, '/run/user/1000');
  const sizes = scopeLimits({ memTotal: 16 * GB, limits });
  assert.deepStrictEqual(sizes, { high: 8192, max: 10650, weight: 50 });
  const words = good.prefix('gw-abcdefgh-1', sizes);
  assert.ok(words.includes('MemoryHigh=8192M') && words.includes('--unit=ghostdev-gw-abcdefgh-1.scope'));
  assert.strictEqual(words.at(-1), '--');
  assert.strictEqual(good.view().freeze, 'cgroup');
  for (const [over, why] of [[{ exists: () => false }, 'noManager'], [{ exec: async () => ({ code: 1 }) }, 'refused'], [{ exec: async () => { throw new Error('ENOENT'); } }, 'refused'], [{ env: { GHOSTDEV_GUARD_SCOPES: 'off' } }, 'off'], [{ platform: 'win32' }, 'platform']]) {
    const p = make(over);
    assert.strictEqual(await p.detect(), 'none', why);
    assert.strictEqual(p.view().why, why);
    assert.strictEqual(p.prefix('gw-abcdefgh-1', sizes), null);
  }
  const placed = make({ read: () => '0::/user.slice/user@1000.service/app.slice/ghostdev-gw-abcdefgh-1.scope\n' });
  assert.strictEqual(placed.cgroupOf('gw-abcdefgh-1', [5]), '/sys/fs/cgroup/user.slice/user@1000.service/app.slice/ghostdev-gw-abcdefgh-1.scope');
  assert.strictEqual(placed.cgroupOf('gw-abcdefgh-2', [5]), null, 'never the cgroup of something else');
});

// ---- incidents ---------------------------------------------------------------------------------

const scratch = (t) => { const dir = fs.mkdtempSync(P.join(os.tmpdir(), 'gdguard-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };

test('incidents: one per excursion, with its peak, who used the most and what was done', async (t) => {
  const stateDir = scratch(t);
  const clock = { at: 1e12 };
  const make = () => createIncidents({ stateDir, now: () => clock.at, uptime: () => (clock.at - 9e11) / 1000, log: () => {} });
  const log = make();
  const feed = (level, extra, top) => { clock.at += 2000; return log.observe(calm(Object.assign({ at: clock.at }, extra)), { level, raw: level, reasons: [{ code: 'memory', level, params: {} }], changed: true }, top); };
  feed('normal');
  assert.strictEqual(log.current(), null);
  feed('warning', { memAvailable: 3 * GB }, [{ session: 'a', rss: 5 }]);
  feed('emergency', { memAvailable: GB / 2 }, [{ session: 'b', rss: 9 }]);
  log.act({ type: 'freeze', session: 'b' });
  feed('contain', {}, [{ session: 'c', rss: 1 }]);
  const ended = feed('normal');
  assert.strictEqual(ended.level, 'emergency');
  assert.deepStrictEqual(ended.top, [{ session: 'b', rss: 9 }]);
  assert.strictEqual(ended.actions[0].type, 'freeze');
  assert.strictEqual(ended.endedAt, clock.at);
  assert.strictEqual(ended.timeline.length, 5, 'the calm before it is there too');
  for (let i = 0; i < 60; i++) { feed('warning'); for (let j = 0; j < 5; j++) feed('contain'); feed('normal'); }
  feed('warning');
  for (let i = 0; i < 1000; i++) feed('warning');
  assert.ok(log.current().timeline.length <= 181);
  assert.strictEqual(log.list().length, 50);
  await log.close();
  assert.strictEqual(make().list().length, 50, 'kept');
  assert.strictEqual(make().recover(), null, 'a clean stop is no crash');
});

test('after an unclean stop: the last readings before it', async (t) => {
  const stateDir = scratch(t);
  const clock = { at: 1e12, boot: 9e11 };
  const make = () => createIncidents({ stateDir, now: () => clock.at, uptime: () => (clock.at - clock.boot) / 1000, log: () => {} });
  let log = make();
  for (const [level, mb] of [['normal', 9000], ['contain', 1500], ['emergency', 200]]) { clock.at += 2000; log.observe(calm({ at: clock.at, load1: 49, memAvailable: mb * MB }), { level, raw: level, reasons: [], changed: true }, [{ session: 'x', name: 'Builder', rss: 1 }]); await log.flush(); }
  const died = clock.at;
  clock.at += 600000;
  clock.boot = clock.at - 30000; // the machine was started again
  log = make();
  const crash = log.recover();
  assert.deepStrictEqual([crash.unclean, crash.level, crash.lastSeenAt, crash.top[0].name], ['machine', 'emergency', died, 'Builder']);
  assert.deepStrictEqual(crash.timeline.at(-1), { at: died, level: 'emergency', cpu: 10, load: 49, mem: 200 * MB, swap: 0, stall: 0 });
  assert.ok(crash.endedAt);
  // Only the server was killed, and nothing was wrong with the machine.
  clock.at += 1000;
  log.observe(calm({ at: clock.at }), { level: 'normal', raw: 'normal', reasons: [], changed: false });
  await log.flush();
  log = make();
  const killed = log.recover();
  assert.deepStrictEqual([killed.unclean, killed.level], ['server', 'normal']);
  assert.notStrictEqual(killed.id, crash.id);
  await log.flush();
  fs.writeFileSync(P.join(stateDir, 'machine', 'last.json'), '{"cut');
  assert.strictEqual(make().recover(), null, 'a torn file');
});

// ---- heavy jobs ----------------------------------------------------------------------------------

test('heavy jobs: one at a time, in order; whoever is gone holds nothing', async () => {
  const clock = { at: 0 }, dead = new Set();
  let ok = true, kept = null, slots = 1;
  const make = (saved) => createHeavyQueue({ now: () => clock.at, slots: () => slots, room: () => (ok ? { ok: true } : { ok: false, code: 'machine.contain', message: 'no', params: {} }), alive: (pid) => !dead.has(pid), startOf: (pid) => `s${pid}`, saved, save: (jobs) => { kept = jobs; } });
  const q = make();
  const ask = (pid) => q.ask({ command: `cargo build ${pid}`, cwd: '/x', pid, workspaceId: `w${pid}` });
  const a = ask(1), b = ask(2), c = ask(3), d = ask(4);
  assert.deepStrictEqual([a.state, b.state, b.place, c.place, d.place], ['running', 'waiting', 1, 2, 3]);
  assert.deepStrictEqual(c.behind, ['cargo build 1', 'cargo build 2']);
  const turn = q.wait(b.id, 60000);
  assert.strictEqual(q.done(a.id, 0, 'w2'), false, 'only its own workspace ends it');
  assert.strictEqual(q.done(a.id, 0, 'w1'), true);
  assert.strictEqual((await turn).state, 'running');
  dead.add(2); dead.add(3);
  q.pump();
  assert.strictEqual(q.view().running[0].id, d.id, 'one died running, the next died waiting');
  assert.deepStrictEqual(kept.map((j) => j.pid), [4]);
  // A server started again still counts it.
  assert.strictEqual(make(kept).ask({ command: 'x', pid: 9 }).state, 'waiting');
  // Under pressure nobody's turn comes, and it says why.
  ok = false;
  const e = ask(5);
  q.done(d.id, 0);
  assert.strictEqual((await q.wait(e.id, 0)).why.code, 'machine.contain');
  ok = true;
  assert.strictEqual((await q.wait(e.id, 0)).state, 'running');
  slots = 2;
  assert.strictEqual(ask(6).state, 'running');
  const f = ask(7);
  clock.at += 100000; // it never asked again
  q.pump();
  assert.strictEqual(q.find(f.id), null);
  assert.strictEqual(await q.wait('nope', 0), null);
});
