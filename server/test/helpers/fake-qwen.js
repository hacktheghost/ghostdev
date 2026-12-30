#!/usr/bin/env node
'use strict';
// A stand-in for the part of Qwen Code that shows the plan: `-i /usage` draws the dialog as
// version 0.34.0 does, and Tab moves through its tabs. Nothing real is asked.
//   FAKE_QWEN_LEFT   "Remaining credits" (default "25%"; "Credits exhausted" or "-" as well)
//   FAKE_QWEN_TABS   "none": an account without a plan, whose dialog has no Usage tab
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('0.34.0'); process.exit(0); }
if (!args.length) process.exit(0); // node --test runs every file of this folder
if (args[args.indexOf('-i') + 1] !== '/usage' || !args.includes('--safe-mode')) process.exit(2);

const left = process.env.FAKE_QWEN_LEFT || '25%';
const tabs = process.env.FAKE_QWEN_TABS === 'none' ? ['Session', 'Activity', 'Efficiency'] : ['Session', 'Usage', 'Activity', 'Efficiency'];
const reset = new Date(Date.now() + 6 * 86400000 + 23 * 3600000).toLocaleString('en-US', { timeZone: 'UTC' });
let tab = 0, loaded = false;

function draw() {
  const row = (text = '') => `          │   ${text.padEnd(95)}│`;
  const body = tabs[tab] === 'Usage'
    ? (loaded ? ['Account:                    ada@example.com', 'Subscription plan:          Qwen Plus', '', `Remaining credits:          ${left}`, `Weekly reset:               ${left === '-' ? '-' : reset}`] : ['Loading...'])
    : ['Session ID:                 stand-in', 'Tool Calls:                 0'];
  process.stdout.write('\x1b[2J\x1b[H' + ['  >_ Qwen Code (v0.34.0)', `          ┌${'─'.repeat(98)}┐`, row(), row(`${tabs.join('   ')}   (Tab to switch)`), row(),
    ...body.map(row), row(), row('tab · esc'), `          └${'─'.repeat(98)}┘`].join('\r\n'));
}
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.on('data', (keys) => {
  if (!String(keys).includes('\t')) return;
  tab = (tab + 1) % tabs.length;
  draw();
  if (!loaded) setTimeout(() => { loaded = true; draw(); }, 300);
});
setTimeout(draw, 200);
