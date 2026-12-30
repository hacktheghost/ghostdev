'use strict';
// Continue, review and fall back between two different agents: Claude Code's stand-in (hooks and
// a transcript) and Codex's (a rollout file); and messages that arrive the same way in each.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const P = require('path');
const brief = require('../modules/handoff/brief');
const { createProjectBox, waitFor } = require('./helpers/orch-harness');
const { fakeCliEnv } = require('./helpers/fake-clis');

const step = (fields) => Object.assign({ type: 'assistant', turn: 1, sidechain: false }, fields);

test('a brief says what is known and nothing else', () => {
  const steps = [
    step({ type: 'user', kind: 'prompt', text: 'Fix the login\nwith token=abcdef123456' }),
    step({ type: 'tool', tool: 'Bash', input: { command: 'npm test' }, status: 'error' }),
    step({ type: 'tool', tool: 'Edit', file: { path: 'a.js' }, input: {}, status: 'ok' }),
    step({ text: 'Half done.' }),
    step({ type: 'user', kind: 'meta', text: 'internal' }),
    step({ type: 'user', kind: 'prompt', text: 'Also the logout' }),
    step({ type: 'system', kind: 'error', level: 'error', text: 'Usage limit reached' })
  ];
  const ctx = { from: 'Codex (GPT-5.5)', workspace: { path: '/w', branch: 'b', base: 'main' }, conversation: { steps }, screen: '', limited: true, base: 'main',
    files: [{ path: 'a.js', added: 3, removed: 1 }, { path: 'n.js', added: null, untracked: true }] };
  const text = brief.continuation(ctx);
  for (const part of ['> Fix the login', '> Also the logout', '`npm test` (failed)', '- a.js (+3 -1)', '- n.js (new)', '> Half done.', 'usage limit was reached', 'It stopped with an error: Usage limit reached']) assert.ok(text.includes(part), part);
  assert.ok(!text.includes('abcdef123456') && !text.includes('internal'));
  assert.match(brief.review(ctx), /do not change, stage or commit/);
  // No conversation: the terminal, and the user is told to describe the task.
  const blind = brief.continuation(Object.assign({}, ctx, { conversation: null, screen: 'last lines', files: null, base: null }));
  assert.ok(blind.includes('last lines') && blind.includes('Describe the task here') && blind.includes('Not a git repository'));
});

// The stand-ins are shell scripts.
const skip = process.platform === 'win32' && 'the stand-ins of the agents are scripts for a POSIX shell';

