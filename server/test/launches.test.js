'use strict';
// Unit tests for createLaunches.collect: which records are dropped when tmux no longer lists
// their session.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const P = require('path');
const { createLaunches } = require('../lib/launches');

function fixture(t, records) {
  const tmp = fs.realpathSync(fs.mkdtempSync(P.join(os.tmpdir(), 'gdlaunches-')));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const saved = { launches: records };
  const removed = [];
  const launches = createLaunches({
    cfg: { stateDir: tmp, env: {} },
    store: { get: (k) => saved[k], set: (k, v) => { saved[k] = v; } },
    hookSettings: { remove: async (session) => { removed.push(session); } }
  });
  return { launches, saved, removed };
}

const record = (session, created, extra = {}) => Object.assign({ session, workspaceId: session.slice(3, 11), agent: 'claude', argc: 1, created, exitCode: null }, extra);

test('one listing that comes back empty does not take the records of running sessions', async (t) => {
  const t0 = 1_000_000_000_000;
  const f = fixture(t, {
    'gw-aaaaaaaa-1': record('gw-aaaaaaaa-1', t0),
    'gw-bbbbbbbb-1': record('gw-bbbbbbbb-1', t0)
  });
  const both = new Map([['gw-aaaaaaaa-1', t0 / 1000], ['gw-bbbbbbbb-1', t0 / 1000]]);
  assert.deepStrictEqual(await f.launches.collect(both, t0 + 60000), []);

  // tmux fails to answer once (a machine out of memory): nothing is listed.
  assert.deepStrictEqual(await f.launches.collect(new Map(), t0 + 61000), []);
  assert.deepStrictEqual(f.removed, [], 'no hook token is thrown away');
  assert.deepStrictEqual(Object.keys(f.saved.launches).sort(), ['gw-aaaaaaaa-1', 'gw-bbbbbbbb-1']);

  // The next listing has them again, and the wait starts over.
  assert.deepStrictEqual(await f.launches.collect(both, t0 + 62000), []);
  assert.deepStrictEqual(await f.launches.collect(new Map(), t0 + 80000), []);
});

test('a session that stays missing is set aside after the grace period, an ended one is dropped at once', async (t) => {
  const t0 = 1_000_000_000_000;
  const f = fixture(t, {
    'gw-aaaaaaaa-1': record('gw-aaaaaaaa-1', t0),
    'gw-bbbbbbbb-1': record('gw-bbbbbbbb-1', t0, { exitCode: 0 })
  });
  const both = new Map([['gw-aaaaaaaa-1', t0 / 1000], ['gw-bbbbbbbb-1', t0 / 1000]]);
  await f.launches.collect(both, t0 + 60000);

  // The agent of b reported its end: its session going away is expected.
  assert.deepStrictEqual(await f.launches.collect(new Map(), t0 + 61000), ['gw-bbbbbbbb-1']);
  assert.deepStrictEqual(await f.launches.collect(new Map(), t0 + 65000), []);
  // a has been missing for the whole grace period: no longer a session of its workspace. Its
  // record and hook files are set aside, in case tmux lists it again.
  assert.deepStrictEqual(await f.launches.collect(new Map(), t0 + 71000), ['gw-aaaaaaaa-1']);
  assert.deepStrictEqual(f.removed, ['gw-bbbbbbbb-1']);
  assert.deepStrictEqual(f.saved.launches, {});
  assert.deepStrictEqual(f.launches.retired().map((r) => r.session), ['gw-aaaaaaaa-1']);
});

test('a session that tmux lists again after a long silence gets its record and tokens back', async (t) => {
  const t0 = 1_000_000_000_000;
  const f = fixture(t, { 'gw-aaaaaaaa-1': record('gw-aaaaaaaa-1', t0, { token: 'hook-token', agentToken: 'agent-token' }) });
  const live = new Map([['gw-aaaaaaaa-1', t0 / 1000]]);
  await f.launches.collect(live, t0 + 60000);
  await f.launches.collect(new Map(), t0 + 61000);
  // tmux stays silent for longer than the grace period: the record is set aside, files kept.
  assert.deepStrictEqual(await f.launches.collect(new Map(), t0 + 75000), ['gw-aaaaaaaa-1']);
  assert.strictEqual(f.launches.get('gw-aaaaaaaa-1'), undefined);
  assert.deepStrictEqual(f.removed, [], 'hook files are kept while the record is set aside');
  assert.deepStrictEqual(f.launches.retired().map((r) => r.session), ['gw-aaaaaaaa-1']);

  // The same tmux session is listed again: it was never closed.
  assert.deepStrictEqual(await f.launches.collect(live, t0 + 90000), []);
  assert.strictEqual(f.launches.get('gw-aaaaaaaa-1').token, 'hook-token');
  assert.strictEqual(f.launches.get('gw-aaaaaaaa-1').agentToken, 'agent-token');
  assert.deepStrictEqual(f.launches.retired(), []);
  assert.deepStrictEqual(Object.keys(f.saved.launchesRetired), []);
});

test('a record set aside is not given to another session, and is destroyed when its time is over', async (t) => {
  const t0 = 1_000_000_000_000;
  const f = fixture(t, { 'gw-aaaaaaaa-1': record('gw-aaaaaaaa-1', t0, { token: 'hook-token' }) });
  await f.launches.collect(new Map([['gw-aaaaaaaa-1', t0 / 1000]]), t0 + 60000);
  await f.launches.collect(new Map(), t0 + 61000);
  await f.launches.collect(new Map(), t0 + 75000);

  // A session of that name created long after the record is somebody else's.
  await f.launches.collect(new Map([['gw-aaaaaaaa-1', (t0 + 80000) / 1000]]), t0 + 90000);
  assert.strictEqual(f.launches.get('gw-aaaaaaaa-1'), undefined);

  // Six hours later nothing can come back: the hook files go.
  await f.launches.collect(new Map(), t0 + 75000 + 6 * 60 * 60 * 1000);
  assert.deepStrictEqual(f.launches.retired(), []);
  assert.deepStrictEqual(f.removed, ['gw-aaaaaaaa-1']);
});
