// What a row of the agents dialog says about versions, and when the first-run offer shows.
import test from 'node:test';
import assert from 'node:assert/strict';
import { dayText, noAgentInstalled, setupOf } from '../agent-model.js';

const claude = { id: 'claude', name: 'Claude Code', builtin: true };
const info = (extra) => ({ available: true, installed: '2.1.0', latest: '2.2.0', update: true, installCommand: 'install it', updateCommand: 'claude update', ...extra });
const nothing = { version: null, newer: null, action: null, command: null, superseded: null };

test('an installed agent shows its version, and the newer one only when there is an update', () => {
  assert.deepEqual(setupOf(claude, info()), { version: '2.1.0', newer: '2.2.0', action: 'update', command: 'claude update', superseded: null });
  assert.deepEqual(setupOf(claude, info({ update: false, latest: '2.1.0' })), { version: '2.1.0', newer: null, action: 'update', command: 'claude update', superseded: null });
  // Installed, version not readable: still updatable, nothing claimed about versions.
  assert.deepEqual(setupOf(claude, info({ installed: null, update: false })), { version: null, newer: null, action: 'update', command: 'claude update', superseded: null });
});

test('an absent agent is offered for installation and shows no version', () => {
  assert.deepEqual(setupOf(claude, info({ available: false, installed: null, update: false })), { version: null, newer: null, action: 'install', command: 'install it', superseded: null });
});

test('no button without a command for this system', () => {
  assert.deepEqual(setupOf(claude, info({ updateCommand: null })), { version: '2.1.0', newer: '2.2.0', action: null, command: null, superseded: null });
  assert.deepEqual(setupOf(claude, info({ available: false, installCommand: null })), nothing);
});

test('an agent its vendor replaced is not offered for installation, and says what replaced it', () => {
  const gemini = { id: 'gemini', name: 'Gemini CLI', builtin: true };
  const superseded = { by: 'antigravity', name: 'Antigravity CLI', since: '2026-06-18' };
  assert.deepEqual(setupOf(gemini, info({ available: false, installed: null, update: false, superseded })),
    { version: null, newer: null, action: null, command: null, superseded });
  // One that is installed keeps its version and its update, next to the note.
  assert.deepEqual(setupOf(gemini, info({ superseded })), { version: '2.1.0', newer: '2.2.0', action: 'update', command: 'claude update', superseded });
  // Nothing to name: nothing to say.
  assert.equal(setupOf(gemini, info({ superseded: { by: 'gone' } })).superseded, null);
  assert.equal(setupOf(gemini, info({ available: false, superseded: null })).action, 'install');
});

test('the date of a replacement is written in the reader\'s language', () => {
  assert.equal(dayText('2026-06-18', 'en'), 'June 18, 2026');
  assert.equal(dayText('2026-06-18', 'es'), '18 de junio de 2026');
  assert.equal(dayText('2026-06-18', 'pt'), '18 de junho de 2026');
  assert.equal(dayText('2026-06-18', 'fr'), '18 juin 2026');
  assert.equal(dayText('soon', 'en'), 'soon');
  assert.equal(dayText(undefined, 'en'), '');
});

test('custom agents, and agents whose versions are not known yet, get nothing', () => {
  assert.deepEqual(setupOf({ id: 'aider', builtin: false }, info()), nothing);
  assert.deepEqual(setupOf(claude, undefined), nothing);
  assert.deepEqual(setupOf(undefined, info()), nothing);
});

test('the first-run offer: no agent CLI installed, the plain shell does not count', () => {
  const shell = { id: 'shell', available: true };
  assert.equal(noAgentInstalled([{ id: 'claude', available: false }, shell]), true);
  assert.equal(noAgentInstalled([{ id: 'claude', available: true }, shell]), false);
  assert.equal(noAgentInstalled([{ id: 'mine', available: true }, shell]), false);
  assert.equal(noAgentInstalled([]), false, 'the list has not arrived yet');
});
