// Server-written text, said in the user's language from its `code` and `params`. Anything that
// cannot be said exactly (unknown code, missing parameter) keeps the server's English.
//
// Pure: `tools` brings { t, has, list, date(ms, zone), span(ms) }, so this runs under node.

import { refusalText } from '../machine/model.js';

const each = (values, x, prefix) => (Array.isArray(values) ? x.list(values.map((v) => (x.has(prefix + v) ? x.t(prefix + v) : String(v)))) : undefined);
const none = () => ({});
const KEPT = { work: 'or_ckpWork', waiting: 'or_ckpWaiting', busy: 'or_ckpBusy', question: 'or_ckpQuestion', message: 'or_ckpMessage', check: 'or_ckpCheck', draft: 'or_ckpDraft', starting: 'or_ckpStarting', lead: 'or_ckpLead', released: 'or_ckpReleased' };
export const KEPT_KEYS = [...Object.values(KEPT), 'or_ckpOther'];
/** Why an agent was not released, by the reason the server gives. */
export const keptKey = (reason) => (Object.prototype.hasOwnProperty.call(KEPT, reason) ? KEPT[reason] : 'or_ckpOther');

const pick = (...names) => (p) => Object.fromEntries(names.map((n) => [n, p[n]]));

// A cron refusal names the part of the expression: minute, hour, day-of-month...
const cron = (...names) => (p, x) => {
  const key = 'or_cf_' + String(p.field || '').replace(/-/g, '_');
  return { field: x.has(key) ? x.t(key) : undefined, ...pick(...names)(p) };
};

const usd = (n) => (typeof n === 'number' ? '$' + n.toFixed(2) : undefined);
const capped = (p, x) => ({ provider: p.provider, spent: usd(p.spent), cap: usd(p.cap), at: p.resetsAt ? x.date(p.resetsAt, undefined) : undefined });

// A usage window by its length, whatever the service calls it.
const windowOf = (p, x) => (p.windowMins >= 10080 ? x.t('or_coWeekly') : p.windowMins ? x.t('or_coWindowOf', { time: x.span(p.windowMins * 60000) }) : p.limit || x.t('or_coWindow'));

