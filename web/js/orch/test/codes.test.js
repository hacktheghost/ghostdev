// Every server code of the contract is said in four languages, and nothing else is guessed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CODES, MESSAGE_KEYS, codeText, errorText, messageText, noticeText, reasonText } from '../codes.js';

const js = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const table = async (path) => (await import('data:text/javascript,' + encodeURIComponent(readFileSync(join(js, path), 'utf8')))).default;
const strings = Object.assign({}, await table('i18n/common.js'), await table('i18n/workspaces.js'), await table('i18n/shell.js'), await table('i18n/orch.js'), await table('i18n/crews.js'), await table('i18n/companies.js'), await table('i18n/proposals.js'), await table('i18n/core-codes.js'));

const tools = (lang) => ({
  has: (key) => key in strings,
  t: (key, vars = {}) => (strings[key] ? strings[key][lang].replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m)) : key),
  list: (items) => items.join(', '),
  date: (ms, zone) => 'date(' + ms + ',' + (zone || 'here') + ')',
  span: (ms) => ms / 60000 + 'm',
});

// The list of the contract, with the parameters the server sends.
const CONTRACT = {
  'limit.daily': { max: 10, hours: 24 }, 'limit.concurrent': { max: 1 }, 'limit.global': { max: 8 },
  missed: { due: 1700000000000, tz: 'Europe/Madrid', graceMinutes: 60 }, 'project.gone': {}, 'create.failed': { message: 'disk full' }, 'workspace.failed': { message: 'locked' },
  'trigger.required': {}, 'trigger.type': {}, 'interval.range': { min: 5, max: 10080 }, 'event.on': { values: ['notice', 'workspace_ready'] },
  'filter.object': {}, 'filter.unknown': { filter: 'x', allowed: ['project', 'agent'] }, 'filter.text': { filter: 'contains', max: 200 }, 'filter.level': { values: ['info', 'error'] },
  'name.invalid': { max: 60 }, 'project.required': {}, 'project.unknown': {}, 'agent.required': {}, 'agent.shell': {}, 'prompt.invalid': { maxBytes: 65536 },
  'model.invalid': {}, 'base.invalid': {}, 'permission.invalid': { values: ['manual', 'auto', 'yolo'] }, 'enabled.invalid': {}, 'limits.object': {}, 'number.range': { min: 1, max: 10 },
  'cron.required': {}, 'cron.fields': { count: 4 }, 'cron.range': { field: 'hour', value: '25', min: 0, max: 23 }, 'cron.number': { field: 'minute', value: 'x' },
  'cron.name': { field: 'month', value: 'foo' }, 'cron.syntax': { field: 'day-of-month', value: '1//2' }, 'cron.emptyItem': { field: 'day-of-week' },
  'cron.backwards': { field: 'hour', value: '5-1' }, 'cron.stepNeedsRange': { field: 'minute', value: '5/2', example: '5-59/2' }, 'cron.step': { field: 'minute', value: '99', min: 1, max: 59 },
  'cron.never': { day: 31 }, 'tz.invalid': {}, 'tz.unknown': { tz: 'Mars/Olympus' },
  'automation.notFound': {}, 'automation.limit': { max: 100 }, 'automation.gone': {}, 'automation.notWebhook': {},
  'forge.on': { values: ['pr-opened', 'check-failed', 'review-comment', 'issue-labeled'] }, 'forge.label': { max: 50 }, 'forge.burst': { count: 3, max: 5 },
  'target.notReady': {}, 'start.failed': { message: 'no such agent' }, 'webhook.auth': { values: ['signature', 'token'] }, 'webhook.events': { max: 20 },
  'preview.wsRequired': {}, 'preview.noWorkspace': {}, 'preview.archived': {}, 'preview.port': { min: 1024, max: 65535 }, 'preview.portForbidden': { port: 22 },
  'preview.notListening': { port: 3000 }, 'preview.off': {}, 'preview.sameOrigin': {}, 'preview.keepPrefix': {}, 'preview.path': {}, 'preview.embed': {},
  'preview.pick': {}, 'preview.pickEmbed': {}, 'preview.pickOrigin': {}, 'preview.needsSession': {},
  'auth.required': {}, 'auth.invalid': {}, 'auth.notConfigured': {}, 'auth.off': {}, 'auth.proxyRequired': {}, 'auth.proxyName': {}, 'auth.notAdded': { user: 'ada' }, 'auth.throttled': { seconds: 30 },
  // orchestration, crews and the core
  'check.blocking': { checks: ['a', 'b'] }, 'field.required': { field: 'x' }, 'field.type': { field: 'x' }, 'field.tooLong': { field: 'x', max: 3 }, 'field.ids': { field: 'x', max: 3 },
  'request.invalidJson': {}, 'request.tooLarge': {}, 'request.failed': { message: 'x' }, 'project.notFound': {}, 'workspace.notFound': {},
  'workspace.archived': { name: 'x' }, 'workspace.noProject': {}, 'workspace.ambiguous': { to: 'x' }, 'peer.notFound': { to: 'x' }, 'agent.invalid': { agent: 'x', message: 'x' },
  'agent.auth': {}, 'agent.notLocal': {}, 'agent.workspaceGone': {}, 'task.notFound': {}, 'task.conflict': {},
  'task.selfDependency': {}, 'task.cycle': {}, 'task.boardFull': { max: 3 }, 'task.closed': { status: 'done' }, 'task.needsApproval': {},
  'task.claimed': { name: 'x' }, 'task.otherWorkspace': {}, 'task.notAssignee': {}, 'task.notClaimed': {}, 'task.notReview': {},
  'task.mission': {}, 'message.rate': { retryAfter: 5 }, 'message.full': { name: 'x', max: 3 }, 'message.noRecipients': {}, 'crew.text': {},
  'crew.required': {}, 'crew.tooLong': { max: 3 }, 'crew.boolean': {}, 'crew.member': {}, 'crew.nameReserved': { name: 'x' },
  'crew.permission': {}, 'crew.agent': { agent: 'x', message: 'x' }, 'crew.members': { max: 3 }, 'crew.nameTaken': { name: 'x' }, 'crew.lead': {},
  'crew.projects': {}, 'crew.project': {}, 'crew.limits': {}, 'crew.range': { min: 1, max: 3 }, 'crew.notFound': {},
  'crew.tooMany': { max: 3 }, 'crew.busy': {}, 'mission.notFound': {}, 'mission.gate': {}, 'mission.notRunning': {},
  'mission.notStopped': {}, 'mission.done': {}, 'mission.noLead': {}, 'mission.running': {}, 'mission.stopped': {},
  'mission.closed': {}, 'crew.paused': {}, 'crew.gone': {}, 'crew.notInProject': {}, 'crew.taskStatus': {},
  'crew.inMission': {}, 'crew.claimed': {}, 'crew.dependencies': {}, 'crew.notPending': {}, 'crew.noMission': {},
  'crew.cannotSpawn': {}, 'crew.limit.active': { max: 3 }, 'crew.limit.global': { max: 3 }, 'crew.limit.depth': { max: 3 }, 'crew.limit.spawns': { max: 3 },
  'crew.limit.tasks': { max: 3 }, 'crew.duplicate': {}, 'crew.self': {}, 'crew.loop': { name: 'x' }, 'crew.noTask': {},
  'crew.uncommitted': { count: 2 }, 'crew.openDelegations': {}, 'crew.noRecipients': {}, 'crew.memberGone': {}, 'crew.noMember': { to: 'x' },
  'crew.release': {}, 'crew.releaseRate': { retryAfter: 5 }, 'crew.releaseWhich': {}, 'crew.notLead': {}, 'crew.notStarted': {}, 'crew.awake': { name: 'x' },
  'crew.stillNeeded': { name: 'x', reason: 'work' }, 'message.released': { name: 'x' }, 'session.badList': { max: 3 },
  'crew.rate': { retryAfter: 5 }, 'message.toHuman': {}, 'message.idsRequired': {}, 'files.disabled': {}, 'files.readOnly': {},
  'files.fetchDisabled': {}, 'server.internal': {}, 'request.aborted': {}, 'request.crossSite': {}, 'request.header': {},
  'request.notFound': {}, 'request.method': {}, 'request.tooManyStreams': {}, 'session.badName': {}, 'session.tmuxUnavailable': {}, 'session.backendUnavailable': {},
  'session.notFound': {}, 'session.tmuxFailed': {}, 'session.exists': {}, 'session.badText': {}, 'session.badKey': {},
  'session.renameFailed': {}, 'session.workspaceRename': {}, 'session.startFailed': { detail: 'x' }, 'session.restoreFailed': { agent: 'x', message: 'x' }, 'session.unregistered': {}, 'restore.fixed': {}, 'restore.badSetting': { field: 'x' }, 'relay.off': {}, 'relay.offline': {}, 'relay.fromPhone': {}, 'relay.notFound': {}, 'relay.upstream': {}, 'relay.closed': {}, 'relay.paired': { device: 'x' }, 'agent.command': {}, 'agent.promptArg': {},
  'agent.modelArg': {}, 'agent.detect': {}, 'agent.promptType': {}, 'agent.model': {}, 'agent.unknown': {}, 'agentSetup.action': {}, 'agentSetup.tooMany': {}, 'agentSetup.noCommand': { agent: 'x', action: 'install' },
  'agent.id': {}, 'agent.builtin': {}, 'agent.builtinRemove': {}, 'agent.list': { field: 'x', max: 3 }, 'agent.name': { max: 3 },
  'agent.promptTooLong': { maxKb: 64 }, 'agent.noPrompt': { agent: 'x' }, 'agent.stdinUnsupported': { agent: 'x' }, 'agent.batchArgument': { agent: 'x', command: 'x.cmd' }, 'agent.commandTooLong': { agent: 'x', max: 32767 }, 'agent.noModel': { agent: 'x' }, 'agent.noResume': { agent: 'x' }, 'agent.noPermissionMode': { agent: 'x', permission: 'x' },
  'agent.permission': { values: ['a', 'b'] }, 'agent.notInstalled': { agent: 'x', command: 'x' }, 'agent.tooMany': { max: 3 }, 'agent.notFound': {}, 'workspace.worktreesOutside': {},
  'workspace.noParent': {}, 'workspace.noCommits': {}, 'workspace.badBranch': {}, 'workspace.notFailed': {}, 'workspace.ownParent': {},
  'workspace.restoreFirst': {}, 'workspace.creating': {}, 'workspace.folderMissing': {}, 'workspace.notArchived': {}, 'workspace.looseArchive': {}, 'workspace.folderInUse': {},
  'workspace.notCreated': {}, 'workspace.tmuxUser': {}, 'workspace.setupClosed': {}, 'workspace.locked': {}, 'workspace.submodules': {},
  'workspace.branchExists': { branch: 'x' }, 'workspace.branchGone': { branch: 'x' }, 'workspace.branchInUse': { branch: 'x' }, 'workspace.protectedBranch': { branch: 'x' }, 'workspace.kind': { values: ['a', 'b'] },
  'workspace.noBase': { base: 'x' }, 'workspace.baseGone': { base: 'x' }, 'workspace.inUse': { kind: 'x' }, 'workspace.noteTooLong': { max: 3 }, 'workspace.setupFailed': { status: 'done' },
  'workspace.folderExists': { path: 'x' }, 'workspace.unsaved': { branch: 'x', dirty: 4, commits: 2 }, 'workspace.removeFailed': { detail: 'x' }, 'workspace.createFailed': { message: 'x' }, 'workspace.interrupted': { step: 'x' },
  'project.isWorkspace': {}, 'project.notRepo': {}, 'project.exists': { name: 'x' }, 'project.otherOwner': { path: 'x' }, 'project.bare': { path: 'x' }, 'project.initFailed': { detail: 'x' },
  'folder.outside': { path: 'x', allowed: ['a', 'b'] }, 'folder.notFound': { path: 'x' }, 'folder.notDirectory': { path: 'x' }, 'folder.denied': { path: 'x' },
  'browse.slow': { path: 'x' }, 'browse.failed': { path: 'x', detail: 'EIO' }, 'browse.limited': { path: 'x' },
  'root.system': { path: 'x' }, 'root.otherHome': { path: 'x' }, 'root.state': { path: 'x' }, 'root.secrets': { path: 'x' }, 'root.covered': { path: 'x', root: 'y' }, 'root.tooMany': { max: 3 }, 'root.moved': { path: 'x' },
  'root.notFound': {}, 'root.fromConfig': {}, 'root.fromPhone': {}, 'root.fromAgent': {}, 'root.needsSession': {}, 'root.inUse': { names: ['a', 'b'] }, 'root.holdsWorktrees': {}, 'fs.rootGone': {},
  'project.notRoot': { root: 'x' }, 'project.noBase': { base: 'x' },
  'project.setup': { max: 3 }, 'project.hasWorkspaces': { count: 2 }, 'git.notInstalled': {}, 'git.timeout': { command: 'x' }, 'git.failed': { command: 'x' },
  'fetch.badUrl': {}, 'fetch.protocol': {}, 'fetch.notAllowed': {}, 'fetch.badRedirect': {}, 'fetch.timeout': {},
  'fetch.redirects': { max: 3 }, 'fetch.status': { status: 'done' }, 'fetch.failed': { detail: 'x' }, 'fs.notFound': {}, 'fs.exists': {},
  'fs.notEmpty': {}, 'fs.notDirectory': {}, 'fs.isDirectory': {}, 'fs.denied': {}, 'fs.readOnly': {},
  'fs.noSpace': {}, 'fs.nameTooLong': {}, 'fs.invalid': {}, 'fs.loop': {}, 'fs.tooLarge': {},
  'fs.aborted': {}, 'fs.folderExists': {}, 'fs.tooManyNames': {}, 'fs.content': {}, 'fs.badPath': {},
  'fs.notFile': {}, 'fs.intoItself': {}, 'fs.brokenLink': {}, 'fs.outsideRoot': {}, 'fs.isRoot': {},
  'fs.pathRequired': {}, 'fs.folderNotFound': {}, 'fs.badName': {}, 'name.required': {}, 'name.control': {},
  'name.tooLong': { max: 3 }, 'name.tooMany': { name: 'x' }, 'timeline.wsRequired': {}, 'timeline.session': {}, 'check.wsRequired': {},
  'check.none': {}, 'check.limit': { max: 3 }, 'check.duplicate': { name: 'x' }, 'check.notFound': {}, 'check.notActive': {},
  'check.noProject': {}, 'check.notReady': { status: 'done' }, 'check.noRun': {}, 'check.failed': { name: 'x', exitCode: 1 }, 'checkpoint.wsRequired': {},
  'checkpoint.noGit': {}, 'checkpoint.tooMany': {}, 'checkpoint.paths': {}, 'checkpoint.label': {}, 'checkpoint.busy': {},
  'checkpoint.notReady': { status: 'done' }, 'checkpoint.notFound': {}, 'checkpoint.inProgress': { operation: 'x' },
  'fs.private': {}, 'account.notFound': {}, 'account.noFlow': {}, 'account.isKey': {}, 'account.tooMany': {}, 'account.mode': {}, 'account.nameTaken': {}, 'account.default': {}, 'account.badKey': {},
  'provider.notFound': {}, 'provider.badField': { field: 'caps' }, 'provider.insecureUrl': { field: 'openai' }, 'provider.keyAgain': {}, 'provider.tooMany': { max: 20 }, 'provider.inUse': { count: 2 }, 'provider.noKey': { provider: 'x' },
  'provider.capDay': { provider: 'x', spent: 2.1, cap: 2, resetsAt: 1700000000000 }, 'provider.capMonth': { provider: 'x', spent: 2.1, cap: 2, resetsAt: 1700000000000 }, 'provider.capNear': { provider: 'x', spent: 1.7, cap: 2, resetsAt: 1700000000000 }, 'provider.capReached': { provider: 'x', spent: 2.1, cap: 2, resetsAt: 1700000000000 }, 'provider.lowBalance': { provider: 'x', left: 1.5, currency: 'USD', threshold: 2 },
  'account.noSignOut': { agent: 'x', command: 'x' }, 'account.single': { agent: 'x' }, 'account.noKey': { agent: 'x' }, 'account.name': { max: 3 }, 'account.max': { max: 3 }, 'account.inUse': { count: 2 },
  // what agents propose, and crews from agent files
  'proposal.agent': {}, 'proposal.body': {}, 'proposal.busy': {}, 'proposal.changed': {}, 'proposal.decided': { state: 'accepted' }, 'proposal.file': { detail: 'x' }, 'proposal.members': {},
  'proposal.mission': {}, 'proposal.noProject': {}, 'proposal.notFound': {}, 'proposal.often': { max: 6 }, 'proposal.template': {}, 'proposal.tooMany': { max: 3 },
  'import.missing': { path: 'x' }, 'import.noLead': { name: 'x' }, 'import.nothing': {}, 'import.outside': {}, 'import.paths': {}, 'import.tooLarge': { path: 'x', max: 3 }, 'capabilities.topic': { topic: 'x' },
  // companies
  'company.text': {}, 'company.required': {}, 'company.tooLong': { max: 3 }, 'company.boolean': {}, 'company.choice': {}, 'company.range': { min: 1, max: 3 },
  'company.projects': {}, 'company.project': {}, 'company.crew': {}, 'company.crewProjects': { crew: 'x' }, 'company.departments': { max: 8 }, 'company.crewTwice': { crew: 'x' },
  'company.nameTaken': { name: 'x' }, 'company.rhythm': {}, 'company.interval': { min: 60 }, 'company.quiet': {}, 'company.ceiling': {}, 'company.limits': {},
  'company.department': {}, 'company.notFound': {}, 'company.tooMany': { max: 3 }, 'company.objectives': { max: 3 }, 'company.departmentUsed': { title: 'x' }, 'company.busy': {},
  'company.noObjective': {}, 'company.noProject': {}, 'company.paused': {}, 'company.planWaits': {}, 'company.cycleOpen': {}, 'company.noPlan': {}, 'company.plan': {},
  'company.noItem': {}, 'company.itemState': { title: 'x', state: 'started' }, 'company.missed': { due: 1700000000000 }, 'crew.inCompany': { name: 'x' }, 'crew.limit.company': { max: 3 },
  quiet: { from: '23:00', to: '07:00' }, 'department.busy': {}, 'limit.day': { max: 4 }, 'limit.agents': { active: 3, max: 3 },
  'usage.reached': { name: 'x', limit: '5h', windowMins: 300 }, 'usage.ceiling': { name: 'x', limit: '', windowMins: 10080, pct: 88, max: 80 }, 'usage.expired': { name: 'x' }, 'usage.missing': { name: 'x' }, 'usage.stale': { name: 'x' },
  'provider.off': { name: 'x' }, 'provider.reached': { name: 'x' }, 'provider.noCap': { name: 'x' }, 'provider.ceiling': { name: 'x', pct: 80, max: 70 },
  'chief.noProject': {}, 'chief.start': { message: 'x' }, 'chief.stopped': {}, 'chief.ended': {}, 'chief.late': { minutes: 45 },
};

