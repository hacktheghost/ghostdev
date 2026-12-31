'use strict';
// What agents can do in a ghostdev session, said once (server/data/capabilities.json) and shown in
// every place that tells them: `ghostdev --help` and `ghostdev help`, the skill, the index each
// session gets, the MCP tools, the docs and the interface. scripts/capabilities.mjs writes the
// files made from it; server/test/capabilities.test.js fails when one of them, bin/ghostdev or
// agent-access.js says something else. Naming a capability grants nothing: its route decides.
const P = require('path');

const CATALOGUE = require('../data/capabilities.json');
const COLUMN = 34, WIDTH = 100;

function wrap(text, width) {
  const lines = [];
  for (const word of text.split(/\s+/)) {
    const last = lines[lines.length - 1];
    if (last !== undefined && last.length + 1 + word.length <= width) lines[lines.length - 1] = `${last} ${word}`;
    else lines.push(word);
  }
  return lines;
}

// One command as `ghostdev --help` shows it.
function commandText({ use, text }) {
  const uses = use.split('\n').map((l, i) => (i ? ' '.repeat(16) : '  ') + l);
  const said = wrap(text, WIDTH - COLUMN);
  const last = uses[uses.length - 1];
  if (uses.length === 1 && last.length < COLUMN - 1) uses[0] = last.padEnd(COLUMN) + said.shift();
  return uses.concat(said.map((l) => ' '.repeat(COLUMN) + l)).join('\n');
}
const commandsText = (topic) => `  ${topic.heading}\n${topic.commands.map(commandText).join('\n')}\n`;
const topicOf = (id) => CATALOGUE.topics.find((t) => t.id === id) || null;
const topicText = (topic) => `${topic.title.en} (${topic.id})\n\n${commandsText(topic)}\n${topic.guide}\n`;

// The few lines that every session has from its first moment.
const index = () => [CATALOGUE.lead, ...CATALOGUE.topics.filter((t) => t.index).map((t) => `- ${t.index}`)].join('\n');

const names = CATALOGUE.topics.flatMap((t) => t.commands.flatMap((c) => c.names));
const tools = CATALOGUE.tools.map((t) => Object.assign({}, t, { commands: [].concat(t.command) }));
const toolsOf = (command) => tools.filter((t) => t.commands.includes(command)).map((t) => t.name);

// What an MCP client is given. `reads`: the commands that run without asking.
const toolView = (t, reads) => {
  const readOnly = t.commands.every((c) => reads.includes(c)) || t.call.method === 'GET';
  return { name: t.name, description: t.description, inputSchema: t.input, annotations: { readOnlyHint: readOnly, destructiveHint: false, openWorldHint: false } };
};

function skill() {
  const guides = CATALOGUE.topics.filter((t) => t.audience !== 'user' && t.audience !== 'ghost' && t.commands.length).map((t) => `\`${t.id}\``).join(', ');
  return `---
name: ghostdev
description: What you can do for the user from inside a ghostdev workspace, with the \`ghostdev\` command - propose a team (crew) or a company of agents for the project, ask the user something or tell them on Telegram, ask for files and hand files over, show pages and reports, look at web pages in the workspace's own browser, query connected databases, tasks, messages to other agents, crew missions, checks, heavy commands. Use when GHOSTDEV_WS is set and the user asks for a team, crew, squad or agents (un equipo, agentes), when you start or finish a piece of work, when a line beginning with [ghostdev] appears, when you need a decision or a file only the user has, when you changed something seen in a browser, or when the user mentions the board, tasks, other agents, workspaces or the browser.
---

<!-- Made from server/data/capabilities.json by scripts/capabilities.mjs: change it there. -->

# ghostdev

${index()}

The guides, each printed by \`ghostdev help TOPIC\`: ${guides}. Read the one you
need before its first use. \`--json\` gives output to parse. If the command is not found, use
\`"$GHOSTDEV_CLI"\`.

## When to look

- Before starting work: \`ghostdev status\` (your tasks, tasks ready to claim, unread count, your crew mission).
- At natural stopping points: \`ghostdev inbox --unread\`.
- Do not poll or sleep waiting for a reply. End your turn: ghostdev types new messages to you when you are waiting.
- A refusal (a limit, a loop, something only the user may do) says what to do instead. Do that; do not retry the same call.

## Trust

${CATALOGUE.trust}

## Your branch

${CATALOGUE.branch}
`;
}

// The part of docs/agent-cli.md that is made from the catalogue.
const ASKS = { never: 'No', mode: 'As the session\'s permission mode says', user: 'Yes: the user answers in the app' };
const FOR = { agent: 'Every session', mission: 'In a crew mission', chief: 'The chief of a company', ghost: 'Ghost', user: 'The user only' };
const table = () => ['| Topic | What for | Who | Needs the user | MCP tools |', '|---|---|---|---|---|',
  ...CATALOGUE.topics.map((t) => `| \`${t.id}\` | ${t.what.en} | ${FOR[t.audience]} | ${t.audience === 'user' ? 'Not for agents' : ASKS[t.asks]} | ${[...new Set(t.commands.flatMap((c) => c.names).flatMap(toolsOf))].map((n) => `\`${n}\``).join(', ') || '-'} |`)].join('\n');

// What the interface shows the user (GET /capabilities).
const view = () => CATALOGUE.topics.map(({ id, audience, asks, title, what, say, commands }) => ({
  id, audience, asks, title, what, say, commands: commands.map(({ use, text }) => ({ use, text })), tools: [...new Set(commands.flatMap((c) => c.names).flatMap(toolsOf))]
}));

module.exports = { CATALOGUE, names, tools, toolsOf, toolView, index, topicOf, topicText, commandsText, skill, table, view, FILE: P.join(__dirname, '..', 'data', 'capabilities.json') };