// code -> what its sentence needs, ready to read.
const RULES = {
  // why an automation run did not start
  'limit.daily': pick('max', 'hours'),
  'limit.concurrent': pick('max'),
  'limit.global': pick('max'),
  missed: (p, x) => ({
    due: p.due ? x.date(p.due, p.tz || undefined) : undefined,
    grace: p.graceMinutes ? x.span(p.graceMinutes * 60000) : undefined,
  }),
  'project.gone': none,
  'create.failed': pick('message'),
  'workspace.failed': pick('message'),
  // what was wrong with a form
  'trigger.required': none,
  'trigger.type': none,
  'interval.range': pick('min', 'max'),
  'event.on': (p, x) => ({ values: each(p.values, x, 'or_on_') }),
  'filter.object': none,
  'filter.unknown': (p, x) => ({ filter: p.filter, allowed: Array.isArray(p.allowed) ? x.list(p.allowed) : undefined }),
  'filter.text': pick('filter', 'max'),
  'filter.level': (p, x) => ({ values: each(p.values, x, 'or_level_') }),
  'name.invalid': pick('max'),
  'project.required': none,
  'project.unknown': none,
  'agent.required': none,
  'agent.shell': none,
  'prompt.invalid': (p) => ({ max: p.maxBytes ? Math.round(p.maxBytes / 1024) : undefined }),
  'model.invalid': none,
  'base.invalid': none,
  'permission.invalid': (p, x) => ({ values: each(p.values, x, 'perm_') }),
  'enabled.invalid': none,
  'limits.object': none,
  'number.range': pick('min', 'max'),
  'cron.required': none,
  'cron.fields': pick('count'),
  'cron.range': cron('value', 'min', 'max'),
  'cron.number': cron('value'),
  'cron.name': cron('value'),
  'cron.syntax': cron('value'),
  'cron.emptyItem': cron(),
  'cron.backwards': cron('value'),
  'cron.stepNeedsRange': cron('value', 'example'),
  'cron.step': cron('value', 'min', 'max'),
  'cron.never': pick('day'),
  'tz.invalid': none,
  'tz.unknown': pick('tz'),
  'automation.notFound': none,
  'automation.limit': pick('max'),
  'automation.gone': none,
  'automation.notWebhook': none,
  // triggers from outside: the forge and webhooks
  'forge.on': (p, x) => ({ values: Array.isArray(p.values) ? x.list(p.values.map((v) => { const k = 'or_fg_' + String(v).replace(/-/g, '_'); return x.has(k) ? x.t(k) : String(v); })) : undefined }),
  'forge.label': pick('max'),
  'forge.burst': pick('count', 'max'),
  'target.notReady': none,
  'start.failed': pick('message'),
  'webhook.auth': (p, x) => ({ values: each(p.values, x, 'or_wh_auth_') }),
  'webhook.events': pick('max'),
  // preview
  'preview.wsRequired': none,
  'preview.noWorkspace': none,
  'preview.archived': none,
  'preview.port': pick('min', 'max'),
  'preview.portForbidden': pick('port'),
  'preview.notListening': pick('port'),
  'preview.off': none,
  'preview.sameOrigin': none,
  'preview.keepPrefix': none,
  'preview.path': none,
  'preview.embed': none,
  'preview.pick': none,
  'preview.pickEmbed': none,
  'preview.pickOrigin': none,
  'preview.needsSession': none,
  // the built-in sign-in
  'auth.required': none, 'auth.invalid': none, 'auth.notConfigured': none, 'auth.off': none,
  'auth.proxyRequired': none, 'auth.proxyName': none, 'auth.notAdded': pick('user'),
  'auth.throttled': pick('seconds'),
  // crews, missions, tasks and messages (every orchestration refusal has a code)
  'check.blocking': (p, x) => ({ checks: Array.isArray(p.checks) ? x.list(p.checks) : undefined }),
  'field.required': pick('field'), 'field.type': pick('field'), 'field.tooLong': pick('field', 'max'), 'field.ids': pick('field', 'max'),
  'request.invalidJson': none, 'request.tooLarge': none, 'request.failed': pick('message'),
  'project.notFound': none, 'workspace.notFound': none, 'workspace.archived': pick('name'), 'workspace.noProject': none,
  'workspace.ambiguous': pick('to'), 'peer.notFound': pick('to'), 'agent.invalid': pick('agent', 'message'), 'agent.auth': none,
  'agent.notLocal': none, 'agent.workspaceGone': none,
  'task.notFound': none, 'task.conflict': none, 'task.selfDependency': none, 'task.cycle': none, 'task.boardFull': pick('max'),
  'task.closed': pick('status'), 'task.needsApproval': none, 'task.claimed': pick('name'), 'task.otherWorkspace': none,
  'task.notAssignee': none, 'task.notClaimed': none, 'task.notReview': none, 'task.mission': none,
  'message.rate': pick('retryAfter'), 'message.full': pick('name', 'max'), 'message.noRecipients': none,
  'crew.text': none, 'crew.required': none, 'crew.tooLong': pick('max'), 'crew.boolean': none, 'crew.member': none,
  'crew.nameReserved': pick('name'), 'crew.permission': none, 'crew.agent': pick('agent', 'message'), 'crew.members': pick('max'),
  'crew.nameTaken': pick('name'), 'crew.lead': none, 'crew.projects': none, 'crew.project': none, 'crew.limits': none,
  'crew.range': pick('min', 'max'), 'crew.notFound': none, 'crew.tooMany': pick('max'), 'crew.busy': none,
  'mission.notFound': none, 'mission.gate': none, 'mission.notRunning': none, 'mission.notStopped': none, 'mission.done': none,
  'mission.noLead': none, 'mission.running': none, 'mission.stopped': none, 'mission.closed': none,
  'crew.paused': none, 'crew.gone': none, 'crew.notInProject': none, 'crew.taskStatus': none, 'crew.inMission': none,
  'crew.claimed': none, 'crew.dependencies': none, 'crew.notPending': none,
  'crew.noMission': none, 'crew.cannotSpawn': none, 'crew.limit.active': pick('max'), 'crew.limit.global': pick('max'),
  'crew.limit.depth': pick('max'), 'crew.limit.spawns': pick('max'), 'crew.limit.tasks': pick('max'), 'crew.duplicate': none,
  'crew.self': none, 'crew.loop': pick('name'), 'crew.noTask': none, 'crew.uncommitted': pick('count'),
  'crew.openDelegations': none, 'crew.noRecipients': none, 'crew.memberGone': none, 'crew.noMember': pick('to'),
  'crew.rate': pick('retryAfter'), 'crew.release': none, 'crew.releaseRate': pick('retryAfter'), 'crew.releaseWhich': none, 'crew.notLead': none,
  'crew.notStarted': none, 'crew.awake': pick('name'), 'message.released': pick('name'), 'session.badList': pick('max'),
  'crew.stillNeeded': (p, x) => ({ name: p.name, why: x.t(keptKey(p.reason)) }),
  // the core: files, sessions, agents, workspaces, projects, git, downloads, checks, checkpoints
  'message.toHuman': none,
  'message.idsRequired': none,
  'files.disabled': none,
  'files.readOnly': none,
  'files.fetchDisabled': none,
  'server.internal': none,
  'request.aborted': none,
  'request.crossSite': none,
  'request.header': none,
  'request.notFound': none,
  'request.method': none,
  'request.tooManyStreams': none,
  'session.badName': none,
  'session.tmuxUnavailable': none,
  'session.backendUnavailable': none,
  'session.notFound': none,
  'session.tmuxFailed': none,
  'session.exists': none,
  'session.badText': none,
  'session.badKey': none,
  'session.renameFailed': none,
  'session.workspaceRename': none,
  'session.startFailed': pick('detail'),
  'session.restoreFailed': pick('agent', 'message'),
  'session.unregistered': none,
  'restore.fixed': none,
  'restore.badSetting': pick('field'),
  'relay.off': none,
  'relay.offline': none,
  'relay.fromPhone': none,
  'relay.notFound': none,
  'relay.upstream': none,
  'relay.closed': none,
  'relay.paired': pick('device'),
  'agent.command': none,
  'agent.promptArg': none,
  'agent.modelArg': none,
  'agent.detect': none,
  'agent.promptType': none,
  'agent.model': none,
  'agent.unknown': none,
  'agentSetup.action': none,
  'agentSetup.tooMany': none,
  'agentSetup.noCommand': pick('agent'),
  'agent.id': none,
  'agent.builtin': none,
  'agent.builtinRemove': none,
  'agent.list': pick('field', 'max'),
  'agent.name': pick('max'),
  'agent.promptTooLong': pick('maxKb'),
  'agent.noPrompt': pick('agent'),
  'agent.stdinUnsupported': pick('agent'),
  'agent.batchArgument': pick('agent', 'command'),
  'agent.commandTooLong': pick('agent', 'max'),
  'agent.noModel': pick('agent'),
  'agent.noResume': pick('agent'),
  'agent.noPermissionMode': pick('agent', 'permission'),
  'agent.permission': (p, x) => ({ values: Array.isArray(p.values) ? x.list(p.values) : undefined }),
  'agent.notInstalled': pick('agent', 'command'),
  'agent.tooMany': pick('max'),
  'agent.notFound': none,
  'workspace.worktreesOutside': none,
  'workspace.noParent': none,
  'workspace.looseArchive': none,
  'workspace.noCommits': none,
  'workspace.badBranch': none,
  'workspace.notFailed': none,
  'workspace.ownParent': none,
  'workspace.restoreFirst': none,
  'workspace.creating': none,
  'workspace.folderMissing': none,
  'workspace.notArchived': none,
  'workspace.folderInUse': none,
  'workspace.notCreated': none,
  'workspace.tmuxUser': none,
  'workspace.setupClosed': none,
  'workspace.locked': none,
  'workspace.submodules': none,
  'workspace.branchExists': pick('branch'),
  'workspace.branchGone': pick('branch'),
  'workspace.branchInUse': pick('branch'),
  'workspace.protectedBranch': pick('branch'),
  'workspace.kind': (p, x) => ({ values: Array.isArray(p.values) ? x.list(p.values) : undefined }),
  'workspace.noBase': pick('base'),
  'workspace.baseGone': pick('base'),
  'workspace.inUse': pick('kind'),
  'workspace.noteTooLong': pick('max'),
  'workspace.setupFailed': pick('status'),
  'workspace.folderExists': pick('path'),
  'workspace.unsaved': pick('branch', 'dirty', 'commits'),
  'workspace.removeFailed': pick('detail'),
  'workspace.createFailed': pick('message'),
  'workspace.interrupted': pick('step'),
  'project.isWorkspace': none,
  'project.notRepo': none,
  'project.exists': pick('name'),
  'project.otherOwner': pick('path'),
  'project.bare': pick('path'),
  'project.initFailed': pick('detail'),
  // a path somebody typed, and the allowed folders
  'folder.outside': (p, x) => ({ path: p.path, allowed: Array.isArray(p.allowed) ? x.list(p.allowed) : undefined }),
  'folder.notFound': pick('path'),
  'folder.notDirectory': pick('path'),
  'folder.denied': pick('path'),
  'browse.slow': pick('path'),
  'browse.failed': pick('path', 'detail'),
  'browse.limited': pick('path'),
  'root.system': pick('path'),
  'root.otherHome': pick('path'),
  'root.state': pick('path'),
  'root.secrets': pick('path'),
  'root.covered': pick('path', 'root'),
  'root.tooMany': pick('max'),
  'root.moved': pick('path'),
  'root.notFound': none,
  'root.fromConfig': none,
  'root.fromPhone': none,
  'root.fromAgent': none,
  'root.needsSession': none,
  'root.inUse': (p, x) => ({ names: Array.isArray(p.names) ? x.list(p.names) : undefined }),
  'root.holdsWorktrees': none,
  'project.notRoot': pick('root'),
  'project.noBase': pick('base'),
  'project.setup': pick('max'),
  'project.hasWorkspaces': pick('count'),
  'git.notInstalled': none,
  'git.timeout': pick('command'),
  'git.failed': pick('command'),
  'fetch.badUrl': none,
  'fetch.protocol': none,
  'fetch.notAllowed': none,
  'fetch.badRedirect': none,
  'fetch.timeout': none,
  'fetch.redirects': pick('max'),
  'fetch.status': pick('status'),
  'fetch.failed': pick('detail'),
  'fs.notFound': none,
  'fs.exists': none,
  'fs.notEmpty': none,
  'fs.notDirectory': none,
  'fs.private': none,
  // accounts of the AI services
  'account.notFound': none,
  'account.noFlow': none,
  'account.isKey': none,
  'account.tooMany': none,
  'account.mode': none,
  'account.nameTaken': none,
  'account.default': none,
  'account.badKey': none,
  'account.noSignOut': pick('agent', 'command'),
  'account.single': pick('agent'),
  'account.noKey': pick('agent'),
  'account.name': pick('max'),
  'account.max': pick('max'),
  'account.inUse': pick('count'),
  // model providers
  'provider.notFound': none,
  'provider.badField': (p, x) => ({ field: x.has('or_pf_' + p.field) ? x.t('or_pf_' + p.field) : undefined }),
  'provider.insecureUrl': none,
  'provider.keyAgain': none,
  'provider.tooMany': pick('max'),
  'provider.inUse': pick('count'),
  'provider.noKey': pick('provider'),
  'provider.capDay': capped,
  'provider.capMonth': capped,
  'provider.capNear': capped,
  'provider.capReached': capped,
  'provider.lowBalance': (p) => ({ provider: p.provider, left: typeof p.left === 'number' ? `${p.left.toFixed(2)} ${p.currency || ''}`.trim() : undefined, threshold: p.threshold }),
  'fs.isDirectory': none,
  'fs.denied': none,
  'fs.readOnly': none,
  'fs.noSpace': none,
  'fs.nameTooLong': none,
  'fs.invalid': none,
  'fs.loop': none,
  'fs.tooLarge': none,
  'fs.aborted': none,
  'fs.folderExists': none,
  'fs.tooManyNames': none,
  'fs.content': none,
  'fs.badPath': none,
  'fs.notFile': none,
  'fs.intoItself': none,
  'fs.brokenLink': none,
  'fs.outsideRoot': none,
  'fs.rootGone': none,
  'fs.isRoot': none,
  'fs.pathRequired': none,
  'fs.folderNotFound': none,
  'fs.badName': none,
  'name.required': none,
  'name.control': none,
  'name.tooLong': pick('max'),
  'name.tooMany': pick('name'),
  'timeline.wsRequired': none,
  'timeline.session': none,
  'check.wsRequired': none,
  'check.none': none,
  'check.limit': pick('max'),
  'check.duplicate': pick('name'),
  'check.notFound': none,
  'check.notActive': none,
  'check.noProject': none,
  'check.notReady': pick('status'),
  'check.noRun': none,
  'check.failed': pick('name', 'exitCode'),
  'checkpoint.wsRequired': none,
  'checkpoint.noGit': none,
  'checkpoint.tooMany': none,
  'checkpoint.paths': none,
  'checkpoint.label': none,
  'checkpoint.busy': none,
  'checkpoint.notReady': pick('status'),
  'checkpoint.notFound': none,
  'checkpoint.inProgress': pick('operation'),
  // companies: what was wrong with a form or a request
  // what agents propose, and crews from agent files
  'proposal.agent': none, 'proposal.body': none, 'proposal.busy': none, 'proposal.changed': none, 'proposal.decided': none, 'proposal.file': pick('detail'),
  'proposal.members': none, 'proposal.mission': none, 'proposal.noProject': none, 'proposal.notFound': none, 'proposal.often': pick('max'), 'proposal.template': none, 'proposal.tooMany': pick('max'),
  'import.missing': pick('path'), 'import.noLead': pick('name'), 'import.nothing': none, 'import.outside': none, 'import.paths': none, 'import.tooLarge': pick('path', 'max'), 'capabilities.topic': none,
  'company.text': none, 'company.required': none, 'company.tooLong': pick('max'), 'company.boolean': none, 'company.choice': none,
  'company.range': pick('min', 'max'), 'company.projects': none, 'company.project': none, 'company.crew': none, 'company.crewProjects': pick('crew'),
  'company.departments': pick('max'), 'company.crewTwice': pick('crew'), 'company.nameTaken': pick('name'), 'company.rhythm': none,
  'company.interval': pick('min'), 'company.quiet': none, 'company.ceiling': none, 'company.limits': none, 'company.department': none,
  'company.notFound': none, 'company.tooMany': pick('max'), 'company.objectives': pick('max'), 'company.departmentUsed': pick('title'),
  'company.busy': none, 'company.noObjective': none, 'company.noProject': none, 'company.paused': none, 'company.planWaits': none,
  'company.cycleOpen': none, 'company.noPlan': none, 'company.plan': none, 'company.noItem': none, 'company.itemState': pick('title'),
  'company.missed': (p, x) => ({ due: p.due ? x.date(p.due, undefined) : undefined }),
  'crew.inCompany': pick('name'), 'crew.limit.company': pick('max'),
  // companies: what holds work back, and why a chief gave no plan
  quiet: pick('from', 'to'), 'department.busy': none, 'limit.day': pick('max'), 'limit.agents': pick('active', 'max'),
  'usage.reached': (p, x) => ({ name: p.name, limit: windowOf(p, x) }), 'usage.ceiling': (p, x) => ({ name: p.name, pct: p.pct, max: p.max, limit: windowOf(p, x) }),
  'usage.expired': pick('name'), 'usage.missing': pick('name'), 'usage.stale': pick('name'),
  'provider.off': pick('name'), 'provider.reached': pick('name'), 'provider.noCap': pick('name'), 'provider.ceiling': pick('name', 'pct', 'max'),
  'chief.noProject': none, 'chief.start': pick('message'), 'chief.stopped': none, 'chief.ended': none, 'chief.late': pick('minutes'),
};
export const CODES = Object.keys(RULES);
export const keyOf = (code) => 'or_c_' + code.replace(/\./g, '_');