test('two agents in one workspace', { skip }, async (t) => {
  const ctx = await createProjectBox('gdhand-', fakeCliEnv(t));
  t.after(() => ctx.cleanup());
  const app = ctx.app();
  const session = (s, match, what) => app.session(s, match, { what, timeout: 20000 });
  const refused = async (path, body, status, code) => {
    const res = await app.post(path, body);
    assert.deepStrictEqual([res.status, res.json.code], [status, code], res.text);
  };
  const a = await ctx.make('login', { agent: 'claude', prompt: 'Fix the login' });
  await session(a.session, (s) => s.attention === 'finished', 'the first agent');
  const dir = (await app.workspace(a.id)).path;
  fs.writeFileSync(P.join(dir, 'login.js'), 'export {};\n');

  // Continue with the other agent, with the brief the user saw.
  const options = await app.get(`/handoff/options?s=${a.session}`);
  assert.ok(options.agents.some((x) => x.id === 'codex' && x.provider === 'openai'));
  assert.strictEqual(options.suggested, 'codex');
  const draft = await app.get(`/handoff/draft?s=${a.session}&kind=continue`);
  assert.strictEqual(draft.source, 'conversation');
  assert.ok(draft.text.includes('> Fix the login') && draft.text.includes('- login.js (new)'), draft.text);
  const taken = await ctx.ok(app.post('/handoff/start', { s: a.session, kind: 'continue', agent: 'codex', model: 'gpt-5.5', text: draft.text + '\nEdited by me' }));
  assert.ok(fs.readFileSync(P.join(dir, taken.file), 'utf8').includes('Edited by me'));
  assert.ok(!ctx.box.git(dir, 'status', '--porcelain').includes('.ghostdev'), 'git does not see the brief');
  await waitFor(() => (ctx.typed(taken.to.s)[0] || '').includes(taken.file), { what: 'the brief at the second agent' });
  await session(taken.to.s, (s) => s.state === 'input' && s.source === 'log', 'the second agent');

  assert.strictEqual((await session(a.session, (s) => s.state === 'input', 'the first agent')).handedOver, true);
  // The one that took over answers for the workspace now.
  await ctx.ok(app.post('/messages/send', { to: a.id, body: 'line one\nline "two"' }));
  await waitFor(() => ctx.typed(taken.to.s).some((l) => l.includes('line one line "two"')), { what: 'the message' });

  // The first agent's work is reviewed by the second, and the answer goes back to it.
  const review = await ctx.ok(app.post('/handoff/start', { s: a.session, kind: 'review', agent: 'codex', text: 'Review it' }));
  const both = await waitFor(async () => { const d = await app.get(`/handoff/get?id=${review.id}`); return d.done && d.result && d.result.source === 'conversation' && d; }, { what: 'the review', timeout: 20000 });
  assert.strictEqual(both.result.text, 'Tests pass.');
  assert.strictEqual(both.from.said.text, 'All tests pass.');
  assert.deepStrictEqual(both.files.map((f) => f.path), ['login.js']);
  // It could not edit, and nothing changed: the work of before is not held against it.
  assert.strictEqual(review.permission, 'readonly');
  const checked = await waitFor(async () => { const d = await app.get(`/handoff/get?id=${review.id}`); return d.changed && d; }, { what: 'the files compared' });
  assert.deepStrictEqual([checked.changed, 'before' in checked], [{ files: [], head: false, staged: false }, false]);
  // Asked again, it changes a file that was already changed, and another one.
  await ctx.box.terminal.type(review.to.s, 'busy:2 edit:login.js');
  await session(review.to.s, (s) => s.state === 'busy', 'the reviewer at work');
  fs.writeFileSync(P.join(dir, 'extra.js'), 'x\n');
  const touched = await waitFor(async () => { const d = await app.get(`/handoff/get?id=${review.id}`); return d.changed && d.changed.files.length > 1 && d.changed; }, { what: 'the changes noticed', timeout: 20000 });
  assert.deepStrictEqual(touched.files, [{ path: 'extra.js', kind: 'added' }, { path: 'login.js', kind: 'modified' }]);
  await refused('/handoff/feed', { id: taken.id, text: 'x' }, 409, 'handoff.notReview');
  await ctx.ok(app.post('/handoff/feed', { id: review.id, text: 'Rename it' }));
  fs.writeFileSync(P.join(dir, 'later.js'), 'x\n'); // the first agent goes on: not the reviewer's
  assert.ok((await app.get('/handoff/list')).every((r) => !('text' in r)));

  assert.ok(!(await app.get(`/handoff/get?id=${review.id}`)).changed.files.some((f) => f.path === 'later.js'));

  // Limits: the session says so, and the suggestion is somebody else.
  await waitFor(async () => (await app.get('/handoff/list')).find((r) => r.id === review.id).feed.readAt, { what: 'the review read', timeout: 20000 });
  await session(a.session, (s) => s.state === 'input', 'the first agent, idle again');
  // A limit it reported counts, whatever percentage was read last.
  await ctx.box.terminal.type(a.session, 'fail:limit');
  await session(a.session, (s) => s.limit, 'the limit of the first agent');
  assert.deepStrictEqual((({ exhausted, pct }) => ({ exhausted, pct }))((await app.get(`/handoff/options?s=${a.session}`)).agents.find((x) => x.id === 'claude').quota), { exhausted: true, pct: 100 });
  await ctx.box.terminal.type(taken.to.s, 'limit');
  const out = await session(taken.to.s, (s) => s.limit, 'the limit');
  assert.strictEqual(out.state, 'error');
  const fallback = await app.get(`/handoff/options?s=${taken.to.s}`);
  assert.strictEqual(fallback.suggested, 'claude');
  assert.strictEqual(fallback.agents.find((x) => x.id === 'codex').quota.exhausted, true);
  assert.match((await app.get(`/handoff/draft?s=${taken.to.s}&kind=continue`)).text, /usage limit was reached/);

  // Only one model is out: the session says which, and its agent still has room with another.
  const c = await ctx.make('fable', { agent: 'claude', model: 'claude-fable-5-2', prompt: 'fail:fable' });
  assert.strictEqual((await session(c.session, (s) => s.limit && s.limit.model, 'the limit of the model')).limit.model, 'Fable');
  const other = await app.get(`/handoff/options?s=${c.session}`);
  assert.strictEqual(other.agents.find((x) => x.id === 'claude').quota.exhausted, false);
  const offered = (await app.get('/agents/models?agent=claude')).models;
  assert.deepStrictEqual(offered.filter((m) => m.quota && m.quota.exhausted).map((m) => m.family), ['fable', 'fable']);

  // The picker of Codex opens in its terminal, also after an error.
  assert.deepStrictEqual(await ctx.ok(app.post('/handoff/model', { s: taken.to.s, model: 'x' })), { ok: true, menu: true, saved: false });
  await waitFor(() => ctx.typed(taken.to.s).includes('/model'), { what: '/model' });
  await refused('/handoff/model', { s: a.session }, 400, 'agent.model');
  await refused('/handoff/start', { s: a.session, kind: 'other', agent: 'codex', text: 'x' }, 400, 'handoff.kind');
  await refused('/handoff/start', { s: a.session, kind: 'review', agent: 'codex', text: ' ' }, 400, 'field.required');
  await refused('/handoff/feed', { id: 'nope', text: 'x' }, 404, 'handoff.notFound');
});