test('every code of the contract, in every language, with nothing left unfilled', () => {
  assert.deepEqual([...CODES].sort(), Object.keys(CONTRACT).sort());
  for (let lang = 0; lang < 4; lang++) {
    for (const [code, params] of Object.entries(CONTRACT)) {
      const said = codeText(code, params, tools(lang));
      assert.ok(said, code);
      assert.ok(!/\{\w+\}|undefined|NaN|or_/.test(said), code + ': ' + said);
    }
  }
});

test('a proposal is announced, and answered, in the language of the user', () => {
  const x = tools(1);
  assert.deepEqual(noticeText({ code: 'proposal.crew', params: { id: 'p', name: 'Medidores' }, title: 'ws', body: 'server words' }, x), { title: 'ws', body: 'Propone un equipo: Medidores' });
  assert.equal(noticeText({ code: 'proposal.company', params: { id: 'p', name: 'Taller' }, title: 'ws' }, x).body, 'Propone una empresa: Taller');
  assert.equal(messageText({ code: 'proposal.accepted', params: { name: 'M' }, body: 'b' }, x), 'Propuesta aceptada: «M» ya existe');
  assert.equal(messageText({ code: 'proposal.declinedNote', params: { name: 'M', note: 'Too many.' }, body: 'b' }, x), 'Propuesta rechazada: «M»\nToo many.');
});

