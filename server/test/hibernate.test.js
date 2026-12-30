'use strict';
// Which idle agents may be put to sleep: every reason to leave one alone (lib/hibernate.js).
// What happens to one that is, on the real server: resume.test.js.
const test = require('node:test');
const assert = require('node:assert');
const { createHibernation } = require('../lib/hibernate');

const NOW = 1800000000000;
const HOUR = 3600000;
const CLAUDE = { id: 'claude', resumeArgs: ['--continue'], resumeSessionArgs: ['--resume', '{id}'] };
const PROMPT = '─────\n❯ \n─────\n  ? for shortcuts';

function setup({ session = {}, record = {}, ws = {}, def = CLAUDE, screen = PROMPT, panes = [{ id: '%1' }], watched = false, awake = false, minutes = 30, screens = null } = {}) {
  const s = Object.assign({ name: 'gw-aaaaaaaa-1', workspaceId: 'aaaaaaaa', state: 'input', attention: null, windows: 1, since: NOW - HOUR, activity: (NOW - HOUR) / 1000 }, session);
  const r = Object.assign({ session: s.name, workspaceId: 'aaaaaaaa', agent: 'claude', detect: 'claude-hooks', argc: 2, exitCode: null, paneId: '%1', created: NOW - 2 * HOUR, claudeSessionId: 'abc-1', turned: true }, record);
  const slept = [];
  const hibernation = createHibernation({
    restore: { settings: () => ({ sleepMinutes: minutes }), sleep: async (x) => { slept.push(x.session); } },
    sessions: { refresh() {}, list: async () => [s] },
    launches: { get: (name) => (name === r.session ? r : null), refreshExits: async () => {} },
    workspaces: { get: () => Object.assign({ status: 'ready' }, ws) },
    agents: { get: () => def },
    tmux: { list: async () => [{ name: s.name, panes }], captureStyled: async () => screen },
    screenOf: () => screens, watched: () => watched, keepAwake: () => awake, now: () => NOW
  });
  return async () => { await hibernation.observe([s]); return slept.length === 1; };
}

test('an agent idle for long enough is put to sleep', async () => {
  assert.strictEqual(await setup()(), true);
  const codex = { id: 'codex', resumeArgs: ['resume', '--last'], resumeSessionArgs: ['resume', '{id}'] };
  assert.strictEqual(await setup({ def: codex, record: { agent: 'codex', detect: 'activity' }, screen: '› ', screens: { prompt: '›' } })(), true);
});

const never = {
  'nobody asked for it': { minutes: 0 },
  'not idle for long enough': { session: { since: NOW - 60000 } },
  'printed something lately': { session: { activity: (NOW - 60000) / 1000 } },
  'it works': { session: { state: 'busy' } },
  'it asks for permission': { session: { state: 'perms', attention: 'needs-you' } },
  'it asked a question': { session: { asked: true } },
  'it waits for files': { session: { waitingFor: 'files' } },
  'commands of its own still run': { session: { background: 1 } },
  'it stopped at a limit': { session: { limit: { resetsAt: null } } },
  'the user opened a second window in it': { session: { windows: 2 } },
  'or a second pane': { panes: [{ id: '%1' }, { id: '%2' }] },
  'somebody is looking at it': { watched: true },
  'a running mission or a message needs it': { awake: true },
  'the workspace has a role (the assistant)': { ws: { role: 'assistant' } },
  'the agent ended': { record: { exitCode: 0 } },
  'its conversation is not known': { record: { claudeSessionId: null } },
  'nothing was said in it': { record: { turned: false } },
  'its CLI cannot be told which conversation': { def: { id: 'pi', resumeArgs: ['--continue'] } },
  'its input line cannot be read': { record: { detect: 'activity' }, screens: {} },
  'something is typed and not sent': { screen: '─────\n❯ half a thought\n─────\n  ? for shortcuts' },
  'a dialog is on the screen': { screen: 'Do you want to proceed?\n❯ 1. Yes\n  2. No' }
};
for (const [why, options] of Object.entries(never)) {
  test(`it stays awake: ${why}`, async () => { assert.strictEqual(await setup(options)(), false); });
}
