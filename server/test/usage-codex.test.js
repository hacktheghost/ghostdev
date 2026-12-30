'use strict';
// Codex's limits and account through its documented app-server, played here by a script.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const P = require('path');
const { askAppServer, parseAccount, parseRateLimits, createCodexUsage } = require('../lib/usage-codex');
const { WIN } = require('./helpers/platform');

const tmp = fs.mkdtempSync(P.join(os.tmpdir(), 'gdcodex-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

// The answer of the documentation, "Rate limits (ChatGPT)".
const RATES = {
  rateLimits: { limitId: 'codex', limitName: null, primary: { usedPercent: 25, windowDurationMins: 15, resetsAt: 1730947200 }, secondary: null, rateLimitReachedType: null },
  rateLimitsByLimitId: {
    codex: { limitId: 'codex', limitName: null, primary: { usedPercent: 25, windowDurationMins: 15, resetsAt: 1730947200 }, secondary: null, rateLimitReachedType: null },
    codex_other: { limitId: 'codex_other', limitName: 'codex_other', primary: { usedPercent: 42, windowDurationMins: 60, resetsAt: 1730950800 }, secondary: null, rateLimitReachedType: null }
  }
};

test('buckets by limit id, or the single one of older versions', () => {
  assert.deepStrictEqual(parseRateLimits(RATES), [
    { id: 'codex', name: null, reached: false, windows: [{ slot: 'primary', pct: 25, minutes: 15, resetsAt: 1730947200 }] },
    { id: 'codex_other', name: 'codex_other', reached: false, windows: [{ slot: 'primary', pct: 42, minutes: 60, resetsAt: 1730950800 }] }]);
  assert.strictEqual(parseRateLimits({ rateLimits: RATES.rateLimits }).length, 1);
  for (const bad of [null, {}, { rateLimits: null }, { rateLimits: { primary: { usedPercent: 'x' } } }]) assert.strictEqual(parseRateLimits(bad), null);
});

test('only a ChatGPT sign-in has a name and a plan', () => {
  assert.deepStrictEqual(parseAccount({ account: { type: 'chatgpt', email: 'a@example.com', planType: 'pro' } }), { label: 'a@example.com', plan: 'pro' });
  assert.deepStrictEqual(parseAccount({ account: { type: 'apiKey' } }), {});
  assert.deepStrictEqual(parseAccount({ account: null }), {});
});

test('the exchange: initialize, initialized, then the questions; errors and silence end it', { skip: WIN && 'the stand-in is a script for "#!"' }, async () => {
  const log = P.join(tmp, 'log');
  const script = (name, body) => {
    const file = P.join(tmp, name);
    fs.writeFileSync(file, `#!${process.execPath}\nconst rl = require('readline').createInterface({ input: process.stdin });\nconst say = (m) => console.log(JSON.stringify(m));\nrl.on('line', (l) => { require('fs').appendFileSync(${JSON.stringify(log)}, l + '\\n'); const m = JSON.parse(l); ${body} });\n`, { mode: 0o755 });
    return file;
  };
  const good = script('good', `if (m.id === 0) { console.log('not json'); say({ id: 0, result: {} }); } if (m.id === 1) { say({ method: 'account/updated', params: {} }); say({ id: 1, result: { n: 1 } }); } if (m.id === 2) say({ id: 2, error: { code: 1 } });`);
  assert.deepStrictEqual(await askAppServer(good, [['account/read', {}], ['account/rateLimits/read', {}]]), [{ n: 1 }, null]);
  const sent = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l).method);
  assert.deepStrictEqual(sent, ['initialize', 'initialized', 'account/read', 'account/rateLimits/read']);
  await assert.rejects(askAppServer(script('silent', ''), [['account/read', {}]], { timeout: 300 }), /timed out/);
  await assert.rejects(askAppServer(script('gone', 'process.exit(1);'), [['account/read', {}]]), /ended early/);
});

test('asked only while somebody looks, and at most once per interval; off means never', async () => {
  let clock = 1000, asked = 0;
  const make = (env) => createCodexUsage({ cfg: { env }, agents: { locate: async () => '/x/codex' }, resolvePath: async () => '', now: () => clock, log: () => {},
    ask: async () => { asked++; return [RATES]; } });
  const usage = make({});
  usage.touch();
  await usage.poll();
  assert.strictEqual(asked, 1);
  assert.strictEqual(usage.get().length, 2);
  assert.strictEqual(usage.checkedAt(), 1000);
  clock += 60000;
  usage.touch();
  assert.strictEqual(asked, 1);
  usage.stop();
  const off = make({ GHOSTDEV_CODEX_USAGE: 'off' });
  off.touch();
  await off.poll();
  assert.strictEqual(asked, 1);
});