test('a cron refusal reads as help', () => {
  assert.equal(codeText('cron.range', CONTRACT['cron.range'], tools(0)), 'Hour must be between 0 and 23, got 25.');
  assert.equal(codeText('cron.never', {}, tools(0)), 'This never runs.');
  assert.equal(codeText('prompt.invalid', { maxBytes: 65536 }, tools(0)), 'Write a prompt of at most 64 KB.');
  assert.match(codeText('missed', CONTRACT.missed, tools(1)), /date\(1700000000000,Europe\/Madrid\).*60m/);
});

test('the server\'s English stands when a code is unknown or incomplete', () => {
  const x = tools(1);
  assert.equal(errorText({ code: 'brand.new', params: {}, message: 'as sent' }, x), 'as sent');
  assert.equal(errorText({ code: 'cron.range', params: { field: 'hour' }, message: 'as sent' }, x), 'as sent');
  assert.equal(errorText({ code: 'cron.range', params: { field: 'second', value: 1, min: 0, max: 1 }, message: 'as sent' }, x), 'as sent');
  assert.equal(errorText({ message: 'no code' }, x), 'no code');
  assert.equal(errorText({ code: 'toString', message: 'as sent' }, x), 'as sent');
  assert.equal(reasonText({ reason: 'free text', reasonCode: null }, x), 'free text');
  assert.equal(reasonText(null, x), '');
});

