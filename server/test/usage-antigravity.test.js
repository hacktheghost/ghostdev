'use strict';
// Antigravity usage parser, poller (against a fake `agy` on a temporary PATH), and /usage route.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const P = require('path');
const { parseAntigravityUsage, createAntigravityUsage } = require('../lib/usage-antigravity');
const { createHarness, waitFor } = require('./helpers/server-harness');

const SAMPLE = [
  'Gemini Models\tWeekly Limit Remaining\t96%\t2027-01-05T04:22:19Z',
  'Gemini Models\tFive Hour Limit Remaining\t85%\t2026-12-29T09:22:19Z',
  'Claude and GPT models\tWeekly Limit Remaining\t100%\t',
  'Claude and GPT models\tFive Hour Limit Remaining\t100%\t'
].join('\n');

const SAMPLE_WEEKLY_TS = Math.floor(Date.parse('2027-01-05T04:22:19Z') / 1000);
const SAMPLE_5H_TS = Math.floor(Date.parse('2026-12-29T09:22:19Z') / 1000);

const SYS_PATH = '/usr/bin:/bin';

function makeFakeAgy(dir, scriptBody) {
  const file = P.join(dir, 'agy');
  fs.writeFileSync(file, `#!/bin/sh\n${scriptBody}\n`, { mode: 0o755 });
  return file;
}

// ---- pure parser ----

test('parseAntigravityUsage parses the sample output and converts remaining to used', () => {
  assert.deepStrictEqual(parseAntigravityUsage(SAMPLE), {
    gemini: {
      fiveHour: { pct: 15, resetsAt: SAMPLE_5H_TS },
      sevenDay: { pct: 4, resetsAt: SAMPLE_WEEKLY_TS }
    },
    other: {
      fiveHour: { pct: 0, resetsAt: null },
      sevenDay: { pct: 0, resetsAt: null }
    }
  });
});

test('parseAntigravityUsage handles 0%, 100%, empty or invalid resets, CRLF and unknown lines', () => {
  const input = [
    'Banner line without tabs',
    'Other Provider\tWeekly Limit Remaining\t50%\t2027-01-05T04:22:19Z',
    'Gemini Models\tUnknown Window\t50%\t',
    'Gemini Models\tFive Hour Limit Remaining\t0%\tnot-a-date',
    'Gemini Models\tWeekly Limit Remaining\t100%',
    'Claude and GPT models\tFive Hour Limit Remaining\t120%\t',
    'Claude and GPT models\tWeekly Limit Remaining\t0%\t2027-01-05T04:22:19Z'
  ].join('\r\n');
  assert.deepStrictEqual(parseAntigravityUsage(input), {
    gemini: {
      fiveHour: { pct: 100, resetsAt: null },
      sevenDay: { pct: 0, resetsAt: null }
    },
    other: {
      fiveHour: null,
      sevenDay: { pct: 100, resetsAt: SAMPLE_WEEKLY_TS }
    }
  });
});

test('parseAntigravityUsage returns null and never throws on garbage or sign-in messages', () => {
  for (const bad of [
    '',
    '   \n\t\n',
    'Please sign in with `agy login` to view usage.',
    'not\tenough',
    'Gemini Models\tFive Hour Limit Remaining\tNaN%\t',
    'Gemini Models\tFive Hour Limit Remaining\t-10%\t',
    null,
    undefined,
    42,
    {}
  ]) {
    assert.strictEqual(parseAntigravityUsage(bad), null);
  }
});

// ---- poller with fake `agy` on a temporary PATH ----

