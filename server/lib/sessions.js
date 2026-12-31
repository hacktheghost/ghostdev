'use strict';
// The /sessions snapshot: tmux sessions, each with what its agent (or Claude) is doing.
const P = require('path');
const { HttpError } = require('./http');
const { cached, logLimited } = require('./util');
const { QUIET_MS, analyzePane, createScreens, createActivity } = require('./detect');
const { checkName, PROBE_PREFIX } = require('./terminal');
const { SESSION_RE } = require('./launches');
const { typingHazard } = require('./typing-guard');
const { readScreen } = require('./agent-traits');
const { readNotice, answerable } = require('./blocking-notice');

const HOOK_STALE_MS = 10 * 60 * 1000;
const DIALOG_MS = 1500;    // time for a permission dialog to appear on screen
const STARTUP_MS = 30000;  // an agent still starting up is not "waiting for you"
const LOOK_MS = 5000;      // how often the screen of an agent with hooks is looked at for a notice
const ANSWER_MS = 10000;   // between two answers to a notice that is still there; ANSWERS at most
const ANSWERS = 2;
const TYPING_MS = 3000;    // recent output in an attached session: somebody may be typing

const running = (record) => !!record && record.argc > 0 && record.exitCode === null && record.agent !== 'shell';

// Hooks win over the screen, except when they are visibly out of date.
function claudeState(hook, screen, now) {
  const seen = screen ? analyzePane(screen.text) : null;
  if (!hook) return { state: seen ? seen.state : 'busy', source: 'screen', detail: '' };
  const answered = hook.state === 'perms' && now - hook.at > DIALOG_MS && seen && seen.box && seen.state !== 'perms';
  const stale = now - hook.at > HOOK_STALE_MS && seen && seen.state !== hook.state && !(hook.state === 'shell');
  if (answered || stale) return { state: seen.state, source: 'screen', detail: '' };
  return { state: hook.state, source: 'hooks', detail: hook.detail, asked: !!hook.asked };
}

// An agent without hooks. `log` is what its own record says (agent-logs.js), `seen` what its
// screen says (readScreen), `moving` whether the screen changed in the last seconds. A dialog is
// only ever on the screen; anything else the record knows better.
function plainState({ log, seen, moving, now = Date.now() }) {
  if (seen && seen.asks && !(moving && !(log && log.state === 'busy'))) {
    return { state: 'perms', source: 'screen', detail: seen.asks, asked: false, limit: false };
  }
  // A record that stopped in the middle of a turn, over a screen that stands still: it is stale.
  const stale = log && log.state === 'busy' && !moving && !(seen && seen.busy) && now - (log.at || 0) > HOOK_STALE_MS;
  if (log && !stale) return { state: log.state, source: 'log', detail: log.detail, asked: !!log.asked, quiet: !!log.quiet, limit: !!log.limit };
  const limit = !!(seen && seen.limit);
  if (seen && seen.busy) return { state: 'busy', source: 'activity', detail: '', limit: false, sure: true };
  return { state: moving ? 'busy' : 'input', source: 'activity', detail: '', limit, limitText: limit ? seen.limitText : null };
}

// What a session wants from the user. Only a dialog or a question needs them; a turn that ended
// is just finished, and an idle agent that never had a turn (or was interrupted) is neither.
function attentionOf(state, finished) {
  if (state === 'perms') return 'needs-you';
  if (state === 'error') return 'error';
  return state === 'done' || (state === 'input' && finished) ? 'finished' : null;
}

// How an agent that is no longer running ended.
function exitState(record) {
  if (record.exitCode === 0 && record.detect === 'claude-hooks') return { state: 'shell', source: 'hooks', detail: '' };
  if (record.exitCode === 0) return { state: 'done', source: 'activity', detail: '' };
  if (record.exitCode === 130) return { state: 'shell', source: 'activity', detail: '' }; // the user's Ctrl+C
  return { state: 'error', source: 'activity', detail: `exit status ${record.exitCode}` };
}

