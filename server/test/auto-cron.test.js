'use strict';
// The cron parser and next-run computation of automations, including clock changes.
const test = require('node:test');
const assert = require('node:assert');
const { parseCron, nextRun } = require('../modules/automations/cron');

const iso = (t) => new Date(t).toISOString().slice(0, 16) + 'Z';
function runs(expression, from, count, tz = 'UTC') {
  const spec = parseCron(expression);
  const out = [];
  let at = Date.parse(from);
  for (let i = 0; i < count; i++) {
    at = nextRun(spec, at, tz);
    out.push(iso(at));
  }
  return out;
}

test('lists, ranges, steps and names', () => {
  assert.deepStrictEqual(parseCron('0,30 9-17/4 1,15 jan-mar MON-fri').hours, [9, 13, 17]);
  assert.deepStrictEqual(parseCron('*/20 * * * *').minutes, [0, 20, 40]);
  assert.deepStrictEqual(parseCron('5-20/5 * * * *').minutes, [5, 10, 15, 20]);
  assert.deepStrictEqual([...parseCron('0 0 * jan,Dec *').months].sort((a, b) => a - b), [1, 12]);
  assert.deepStrictEqual([...parseCron('0 0 * * 7').weekdays], [0]);
  assert.deepStrictEqual([...parseCron('0 0 * * fri-sun').weekdays].sort(), [0, 5, 6]);
  assert.deepStrictEqual(runs('15 14 1 * *', '2026-01-01T14:15:00Z', 2), ['2026-02-01T14:15Z', '2026-03-01T14:15Z']);
  assert.deepStrictEqual(runs('* * * * *', '2026-01-01T00:00:30Z', 2), ['2026-01-01T00:01Z', '2026-01-01T00:02Z']);
});

test('nonsense is rejected with the reason', () => {
  const cases = [
    ['', /expected 5 fields.*got 0/], ['* * * *', /got 4/], ['* * * * * *', /got 6/], ['@daily', /got 1/],
    ['60 * * * *', /minute: 60 is out of range 0-59/], ['* 24 * * *', /hour: 24/], ['* * 0 * *', /day-of-month: 0/],
    ['* * * 13 *', /month: 13/], ['* * * * 8', /day-of-week: 8/], ['x * * * *', /minute: "x" is not a number/],
    ['* * * foo *', /month: "foo" is not a number or three letter name/], ['* * * * monday', /day-of-week/],
    ['9-5 * * * *', /runs backwards/], ['*/0 * * * *', /step/], ['*/90 * * * *', /step \/90/], ['5/15 * * * *', /step needs a range/],
    ['1,,2 * * * *', /empty list item/], ['-1 * * * *', /cannot read/], ['1.5 * * * *', /cannot read/], ['? * * * *', /cannot read/],
    ['0 0 30 2 *', /never runs/], ['0 0 31 4,6 *', /never runs/]
  ];
  for (const [expression, reason] of cases) assert.throws(() => parseCron(expression), reason, expression);
  assert.throws(() => parseCron(5), /required/);
  assert.throws(() => parseCron('* '.repeat(200)), /required/);
  assert.throws(() => nextRun(parseCron('* * * * *'), Date.now(), 'Mars/Base'), /unknown time zone/);
  const coded = [
    ['* * * *', 'cron.fields', { count: 4 }], ['60 * * * *', 'cron.range', { field: 'minute', value: '60', min: 0, max: 59 }],
    ['x * * * *', 'cron.number', { field: 'minute', value: 'x' }], ['* * * foo *', 'cron.name', { field: 'month', value: 'foo' }],
    ['1,,2 * * * *', 'cron.emptyItem', { field: 'minute' }], ['? * * * *', 'cron.syntax', { field: 'minute', value: '?' }],
    ['9-5 * * * *', 'cron.backwards', { field: 'minute', value: '9-5' }],
    ['5/15 * * * *', 'cron.stepNeedsRange', { field: 'minute', value: '5/15', example: '5-59/15' }],
    ['* */0 * * *', 'cron.step', { field: 'hour', value: '0', min: 1, max: 23 }], ['0 0 30 2 *', 'cron.never', { day: 30 }]
  ];
  for (const [expression, code, params] of coded) assert.throws(() => parseCron(expression), { code, params }, expression);
  assert.throws(() => parseCron(''.padEnd(201)), { code: 'cron.required' });
  assert.throws(() => nextRun(parseCron('* * * * *'), 0, 'No/Where'), { code: 'tz.unknown', params: { tz: 'No/Where' } });
  assert.throws(() => nextRun(parseCron('* * * * *'), 0, 'x'.repeat(65)), { code: 'tz.invalid' });
});

