'use strict';
// Test support for the crew tests: crews of fake agents and what their members can do.
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const { createProjectBox, waitFor } = require('./orch-harness');

async function createCrewBox(prefix, env = {}, options = {}) {
  const t = await createProjectBox(prefix, env, options);
  const ok = t.ok;
  t.get = (path) => ok(t.app().api('GET', path));
  t.post = (path, body) => t.app().api('POST', path, { body });
  t.ws = (id) => t.app().workspace(id);
  // A mission agent's session and token, once its workspace is ready.
  t.who = async (id) => {
    const ws = await t.app().status(id, 'ready');
    const session = ws.sessions[ws.sessions.length - 1];
    return { id, session, token: t.envFile(session, 'GHOSTDEV_TOKEN'), path: ws.path, branch: ws.branch };
  };
  t.member = (name, fields = {}) => Object.assign({ name, role: name, agent: 'fake', instructions: `Does the ${name} work.` }, fields);
  t.crew = (members, extra = {}) => ok(t.post('/crews/create', Object.assign({ name: 'Squad', members }, extra)));
  t.squad = (extra = {}, fields = {}) => t.crew([
    t.member('lead', Object.assign({ lead: true, canSpawn: true }, fields.lead)),
    t.member('builder', Object.assign({ canSpawn: true }, fields.builder)),
    t.member('tester', fields.tester)
  ], Object.assign({ limits: { maxActive: 6, maxDepth: 2 } }, extra));
  t.assign = async (crew, fields = {}) => {
    const mission = await ok(t.post('/crews/assign', Object.assign({ crew: crew.id, project: t.project.id, title: 'Add a greeting', body: 'Say hello.' }, fields)));
    return { mission, lead: await t.who(mission.lead) };
  };
  t.mission = (id) => t.get(`/crews/missions/get?id=${id}`);
  t.activity = async (id, type) => (await t.get(`/crews/missions/activity?id=${id}&limit=1000`)).entries.filter((e) => !type || e.type === type);
  t.row = async (id, name) => (await t.mission(id)).members.find((m) => m.name === name);

  t.delegate = (who, to, brief, extra = {}) => t.agent(who, 'POST', '/agent/crew/delegate', Object.assign({ to, brief }, extra));
  // Delegate and wait for the member.
  t.hand = async (who, to, brief, extra) => {
    const given = await ok(t.delegate(who, to, brief, extra));
    assert.strictEqual(given.state, 'open', JSON.stringify(given));
    return Object.assign(given, { who: await t.who(given.ws) });
  };
  t.report = (who, text, extra = {}) => t.agent(who, 'POST', '/agent/crew/report', Object.assign({ text }, extra));
  t.commit = (who, file, text = 'x\n') => {
    fs.writeFileSync(P.join(who.path, file), text);
    t.box.git(who.path, 'add', '-A');
    t.box.git(who.path, 'commit', '-q', '-m', `add ${file}`);
  };
  t.prompt = async (who) => (await t.box.fakeReport(who.session)).prompt;
  t.inbox = (who) => ok(t.agent(who, 'GET', '/agent/inbox?peek=1'));
  t.message = (who, code) => waitFor(async () => (await t.get('/messages?limit=500')).find((m) => m.code === code &&
    m.recipients.some((r) => r.id === who.id)), { what: `message ${code}` });
  // At its prompt for good: a stand-in that has just started is there for a moment before it takes its first one.
  t.settled = (id, name) => waitFor(async () => { const r = await t.row(id, name); return r.idleSince && r.releaseAt && Date.now() - r.idleSince > 2500; }, { what: `${name} idle`, timeout: 30000 });
  // Close the agent's program; the session's shell stays.
  t.quit = (who) => t.box.terminal.type(who.session, 'quit');
  return t;
}

const refusal = (res, status, code) => {
  assert.strictEqual(res.status, status, res.text);
  assert.strictEqual(res.json.code, code, res.text);
  assert.ok(res.json.error && res.json.params && typeof res.json.params === 'object', res.text);
  return res.json;
};

module.exports = { createCrewBox, refusal, waitFor };
