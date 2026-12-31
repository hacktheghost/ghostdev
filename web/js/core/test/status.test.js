// What the user is told about a session: which state it is drawn as, when it asks for them,
// which notices may interrupt, and the words in the four languages.
import test from 'node:test';
import assert from 'node:assert/strict';
import { aggregate, alerts, lookedAt, needsYou, agentAtWork, sessionStatus, statusOfSessions, stillOpen } from '../status.js';
import * as store from '../store.js';
import { stateName, stateText } from '../../sessions/labels.js';
import { setLang } from '../../i18n/index.js';
import '../../i18n/shell.js';
import { stateOfWorkspace } from '../../sidebar/model.js';
import { stateView } from '../../orch/crews/model.js';

// Changing the language repaints the page; there is none here.
globalThis.document ??= { documentElement: {}, querySelectorAll: () => [] };

const s = (state, attention = null) => ({ name: 'g-a', state, attention });

test('a session is drawn by what it asks of the user', () => {
  assert.equal(sessionStatus(s('perms', 'needs-you')), 'perms');
  assert.equal(sessionStatus(s('input', 'finished')), 'done');
  assert.equal(sessionStatus(s('done', 'finished')), 'done');
  assert.equal(sessionStatus(s('input')), 'input'); // idle: never had a turn, or interrupted
  assert.equal(sessionStatus(s('error', 'error')), 'error');
  assert.equal(sessionStatus(s('busy')), 'busy');
  assert.equal(sessionStatus(s('shell')), 'shell');
  assert.equal(sessionStatus(null), 'unknown');
});

test('only a dialog or a question needs you', () => {
  assert.equal(needsYou(s('perms', 'needs-you')), true);
  for (const x of [s('input', 'finished'), s('input'), s('done', 'finished'), s('error', 'error'), s('busy'), null]) assert.equal(needsYou(x), false);
});

test('a workspace shows its most telling terminal', () => {
  assert.equal(aggregate(['input', 'busy']), 'busy');
  assert.equal(aggregate(['done', 'input']), 'done');
  assert.equal(aggregate(['busy', 'error', 'perms']), 'perms');
  const ws = { status: 'ready' };
  assert.equal(stateOfWorkspace(ws, [s('input', 'finished'), s('shell')]), 'done');
  assert.equal(stateOfWorkspace(ws, [s('input')]), 'input');
  assert.equal(stateOfWorkspace(ws, []), 'idle');
});

test('labels say Finished or idle, never waiting for a reply, in every language', () => {
  const words = [['en', 'Claude is idle', 'Claude finished'], ['es', 'Claude está inactivo', 'Claude terminó'], ['pt', 'Claude está ocioso', 'Claude terminou'], ['fr', 'Claude est inactif', 'Claude a terminé']];
  for (const [lang, idle, finished] of words) {
    setLang(lang);
    assert.equal(stateText(s('input'), { since: false }), idle);
    assert.equal(stateText(s('input', 'finished'), { since: false }), finished);
    assert.equal(stateName(sessionStatus(s('perms', 'needs-you'))).includes('st_'), false);
  }
  setLang('en');
});

test('info notices stay quiet unless finished work was asked for', () => {
  const finished = { level: 'info', code: 'session.finished' };
  assert.equal(alerts(finished), false);
  assert.equal(alerts(finished, true), true);
  assert.equal(alerts({ level: 'info', code: 'mission.done' }, true), true);
  assert.equal(alerts({ level: 'info', code: 'automation.skipped' }, true), false);
  assert.equal(alerts({ level: 'attention', code: 'session.approval' }), true);
  assert.equal(alerts({ level: 'error', code: 'session.error' }), true);
});

test('an old approval notice is not revived by a finished turn', () => {
  const asked = { level: 'attention', code: 'session.approval' };
  assert.equal(stillOpen(asked, s('perms', 'needs-you')), true);
  assert.equal(stillOpen(asked, s('input', 'finished')), false);
  assert.equal(stillOpen(asked, null), false);
  assert.equal(stillOpen({ level: 'info', code: 'session.finished' }, s('perms', 'needs-you')), false);
});