test('poller reads a fake agy on PATH and respects the polling interval', async () => {
  const tmp = fs.mkdtempSync(P.join(os.tmpdir(), 'gdagy-ok-'));
  const counter = P.join(tmp, 'calls');
  try {
    makeFakeAgy(tmp, [
      `echo x >> '${counter}'`,
      'if [ "$1" != "usage" ]; then exit 2; fi',
      `printf 'Gemini Models\\tWeekly Limit Remaining\\t96%%\\t2027-01-05T04:22:19Z\\nGemini Models\\tFive Hour Limit Remaining\\t85%%\\t2026-12-29T09:22:19Z\\n'`
    ].join('\n'));
    const changes = [];
    const logs = [];
    let clock = 1000;
    const poller = createAntigravityUsage({
      cfg: { env: { PATH: tmp } },
      resolvePath: async () => tmp,
      onChange: (v) => changes.push(v),
      intervalMs: 60000,
      idleMs: 180000,
      now: () => clock,
      log: (m) => logs.push(m)
    });
    try {
      assert.strictEqual(poller.get(), null);
      poller.touch();
      await waitFor(() => poller.get() !== null, { what: 'first poll' });
      assert.strictEqual(poller.get().gemini.fiveHour.pct, 15);
      assert.strictEqual(poller.get().gemini.sevenDay.pct, 4);
      assert.strictEqual(changes.length, 1);
      assert.strictEqual(logs.length, 0);

      // Another touch inside the interval must not spawn agy again.
      clock += 5000;
      poller.touch();
      await new Promise((r) => setTimeout(r, 80));
      const lines = fs.readFileSync(counter, 'utf8').trim().split('\n');
      assert.strictEqual(lines.length, 1);
    } finally {
      poller.stop();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('poller does nothing and reports null when agy is missing from PATH', async () => {
  const emptyDir = fs.mkdtempSync(P.join(os.tmpdir(), 'gdagy-miss-'));
  try {
    const logs = [];
    const poller = createAntigravityUsage({
      cfg: { env: { PATH: emptyDir } },
      resolvePath: async () => emptyDir,
      log: (m) => logs.push(m)
    });
    try {
      const result = await poller.poll();
      assert.strictEqual(result, null);
      assert.strictEqual(poller.get(), null);
      assert.strictEqual(logs.length, 0, 'missing agy is not an error');
    } finally {
      poller.stop();
    }
  } finally {
    fs.rmSync(emptyDir, { recursive: true, force: true });
  }
});

test('poller logs failures and unparseable output once, not on every poll', async () => {
  const tmp = fs.mkdtempSync(P.join(os.tmpdir(), 'gdagy-fail-'));
  const modeFile = P.join(tmp, 'mode');
  try {
    fs.writeFileSync(modeFile, 'fail');
    makeFakeAgy(tmp, [
      `mode=$(cat '${modeFile}')`,
      'if [ "$mode" = "fail" ]; then echo "not signed in" >&2; exit 1; fi',
      'if [ "$mode" = "garbage" ]; then echo "Please sign in first"; exit 0; fi',
      `printf 'Gemini Models\\tFive Hour Limit Remaining\\t75%%\\t\\n'`
    ].join('\n'));
    const logs = [];
    const poller = createAntigravityUsage({
      cfg: { env: { PATH: `${tmp}:${SYS_PATH}` } },
      resolvePath: async () => `${tmp}:${SYS_PATH}`,
      log: (m) => logs.push(m)
    });
    try {
      assert.strictEqual(await poller.poll(), null);
      assert.strictEqual(logs.length, 1);
      // Repeated failure and unparseable output stay quiet.
      assert.strictEqual(await poller.poll(), null);
      fs.writeFileSync(modeFile, 'garbage');
      assert.strictEqual(await poller.poll(), null);
      assert.strictEqual(logs.length, 1);

      // Recovery resets the once-gate, so a subsequent failure logs once again.
      fs.writeFileSync(modeFile, 'ok');
      const ok = await poller.poll();
      assert.strictEqual(ok.gemini.fiveHour.pct, 25);
      fs.writeFileSync(modeFile, 'fail');
      assert.strictEqual(await poller.poll(), null);
      assert.strictEqual(logs.length, 2);
    } finally {
      poller.stop();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('poller times out a slow agy and returns null', async () => {
  const tmp = fs.mkdtempSync(P.join(os.tmpdir(), 'gdagy-slow-'));
  try {
    makeFakeAgy(tmp, 'sleep 5');
    const logs = [];
    const poller = createAntigravityUsage({
      cfg: { env: { PATH: `${tmp}:${SYS_PATH}` } },
      resolvePath: async () => `${tmp}:${SYS_PATH}`,
      timeoutMs: 120,
      log: (m) => logs.push(m)
    });
    try {
      const started = Date.now();
      const result = await poller.poll();
      assert.strictEqual(result, null);
      assert.strictEqual(poller.get(), null);
      assert.strictEqual(logs.length, 1);
      assert.match(logs[0], /timed out/);
      assert.ok(Date.now() - started < 3000, 'timeout stopped the child quickly');
    } finally {
      poller.stop();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('poller stops polling when idle and no event-stream client is connected', async () => {
  const tmp = fs.mkdtempSync(P.join(os.tmpdir(), 'gdagy-idle-'));
  const counter = P.join(tmp, 'calls');
  try {
    makeFakeAgy(tmp, [
      `echo x >> '${counter}'`,
      `printf 'Gemini Models\\tFive Hour Limit Remaining\\t90%%\\t\\n'`
    ].join('\n'));
    let clock = 1000;
    let clientCount = 0;
    const poller = createAntigravityUsage({
      cfg: { env: { PATH: `${tmp}:${SYS_PATH}` } },
      resolvePath: async () => `${tmp}:${SYS_PATH}`,
      clients: () => clientCount,
      intervalMs: 60,
      idleMs: 100,
      now: () => clock
    });
    try {
      poller.touch();
      await waitFor(() => poller.get() !== null, { interval: 5, what: 'initial call' });
      // Advance fake clock past idleMs with 0 clients; timer fires and must not poll again.
      clock += 200;
      const beforeIdle = fs.readFileSync(counter, 'utf8').trim().split('\n').length;
      await new Promise((r) => setTimeout(r, 150));
      const countAfterIdle = fs.readFileSync(counter, 'utf8').trim().split('\n').length;
      assert.strictEqual(countAfterIdle, beforeIdle);

      // With an active SSE client, a touch resumes polling even when lastSeen ages out.
      clientCount = 1;
      poller.touch();
      await waitFor(() => fs.readFileSync(counter, 'utf8').trim().split('\n').length >= beforeIdle + 1, { interval: 10, what: 'resumed call' });
      clock += 200;
      await waitFor(() => fs.readFileSync(counter, 'utf8').trim().split('\n').length >= beforeIdle + 2, { interval: 10, what: 'continued while watched' });
    } finally {
      poller.stop();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('GHOSTDEV_ANTIGRAVITY_USAGE=off disables polling completely', async () => {
  const tmp = fs.mkdtempSync(P.join(os.tmpdir(), 'gdagy-off-'));
  const marker = P.join(tmp, 'called');
  try {
    makeFakeAgy(tmp, `touch '${marker}'`);
    const poller = createAntigravityUsage({
      cfg: { env: { PATH: tmp, GHOSTDEV_ANTIGRAVITY_USAGE: 'off' } },
      resolvePath: async () => tmp
    });
    poller.touch();
    assert.strictEqual(await poller.poll(), null);
    assert.strictEqual(poller.get(), null);
    assert.strictEqual(fs.existsSync(marker), false);
    poller.stop();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---- GET /usage route and `usage` SSE event ----

test('GET /usage and the usage event expose antigravity alongside existing fields', async () => {
  const box = createHarness('gdagy-route-');
  const fakeBin = P.join(box.tmp, 'agybin');
  fs.mkdirSync(fakeBin);
  makeFakeAgy(fakeBin, [
    'printf "Gemini Models\\tWeekly Limit Remaining\\t96%%\\t2027-01-05T04:22:19Z\\n"',
    'printf "Gemini Models\\tFive Hour Limit Remaining\\t85%%\\t2026-12-29T09:22:19Z\\n"',
    'printf "Claude and GPT models\\tWeekly Limit Remaining\\t100%%\\t\\n"',
    'printf "Claude and GPT models\\tFive Hour Limit Remaining\\t100%%\\t\\n"'
  ].join('\n'));
  try {
    const app = await box.boot({
      GHOSTDEV_ANTIGRAVITY_USAGE: 'on',
      PATH: `${fakeBin}:${process.env.PATH || '/usr/bin:/bin'}`
    });
    const stream = app.subscribe();
    const ev = await stream.wait('usage', (u) => u && u.antigravity !== null);
    assert.strictEqual(ev.data.fiveHour, null);
    assert.strictEqual(ev.data.sevenDay, null);
    assert.deepStrictEqual(ev.data.antigravity, {
      gemini: {
        fiveHour: { pct: 15, resetsAt: SAMPLE_5H_TS },
        sevenDay: { pct: 4, resetsAt: SAMPLE_WEEKLY_TS }
      },
      other: {
        fiveHour: { pct: 0, resetsAt: null },
        sevenDay: { pct: 0, resetsAt: null }
      }
    });
    const viaGet = await app.get('/usage');
    assert.deepStrictEqual(viaGet, ev.data);
    stream.close();
    await app.close();

    // When disabled, /usage reports antigravity: null.
    const disabledApp = await box.boot({
      GHOSTDEV_ANTIGRAVITY_USAGE: 'off',
      PATH: `${fakeBin}:${process.env.PATH || '/usr/bin:/bin'}`
    });
    const offUsage = await disabledApp.get('/usage');
    assert.deepStrictEqual(offUsage, { fiveHour: null, sevenDay: null, antigravity: null, services: [] });
    await disabledApp.close();
  } finally {
    await box.cleanup();
  }
});