test('notices are translated; what an agent wrote is not', () => {
  const x = tools(1);
  assert.deepEqual(noticeText({ code: 'message.to_human', params: { name: 'api' }, title: 'Message from api', body: 'Stripe?' }, x), { title: 'Mensaje de api', body: 'Stripe?' });
  assert.equal(noticeText({ code: 'task.review', params: { title: 'T', result: '' }, body: 'A task is waiting for your approval.' }, x).body, 'Una tarea espera tu aprobación.');
  assert.deepEqual(noticeText({ code: 'task.blocked', params: { title: 'T', reason: 'no token' }, body: 'no token' }, x), { title: 'Bloqueada: T', body: 'no token' });
  const run = noticeText({ code: 'automation.skipped', params: { name: 'Nightly', reasonCode: 'limit.concurrent', reasonParams: { max: 1 } }, title: 'Nightly', body: 'x' }, x);
  assert.match(run.body, /^Ejecución omitida\. .*máximo 1/);
  assert.equal(noticeText({ code: 'automation.failed', params: { name: 'N', reasonCode: 'brand.new' } }, x), null);
  assert.equal(noticeText({ title: 'Waiting for you' }, x), null);
});

test('board messages are translated; people\'s words are not', () => {
  const x = tools(2);
  assert.equal(messageText({ code: 'task.approved', params: { title: 'T', note: 'bom' }, body: 'Task x was approved.' }, x), 'Tarefa aprovada: T\nbom');
  assert.equal(messageText({ code: null, body: 'as written' }, x), 'as written');
  assert.equal(messageText({ code: 'task.brandNew', params: { title: 'T' }, body: 'as sent' }, x), 'as sent');
  for (const key of MESSAGE_KEYS) assert.ok(strings[key], key);
});