test('day of month and day of week: either when both are restricted, both otherwise', () => {
  assert.deepStrictEqual(runs('0 0 13 * fri', '2026-01-01T00:00:00Z', 4),
    ['2026-01-02T00:00Z', '2026-01-09T00:00Z', '2026-01-13T00:00Z', '2026-01-16T00:00Z']);
  assert.deepStrictEqual(runs('0 0 */2 * mon', '2026-01-01T00:00:00Z', 2), ['2026-01-05T00:00Z', '2026-01-19T00:00Z']);
  assert.deepStrictEqual(runs('0 0 * * mon', '2026-01-01T00:00:00Z', 1), ['2026-01-05T00:00Z']);
  assert.deepStrictEqual(runs('0 0 30 2 mon', '2026-01-01T00:00:00Z', 1), ['2026-02-02T00:00Z'], 'a day of week keeps it reachable');
  assert.deepStrictEqual(runs('0 0 29 2 *', '2026-01-01T00:00:00Z', 2), ['2028-02-29T00:00Z', '2032-02-29T00:00Z']);
});

test('time zones', () => {
  assert.deepStrictEqual(runs('0 9 * * *', '2026-12-28T00:00:00Z', 1, 'America/Mexico_City'), ['2026-12-28T15:00Z']);
  assert.deepStrictEqual(runs('0 9 * * *', '2026-12-28T00:00:00Z', 1, 'Asia/Kolkata'), ['2026-12-28T03:30Z']);
  assert.deepStrictEqual(runs('0 0 1 1 *', '2026-12-31T09:00:00Z', 1, 'Pacific/Auckland'), ['2026-12-31T11:00Z']);
});

test('a skipped wall time runs once, after the jump', () => {
  // New York skips 02:00-03:00 on 2026-03-08.
  assert.deepStrictEqual(runs('30 2 * * *', '2026-03-07T12:00:00Z', 2, 'America/New_York'), ['2026-03-08T07:30Z', '2026-03-09T06:30Z']);
  assert.deepStrictEqual(runs('0,30 2,3 * * *', '2026-03-08T06:00:00Z', 3, 'America/New_York'),
    ['2026-03-08T07:00Z', '2026-03-08T07:30Z', '2026-03-09T06:00Z']);
  assert.deepStrictEqual(runs('0 * * * *', '2026-03-08T05:30:00Z', 3, 'America/New_York'),
    ['2026-03-08T06:00Z', '2026-03-08T07:00Z', '2026-03-08T08:00Z']);
  // Europe/Madrid skips 02:00-03:00 on 2026-03-29.
  assert.deepStrictEqual(runs('15 2 * * *', '2026-03-28T12:00:00Z', 1, 'Europe/Madrid'), ['2026-03-29T01:15Z']);
});

test('a repeated wall time runs once for a fixed hour, twice for every hour', () => {
  // New York repeats 01:00-02:00 on 2026-11-01.
  assert.deepStrictEqual(runs('30 1 * * *', '2026-10-31T12:00:00Z', 2, 'America/New_York'), ['2026-11-01T05:30Z', '2026-11-02T06:30Z']);
  assert.deepStrictEqual(runs('30 1 * * *', '2026-11-01T05:30:00Z', 1, 'America/New_York'), ['2026-11-02T06:30Z'], 'not again an hour later');
  assert.deepStrictEqual(runs('*/30 * * * *', '2026-11-01T04:45:00Z', 5, 'America/New_York'),
    ['2026-11-01T05:00Z', '2026-11-01T05:30Z', '2026-11-01T06:00Z', '2026-11-01T06:30Z', '2026-11-01T07:00Z']);
});

test('results always advance', () => {
  for (const tz of ['America/New_York', 'Australia/Lord_Howe', 'America/Havana', 'UTC']) {
    const spec = parseCron('*/7 0-3 * * *');
    let at = Date.parse('2026-03-01T00:00:00Z');
    for (let i = 0; i < 1200; i++) {
      const next = nextRun(spec, at, tz);
      assert.ok(next > at, `${tz} ${iso(at)}`);
      at = next;
    }
  }
});
