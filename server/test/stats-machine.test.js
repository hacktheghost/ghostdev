'use strict';
// One machine model: this VM and the Proxmox node under it. Pure parts with stand-in answers;
// the token is only ever a header, never returned nor logged (docs/host-stats.md).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const P = require('path');
const { localTemp, machineOf, matchGuest, proxmoxProvider, hostStatsSource, createStats } = require('../lib/stats');

const tmp = fs.mkdtempSync(P.join(os.tmpdir(), 'gd-machine-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

// This machine as createStats reads it: never the real one, which may well be fuller than the node.
const LOCAL = {
  cpu: async () => 12, mem: async () => ({ used: 3e9, total: 12e9 }), disk: async () => ({ used: 30e9, total: 100e9 }),
  load: async () => ({ load: [0.3, 0.2, 0.1], uptime: 7200 }), temp: async () => null
};

const NODE_STATUS = { cpu: 0.42, memory: { used: 8e9, total: 16e9 }, rootfs: { used: 50e9, total: 100e9 }, loadavg: [1.2, 0.8, 0.5], uptime: 86400, cpuinfo: { temp: 55 } };
const QEMU = [
  { vmid: 101, name: 'devbox', status: 'running', cpu: 0.2, mem: 2e9, maxmem: 4e9, disk: 10e9, maxdisk: 20e9, uptime: 3600 },
  { vmid: 102, name: 'other', status: 'running', cpu: 0.9, mem: 1e9, maxmem: 1e9, disk: 1e9, maxdisk: 1e9, uptime: 10 },
  { vmid: 103, name: 'devbox-stopped', status: 'stopped', cpu: 0, mem: 0, maxmem: 4e9, disk: 0, maxdisk: 20e9, uptime: 0 }
];

test('the Proxmox provider reads the node, and this guest as the node sees it', async () => {
  const asked = [];
  const get = async (path) => {
    asked.push(path);
    if (path === '/nodes') return [{ node: 'pve' }];
    if (path === '/nodes/pve/status') return NODE_STATUS;
    if (path === '/nodes/pve/qemu') return QEMU;
    throw new Error('unexpected ' + path);
  };
  const provider = proxmoxProvider({ host: 'pve.example', tokenId: 'u@pve!t', secret: 'super-secret-token', node: null }, { get, hostname: 'devbox', label: 'devbox' });
  const r = await provider();
  assert.strictEqual(r.cpu, 42);
  assert.deepStrictEqual(r.mem, { used: 8e9, total: 16e9 });
  assert.deepStrictEqual(r.disk, { used: 50e9, total: 100e9 });
  assert.deepStrictEqual(r.load, [1.2, 0.8, 0.5]);
  assert.strictEqual(r.uptime, 86400);
  assert.strictEqual(r.temp, 55);
  assert.strictEqual(r.node, 'pve');
  assert.deepStrictEqual(r.guest, { name: 'devbox', vmid: 101, cpu: 20, mem: { used: 2e9, total: 4e9 }, disk: { used: 10e9, total: 20e9 }, uptime: 3600 });
  assert.ok(!JSON.stringify(r).includes('super-secret-token'), 'the secret is never in the answer');
  assert.ok(asked.includes('/nodes'), 'the node is discovered when not configured');
});

test('a node that refuses the VM list still gives its own stats; a stopped namesake is not the guest', async () => {
  const get = async (path) => {
    if (path === '/nodes/pve/status') return NODE_STATUS;
    if (path === '/nodes/pve/qemu') throw new Error('permission denied');
    throw new Error('unexpected ' + path);
  };
  const r = await proxmoxProvider({ host: 'h', tokenId: 't', secret: 's', node: 'pve' }, { get, hostname: 'devbox' })();
  assert.strictEqual(r.cpu, 42);
  assert.strictEqual(r.guest, undefined);
  // Only a running VM whose name matches counts.
  assert.strictEqual(matchGuest(QEMU, ['devbox-stopped']), null, 'a stopped VM is not this guest');
  assert.strictEqual(matchGuest(QEMU, ['nope']), null);
  assert.strictEqual(matchGuest(null, ['devbox']), null);
  assert.strictEqual(matchGuest(QEMU, ['DEVBOX']).vmid, 101, 'the name matches without case');
});

test('the CPU temperature is read where the kernel exposes one, else null', async () => {
  const read = async (f) => {
    if (f.endsWith('/type')) return 'x86_pkg_temp\n';
    if (f.endsWith('/temp')) return '55000\n';
    return '';
  };
  assert.strictEqual(await localTemp({ read, readdir: async () => ['thermal_zone0', 'cooling_device0'] }), 55);
  assert.strictEqual(await localTemp({ read: async () => '999000', readdir: async () => ['thermal_zone0'] }), null, 'an implausible reading is not shown');
  assert.strictEqual(await localTemp({ read, readdir: async () => { throw new Error('no class'); } }), null);
});

test('machineOf: the fullest resource of either is the constraint; a stale node greys, not drives', () => {
  const vm = { cpu: 10, mem: { used: 1, total: 2 }, disk: { used: 1, total: 4 }, uptime: 100 };
  const node = { cpu: 90, mem: { used: 1, total: 8 }, disk: { used: 1, total: 8 }, node: 'pve', at: 123 };
  const m = machineOf({ vm, node, at: 1000 });
  assert.deepStrictEqual(m.constraint, { scope: 'node', metric: 'cpu', pct: 90 });
  assert.strictEqual(m.node.node, 'pve');
  assert.strictEqual(m.at, 1000);
  // Without a node, the VM's own fullest resource.
  assert.deepStrictEqual(machineOf({ vm, node: null }).constraint, { scope: 'vm', metric: 'mem', pct: 50 });
  // A stale node is shown but does not drive the constraint, and an errored one without history is null.
  const stale = machineOf({ vm, node: Object.assign({}, node, { stale: true, error: true }) });
  assert.deepStrictEqual(stale.constraint, { scope: 'vm', metric: 'mem', pct: 50 });
  assert.strictEqual(stale.node.stale, true);
  assert.strictEqual(machineOf({ vm, node: { error: true } }).node, null);
});

test('the host source keeps the last good answer when the node goes unreachable', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  let calls = 0;
  const proxmox = () => async () => { calls += 1; if (calls > 1) throw new Error('unreachable'); return { cpu: 42, mem: { used: 1, total: 2 }, disk: { used: 1, total: 4 }, node: 'pve' }; };
  const source = hostStatsSource({ hostModule: null, pve: { enabled: true, host: 'h', tokenId: 't', secret: 's' }, label: 'devbox' }, { proxmox });
  t.mock.timers.tick(1000); // a positive clock, so the read stamp is not zero
  const first = await source();
  assert.strictEqual(first.cpu, 42);
  assert.ok(first.at, 'stamped when read');
  assert.ok(!first.error);
  t.mock.timers.tick(6000); // past the 5 s cache
  const second = await source();
  assert.strictEqual(second.cpu, 42, 'the last good numbers stay');
  assert.strictEqual(second.stale, true);
  assert.strictEqual(second.error, true);
});

test('createStats answers one machine model and keeps the old fields', async () => {
  const mod = P.join(tmp, 'host.js');
  fs.writeFileSync(mod, 'exports.hostStats = async () => ({ cpu: 99, mem: { used: 8e9, total: 16e9 }, disk: { used: 50e9, total: 100e9 }, node: "pve", load: [1.2, 0.8, 0.5], uptime: 86400, guest: { name: "devbox", vmid: 101, cpu: 20, mem: { used: 2e9, total: 4e9 }, disk: { used: 10e9, total: 20e9 }, uptime: 3600 }, ip: "10.0.0.9" });');
  const cfg = { label: 'devbox', filesEnabled: true, filesRw: true, fetchUrl: false, showPublicIp: false, hostModule: mod, pve: {}, env: {}, tmuxSocketName: null };
  const stats = createStats(cfg, { version: '3.0.0', resolvePath: async () => '', touchScroll: async () => false, local: LOCAL });
  const s = await stats();
  // Old fields still there.
  assert.deepStrictEqual(s.ct, { cpu: 12, mem: { used: 3e9, total: 12e9 }, disk: { used: 30e9, total: 100e9 }, load: [0.3, 0.2, 0.1], uptime: 7200 });
  assert.deepStrictEqual(s.host, { cpu: 99, mem: { used: 8e9, total: 16e9 }, disk: { used: 50e9, total: 100e9 }, node: 'pve', load: [1.2, 0.8, 0.5], uptime: 86400, guest: { name: 'devbox', vmid: 101, cpu: 20, mem: { used: 2e9, total: 4e9 }, disk: { used: 10e9, total: 20e9 }, uptime: 3600 } });
  assert.strictEqual(s.ips.host, '10.0.0.9');
  // The unified model.
  assert.strictEqual(s.machine.vm.label, 'devbox');
  assert.strictEqual(s.machine.node.node, 'pve');
  assert.strictEqual(s.machine.node.guest.vmid, 101);
  assert.deepStrictEqual(s.machine.constraint, { scope: 'node', metric: 'cpu', pct: 99 });
  assert.strictEqual(s.machine.at, s.ts);
});

test('without a provider the machine is just this VM, and there is no node', async () => {
  const cfg = { label: 'devbox', filesEnabled: true, filesRw: true, fetchUrl: false, showPublicIp: false, hostModule: null, pve: {}, env: {}, tmuxSocketName: null };
  const stats = createStats(cfg, { version: '3.0.0', resolvePath: async () => '', touchScroll: async () => false, local: LOCAL });
  const s = await stats();
  assert.strictEqual(s.host, undefined);
  assert.strictEqual(s.machine.node, null);
  assert.deepStrictEqual(s.machine.constraint, { scope: 'vm', metric: 'disk', pct: 30 });
  assert.strictEqual(s.machine.vm.uptime, 7200);
});