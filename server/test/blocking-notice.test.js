'use strict';
// The screens an agent's CLI waits on without a hook (lib/blocking-notice.js), as captured from
// Claude Code 2.1.358 on 2026-12-31, and what must not be taken for one.
const test = require('node:test');
const assert = require('node:assert');
const { readNotice, answerable, KNOWN } = require('../lib/blocking-notice');

const RULE = '─'.repeat(110);
const BILLING = `❯ make a file

● Making a file · waiting for auto mode check
  ⎿  $ curl -s http://127.0.0.1:1/x; touch made-2

${RULE}
  We're changing auto mode to no longer charge for classifier requests in Claude Code.

  However, this session isn't eligible because your requests go through api.deepseek.com, which isn't
  compatible with this update.

  Auto mode works for now, and its classifier requests are billed as before. These classifier requests will
  end by February 16, 2027. After that, in sessions like this one, actions that need a check ask you first
  or don't run. Auto mode will need a Claude model. Otherwise, use another permission mode.

  To fix it and access the new version of auto mode, ask your gateway to implement:
  https://code.claude.com/docs/en/auto-mode-classifier-billing

  enter to continue · esc to cancel

`;
const BYPASS = `${RULE}
  WARNING: Claude Code running in Bypass Permissions mode

  In Bypass Permissions mode, Claude Code will not ask for your approval before running potentially
  dangerous commands.

  By proceeding, you accept all responsibility for actions taken while running in Bypass Permissions mode.

  ❯ No, exit
    Yes, I accept

  enter to confirm · esc to cancel
`;

test('the notice about auto mode: its words, and known', () => {
  const n = readNotice(BILLING);
  assert.strictEqual(n.id, 'claude.autoModeBilling');
  assert.match(n.text, /^We're changing auto mode to no longer charge/);
  assert.match(n.text, /auto-mode-classifier-billing$/);
  assert.ok(!/make a file|enter to continue/.test(n.text), 'neither the conversation nor the keys');
  assert.ok(n.detail.length <= 200);
});

test('it may be answered until its date, and no other may at all', () => {
  const { until } = KNOWN[0];
  assert.strictEqual(new Date(until).toISOString(), '2027-02-16T18:00:00.000Z');
  assert.deepStrictEqual([answerable(readNotice(BILLING), until - 1), answerable(readNotice(BILLING), until), answerable(null)], [true, false, false]);
  // The same first words over another consequence, or another key: not the one that was read.
  for (const changed of [BILLING.replace('billed as before', 'billed at twice the price'), BILLING.replace('enter to continue', 'enter to accept · space to continue')]) {
    const n = readNotice(changed);
    assert.ok(n);
    assert.deepStrictEqual([n.id, answerable(n, 0)], [null, false]);
  }
});

test('an acceptance at the first start waits for the user; in the middle of the work a menu is the user\'s own', () => {
  const n = readNotice(BYPASS, { startup: true });
  assert.match(n.text, /^WARNING: Claude Code running in Bypass Permissions mode/);
  assert.ok(!/I accept|No, exit/.test(n.text));
  assert.deepStrictEqual([n.id, answerable(n, 0)], [null, false]);
  assert.strictEqual(readNotice(BYPASS), null);
});

test('no notice: the input box is there, or the words are in the conversation', () => {
  const box = `${RULE}\n❯ \n${RULE}\n  ⏵⏵ auto mode on (shift+tab to cycle)\n`;
  assert.strictEqual(readNotice(`● It says "press enter to continue"\n\n${box}`), null);
  assert.strictEqual(readNotice(BILLING + box), null, 'answered, and still in the scrollback');
  assert.strictEqual(readNotice('Press enter to continue\n1\n2\n3\n4\n', { claude: false }), null);
  assert.strictEqual(readNotice(''), null);
});

test('any CLI: "press enter to continue" at the bottom, in a frame or not', () => {
  assert.strictEqual(readNotice('╭────────╮\n│ A new version changes the terms. │\n│ Press Enter to continue │\n╰────────╯\n', { claude: false }).text.includes('A new version changes the terms.'), true);
  assert.strictEqual(readNotice('Press any key to continue', { claude: false }).text, 'Press any key to continue');
});