test('the core\'s notices and failures are said in the user\'s language', () => {
  const x = tools(1);
  assert.deepEqual(noticeText({ code: 'session.waiting', params: { session: 's', workspace: null, detail: '' }, title: 'api', body: 'Waiting for you' }, x), { title: 'api', body: 'Esperando por ti' });
  assert.equal(noticeText({ code: 'session.approval', params: { detail: 'rm -rf build' }, title: 'api' }, x).body, 'Necesita tu aprobación: rm -rf build');
  assert.match(noticeText({ code: 'workspace.createFailed', params: { workspace: 'w', message: 'x', reason: 'workspace.branchExists', reasonParams: { branch: 'main' } }, title: 'w' }, x).body, /rama main ya existe/);
  assert.match(noticeText({ code: 'check.failed', params: { check: 'c', name: 'unit', run: 'r', exitCode: 2 }, title: 't' }, x).body, /«unit» falló \(salida 2\)/);
  assert.equal(noticeText({ code: 'mission.done', params: { title: 'T' }, title: 'x', body: 'summary' }, x).title, 'Misión terminada: T');
  assert.equal(errorText({ code: 'checkpoint.busy', params: {}, message: 'as sent' }, x), 'El agente está trabajando. Espera a que termine o restaura de todos modos.');
});

