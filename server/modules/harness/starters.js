'use strict';
// What a new skill, subagent, command or rule starts as. Each works as written and says where to
// change it; "{{name}}" becomes the name it is created with.

const doc = (lines) => `${lines.join('\n')}\n`;

const STARTERS = [
  {
    id: 'skill-basic', kind: 'skill', title: 'Blank skill', description: 'A skeleton with a trigger, steps and a finish line.',
    content: doc(['---', 'name: {{name}}', 'description: What this skill does and when Claude should use it.', '---', '',
      '# {{name}}', '', '## When to use', '', '- The request or situation that calls for this.', '',
      '## Steps', '', '1. The first thing to do.', '2. The next.', '', '## Done when', '', '- How to tell that it worked.'])
  },
  {
    id: 'skill-verify', kind: 'skill', title: 'Verify changes', description: 'Run the checks and try the change before calling it done.',
    content: doc(['---', 'name: {{name}}',
      'description: Verify that a change works before reporting it. Use after editing code and before saying a task is finished.',
      '---', '', '# Verify changes', '',
      '1. Find how this project is checked: the scripts in package.json, a Makefile or the CI workflow.',
      '2. Run the tests that cover the files you changed, then the whole suite if it is quick.',
      '3. Run the linter and the type checker if the project has them.',
      '4. Exercise the change itself: call the function, request the endpoint or open the page.', '',
      'Report what you ran and what it printed. If something could not be checked, say which part and why.'])
  },
  {
    id: 'agent-reviewer', kind: 'agent', title: 'Code reviewer', description: 'Reads a change and reports bugs. It cannot edit files.',
    content: doc(['---', 'name: {{name}}',
      'description: Reviews changed code for bugs, missed edge cases and risky changes. Use after writing code, before committing.',
      'tools: Read, Grep, Glob', '---', '',
      'You review code. You do not edit files.', '',
      'Read the changed files and the code that calls them, then look for:', '',
      '- behaviour that differs from what the change says it does',
      '- edge cases: empty input, errors, concurrency, large values',
      '- security problems: unchecked input, secrets in code, unsafe shell commands',
      '- callers and tests that the change should have updated', '',
      'For each finding give the file and line, what goes wrong and how to reproduce it, most serious first.',
      'If you find nothing, say so. Do not invent style complaints.'])
  },
  {
    id: 'agent-tests', kind: 'agent', title: 'Test runner', description: 'Runs the tests and explains the failures. It fixes nothing.',
    content: doc(['---', 'name: {{name}}',
      'description: Runs the test suite and reports each failure with its cause. Use after changes, to keep long test output out of the main conversation.',
      'tools: Bash, Read, Grep, Glob', '---', '',
      'You run the tests and report the result. You do not fix anything.', '',
      '1. Find the test command in package.json, Makefile, pyproject.toml or the CI workflow.',
      '2. Run it once. For a long suite, start with the tests closest to the change.',
      '3. For each failure give the test name, the assertion or error, and the file and line it comes from.', '',
      'Say how many passed, failed and were skipped. If the suite did not start, report the command and its output.'])
  },
  {
    id: 'command-commit', kind: 'command', title: 'Commit', description: 'Commit what is staged, in the style of the repository.',
    content: doc(['---', 'description: Commit the staged changes with a message that says why',
      'argument-hint: "[context]"',
      'allowed-tools: Bash(git status), Bash(git diff --staged), Bash(git log -10 --oneline)', '---', '',
      'Commit what is staged.', '',
      '1. Run `git status` and `git diff --staged`. If nothing is staged, stop and say so.',
      '2. Run `git log -10 --oneline` and follow the style the repository already uses.',
      '3. Write a subject under 72 characters. Add a body only when the diff does not show the reason.', '',
      'Context from me: $ARGUMENTS'])
  },
  {
    id: 'command-explain', kind: 'command', title: 'Explain', description: 'Explain a file or symbol without changing anything.',
    content: doc(['---', 'description: Explain a file or a piece of code', 'argument-hint: "<file or symbol>"', '---', '',
      'Explain $ARGUMENTS.', '',
      'Say what it is for, how data moves through it and who calls it. Point to the lines that matter.',
      'Mention anything surprising or fragile. Do not change any file.'])
  },
  {
    id: 'rule-paths', kind: 'rule', title: 'Rule for some files', description: 'Instructions that load only for matching paths.',
    content: doc(['---', 'paths:', '  - "src/**/*.ts"', '---', '', '# {{name}}', '',
      'These rules apply when Claude works with the files listed above.', '',
      '- Replace this with a rule that can be checked, such as "Validate request bodies before using them".'])
  }
];

const list = () => STARTERS.map((s) => Object.assign({}, s));
// The starter `id` of a kind, or the first one of that kind.
const find = (kind, id) => STARTERS.find((s) => s.kind === kind && (!id || s.id === id)) || null;
const fill = (content, name) => content.split('{{name}}').join(name);

module.exports = { list, find, fill };
