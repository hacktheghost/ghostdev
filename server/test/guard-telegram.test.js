'use strict';
// An incident of the guard on Telegram: one message, edited while it lasts.
const test = require('node:test');
const assert = require('node:assert');
const { createTelegramReport } = require('../modules/machine/telegram');

function setup({ edits = true, running = true, env = {} } = {}) {
  const sent = [];
  let at = 1000000;
  const report = createTelegramReport({ stateDir: '/nowhere', env, now: () => at, status: async () => ({ running }), write: async (dir, request) => { sent.push(request); }, edits: () => edits });
  return { report, sent, later: (ms) => { at += ms; } };
}
const state = { reasons: [{ code: 'memory', level: 'contain', params: { available: 1.5, total: 16 } }] };

test('one message, edited as the incident goes on and when it is over', async () => {
  const { report, sent, later } = setup();
  await report.tell({ phase: 'contain', state, acting: true });
  later(5000);
  await report.changed({ frozen: 1, reasons: state.reasons });
  assert.equal(sent.length, 1, 'not edited every few seconds');
  await report.tell({ phase: 'emergency', state, acting: true });
  later(31000);
  await report.changed({ frozen: 2, reasons: state.reasons });
  await report.changed({ frozen: 2, reasons: state.reasons });
  later(90000);
  await report.tell({ phase: 'recovered', state: { reasons: [] }, acting: true });
  assert.deepEqual(sent.map((s) => [s.kind, s.level]), [['notify', 'warning'], ['update', 'error'], ['update', 'error'], ['update', 'success']]);
  assert.ok(sent.slice(1).every((s) => s.target === sent[0].id));
  assert.match(sent[0].text, /1\.5 GB/);
  assert.match(sent[2].text, /Frozen now: 2/);
  assert.match(sent[3].text, /lasted 2 min/);
});

test('a bot that cannot edit gets the start, the worsening and the end', async () => {
  const { report, sent, later } = setup({ edits: false, env: { LANG: 'es_ES.UTF-8' } });
  await report.tell({ phase: 'contain', state, acting: true });
  later(60000);
  await report.changed({ frozen: 3, reasons: state.reasons });
  await report.tell({ phase: 'emergency', state, acting: true });
  await report.tell({ phase: 'recovered', state, acting: true });
  assert.equal(sent.length, 3);
  assert.ok(sent.every((s) => !s.target && !s.v));
  assert.match(sent[0].text, /^La máquina está bajo presión\n/);
});

test('nothing without a bot, and no recovery of what was never told', async () => {
  const none = setup({ running: false });
  await none.report.tell({ phase: 'contain', state, acting: true });
  await none.report.tell({ phase: 'recovered', state, acting: true });
  assert.equal(none.sent.length, 0);
  const late = setup();
  await late.report.tell({ phase: 'recovered', state, acting: true });
  assert.equal(late.sent.length, 0);
});
