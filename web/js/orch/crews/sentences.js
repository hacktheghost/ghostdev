// Every activity type as a sentence. Pure: `x` brings { t, has, taskTitle(id), codeText(code, params) }.
//
// sentence(item) -> { text, detail, mark, tone }: `detail` is what somebody wrote (never
// translated), `mark` the delivery state of a message.

const REASONS = {
  exited: 'or_cwExited', archived: 'or_cwArchived', removed: 'or_cwRemoved', 'create.failed': 'or_cwCreateFailed',
  'interrupted by a server restart': 'or_cwRestart', interrupted: 'or_cwRestart',
  'the mission is finished': 'or_cwFinished', 'the mission failed': 'or_cwFailed',
  'the mission task was deleted': 'or_cwRootDeleted', 'task.deleted': 'or_cwRootDeleted', 'the task was deleted': 'or_cwTaskDeleted',
  'lead.archived': 'or_cwLeadArchived', 'lead.removed': 'or_cwLeadRemoved', 'lead.create.failed': 'or_cwLeadCreate',
};

export function reasonWords(reason, x) {
  if (!reason) return '';
  if (Object.prototype.hasOwnProperty.call(REASONS, reason)) return x.t(REASONS[reason]);
  const by = /^cancelled by (.+)$/.exec(reason);
  return by ? x.t('or_cwBy', { name: by[1] }) : reason;
}

export const REASON_KEYS = [...new Set(Object.values(REASONS)), 'or_cwBy'];

export function refName(ref, x) {
  if (ref === 'human') return x.t('or_cYou');
  if (ref === 'server') return x.t('or_cServer');
  return ref?.name || x.t('or_cSomeone');
}

const BRIEF_KINDS = {
  'crew.task': 'or_cmTask', 'crew.report': 'or_cmReport', 'crew.blocked': 'or_cmBlocked', 'crew.memberLost': 'or_cmLost',
  'crew.approved': 'or_cmApproved', 'crew.denied': 'or_cmDenied', 'crew.cancelled': 'or_cmCancelled',
  'crew.stop': 'or_cmStop', 'crew.resume': 'or_cmResume', 'crew.released': 'or_cmReleased', 'crew.machine': 'or_cmMachine',
};
export const BRIEF_KEYS = Object.values(BRIEF_KINDS);

const STATE_KEY = (s) => 'or_cs_' + (s ? String(s).replace('-', '_') : 'unknown');
const word = (x, key, raw) => (x.has(key) ? x.t(key) : String(raw));

export const RELEASE_RULES = { idle: 'or_crwIdle', mission: 'or_crwMission', ended: 'or_crwEnded', lead: 'or_crwLead', user: 'or_crwUser' };
/** Why an agent was released, in words. */
export const releaseWhy = (rule, x) => (Object.prototype.hasOwnProperty.call(RELEASE_RULES, rule) ? x.t(RELEASE_RULES[rule]) : '');
export const RELEASE_KEYS = Object.values(RELEASE_RULES);

