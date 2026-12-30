'use strict';
// What one agent is told about the work of another: from the steps of its conversation, or the
// last lines of its terminal, and from git. Only what is known is written; the user reads and
// edits it before it is sent.
const { clip, oneLine } = require('../orchestration/common');
const { redact } = require('../shared/redact');

const MAX = 24000;        // characters of a whole brief
const TASK = 6000;
const SAID = 4000;
const LATER = 6;          // later requests of the user that are quoted
const ACTIONS = 25;
const FILES = 60;
const TAIL = 40;          // lines of a terminal

// redact() looks at 4000 characters at a time.
const clean = (text, max) => {
  const whole = clip(String(text || '').trim(), max);
  let out = '';
  for (let i = 0; i < whole.length; i += 3500) out += redact(whole.slice(i, i + 3500));
  return out;
};
const quote = (text) => text.split('\n').map((l) => `> ${l}`).join('\n');

// { asked, later, actions, said, open } of a conversation's steps.
function digest(steps) {
  const human = steps.filter((s) => s.type === 'user' && (s.kind === 'prompt' || s.kind === 'queued' || s.kind === 'message') && s.text);
  const actions = [];
  for (const s of steps) {
    if (s.type !== 'tool') continue;
    // A change of a file is in the list from git; what was run, and what failed, is only here.
    if (s.file && s.status !== 'error' && s.status !== 'denied') continue;
    const command = s.input && typeof s.input.command === 'string' ? s.input.command : null;
    if (!command && s.status !== 'error') continue;
    const text = `${command ? `\`${oneLine(redact(command)).replace(/`/g, "'").slice(0, 160)}\`` : `${s.tool} ${oneLine(redact(s.title || '')).slice(0, 160)}`}${s.status === 'ok' ? '' : ` (${s.status === 'denied' ? 'refused by the user' : s.status === 'running' ? 'not finished' : 'failed'})`}`;
    const known = actions.indexOf(text);
    if (known >= 0) actions.splice(known, 1);
    actions.push(text);
  }
  const replies = steps.filter((s) => s.type === 'assistant' && s.text && !s.sidechain);
  const last = steps.filter((s) => s.type !== 'thinking').slice(-1)[0];
  const open = [];
  for (const s of steps.filter((x) => x.type === 'question' && x.status === 'pending')) for (const q of s.questions || []) open.push(`It asked and got no answer: ${oneLine(q.question)}`);
  if (last && last.type === 'system' && last.level === 'error') open.push(`It stopped with an error: ${oneLine(redact(last.text)).slice(0, 300)}`);
  if (last && last.type === 'system' && last.kind === 'interrupted') open.push('Its last turn was interrupted.');
  if (last && last.type === 'user') open.push('It did not answer the last request.');
  return {
    asked: human.length ? human[0].text : '',
    later: human.slice(1).slice(-LATER).map((s) => s.text),
    actions: actions.slice(-ACTIONS),
    said: replies.length ? replies[replies.length - 1].text : '',
    open
  };
}

const fileLine = (f) => `- ${f.path}${f.untracked ? ' (new)' : f.added === null ? ' (binary)' : ` (+${f.added} -${f.removed})`}`;

function parts({ from, workspace, conversation, screen, files, base }) {
  const d = conversation ? digest(conversation.steps) : null;
  const where = `Folder: ${workspace.path}${workspace.branch ? `, branch ${workspace.branch}` : ''}${workspace.base ? ` (from ${workspace.base})` : ''}.`;
  const changed = files === null ? 'Not a git repository: the changes cannot be listed.'
    : files.length ? [...files.slice(0, FILES).map(fileLine), ...(files.length > FILES ? [`- and ${files.length - FILES} more`] : [])].join('\n') : 'None.';
  const said = d ? (d.said ? quote(clean(d.said, SAID)) : `${from} has not said anything yet.`)
    : screen ? `Its conversation cannot be read; these are the last lines of its terminal:\n\n\`\`\`\n${clean(screen.split('\n').slice(-TAIL).join('\n'), SAID)}\n\`\`\`` : 'Nothing is known about it.';
  return { d, where, changed, said, base };
}

const taskOf = (d) => (d && d.asked ? quote(clean(d.asked, TASK)) : '(Describe the task here: it could not be read from the conversation.)');

function continuation(ctx) {
  const { d, where, changed, said, base } = parts(ctx);
  const out = [
    `# Continue the work of ${ctx.from}`, '',
    `You take over a task that another coding agent (${ctx.from}) worked on in this folder.${ctx.limited ? ' It stopped because its usage limit was reached.' : ''} You do not see its conversation: this is a summary.`,
    where, '',
    '## The task, in the words of the user', '', taskOf(d)
  ];
  if (d && d.later.length) out.push('', 'Said later:', '', ...d.later.map((t) => quote(clean(t, 1200)) + '\n'));
  out.push('', `## Files changed so far${base ? ` (compared with ${base})` : ''}`, '', changed);
  if (d && d.actions.length) out.push('', '## Commands it ran', '', ...d.actions.map((a) => `- ${a}`));
  out.push('', '## The last thing it said', '', said, '', '## Open', '', ...(d && d.open.length ? d.open.map((o) => `- ${o}`) : ['- Nothing is known to be open besides finishing the task.']));
  out.push('', '## How to go on', '', '1. Look at the present state yourself (git status, git diff): trust the files over this summary.', '2. Keep what is right, finish what is missing, and check the result.');
  return clip(out.join('\n').replace(/\n{3,}/g, '\n\n'), MAX);
}

function review(ctx) {
  const { d, where, changed, said, base } = parts(ctx);
  return clip([
    `# Review the work of ${ctx.from}`, '',
    `Another coding agent (${ctx.from}) worked on the task below in this folder. Review what it did.`,
    'Only read and run checks: do not change, stage or commit files. Its session is still open in the same folder.',
    where, '',
    '## The task, in the words of the user', '', taskOf(d), ...(d && d.later.length ? ['', 'Said later:', '', ...d.later.map((t) => quote(clean(t, 1200)) + '\n')] : []),
    '', `## Files changed${base ? ` (compared with ${base})` : ''}`, '', changed,
    '', '## What it says it did', '', said,
    '', '## What to answer', '',
    '- Start with a verdict in one sentence: ready, or not and why.',
    '- Then the problems you verified, the worst first, each with file:line, what goes wrong and how to fix it.',
    '- Say what you could not check. Leave out matters of taste. If there is nothing wrong, say so.'
  ].join('\n').replace(/\n{3,}/g, '\n\n'), MAX);
}

module.exports = { digest, continuation, review, MAX };
