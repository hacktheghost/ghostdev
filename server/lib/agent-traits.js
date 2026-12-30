'use strict';
// What each agent CLI can do, asked by capability and never by name. The facts are declared on
// the built-in definitions in agents.js; here is how they are read. A custom agent that runs a
// known command ("my-agy" running /opt/bin/agy) is that CLI: it takes the same traits.
//
// Declared on a definition, all optional:
//   provider     whose account the agent draws on (models.js, the interface's names and marks)
//   chat         the chat adapter that reads its conversation (modules/chat/adapters.js)
//   log          true when that record also tells the state of the session (agent-logs.js)
//   endOptions   true when a positional prompt needs "--" before it
//   readOnly     the arguments that start it unable to edit files, or as near as it has: a
//                command it runs may still write, once the user allows it
//   trust        { args(dir), unless: [options] }: trust a folder for this session only
//   modelSwitch  { command, savesDefault, menu }: what to type to change the model in a session;
//                "{model}" is replaced, `menu` means the agent asks for the model itself
//   modelList    { args, format, input, account }: how to ask it for its models (model-listing.js);
//                `account` when the answer is what the account in use can start
//   usage        where ghostdev reads the limits of its account: 'statusline', 'log', 'command',
//                'file' (records the CLI writes locally, as Qwen Code's ~/.qwen/usage/; its plan's limit
//                comes from its /usage screen, usage-qwen-screen.js)
//   features     what the CLI itself can do: { images (paste one), mcp, subagents, plan, sandbox,
//                webSearch, imageGeneration }; null, or no `features`, is not known
//   filePath     how a file is named in its prompt: 'mention' (@path; images as a plain path, which it
//                turns into a picture), or absent for a plain path, quoted when it has to be
//   screen       { asks, busy, limit, prompt }: how its screen reads where nothing better tells
//   sources      where the above was read; docs/qa/agent-parity.md has the addresses
const P = require('path');

const commandName = (command) => P.win32.basename(String(command || '').trim()).replace(/\.(exe|cmd|bat)$/i, '').toLowerCase();

// Dialogs that wait for an answer, in agents that declare none of their own. Narrow on purpose:
// prose that ends in a question is a finished turn.
const GENERIC_ASKS = [
  /^\s*[│┃|]?\s*[❯›>●▶]\s*1\.\s*(?:Yes|Allow|Approve)\b/im,
  /\[y\/n\]\s*:?\s*$|\(y\/n\)\s*:?\s*$/im,
  /Waiting for user confirmation/i,
  /^\s*[│┃|]?\s*Do you trust (?:the contents of this project|the files in this folder)\?/im
];
const QUESTION = /^\s*[│┃|]?\s*[△▲!]?\s*((?:Would you like|Do you want|Do you trust|Allow|Approve|Apply|Permission required)[^\n│┃|]{0,160})/im;

const FEATURES = { images: null, mcp: null, subagents: null, plan: null, sandbox: null, webSearch: null, imageGeneration: null };

function createTraits(builtins) {
  const byCommand = new Map();
  for (const def of builtins) if (def.command && def.id !== 'fake') byCommand.set(commandName(def.command), def);

  // The built-in whose CLI `def` runs, or null. Reporting through Claude Code's hooks is being
  // Claude Code, whatever the command is called.
  function family(def) {
    if (!def || def.id === 'shell') return null;
    if (def.detect === 'claude-hooks') return builtins.find((d) => d.id === 'claude') || null;
    return builtins.find((d) => d.id === def.id) || byCommand.get(commandName(def.command)) || null;
  }
  const trait = (def, key) => {
    if (def && def[key] !== undefined) return def[key];
    const base = family(def);
    return base && base[key] !== undefined ? base[key] : null;
  };

  // What the interface asks about: plain data, sent with GET /agents.
  function capabilities(def) {
    const hooks = def.detect === 'claude-hooks';
    const base = family(def);
    const chat = trait(def, 'chat');
    const log = !hooks && !!trait(def, 'log');
    // Claude Code's conversation is found through its hooks: without them there is none.
    const adapter = chat === 'claude' && !hooks ? null : chat;
    const shell = def.id === 'shell';
    const change = trait(def, 'modelSwitch');
    return {
      family: base ? base.id : null,
      state: shell ? null : hooks ? 'hooks' : log ? 'log' : 'screen',
      approvals: shell ? null : hooks ? 'cards' : 'terminal',
      chat: adapter || null,
      resume: !def.resumeArgs ? null : def.resumeSessionArgs ? 'conversation' : 'latest',
      model: def.modelArg ? true : false,
      modelSwitch: !change ? null : change.menu ? 'menu' : 'command',
      modelSaved: !!(change && change.savesDefault),
      permissionModes: def.permissionModes ? Object.keys(def.permissionModes) : [],
      readOnly: !shell && !!trait(def, 'readOnly'),
      prompt: !def.promptArg || def.promptArg === 'none' ? null : def.promptArg === 'stdin' ? 'stdin' : 'argument',
      context: hooks || log && trait(def, 'context') === true,
      files: hooks ? 'events' : 'output',
      usage: trait(def, 'usage'),
      features: shell ? null : Object.assign({}, FEATURES, trait(def, 'features'))
    };
  }

  return { family, trait, capabilities };
}

// The last lines with something on them: a dialog is at the bottom of the screen, and the
// conversation above it may quote one.
const tail = (text, n) => String(text).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').split('\n').filter((l) => l.trim()).slice(-n).join('\n');

// What a screen says about an agent without hooks: { asks: detail | null, busy, limit,
// limitText }. `screen` is the trait; an agent without one is read with the generic dialogs
// only. limitText is what matched a limit pattern, for the sentence to be read from it.
function readScreen(screen, text) {
  const bottom = tail(text, 18);
  const match = (list) => (list || []).some((re) => re.test(bottom));
  const asking = match((screen && screen.asks) || GENERIC_ASKS);
  const question = asking ? QUESTION.exec(bottom) : null;
  const limit = match(screen && screen.limit);
  return {
    asks: asking ? (question ? question[1].trim() : 'Waiting for an answer') : null,
    busy: !asking && match(screen && screen.busy),
    limit, limitText: limit ? bottom : null
  };
}

// A path as a shell reads one word: as it is when nothing in it is special, else quoted. On
// Windows in double quotes, which no path can contain. Typed at a shell there it is always quoted:
// Git Bash would drop the backslashes of a bare path. In single quotes where double ones still let
// something through ("$", "`", "!", and the "\\" a network path starts with), except in the hands
// of cmd.exe, which knows only double ones: such a path is rare, and which shell it is is not known.
function quotePath(path, platform = process.platform, { shell = false } = {}) {
  if (platform === 'win32' && shell) return /^\\\\|[$`!]/.test(path) && !path.includes("'") ? `'${path}'` : `"${path}"`;
  if (platform === 'win32') return /^[\w.:\\/+-]+$/.test(path) ? path : `"${path}"`;
  return /^[\w@%+=:,./-]+$/.test(path) ? path : `'${path.replace(/'/g, "'\\''")}'`;
}
// How a file is put into the prompt of an agent with this `filePath` trait. file: { path, image },
// and shell: true where no agent but a shell reads it.
// A path that would need quotes is not mentioned but written: how "@" takes one is not documented.
function promptPath(form, { path, image = false, shell = false }, platform = process.platform) {
  const plain = quotePath(path, platform, { shell });
  return form === 'mention' && !image && plain === path ? `@${path}` : plain;
}

module.exports = { quotePath, promptPath, createTraits, commandName, readScreen };