test('only a visible, focused page is looking at its terminals', () => {
  assert.deepEqual(lookedAt(['b', 'a', 'a'], { hidden: false, focused: true }), ['a', 'b']);
  assert.deepEqual(lookedAt(['a'], { hidden: true, focused: true }), []);
  assert.deepEqual(lookedAt(['a'], { hidden: false, focused: false }), []);
});

test('a crew card agrees with the sidebar about a finished turn', () => {
  assert.equal(stateView({ state: 'waiting' }, 'done').key, 'or_cs_finished');
  assert.equal(stateView({ state: 'quiet', stateSource: 'activity' }, 'done').weak, 'activity');
  assert.equal(stateView({ state: 'waiting' }, 'input').key, 'or_cs_waiting');
  assert.equal(stateView({ state: 'busy' }, 'done').key, 'or_cs_busy');
  assert.equal(stateView({ state: 'archived' }, 'done').key, 'or_cs_archived');
});

test('notices the event stream missed are announced once, old ones never', () => {
  const heard = [];
  store.on('notice', (n) => heard.push(n.id));
  const now = Date.now();
  store.setNotices([{ id: 'first', ts: now }]);
  store.setNotices([{ id: 'first', ts: now }, { id: 'new', ts: now }, { id: 'old', ts: now - 3600000 }]);
  store.addNotice({ id: 'new', ts: now });
  assert.deepEqual(heard, ['new']);
});

test('setUsage preserves Claude limits and Antigravity quota independently', () => {
  const resets = 1798536139;
  store.setUsage({
    fiveHour: null,
    sevenDay: null,
    antigravity: {
      gemini: { fiveHour: { pct: 15, resetsAt: resets }, sevenDay: { pct: 4, resetsAt: null } },
      other: { fiveHour: { pct: 0, resetsAt: null }, sevenDay: { pct: 0, resetsAt: null } }
    }
  });
  const plain = () => { const { services, ...rest } = store.data.usage; return rest; };
  assert.deepEqual(plain(), {
    fiveHour: null,
    sevenDay: null,
    antigravity: {
      gemini: { fiveHour: { pct: 15, resetsAt: resets * 1000 }, sevenDay: { pct: 4, resetsAt: 0 } },
      other: { fiveHour: { pct: 0, resetsAt: 0 }, sevenDay: { pct: 0, resetsAt: 0 } }
    }
  });

  store.setUsage({ fiveHour: { pct: 40.4, resetsAt: resets }, sevenDay: null, antigravity: null });
  assert.deepEqual(store.data.usage.services.map((s) => [s.id, s.limits.length]), [['claude', 1]]);
  assert.deepEqual(plain(), {
    fiveHour: { pct: 40, resetsAt: resets * 1000 },
    sevenDay: null,
    antigravity: null
  });

  store.setUsage({ fiveHour: null, sevenDay: null, antigravity: null });
  assert.equal(store.data.usage, null);
});

test('a session whose work went to another agent no longer speaks for the workspace', () => {
  const old = { agent: 'claude', state: 'error', attention: 'error', handedOver: true };
  const next = { agent: 'codex', state: 'busy', attention: null, handedOver: false };
  assert.equal(statusOfSessions([old, next]), 'busy');
  assert.equal(statusOfSessions([old]), 'error');
  assert.equal(statusOfSessions([{ ...old, state: 'perms', attention: 'needs-you' }, next]), 'perms');
  assert.equal(statusOfSessions([]), 'idle');
  assert.equal(agentAtWork({ agent: 'claude' }, [old, next]), 'codex');
  assert.equal(agentAtWork({ agent: 'claude' }, [{ ...old, handedOver: false }, next]), 'claude');
  assert.equal(agentAtWork({ agent: 'claude' }, [old]), 'claude');
});