// `inspector` (inspector.js) finds Claude in the panes of sessions that were not started here.
// `changed()` is called after an action that alters the list, so that clients hear soon.
function createSessions({ tmux, inspector, launches, hooks, tracker, workspaces, fileChanges, changed, quietFinish = () => false, handedOver = () => false, needsUser = () => null, unattended = () => false, noticeAnswered = () => {},
  observe = async () => {}, closing = () => {}, quitOf = () => null, agentLogs = null, screenOf = () => null, onPrompt = () => {}, onLimit = () => {}, limitOf = () => null, frozenOf = () => null, closed = () => {} }) {
  const screens = createScreens(tmux.captureMany);
  const activity = createActivity();
  const looks = new Map(); // session -> { at, seen, text }: the last look for a notice, and what it was
  const answers = new Map(); // session -> { at, n } of the notices answered here
  const wasWorking = new Map(); // session -> its screen said it was working

  // Which pane speaks for a session, and whether its screen has to be read.
  async function plan(session, now) {
    let record = launches.get(session.name);
    if (record && record.created && session.created * 1000 > record.created + 15000) record = undefined;
    const agentPane = running(record) ? session.panes.find((p) => p.id === record.paneId) : undefined;
    const item = { session, record, agentPane, claudePane: null, wanted: null };

    if (agentPane && record.detect !== 'claude-hooks') item.wanted = agentPane;
    else if (agentPane) {
      item.claudePane = agentPane;
      const hook = hooks.get(session.name);
      if (!hook || hook.state === 'perms' || now - hook.at > HOOK_STALE_MS) item.wanted = agentPane;
      // No hook tells of a notice that stops Claude Code in the middle of a turn, or before its
      // first one. (Not by the output that stops: the notice of 2.1.358 redraws a line above it.)
      item.mayBlock = !hook || hook.state === 'busy' || (hook.state === 'input' && !!record.prompted && !record.turned);
      if (item.mayBlock && !item.wanted) {
        const look = looks.get(session.name);
        if (!look || look.seen || now - look.at >= LOOK_MS) { item.wanted = agentPane; looks.set(session.name, { at: now, seen: false }); }
      }
    } else {
      for (const pane of session.panes) {
        if (await inspector.hasClaude(pane)) { item.claudePane = item.wanted = pane; break; }
      }
    }
    return item;
  }

  function judge(item, now) {
    const { session, record, agentPane, claudePane, wanted } = item;
    const screen = wanted && screens.get(wanted.id);
    if (agentPane && record.detect !== 'claude-hooks') {
      if (screen) activity.observe(agentPane, screen, now);
      const verdict = plainState({
        log: agentLogs && agentLogs.get(session.name), seen: screen ? readScreen(screenOf(record.agent), screen.text) : null,
        moving: activity.busy(agentPane.id, now), now
      });
      // Agents that only say on screen that they work: the first sight of it is the start of a turn.
      if (verdict.sure && !wasWorking.get(session.name)) onPrompt(session.name);
      if (verdict.source !== 'screen') wasWorking.set(session.name, !!verdict.sure);
      const notice = screen && verdict.state !== 'perms' && !activity.busy(agentPane.id, now) && readNotice(screen.text, { claude: false });
      return notice ? blocked(notice) : verdict;
    }
    if (agentPane) {
      const notice = item.mayBlock && screen ? readNotice(screen.text, { startup: !hooks.get(session.name) && !record.turned }) : null;
      if (notice) looks.set(session.name, { at: now, seen: true });
      return notice ? blocked(notice) : claudeState(hooks.get(session.name), screen, now);
    }
    if (claudePane) return claudeState(null, screen, now);
    if (record && record.argc > 0 && record.exitCode !== null) return exitState(record);
    return { state: 'shell', source: 'screen', detail: '' };
  }

  const blocked = (notice) => ({ state: 'perms', source: 'screen', detail: notice.detail, asked: false, limit: false, notice });

  // A notice that only informs, in a session nobody attends: ENTER, once it is read again, and only
  // while nobody is typing there. Everything else waits for the user.
  async function answerNotice({ session, record, agentPane }, notice, now) {
    if (!agentPane || !answerable(notice, now) || !unattended(record)) return;
    const before = answers.get(session.name);
    if (before && (before.n >= ANSWERS || now - before.at < ANSWER_MS)) return;
    if (frozenOf(session.name) || (session.windows > 1) || session.panes.length > 1) return;
    answers.set(session.name, { at: now, n: before ? before.n + 1 : 1 });
    const text = (await tmux.captureMany([agentPane.id])).get(agentPane.id);
    const still = text === undefined ? null : readNotice(text, { claude: record.detect === 'claude-hooks' });
    if (!still || still.id !== notice.id) return;
    await tmux.send({ s: session.name, enter: true });
    if (!before) noticeAnswered(record, still);
    changed();
  }

  function workspaceOf(name, record) {
    if (record) return record.workspaceId;
    const m = SESSION_RE.exec(name);
    return m && workspaces.has(m[1]) ? m[1] : null;
  }

  // Hooks report changed files themselves; elsewhere output that stops is the sign of it.
  function watchOutput({ session, record, agentPane }, now) {
    if (hooks.get(session.name)) return fileChanges.forget(session.name);
    const workspaceId = workspaceOf(session.name, record);
    if (!workspaceId) return;
    const printing = agentPane && record.detect !== 'claude-hooks'
      ? activity.busy(agentPane.id, now)
      : session.panes.some((p) => now - p.outputAt * 1000 < QUIET_MS);
    fileChanges.output(session.name, workspaceId, printing);
  }

  function annotate(item, now) {
    const { session, record, agentPane, claudePane } = item;
    const verdict = judge(item, now);
    // A quota stop on screen: the service's own usage view hears the sentence.
    if (verdict.limit && record) onLimit(record, verdict.limitText || '');
    const workspaceId = workspaceOf(session.name, record);
    // Before the first hook, the screen of a starting Claude flickers between states.
    const hook = agentPane && hooks.get(session.name);
    const starting = !!record && record.detect === 'claude-hooks' && !hooks.get(session.name) && now - record.created < STARTUP_MS;
    const since = tracker.observe(session.name, Object.assign({
      created: session.created, workspaceId, quietFirst: !!record && !record.prompted
    }, verdict, { quiet: !!verdict.quiet || (starting && verdict.state === 'input') }), now);
    if (verdict.notice) answerNotice(item, verdict.notice, now).catch((e) => logLimited('notice', e));
    const { panes, ...info } = session;
    const owed = verdict.state === 'perms' ? null : needsUser(session.name); // a dialog comes first
    if (agentPane) info.cmd = P.basename(record.command);
    const frozen = frozenOf(session.name);
    if (frozen) info.frozen = frozen; // { by: 'guard' | 'user', at }: stopped while the machine is short
    if (record && record.was) info.was = record.was; // the names it had before a restart: tabs follow it
    return Object.assign(info, {
      claude: verdict.state === 'done' || verdict.state === 'error' ? 'input' : verdict.state,
      since,
      workspaceId,
      agent: record && (record.agent !== 'shell' || !claudePane) ? record.agent : claudePane ? 'claude' : null,
      model: (record && record.model) || null, // as it was started; `usage.model` is the present one
      state: verdict.state,
      source: verdict.source,
      detail: owed ? owed.detail : verdict.detail || '',
      attention: owed ? 'needs-you' : attentionOf(verdict.state, tracker.finished(session.name)),
      asked: !!owed || (verdict.state === 'perms' && !!verdict.asked),
      waitingFor: owed ? owed.kind : null, // 'files'
      notice: verdict.notice ? { text: verdict.notice.text, id: verdict.notice.id } : null, // what its CLI shows and waits on (blocking-notice.js)
      // The turn ended because the account or model ran out: { resetsAt, pct?, exhausted? } or null.
      limit: verdict.limit || (hook && hook.limit && verdict.source === 'hooks') ? Object.assign({ resetsAt: null }, limitOf(record)) : null,
      quietFinish: quietFinish(session.name, workspaceId),
      handedOver: handedOver(session.name),
      background: (hook && hook.background) || 0,
      usage: (record && record.usage) || logUsage(session.name)
    });
  }

  // Context and model of an agent that writes them down. It does not know what a turn cost.
  function logUsage(name) {
    const seen = agentLogs && agentLogs.get(name);
    return seen && (seen.contextPct !== null || seen.model) ? { contextPct: seen.contextPct, costUsd: null, model: seen.model } : null;
  }

  const snapshot = cached(300, async () => {
    const raw = (await tmux.list()).filter((s) => !s.name.startsWith(PROBE_PREFIX));
    await launches.refreshExits();
    // Before the list goes anywhere: what is missing from it may have been lost (restore.js).
    await observe(raw).catch((e) => logLimited('restore', e));
    const now = Date.now();
    const items = await Promise.all(raw.map((s) => plan(s, now)));
    await screens.refresh(items.map((i) => i.wanted).filter(Boolean));
    if (agentLogs) await agentLogs.refresh(items.filter((i) => i.agentPane && i.record.detect !== 'claude-hooks').map((i) => i.record));
    const list = items.map((item) => annotate(item, now));

    const names = new Set(raw.map((s) => s.name));
    const paneIds = new Set(raw.flatMap((s) => s.panes.map((p) => p.id)));
    tracker.prune(names);
    hooks.prune(names);
    inspector.prune(new Set(raw.flatMap((s) => s.panes.map((p) => p.pid))));
    screens.prune(paneIds);
    activity.prune(paneIds);
    if (agentLogs) agentLogs.prune(names);
    for (const map of [looks, answers]) for (const name of map.keys()) if (!names.has(name)) map.delete(name);
    for (const name of wasWorking.keys()) if (!names.has(name)) wasWorking.delete(name);
    for (const item of items) if (item.record && item.record.exitCode !== null) hooks.drop(item.session.name);
    for (const item of items) watchOutput(item, now);
    fileChanges.prune(names);
    for (const name of await launches.collect(new Map(raw.map((s) => [s.name, s.created])), now)) sessionGone(name);
    return list;
  });

  // Workspaces list their sessions, so they are announced again when one disappears.
  function sessionGone(name) {
    const m = SESSION_RE.exec(name);
    if (m) workspaces.changed(m[1]);
  }

  const forWorkspace = (s) => {
    const m = SESSION_RE.exec(s);
    return !!m && workspaces.has(m[1]);
  };

  // Which agent processes are alive: a session can outlive its agent (a shell stays behind).
  async function agentsAlive() {
    await launches.refreshExits();
    const live = new Set((await tmux.list()).map((s) => s.name));
    return launches.all().filter((r) => r.argc > 0 && r.exitCode === null && r.agent !== 'shell' && live.has(r.session))
      .map((r) => ({ session: r.session, workspaceId: r.workspaceId }));
  }

  // Type a line into the agent of session `s` on somebody else's behalf, only when that cannot
  // interrupt it, answer a dialog, submit the user's draft or reach a shell.
  // -> { delivered: true } | { delivered: false, reason }
  // `also`: states other than `input` that will do (a command for an agent that stopped with an error).
  async function deliver({ s, text, also = [] }) {
    const no = (reason) => ({ delivered: false, reason });
    snapshot.invalidate();
    const seen = (await snapshot()).find((x) => x.name === s);
    if (!seen) return no('gone');
    if (seen.frozen) return no('frozen');
    if (seen.state !== 'input' && !also.includes(seen.state)) return no(seen.state);
    if (seen.attached && Date.now() / 1000 - seen.activity < TYPING_MS / 1000) return no('active');
    const record = launches.get(s);
    if (!record || !record.argc || record.agent === 'shell' || !record.paneId) return no('no-agent');
    const live = (await tmux.list()).find((x) => x.name === s);
    if (!live || !live.panes.some((p) => p.id === record.paneId)) return no('gone');
    const screen = await tmux.captureStyled(record.paneId).catch(() => null);
    if (screen === null) return no('gone');
    const hazard = typingHazard(record.detect, screen, screenOf(record.agent));
    if (hazard) return no(hazard);
    await launches.refreshExits(); // last: an agent that just exited has left a shell behind
    if (record.exitCode !== null) return no('exited');
    if (!await tmux.typeInto(record.paneId, text)) return no('scrolling');
    snapshot.invalidate();
    changed();
    return { delivered: true };
  }

  // What its screen says that its state does not: 'draft', something typed there and not sent
  // (where the input line can be read), 'question', an approval of an agent without hooks; or null.
  async function draft(s, unread = null) {
    const record = launches.get(s);
    if (!running(record) || !record.paneId) return null;
    const screen = await tmux.captureStyled(record.paneId).catch(() => null);
    if (screen === null) return unread;
    const hazard = typingHazard(record.detect, screen, screenOf(record.agent));
    return hazard === 'draft' || hazard === 'bash-mode' ? 'draft' : hazard === 'approval' ? 'question' : null;
  }

  // The session is over for ghostdev, whether or not the terminal backend still had it.
  async function forget(s) {
    closed(s);
    hooks.drop(s);
    if (launches.get(s)) {
      await launches.remove(s);
      sessionGone(s);
    }
    snapshot.invalidate();
    changed();
  }

  // End the agent of session `s` and close the session. The CLI is asked to leave by its own
  // command when it sits at an empty prompt, and gets `waitMs` for it; one that is at work, shows
  // a dialog or has no such command is closed with its session. `onlyIdle`: do nothing when it is
  // at work, asks something, has unsent words at its prompt or its screen cannot be read.
  // -> { closed, asked, exited } (`closed: false`: left as it was)
  async function end(s, { onlyIdle = false, waitMs = 5000 } = {}) {
    snapshot.invalidate();
    const seen = (await snapshot()).find((x) => x.name === s);
    if (seen && onlyIdle && (seen.state === 'busy' || seen.state === 'perms')) return { closed: false, asked: false, exited: false };
    if (seen && onlyIdle && await draft(s, 'unread')) return { closed: false, asked: false, exited: false };
    const record = launches.get(s);
    // One the guard has frozen reads nothing: it is closed as it is, not woken up for it.
    const quit = seen && seen.state === 'input' && !seen.frozen && running(record) ? quitOf(record.agent) : null;
    let asked = false, exited = false;
    if (quit) {
      closing(s); // where the session ends with its program, it is not a lost one
      const typed = await deliver({ s, text: quit }).catch(() => ({}));
      asked = typed.delivered === true;
      // It went to work, asks something or is being typed into since it was looked at, or its
      // screen could not be read ('gone': if it really is, the next look finds no session).
      if (onlyIdle && !asked && [undefined, 'gone', 'busy', 'perms', 'active', 'draft', 'bash-mode', 'approval'].includes(typed.reason)) return { closed: false, asked, exited };
      for (const until = Date.now() + waitMs; asked && !exited && Date.now() < until;) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        await launches.refreshExits();
        exited = record.exitCode !== null || !launches.get(s);
      }
    }
    try { await tmux.kill(s); } catch (e) { if (e.status !== 404) throw e; }
    await forget(s);
    return { closed: !!seen, asked, exited };
  }

  return {
    list: snapshot,
    draft: (s) => draft(s),
    end,
    // The same, asked of the terminal backend now: for a page that is about to reconnect.
    listNow: () => { tmux.list.invalidate(); snapshot.invalidate(); return snapshot(); },
    // The conversation record of an agent without hooks: { path, id, adapter } or null.
    transcript: (s) => (agentLogs ? agentLogs.where(s) : null),
    deliver,
    running: agentsAlive,
    // Judge again. tmux is not asked more than once a second, however often hooks arrive.
    refresh: () => snapshot.invalidate(),
    peek: (s, lines) => tmux.peek(s, lines),
    // Only tmux keeps a screen of its own that a page can fall out of step with.
    redraw: async (s) => (tmux.redraw ? tmux.redraw(s) : { ok: true, clients: [] }),
    async kill(s) {
      const result = await tmux.kill(s);
      await forget(s);
      return result;
    },
    async rename(s, to) {
      checkName(s);
      checkName(to);
      if (forWorkspace(s) || forWorkspace(to)) throw new HttpError(409, 'workspace sessions cannot be renamed', { code: 'session.workspaceRename', params: {} });
      const result = await tmux.rename(s, to);
      tracker.rename(s, result.name);
      snapshot.invalidate();
      changed();
      return result;
    },
    async send(message) {
      const result = await tmux.send(message);
      snapshot.invalidate();
      changed();
      return result;
    }
  };
}

module.exports = { createSessions, plainState, claudeState, exitState, attentionOf };
