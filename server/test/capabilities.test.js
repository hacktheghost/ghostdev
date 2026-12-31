'use strict';
// One catalogue says what agents can do (server/data/capabilities.json). Here: that everything made
// from it is up to date, that bin/ghostdev and the lists of agent-access.js name the same
// commands, and that the few lines a session starts with answer to what people actually write.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const { execFileSync } = require('child_process');
const { pathToFileURL } = require('url');
const c = require('../lib/capabilities');
const access = require('../lib/agent-access');

const ROOT = P.join(__dirname, '..', '..');
const CLI = fs.readFileSync(P.join(ROOT, 'bin', 'ghostdev'), 'utf8').replace(/\r\n/g, '\n');
const code = CLI.slice(CLI.indexOf('// </capabilities>'));

test('what is made from the catalogue is up to date', async () => {
  const { outputs } = await import(pathToFileURL(P.join(ROOT, 'scripts', 'capabilities.mjs')));
  for (const [file, text] of Object.entries(outputs())) {
    assert.ok(fs.readFileSync(P.join(ROOT, file), 'utf8').replace(/\r\n/g, '\n') === text, `${file} is out of date: node scripts/capabilities.mjs`);
  }
});

// The commands bin/ghostdev answers to, read from its switches.
function commandsOf() {
  const body = (name) => {
    const at = code.search(new RegExp(`^(async )?function ${name}\\(`, 'm'));
    assert.ok(at >= 0, `bin/ghostdev has no ${name}()`);
    return code.slice(at, code.indexOf('\n}\n', at));
  };
  const cases = (text) => [...text.matchAll(/case '([a-z-]+)'/g)].map((m) => m[1]);
  const found = new Set(['run-heavy', 'mcp', 'help', 'capabilities', 'crew', 'company', 'plugins', 'providers', 'agents']);
  const add = (group, names) => names.forEach((n) => found.add(`${group} ${n}`));
  const listed = (name) => /if \(!\[([^\]]+)\]\.includes\(action\)\)/.exec(body(name))[1].match(/[a-z-]+/g);
  for (const group of ['task', 'files', 'db', 'artifact', 'assistant', 'browser', 'machine']) add(group, cases(body(group)));
  add('company', cases(body('chief')));
  // What ghostdev installed (docs/software.md): "list" is the command alone, pause and resume share a line of code.
  add('agents', [...cases(body('agentsCommand')).filter((n) => n !== 'list'), 'pause', 'resume']);
  add('agent', cases(body('agentCommand')));
  for (const group of ['company', 'plugins', 'providers']) add(group, listed(group).filter((n) => n !== 'list')); // "list" is the command alone
  // `ghostdev auth` is the server's own code.
  const lib = (file) => fs.readFileSync(P.join(ROOT, 'server', 'lib', file), 'utf8');
  add('auth', /const ACTIONS = \[([^\]]+)\]/.exec(lib('people-cli.js'))[1].match(/[a-z-]+/g));
  add('auth', [...lib('auth.js').matchAll(/if \(action === '([a-z-]+)'/g)].map((m) => m[1]));
  add('company', ['list', 'propose']);
  const run = body('run');
  add('crew', [...run.matchAll(/words\[0\] === '([a-z]+)'/g)].map((m) => m[1]));
  found.add('msg send');
  const groups = new Set(['task', 'files', 'db', 'artifact', 'assistant', 'browser', 'msg', 'crew']);
  for (const name of /const COMMANDS = \[([^\]]+)\]/.exec(code)[1].match(/[a-z]+/g)) if (!groups.has(name) && name !== 'machine') found.add(name);
  return found;
}

test('bin/ghostdev and the catalogue name the same commands', () => {
  const cli = commandsOf(), said = new Set(c.names);
  assert.deepStrictEqual([...cli].filter((n) => !said.has(n)).sort(), [], 'in bin/ghostdev and not in server/data/capabilities.json');
  assert.deepStrictEqual([...said].filter((n) => !cli.has(n)).sort(), [], 'in server/data/capabilities.json and not in bin/ghostdev');
  assert.strictEqual(said.size, c.names.length, 'a command is there twice');
});

test('the commands that run without asking are in the catalogue', () => {
  for (const list of ['READ_COMMANDS', 'FREE_COMMANDS', 'CREW_COMMANDS']) for (const name of access[list]) assert.ok(c.names.includes(name), `${name} (${list})`);
});