test('a message reads the same, waits the same and is acknowledged the same in each agent', { skip }, async (t) => {
  const ctx = await createProjectBox('gdmsgs-', fakeCliEnv(t));
  t.after(() => ctx.cleanup());
  const app = ctx.app();
  for (const agent of ['boxed', 'codex']) {
    const ws = await ctx.make(`to ${agent}`, { agent });
    await app.session(ws.session, (s) => s.state === 'input', { what: agent, timeout: 15000 });
    // A dialog is open: the message waits.
    await ctx.box.terminal.type(ws.session, agent === 'codex' ? 'approve' : 'dialog');
    await app.session(ws.session, (s) => s.state === 'perms', { what: `${agent} dialog`, timeout: 15000 });
    const sent = await ctx.ok(app.post('/messages/send', { to: ws.id, body: 'first line\n\nsecond; line\'s "end"' }));
    const now = async () => (await app.get('/messages')).find((m) => m.id === sent.id);
    await new Promise((r) => setTimeout(r, 800));
    assert.strictEqual((await now()).deliveredAt, null, `${agent}: nothing is typed into a dialog`);
    if (agent === 'boxed') continue; // its dialog has no way out
    await ctx.box.terminal.type(ws.session, 'y');
    const read = await waitFor(async () => { const m = await now(); return m.readAt && m; }, { what: `${agent}: read`, timeout: 15000 });
    assert.ok(read.deliveredAt);
  }
  const lines = [];
  for (const agent of ['boxed', 'codex']) {
    const ws = await ctx.make(`idle ${agent}`, { agent });
    await app.session(ws.session, (s) => s.state === 'input', { what: agent, timeout: 15000 });
    const sent = await ctx.ok(app.post('/messages/send', { to: ws.id, body: 'first line\n\nsecond; line\'s "end";' }));
    await waitFor(async () => (await app.get('/messages')).find((m) => m.id === sent.id && m.readAt), { what: `${agent}: read`, timeout: 15000 });
    lines.push(ctx.typed(ws.session).slice(-1)[0]);
  }
  assert.strictEqual(lines[0], lines[1]);
  assert.match(lines[0], /^'\[ghostdev\] Message from the user: first line second; line’s "end"; \\| Reply only if needed: ghostdev msg send human "text"'$/);
});
