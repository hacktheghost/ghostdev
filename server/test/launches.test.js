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

test('a session that stays missing is dropped after the grace period, an ended one at once', async (t) => {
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
  // a has been missing for the whole grace period: closed for good.
  assert.deepStrictEqual(await f.launches.collect(new Map(), t0 + 71000), ['gw-aaaaaaaa-1']);
  assert.deepStrictEqual(f.removed.sort(), ['gw-aaaaaaaa-1', 'gw-bbbbbbbb-1']);
  assert.deepStrictEqual(f.saved.launches, {});
});