test('every command an agent may use has a tool, or a reason not to', () => {
  const { shellOnly, topics } = c.CATALOGUE;
  for (const t of topics.filter((x) => !['user', 'ghost'].includes(x.audience))) {
    for (const name of t.commands.flatMap((x) => x.names)) {
      if (/^machine (incidents|freeze|thaw)$/.test(name)) continue; // the user's
      assert.ok(c.toolsOf(name).length || shellOnly[name], `${name} has neither a tool nor an entry in shellOnly`);
    }
  }
  for (const name of Object.keys(shellOnly)) assert.ok(c.names.includes(name) && !c.toolsOf(name).length, name);
  for (const t of c.tools) {
    for (const name of t.commands) assert.ok(c.names.includes(name), `${t.name}: ${name}`);
    assert.match(t.name, /^[a-z]+(_[a-z]+)*$/); // never "__": those are the tools of other servers
    assert.match(t.call.path, /^\/agent\//);
    for (const key of [...(t.input.required || []), ...(t.call.paths || [])]) assert.ok(t.input.properties[key], `${t.name}: ${key}`);
  }
});

test('no tool of a command that only the user may give', () => {
  const user = c.CATALOGUE.topics.filter((t) => ['user', 'ghost'].includes(t.audience)).flatMap((t) => t.commands.flatMap((x) => x.names));
  for (const t of c.tools) assert.ok(!t.commands.some((n) => user.includes(n)), t.name);
});

test('the index stays short, and its beginning is enough on its own', () => {
  const text = c.index();
  assert.ok(text.length <= 2048, `${text.length} characters: older clients cut the instructions of a server at 2,048`);
  assert.match(text.slice(0, 512), /`ghostdev`[\s\S]*instead of a substitute[\s\S]*crews:/); // Codex: the first 512 count
  for (const t of c.CATALOGUE.topics.filter((x) => x.audience === 'agent' && x.id !== 'help')) assert.ok(t.index, `${t.id} is not in the index`);
});

test('every topic is said in the four languages', () => {
  for (const t of c.CATALOGUE.topics) for (const field of ['title', 'what']) for (const l of ['en', 'es', 'pt', 'fr']) assert.ok(t[field][l], `${t.id}.${field}.${l}`);
});

// ---- what people write ----

const fold = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const STOP = new Set(('the a an and or of to in on it is for i you me my this that with when what up run how do does who before after here there user one can '
  + 'el la los las un una de del en y o que es para por con me te se lo al este esta esto si como mi tu').split(' '));
const stem = (w) => w.replace(/(ations?|aciones|ing|ed|es|s|os|as|a|o|e)$/, '');
const words = (s) => new Set(fold(s).split(/[^a-z0-9]+/).filter((w) => w.length > 1 && !STOP.has(w)).map(stem).filter((w) => w.length > 1));

// Stands in for the reading a model does, and is much worse at it: what a phrase and a line share by the word.
function best(phrase) {
  const asked = words(phrase);
  // A word that many lines have ("project", "user") says little.
  const lines = c.CATALOGUE.topics.filter((t) => t.index).map((t) => [t.id, words(t.index.replace(/`[^`]*`/g, ''))]);
  const weight = (w) => 1 / lines.filter(([, has]) => has.has(w)).length;
  const scores = lines.map(([id, has]) => [id, [...has].filter((w) => asked.has(w)).reduce((n, w) => n + weight(w), 0)]).sort((a, b) => b[1] - a[1]);
  return scores[0][1] && scores[0][1] > scores[1][1] ? scores[0][0] : `${scores.filter((s) => s[1] === scores[0][1]).map((s) => s[0]).join('/')} (${scores[0][1]})`;
}

test('what people write, in English and Spanish, leads to its line of the index', () => {
  const wrong = [];
  for (const t of c.CATALOGUE.topics.filter((x) => x.index)) {
    assert.ok(t.say.length >= 2, `${t.id} has no phrases`);
    for (const phrase of t.say) { const got = best(phrase); if (got !== t.id) wrong.push(`${t.id}: "${phrase}" -> ${got}`); }
  }
  // Not in the catalogue, so that the lines were not written to them.
  for (const [phrase, id] of [
    ['puedes armar un equipo diseñado para el proyecto electrical-monitor?', 'crews'], ['set up a team', 'crews'], ['I want a squad of three agents on this', 'crews'],
    ['avísame por telegram cuando termines', 'notify'], ['necesito que me pases el archivo', 'files'], ['revisa cómo se ve la página', 'browser'], ['take a screenshot of the web page', 'browser']
  ]) { const got = best(phrase); if (got !== id) wrong.push(`${id}: "${phrase}" -> ${got}`); }
  assert.deepStrictEqual(wrong, []);
});

test('help needs no server and no session', () => {
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot };
  const run = (...args) => execFileSync(process.execPath, [P.join(ROOT, 'bin', 'ghostdev'), ...args], { env, encoding: 'utf8' });
  for (const t of c.CATALOGUE.topics) assert.strictEqual(run('help', t.id).trim(), c.topicText(t).trim());
  assert.match(run('help', 'crew', 'propose'), /\(crews\)/);
  assert.strictEqual(run('capabilities').trim(), c.index());
  assert.match(run('--help'), /crew propose[\s\S]*run-heavy[\s\S]*exit status/);
});