/** The sentence for a code, or null when it cannot be said. */
export function codeText(code, params, x) {
  const rule = code && Object.prototype.hasOwnProperty.call(RULES, code) ? RULES[code] : null;
  if (!rule) return null;
  let key = keyOf(code);
  let vars = rule(params || {}, x);
  // "never runs" has a form without a day.
  if (code === 'cron.never' && vars.day === undefined) {
    key += '_ever';
    vars = {};
  }
  if (!x.has(key) || Object.values(vars).some((v) => v === undefined || v === null)) return null;
  return x.t(key, vars);
}

/** An API error: { code, params, message }. */
export const errorText = (e, x) => codeText(e?.code, e?.params, x) || refusalText(e, x) || e?.message || String(e);

/** The translated sentence for an error's code, or null. */
export const knownText = (e, x) => codeText(e?.code, e?.params, x);

/** Why a run was skipped or failed: { reasonCode, reasonParams, reason }. */
export const reasonText = (run, x) => codeText(run?.reasonCode, run?.reasonParams, x) || run?.reason || '';

function companyNotice(n, p, x, say) {
  if (n.code === 'company.plan') return say(x.t('or_nCoPlan', { name: p.name, n: p.n }));
  if (n.code === 'company.failed') return say(x.t('or_nCoFailed', { name: p.name, n: p.n }), codeText(p.reason, p, x));
  if (n.code === 'company.held') {
    const why = (p.brakes || []).map((b) => refusalText(b, x) || codeText(b.code, b.params, x));
    return say(x.t('or_nCoHeld', { name: p.name, n: p.n }), why.length && why.every(Boolean) ? why.join(' ') : undefined);
  }
  if (n.code !== 'company.report' && n.code !== 'company.digest') return null;
  const title = n.code === 'company.report' ? x.t('or_nCoReport', { name: p.name, n: p.n }) : x.t('or_nCoDigest', { name: p.name });
  return say(title, x.t('or_nCoCounts', { done: p.done, blocked: p.blocked, started: p.started, waiting: p.waiting, needs: p.needs }));
}

