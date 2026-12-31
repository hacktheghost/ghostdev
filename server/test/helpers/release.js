'use strict';
// Test support for the release of crew agents (orch-release*.test.js): one server per file, and the
// same short clock in all of them. The tests are spread over several files because they wait for
// real agents to start and be closed: on Windows CI a whole file has 180 s (--test-timeout).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const { createCrewBox, waitFor } = require('./orch-crew');
const { fakeClis } = require('./fake-clis');

const MINUTE = 100;             // what a "minute" of the crew settings lasts here
const GRACE = 10 * MINUTE;      // the default ten minutes
const LONG = { after: 600 };    // a minute of real time: nothing is released by itself meanwhile
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Starts the server before the tests of the calling file and ends it after them. `t` is the crew
// box, filled in by then. `minute`: another length of the "minute", in ms.
function releaseBox(prefix, { minute = MINUTE } = {}) {
  const clis = fakeClis({ conversations: true });
  const t = {};
  test.before(async () => { Object.assign(t, await createCrewBox(prefix, Object.assign({ GHOSTDEV_CREW_MINUTE_MS: String(minute), GHOSTDEV_CREW_MAX: '100' }, clis.env))); });
  test.after(async () => {
    try { if (t.cleanup) await t.cleanup(); } finally { await clis.remove(); }
  });
  const ok = (promise) => t.ok(promise);

  const sessionsOf = async (id) => (await t.ws(id)).sessions;
  const released = async (id, name, timeout = 15000) => {
    let r = null;
    try {
      return await waitFor(async () => { r = await t.row(id, name); return r.released && r.state === 'released' && r; }, { what: `${name} released`, timeout });
    } catch (e) { throw new Error(`${e.message}: ${JSON.stringify([r.state, r.releaseHold, r.releaseAt, r.idleSince, r.queued, Date.now()])}`); }
  };
  const stays = async (id, name, ms = GRACE * 2) => {
    await sleep(ms);
    const r = await t.row(id, name);
    assert.strictEqual(r.released, null, JSON.stringify(r.released));
    return r;
  };
  const holds = async (id, name, hold) => {
    let r = null;
    try {
      return await waitFor(async () => { r = await t.row(id, name); return r.releaseHold === hold; }, { what: `${name} held by ${hold}` });
    } catch (e) { throw new Error(`${e.message}: ${JSON.stringify([r.state, r.releaseHold, r.releaseAt, r.idleSince, r.released, Date.now()])}`); }
  };
  const release = (who, body) => t.agent(who, 'POST', '/agent/crew/release', body);
  const argv = (session) => JSON.parse(fs.readFileSync(P.join(t.box.fakeDir, `${session}.argv`), 'utf8'));

  // The stand-in for Claude Code has had its first turn: there is a conversation to continue.
  const said = (session) => waitFor(async () => (await t.get('/sessions')).some((s) => s.name === session && s.state === 'input') &&
    (t.app().server.app.parts.launches.get(session) || {}).turned, { what: 'its first turn' });

  // A mission with a lead and a builder that has reported.
  async function finished(settings, fields) {
    const crew = await t.squad(settings ? { release: settings } : {}, fields);
    const { mission, lead } = await t.assign(crew);
    const given = await t.hand(lead, 'builder', `piece ${Math.random()}`);
    if (fields) await said(given.who.session);
    await ok(t.report(given.who, 'built it', { uncommitted: true }));
    return { crew, mission, lead, builder: given.who, task: given.task };
  }

  return { t, ok, sessionsOf, released, stays, holds, release, argv, said, finished };
}

module.exports = { releaseBox, GRACE, LONG, sleep };
