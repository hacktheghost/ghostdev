import test from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';
import { atLeast, commandAllowed, isOwner, mayAsk, myRole, panelAllowed, sectionAllowed, setRole } from '../role.js';

const { routesFor } = createRequire(import.meta.url)('../../../../server/lib/access.js');
const as = (role) => setRole({ mode: 'password', authenticated: true, role, routes: routesFor(role) });

test('with the sign-in off, or as the owner, everything is offered', () => {
  for (const status of [{ mode: 'off', authenticated: true }, { mode: 'password', authenticated: true, role: 'owner', routes: null }, undefined]) {
    setRole(status);
    assert.ok(isOwner() && atLeast('owner') && mayAsk('POST', 'anything') && commandAllowed('project.add') && sectionAllowed('people'));
  }
});

test('a role this page does not know gets the least', () => {
  setRole({ mode: 'password', authenticated: true, role: 'boss' });
  assert.strictEqual(myRole(), 'viewer');
  assert.strictEqual(mayAsk('GET', 'sessions'), false);
});

test('what is asked is what the server\'s table allows, however the path is written', () => {
  as('viewer');
  assert.ok(mayAsk('GET', 'sessions') && mayAsk('GET', '/api/git/diff?ws=x') && mayAsk('HEAD', 'fs/read') && mayAsk('POST', 'auth/logout'));
  assert.ok(!mayAsk('POST', 'sessions/send') && !mayAsk('GET', 'usage'));
  as('editor');
  assert.ok(mayAsk('POST', 'sessions/send') && !mayAsk('POST', 'projects/add') && !mayAsk('GET', 'people'));
});

test('commands, panels and sections by role', () => {
  as('viewer');
  for (const id of ['workspace.new', 'pane.splitRight', 'ws.delete', 'fg.pr', 'ghost.open', 'or.crew.new', 'or.crew.assign', 'files.attach']) assert.strictEqual(commandAllowed(id), false, id);
  for (const id of ['view.changes', 'or.board', 'or.crews', 'or.office', 'in.activity', 'settings.open', 'tab.close', 'pane.maximize']) assert.strictEqual(commandAllowed(id), true, id);
  assert.ok(!panelAllowed('search') && !panelAllowed('preview') && panelAllowed('files') && panelAllowed('artifacts') && panelAllowed('database') && !sectionAllowed('people') && sectionAllowed('security'));
  as('editor');
  assert.ok(commandAllowed('workspace.new') && commandAllowed('fg.pr') && commandAllowed('files.attach') && panelAllowed('preview') && !panelAllowed('agent-browser') && !commandAllowed('or.crew.assign') && !commandAllowed('project.add') && !commandAllowed('agent.continue'));
  setRole({ mode: 'off' });
});