export function sentence(item, x) {
  const e = item.entry;
  const who = (r) => refName(r, x);
  const title = (id, given) => given || x.taskTitle(id) || item.title || x.t('or_cTaskUnknown');
  const out = (text, detail = '', tone = '', mark = null) => ({ text, detail: detail || '', tone, mark });

  switch (e.type) {
    case 'assigned':
      return out(x.t('or_caAssigned', { by: who(e.by), title: e.title, to: who(e.to) }));
    case 'delegated':
    case 'spawned': {
      const text = e.type === 'delegated'
        ? x.t('or_caDelegated', { from: who(e.from), to: who(e.to), title: title(e.task, e.title) })
        : x.t('or_caSpawned', { from: who(e.from), to: who(e.child), title: title(e.task) });
      return out(text, e.brief);
    }
    case 'started':
      return out(x.t(e.restarted ? 'or_caRestarted' : 'or_caStarted', { member: who(e.member) }));
    case 'start-failed':
      return out(x.t('or_caStartFailed', { member: who(e.member) }), e.message, 'error');
    case 'status': {
      const text = x.t('or_caStatus', { from: word(x, 'or_ms_' + e.from, e.from), to: word(x, 'or_ms_' + e.to, e.to), by: who(e.by) });
      return out(text, reasonWords(e.reason, x), e.to === 'failed' ? 'error' : '');
    }
    case 'stopped':
      return out(x.t('or_caStopped', { by: who(e.by) }));
    case 'resumed':
      return out(x.t('or_caResumed', { by: who(e.by) }));
    case 'task': {
      const vars = { title: title(e.task, e.title), by: who(e.by) };
      if (e.to === 'deleted') return out(x.t('or_caTaskDeleted', vars));
      const to = word(x, 'or_st_' + e.to, e.to);
      return out(e.from ? x.t('or_caTaskMoved', { ...vars, from: word(x, 'or_st_' + e.from, e.from), to }) : x.t('or_caTaskMade', { ...vars, to }));
    }
    case 'message': {
      const kind = e.code && BRIEF_KINDS[e.code] ? x.t(BRIEF_KINDS[e.code]) : '';
      const vars = { from: who(e.from), to: who(e.to) };
      return out(kind ? x.t('or_caNotice', { ...vars, kind }) : x.t('or_caMessage', vars), e.text, e.state === 'undeliverable' ? 'error' : '', e.state);
    }
    case 'member-state': {
      const source = e.stateSource === 'screen' || e.stateSource === 'activity' ? ` (${x.t('or_cw_' + e.stateSource)})` : '';
      return out(x.t('or_caState', { member: who(e.member), state: word(x, STATE_KEY(e.state), e.state) }) + source, '', 'quiet');
    }
    case 'tool':
      return out(x.t(e.subagent ? 'or_caToolSub' : 'or_caTool', { member: who(e.member), tool: e.name }), e.summary, 'quiet');
    case 'check':
      return out(x.t(e.state === 'passed' ? 'or_caCheckPassed' : 'or_caCheckFailed', { member: who(e.member), name: e.name }),
        '', e.state === 'passed' ? '' : 'error');
    case 'reported':
      return out(x.t('or_caReported', { member: who(e.member), to: who(e.to) }), e.result);
    case 'approval': {
      if (e.state === 'requested') return out(x.t('or_caRequested', { from: who(e.from), to: who(e.to) }), '', 'attention');
      const vars = { by: who(e.by), title: title(e.task) };
      return out(x.t(e.state === 'granted' ? 'or_caGranted' : 'or_caDenied', vars), e.note);
    }
    case 'refused': {
      const reason = x.codeText(e.reason, e.params) || e.reason;
      return out(x.t('or_caRefused', { member: who(e.member), action: word(x, 'or_cAct_' + e.action, e.action) }), reason, 'error');
    }
    case 'cancelled':
    case 'lost': {
      const vars = { member: who(e.member), title: title(e.task) };
      return out(x.t(e.type === 'lost' ? 'or_caLost' : 'or_caCancelled', vars), reasonWords(e.reason, x), e.type === 'lost' ? 'error' : '');
    }
    case 'released':
      return out(x.t('or_caReleased', { member: who(e.member) }), [releaseWhy(e.rule, x), e.uncommitted ? x.t(e.uncommitted === 1 ? 'or_crDirtyOne' : 'or_crDirty', { n: e.uncommitted }) : ''].filter(Boolean).join(' · '));
    case 'woken':
      return out(x.t('or_caWoken', { member: who(e.member), by: who(e.by) }), x.t(e.how === 'conversation' ? 'or_crwSame' : 'or_crwBriefed'));
    case 'archived':
      return out(x.t('or_caArchived', { member: who(e.member) }), e.branch);
    case 'lead-gone':
      return out(x.t('or_caLeadGone', { member: who(e.member) }), '', 'error');
    default:
      return out(x.t('or_caUnknown', { type: e.type }));
  }
}