test('what a company tells is said in the user\'s language', () => {
  const x = tools(1);
  const p = { company: 'c', name: 'Taller', n: 3 };
  assert.deepEqual(noticeText({ code: 'company.plan', params: p, title: 't', body: 'Fix the login' }, x), { title: 'Taller: aprueba el plan del ciclo 3', body: 'Fix the login' });
  assert.match(noticeText({ code: 'company.report', params: { ...p, done: 1, blocked: 0, started: 2, waiting: 0, needs: 1 } }, x).body, /Iniciadas: 2/);
  assert.match(noticeText({ code: 'company.failed', params: { ...p, reason: 'chief.late', minutes: 45, message: 'x' } }, x).body, /45 minutos/);
  const held = { code: 'company.held', body: 'server words', params: { ...p, brakes: [{ code: 'quiet', params: { from: '23:00', to: '07:00' } }] } };
  assert.equal(noticeText(held, x).body, 'Horas de silencio, de 23:00 a 07:00.');
  held.params.brakes.push({ code: 'brand.new', params: {} });
  assert.equal(noticeText(held, x).body, 'server words'); // half a translation would hide a reason
});

test('the notice of the first hour says when and who, and a start the machine refuses is said in its own words', () => {
  const crews = [{ id: 'c1', name: 'Squad', agents: [{ name: 'Bo', at: 5 }, { name: 'Cy', at: 6 }] }, { id: 'c2', name: 'Idle', agents: [] }];
  for (let lang = 0; lang < 4; lang++) {
    const said = noticeText({ code: 'crew.releaseSoon', title: 'x', body: 'y', params: { until: 4, closing: 2, later: 3, crews } }, tools(lang));
    assert.match(said.body, /date\(4,here\).*Squad: Bo \(date\(5,here\)\), Cy \(date\(6,here\)\)\. 3 /);
    assert.doesNotMatch(said.body + said.title, /or_|\{/);
    assert.doesNotMatch(said.body, /Idle/);
  }
  assert.equal(errorText({ code: 'provider.capDay', params: {}, message: 'as sent' }, tools(0)), 'as sent', 'never half a sentence');
});