/** An inbox notice the server wrote: { title, body }, or null to show it as it came. */
export function noticeText(n, x) {
  const p = n?.params;
  if (!p) return null;
  const say = (title, body) => ({ title: title ?? n.title, body: body ?? n.body });
  if (n.code === 'message.to_human' && p.name) return say(x.t('or_nMessageFrom', { name: p.name }));
  // The body of these three is what the agent wrote; only the server's own words are translated.
  if (n.code === 'task.review' && p.title) return say(x.t('or_nReview', { title: p.title }), p.result || x.t('or_nReviewBody'));
  if (n.code === 'task.blocked' && p.title) return say(x.t('or_nBlocked', { title: p.title }), p.reason || n.body);
  if (n.code === 'automation.skipped' || n.code === 'automation.failed') {
    const reason = codeText(p.reasonCode, p.reasonParams, x);
    if (!reason) return null;
    return say(p.name, x.t(n.code === 'automation.skipped' ? 'or_nRunSkipped' : 'or_nRunFailed', { reason }));
  }
  if (n.code === 'automation.pollFailed' && p.name && p.message) return say(p.name, x.t('or_fgFailing', { message: p.message }));
  const crew = { 'crew.approve': 'or_nApprove', 'mission.done': 'or_nMissionDone', 'mission.failed': 'or_nMissionFailed', 'mission.leadGone': 'or_nLeadGone' };
  if (Object.prototype.hasOwnProperty.call(crew, n.code) && p.title) {
    const vars = { title: p.title, from: p.from, to: p.to };
    if (n.code === 'crew.approve') return p.from && p.to ? say(x.t(crew[n.code], vars), x.t('or_nApproveBody', vars)) : null;
    return say(x.t(crew[n.code], vars), n.body);
  }
  if (n.code === 'crew.releaseSoon' && p.until) {
    const due = (p.crews || []).filter((c) => c.agents.length).map((c) => `${c.name}: ${x.list(c.agents.map((a) => x.t('or_fiAt', { name: a.name, time: x.date(a.at, undefined) })))}.`);
    return say(x.t('or_fiTitle'), [x.t('or_nReleaseSoon', { time: x.date(p.until, undefined) }), ...due,
      p.later ? x.t(p.later === 1 ? 'or_fiLaterOne' : 'or_fiLater', { n: p.later }) + '.' : ''].filter(Boolean).join(' '));
  }
  if (/^company\./.test(n.code || '') && p.name) return companyNotice(n, p, x, say);
  // Core notices: the title stays (a workspace or session name); `detail` is the agent's own words.
  if (/^session\.(waiting|approval|question|error|finished)$/.test(n.code)) {
    const phrase = x.t('or_n_' + n.code.replace('.', '_'));
    return say(undefined, p.detail ? `${phrase}: ${p.detail}` : phrase);
  }
  if (n.code === 'workspace.createFailed' || n.code === 'session.restoreFailed') {
    const reason = codeText(p.reason, p.reasonParams, x);
    const body = n.code === 'session.restoreFailed' ? codeText(n.code, reason ? { ...p, message: reason } : p, x) : reason || codeText(n.code, p, x);
    return body ? say(undefined, body) : null;
  }
  if (n.code === 'proposal.crew' || n.code === 'proposal.company') return say(undefined, x.t(n.code === 'proposal.crew' ? 'pr_nCrew' : 'pr_nCompany', { name: p.name }));
  if (n.code === 'workspace.interrupted' || n.code === 'check.failed' || /^provider\./.test(n.code)) {
    const body = codeText(n.code, p, x);
    return body ? say(undefined, body) : null;
  }
  return null;
}

const MESSAGES = {
  'task.assigned': 'or_mAssigned',
  'task.claimed': 'or_mClaimed',
  'task.ready': 'or_mReady',
  'task.approved': 'or_mApproved',
  'task.rejected': 'or_mRejected',
  'crew.task': 'or_mcTask',
  'crew.report': 'or_mcReport',
  'crew.blocked': 'or_mcBlocked',
  'crew.memberLost': 'or_mcLost',
  'crew.approved': 'or_mcApproved',
  'crew.denied': 'or_mcDenied',
  'crew.cancelled': 'or_mcCancelled',
  'crew.stop': 'or_mcStop',
  'crew.resume': 'or_mcResume',
  'crew.machine': 'or_mcMachine',
  'crew.budgetNear': 'or_mcBudgetNear',
  'crew.budgetReached': 'or_mcBudgetReached',
};
const PROPOSALS = { 'proposal.accepted': 'pr_mAccepted', 'proposal.acceptedMission': 'pr_mAcceptedMission', 'proposal.declined': 'pr_mDeclined', 'proposal.declinedNote': 'pr_mDeclined' };
export const MESSAGE_KEYS = [...Object.values(MESSAGES), 'or_mcReleased', 'or_mcReleasedDirty'];

/** What a message says: a board notice in the user's language, anyone's own words as written. */
export function messageText(m, x) {
  if (m?.code === 'crew.released' && m.params?.names) {
    return x.t('or_mcReleased', { names: m.params.names }) + (m.params.uncommitted ? '\n' + x.t('or_mcReleasedDirty', { list: m.params.uncommitted }) : '');
  }
  if (m?.params?.name && Object.prototype.hasOwnProperty.call(PROPOSALS, m.code)) return x.t(PROPOSALS[m.code], { name: m.params.name, title: m.params.title || '' }) + (m.params.note ? '\n' + m.params.note : '');
  const key = m?.code && Object.prototype.hasOwnProperty.call(MESSAGES, m.code) ? MESSAGES[m.code] : null;
  const p = m?.params;
  if (key && p?.provider) return x.t(key, { provider: p.provider, spent: usd(p.spent), cap: usd(p.cap) });
  if (!key || !p?.title) return m?.body || '';
  // What somebody wrote follows the server's sentence, untranslated.
  const own = p.note || p.result || (m.code === 'crew.blocked' ? p.reason : '');
  return x.t(key, { title: p.title, name: p.name || '', from: p.from || '' }) + (own ? '\n' + own : '');
}
