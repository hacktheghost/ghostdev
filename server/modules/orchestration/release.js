'use strict';
// Agents that are no longer in use. A member or helper whose work is finished and reported is
// *released* after a grace: its session ends, everything else stays (workspace, branch, report,
// and what it takes to continue the same conversation), and it is *woken* when it is needed
// again. When a mission is over everybody on it is released, the lead after a grace of its own.
// The user and the lead can do both by hand. Only sessions are ever ended here; workspaces that
// are merged and clean may be archived when a mission ends, which can be undone. See docs/crews.md.
//
// On an agent of a mission (missions.js, `agents`):
//   released   { at, by, rule, sessions, uncommitted } or null. rule: idle | mission | ended |
//              lead | user; by: 'server', 'human' or the workspace of the lead
//   idleSince  at its prompt from then on, or null while it works
//   memory     how to continue its conversation (sessions.memory), as last seen
//   wokenAt    when it was woken last; `awake`: by the user, for nothing given to it yet
//   toldAt     when it sent its summary of a stopped mission
//   merged     its branch is contained in the lead's or in the base, and its checkout is clean
const { clip, oneLine } = require('./common');
const briefings = require('./briefings');

const SETTLE_MS = 10 * 1000;     // from the summary of a stopped mission to the end of that agent
const SUMMARY_MINUTES = 2;       // how long an agent at work gets to write it, or to end its turn
const LOOK_MS = 15 * 1000;       // between looks, when nothing says that something changed
const RESUME_CHECK_MS = 10 * 1000; // a CLI that refuses the conversation has ended by then
const MARK_MS = 10 * 1000;       // between two looks at what is merged
const ACTIVE_SLACK_MS = 5000;
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX = 20;

const isAgentSession = (s) => !!s.workspaceId && !!s.agent && s.agent !== 'shell';
const alive = (s) => s.state === 'busy' || s.state === 'input' || s.state === 'perms' || (s.state === 'error' && !/^exit status/.test(s.detail || ''));

// ctx: { app, board, messages, crews, missions, dispatch, presence }
function createRelease(ctx) {
  const { app, board, messages, crews, missions, dispatch } = ctx;
  const { refuse, isOpen, unfinished, entryOf, ref, log, send, taskOf } = missions;
  const minuteMs = Number(app.cfg.env.GHOSTDEV_CREW_MINUTE_MS) > 0 ? Number(app.cfg.env.GHOSTDEV_CREW_MINUTE_MS) : 60000; // for the tests
  const scaled = (ms) => Math.min(ms, (ms * minuteMs) / 60000);
  const releasing = new Map(); // workspace -> promise, while its sessions end
  const waking = new Map();    // workspace -> promise, while its agent starts
  const reopened = new Set();  // released, and the user started an agent there by hand
  const verdicts = new Map();  // workspace -> { due, hold } of the last look
  const checked = new Set();   // workspaces looked at since the server started
  const rates = new Map();
  const stale = new Map();     // mission -> when to look again at what is merged
  let leftovers = app.store.get('crewLeftovers') || []; // agents of removed missions: { ws, lead, over, minutes }
  let timer = null, soon = null, running = null, again = false, stopped = false, lastSweep = 0;

  const over = (m) => !isOpen(m);
  const isLead = (m, entry) => m.lead === entry.ws;
  const settingsOf = (m) => {
    const crew = crews.peek(m.crew);
    return crew ? crews.releaseOf(crew) : (m.over && m.over.settings) || crews.releaseOf(null);
  };
  const ready = (id) => (app.workspaces.get(id) || {}).status === 'ready';
  const saveLeftovers = () => app.store.set('crewLeftovers', leftovers);

  // ---- is it still needed ----------------------------------------------------

  const given = (m, entry) => m.delegations.filter((d) => d.ws === entry.ws || d.helper === entry.ws || (!!entry.member && d.member === entry.member));
  const finishedAt = (list) => Math.max(0, ...list.map((d) => d.updatedAt));

  // What was written to an agent last, and whether it still waits for an answer. A question to
  // the user stays one until answered; a word to a colleague that came before its last report is
  // settled by that report.
  function talk(m, entry, since) {
    const all = messages.list({ ws: entry.ws, limit: 500 });
    let last = 0, asks = false;
    for (const x of all) {
      const to = x.recipients.find((r) => r.id === entry.ws);
      if (to) last = Math.max(last, x.createdAt, to.deliveredAt || 0);
    }
    for (const x of all) {
      if (x.from !== entry.ws || x.kind !== 'text') continue;
      for (const { id } of x.recipients) {
        if (id !== 'human' && id !== m.lead && id !== entry.parent) continue;
        if (x.createdAt <= since && !(id === 'human' && /[?¿？]/.test(x.body))) continue;
        if (!all.some((y) => y.from === id && y.createdAt >= x.createdAt && y.recipients.some((r) => r.id === entry.ws))) asks = true;
      }
    }
    return { last, asks };
  }

  // Why a member or helper of an open mission is still needed, or null. Nothing of its session.
  function needed(m, entry) {
    const mine = given(m, entry);
    if (!mine.length || mine.some((d) => missions.UNFINISHED.includes(d.state) || (d.state === 'done' && !d.reported))) return 'work';
    if (unfinished(m).some((d) => d.from === entry.ws)) return 'waiting';
    const settled = new Set(mine.map((d) => d.task));
    if (board.list(m.project).some((t) => t.assignee === entry.ws && t.status !== 'done' && !settled.has(t.id))) return 'work';
    if (messages.counts(entry.ws).queued > 0) return 'message';
    if (talk(m, entry, finishedAt(mine)).asks) return 'question';
    if (app.inUse.of(entry.ws)) return 'check';
    return null;
  }

  function sessionHold(own) {
    if (own.some((s) => s.state === 'perms' || s.attention === 'needs-you' || s.asked || s.waitingFor)) return 'question';
    if (own.some((s) => s.state === 'busy' || s.background > 0)) return 'busy';
    return null;
  }

  // The agent sessions of `entry` that are the mission's. What the user starts in its workspace
  // once the mission is over, or once the agent was released, is the user's.
  function sessionsOf(m, entry, list, everything = false) {
    const all = list.filter((s) => isAgentSession(s) && s.workspaceId === entry.ws);
    if (everything) return all;
    const until = entry.released ? entry.released.at : m.over && !(entry.wokenAt > m.over.at) ? m.over.at : null;
    return until === null ? all : all.filter((s) => s.created * 1000 <= until);
  }

  // From when on it has been at its prompt. A server that starts finds the time of the last look;
  // an agent that worked since then starts over.
  function noteIdle(entry, own, now) {
    const was = entry.idleSince || null;
    if (sessionHold(own) === 'busy') entry.idleSince = null;
    else if (!was) entry.idleSince = now;
    else if (!checked.has(entry.ws)) {
      const last = Math.max(0, ...own.map((s) => (s.activity || 0) * 1000));
      if (last > was + ACTIVE_SLACK_MS) entry.idleSince = Math.min(now, last);
    }
    checked.add(entry.ws);
    if (entry.awake && entry.idleSince) entry.awake = false;
    return was !== entry.idleSince;
  }
  function remember(entry, own) {
    const s = own.find((x) => x.agent === (entry.memory || {}).agent) || own[0];
    const next = s && app.sessions.memory(s.name);
    if (!next || JSON.stringify(next) === JSON.stringify(entry.memory)) return false;
    entry.memory = next;
    return true;
  }

  // When the rule releases it: { due, hold, rule }; `due` null: not by itself, or not yet (`hold`).
  function judge(m, entry, own, now) {
    const set = settingsOf(m);
    const lead = isLead(m, entry);
    const minutes = lead ? set.leadAfter : set.after;
    const no = (hold) => ({ due: null, hold, rule: null });
    if (minutes === null) return no('never');
    if (lead && !over(m)) return no('mission');
    const held = sessionHold(own);
    const patient = (from, rule, extra = null) => {
      const hold = extra || held || (messages.counts(entry.ws).queued > 0 ? 'message' : app.inUse.of(entry.ws) ? 'check' : null);
      if (hold) return no(hold);
      const heard = talk(m, entry, Infinity).last;
      return { due: Math.max(from, entry.idleSince || now, heard, entry.wokenAt || 0) + minutes * minuteMs, hold: null, rule };
    };
    if (over(m)) {
      if (lead || m.over.old || entry.wokenAt > m.over.at) return patient(m.over.at, 'mission');
      // Asked for a summary: it gets a moment to write it.
      if (m.status === 'stopped' && given(m, entry).some((d) => d.state === 'open')) {
        const told = entry.toldAt > m.over.at ? Math.max(entry.toldAt, entry.idleSince || now) + scaled(SETTLE_MS) : Infinity;
        return { due: Math.min(told, m.over.at + SUMMARY_MINUTES * minuteMs), hold: null, rule: 'mission', now: true };
      }
      // In the middle of a turn: it may finish it, for as long.
      return { due: held === 'busy' ? m.over.at + SUMMARY_MINUTES * minuteMs : now, hold: null, rule: 'mission', now: true };
    }
    const why = needed(m, entry);
    // Nothing is running any more (a restart of the machine took it, or the user closed it) and
    // nothing is owed.
    if (!why && !own.length && !entry.wokenAt) return { due: now, hold: null, rule: 'ended' };
    return patient(finishedAt(given(m, entry)), 'idle', why);
  }

  // ---- ending ----------------------------------------------------------------

  // End the sessions of an agent. `gentle`: leave it alone if it went to work meanwhile.
  function release(m, entry, { by, rule, gentle = false }) {
    const id = entry.ws;
    if (releasing.has(id)) return releasing.get(id);
    const work = (async () => {
      const own = sessionsOf(m, entry, await app.sessions.list(), by !== 'server');
      remember(entry, own);
      const uncommitted = ready(id) ? await dispatch.uncommitted(id) : null;
      let ended = 0, left = 0;
      for (const s of own) {
        const r = await app.sessions.end(s.name, { onlyIdle: gentle });
        if (r.closed) ended++; else if (gentle) left++;
      }
      if (left) return null;
      entry.released = { at: Date.now(), by, rule, sessions: ended, uncommitted };
      Object.assign(entry, { idleSince: null, wokenAt: null, awake: false });
      m.sessionsClosed = (m.sessionsClosed || 0) + ended;
      verdicts.delete(id);
      reopened.delete(id);
      // Notices about work it no longer has are not read out to it when it is woken.
      messages.mark((x, r) => r.id === id && (x.code === 'crew.cancelled' || x.code === 'crew.stop'), { readAt: Date.now() });
      // Nothing to tell of agents that had ended long before this mission was looked at.
      if (missions.peek(m.id) && (ended || rule !== 'mission')) log(m, 'released', { member: ref(m, id), by: ref(m, by), rule, sessions: ended, uncommitted });
      stale.set(m.id, 0);
      if (missions.peek(m.id)) missions.touch(m);
      return entry.released;
    })().finally(() => { releasing.delete(id); kick(); });
    releasing.set(id, work);
    return work;
  }

  function tellLead(m, entries, by) {
    if (over(m) || !entries.length || by === m.lead) return;
    const names = entries.map((e) => ({ name: e.name, uncommitted: e.released.uncommitted || 0 }));
    send(m, by === 'human' ? 'human' : entries[0].ws, m.lead, briefings.messages.released(names, by), 'crew.released',
      { names: names.map((n) => n.name).join(', '), uncommitted: names.filter((n) => n.uncommitted).map((n) => `${n.name} (${n.uncommitted})`).join(', ') });
  }

  // ---- the look --------------------------------------------------------------

  // What the screens hold it back for: words typed there and not sent, or an approval.
  async function drafted(own) {
    for (const s of own) { const hold = await app.sessions.draft(s.name); if (hold) return hold; }
    return null;
  }
  const pendingRelease = (m) => m.agents.filter((a) => a.ws && !releasing.has(a.ws) && !waking.has(a.ws));

  async function look() {
    const all = missions.all();
    if (!leftovers.length && !all.some((m) => m.agents.length)) return null;
    const list = await app.sessions.list();
    if (stopped) return null;
    let next = null, dirty = false;
    const wait = (at) => { if (Number.isFinite(at)) next = next === null ? at : Math.min(next, at); };
    const due = [];
    for (const m of all) {
      let shown = false;
      if (over(m) && !m.over) { endedAt(m, true); dirty = true; }
      for (const entry of pendingRelease(m)) {
        const now = Date.now();
        if (entry.released) {
          const there = list.filter((s) => isAgentSession(s) && s.workspaceId === entry.ws && alive(s));
          // The listing it was judged by was not complete: it never ended.
          if (now - entry.released.at > ACTIVE_SLACK_MS && there.some((s) => s.created * 1000 <= entry.released.at)) { entry.released = null; dirty = shown = true; }
          else {
            if (reopened.has(entry.ws) !== there.length > 0) shown = true;
            if (there.length) reopened.add(entry.ws); else reopened.delete(entry.ws);
            continue;
          }
        }
        const ws = app.workspaces.get(entry.ws);
        if (!ws || ws.status === 'creating' || ws.status === 'error') continue;
        const own = sessionsOf(m, entry, list);
        if (noteIdle(entry, own, now)) dirty = shown = true;
        if (remember(entry, own)) dirty = true;
        let v = judge(m, entry, own, now);
        const typed = v.due !== null && v.due <= now && !v.now ? await drafted(own) : null;
        if (typed) v = { due: null, hold: typed, rule: null };
        const before = verdicts.get(entry.ws);
        verdicts.set(entry.ws, { due: v.due, hold: v.hold });
        if (!before || before.due !== v.due || before.hold !== v.hold) shown = true;
        if (v.due === null) continue;
        if (v.due <= now) due.push({ m, entry }); else wait(v.due);
      }
      if (shown) missions.emit(m);
    }
    if (dirty) missions.persist();
    await Promise.all([...groupBy(due, (x) => x.m)].map(([m, items]) => releaseDue(m, items.map((x) => x.entry))));
    await lookAtLeftovers(list, wait);
    await tidy(wait);
    return next;
  }
  function groupBy(items, key) {
    const out = new Map();
    for (const x of items) { const k = key(x); if (!out.has(k)) out.set(k, []); out.get(k).push(x); }
    return out;
  }

  async function releaseDue(m, entries) {
    const done = await Promise.all(entries.map(async (entry) => {
      try {
        // Anything new since the look.
        const own = sessionsOf(m, entry, await app.sessions.list());
        if (stopped || entry.released || releasing.has(entry.ws) || waking.has(entry.ws) || !missions.peek(m.id)) return null;
        noteIdle(entry, own, Date.now());
        const v = judge(m, entry, own, Date.now());
        if (v.due === null || v.due > Date.now()) return null;
        return await release(m, entry, { by: 'server', rule: v.rule, gentle: !v.now }) && entry;
      } catch (e) {
        console.error(`[crews] release of ${entry.name}: ${e.message}`);
        return null;
      }
    }));
    tellLead(m, done.filter((e) => e && e.released && e.released.sessions), 'server');
  }

  // Agents of missions the user removed from the list.
  async function lookAtLeftovers(list, wait) {
    for (const x of [...leftovers]) {
      const own = list.filter((s) => isAgentSession(s) && s.workspaceId === x.ws && s.created * 1000 <= x.over);
      const now = Date.now();
      let gone = !own.length || !ready(x.ws);
      if (!gone && x.lead) {
        const since = Math.max(x.over, ...own.map((s) => s.since || 0));
        if (sessionHold(own) || messages.counts(x.ws).queued) continue;
        if (since + x.minutes * minuteMs > now) { wait(since + x.minutes * minuteMs); continue; }
        if (await drafted(own)) continue;
      }
      if (!gone) {
        const results = await Promise.all(own.map((s) => app.sessions.end(s.name, { onlyIdle: x.lead })
          .catch((e) => { console.error(`[crews] ${s.name}: ${e.message}`); return { closed: false }; })));
        gone = results.every((r) => r.closed);
      }
      if (gone) { leftovers = leftovers.filter((y) => y !== x); saveLeftovers(); }
    }
  }

  async function sweep() {
    if (stopped) return;
    if (running) { again = true; return running; }
    lastSweep = Date.now();
    running = look().catch((e) => { console.error(`[crews] release: ${e.message}`); return null; }).then((next) => {
      running = null;
      if (stopped) return;
      clearTimeout(timer);
      const every = Math.max(200, scaled(LOOK_MS));
      const busy = leftovers.length || missions.all().some((m) => m.agents.some((a) => !a.released && ready(a.ws)));
      const at = Math.min(busy ? Date.now() + every : Infinity, next === null ? Infinity : next);
      if (Number.isFinite(at)) timer = setTimeout(sweep, Math.max(50, at - Date.now())).unref();
      if (again) { again = false; kick(); }
    });
    return running;
  }
  // Something changed: look again, once a second at most.
  function kick() {
    if (stopped || soon) return;
    const every = Math.max(50, scaled(60000) / 60);
    soon = setTimeout(() => { soon = null; sweep(); }, Math.max(30, lastSweep + every - Date.now())).unref();
  }

  // ---- merged workspaces -----------------------------------------------------

  // Everything in the branch of `entry` is in the lead's branch or in the base, and nothing in
  // its checkout is uncommitted. When git cannot say: no.
  async function isMerged(m, entry) {
    const ws = app.workspaces.get(entry.ws);
    if (!ws || ws.status !== 'ready' || ws.kind !== 'worktree' || !ws.branch) return false;
    if (await dispatch.uncommitted(ws.id) !== 0) return false;
    const git = (args) => dispatch.inWorkspace(ws.id, args);
    const own = [await git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']), await git(['rev-parse', '--verify', '--quiet', `refs/heads/${ws.branch}^{commit}`])];
    if (own.some((commit) => !commit)) return false;
    const lead = m.lead && m.lead !== ws.id && app.workspaces.get(m.lead);
    const targets = [
      lead && ready(lead.id) ? await dispatch.inWorkspace(lead.id, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']) : null,
      ...await Promise.all([lead && lead.branch, ws.base, m.base].filter((name) => name && name !== ws.branch)
        .map((name) => git(['rev-parse', '--verify', '--quiet', '--end-of-options', `${name}^{commit}`])))
    ].filter(Boolean);
    for (const target of new Set(targets)) {
      const inside = await Promise.all(own.map(async (commit) => await git(['merge-base', '--is-ancestor', commit, target]) !== null));
      if (inside.every(Boolean)) return true;
    }
    return false;
  }

  // After releases, and when the lead's branch moved: which workspaces are merged. The end of a
  // mission archives those the crew says so for.
  async function tidy(wait) {
    for (const [id, at] of [...stale]) {
      const m = missions.peek(id);
      if (!m) { stale.delete(id); continue; }
      if (at > Date.now()) { wait(at); continue; }
      stale.delete(id);
      let changed = false;
      const candidates = m.agents.filter((a) => a.released && a.ws !== m.lead && ready(a.ws));
      for (const entry of candidates) {
        const merged = await isMerged(m, entry).catch(() => false);
        if (stopped) return;
        if (!!entry.merged !== merged) { entry.merged = merged; changed = true; }
      }
      const everybody = m.agents.every((a) => a.ws === m.lead || a.released || !ready(a.ws));
      if (over(m) && m.status !== 'stopped' && !m.tidied && everybody) {
        const set = settingsOf(m);
        m.tidied = true;
        changed = true;
        for (const entry of candidates) {
          if (!entry.merged || !(entry.adhoc ? set.archiveHelpers : set.archiveMembers)) continue;
          // A terminal of the user is open there, or an agent is being woken: it is in use.
          const list = await app.sessions.list();
          if (list.some((s) => s.workspaceId === entry.ws) || waking.has(entry.ws) || !await isMerged(m, entry).catch(() => false)) continue;
          try {
            await app.workspaces.archive(entry.ws);
            log(m, 'archived', { member: ref(m, entry.ws), by: 'server', branch: (app.workspaces.get(entry.ws) || {}).branch || null });
          } catch (e) { console.error(`[crews] archive of ${entry.name}: ${e.message}`); }
        }
      }
      if (changed && missions.peek(id)) missions.touch(m);
    }
  }
  function branchMoved(ws) {
    for (const m of missions.all()) {
      if (m.lead !== ws || stale.has(m.id) || !m.agents.some((a) => a.released && a.ws !== ws && ready(a.ws))) continue;
      stale.set(m.id, Date.now() + scaled(MARK_MS));
      kick();
    }
  }

  // ---- waking ----------------------------------------------------------------

  // What it had done, for an agent that starts without its conversation.
  const doneBy = (m, entry) => given(m, entry).filter((d) => d.state === 'done').slice(-10).map((d) => {
    const task = taskOf(d.task);
    return { id: d.task, title: d.title, result: task ? task.result : '' };
  });

  // Wait for a release or a start under way. True when the agent of `entry` has to be woken.
  async function asleep(entry) {
    if (releasing.has(entry.ws)) await releasing.get(entry.ws).catch(() => {});
    if (waking.has(entry.ws)) await waking.get(entry.ws).catch(() => {});
    if (entry.released && (await dispatch.liveAgents()).has(entry.ws)) {
      entry.released = null; // the user started one there: it is the crew's again
      reopened.delete(entry.ws);
    }
    return !!entry.released;
  }

  // Start a released agent again: `line` continues its conversation where its CLI can be told
  // which one, `briefing()` starts a new one with everything it has to know.
  async function wake(m, entry, { options, line, briefing, by, task = null }) {
    const id = entry.ws;
    const start = async () => {
      const memory = entry.memory && entry.memory.agent === options.agent ? entry.memory : null;
      let session = null;
      if (memory && app.sessions.resumes(memory) === 'conversation') {
        try {
          ({ session } = await app.workspaces.terminal(id, Object.assign({}, options, {
            resume: true, conversation: memory.conversation, account: memory.account || undefined, prompt: line || undefined
          })));
        } catch (e) { console.error(`[crews] ${entry.name} could not continue its conversation: ${e.message}`); }
      }
      const how = session ? 'conversation' : 'briefing';
      if (!session) await app.workspaces.terminal(id, Object.assign({}, options, { prompt: briefing() }));
      Object.assign(entry, { released: null, merged: false, idleSince: null, wokenAt: Date.now(), toldAt: null });
      log(m, 'woken', { member: ref(m, id), by: ref(m, by), how, task });
      if (session) proveResumed(m, entry, session, { options, briefing, by, task });
      missions.touch(m);
      return { how };
    };
    const work = start().finally(() => { waking.delete(id); kick(); });
    waking.set(id, work);
    return work;
  }

  // The CLI may not have that conversation any more; it says so and ends. Then the briefing.
  function proveResumed(m, entry, session, { options, briefing, by, task }) {
    const id = entry.ws;
    const until = Date.now() + RESUME_CHECK_MS;
    missions.beginRestart(id); // its end is not the end of the member
    (async () => {
      while (Date.now() < until && !stopped) {
        await new Promise((resolve) => setTimeout(resolve, 500).unref());
        const s = (await app.sessions.list()).find((x) => x.name === session);
        if (!s || alive(s)) continue;
        if (s.state !== 'error' || releasing.has(id) || entry.released || !ready(id)) return;
        await app.sessions.end(session);
        await app.workspaces.terminal(id, Object.assign({}, options, { prompt: briefing() }));
        for (const d of given(m, entry)) if (d.state === 'open') d.updatedAt = Date.now();
        log(m, 'woken', { member: ref(m, id), by: ref(m, by), how: 'briefing', task });
        missions.touch(m);
        return;
      }
    })().catch((e) => console.error(`[crews] ${entry.name}: ${e.message}`)).finally(() => missions.endRestart(id));
  }

  // ---- by hand ---------------------------------------------------------------

  function rateLimit(ws) {
    const now = Date.now();
    const recent = (rates.get(ws) || []).filter((t) => now - t < RATE_WINDOW_MS);
    if (recent.length >= RATE_MAX) {
      const retryAfter = Math.ceil((recent[0] + RATE_WINDOW_MS - now) / 1000);
      throw refuse(429, 'crew.releaseRate', `too many releases: wait ${retryAfter} s (what is finished is released by itself)`, { rate: true, retryAfter }, { retryAfter });
    }
    rates.set(ws, recent.concat(now));
  }

  // which: 'finished' | 'all' | a list of entries. -> { released, kept: [{ name, ws, reason }] }
  async function many(m, which, { by, force = false }) {
    const list = await app.sessions.list();
    const chosen = [];
    const kept = [];
    const one = Array.isArray(which);
    for (const entry of one ? which : m.agents) {
      const keep = (reason) => kept.push({ name: entry.name, ws: entry.ws, reason });
      if (isLead(m, entry) && (!over(m) || by !== 'human')) { if (one) keep('lead'); continue; }
      if (entry.released && !(one && reopened.has(entry.ws))) { if (one) keep('released'); continue; }
      if (!app.workspaces.get(entry.ws)) continue;
      if (waking.has(entry.ws)) { keep('starting'); continue; }
      const own = list.filter((s) => isAgentSession(s) && s.workspaceId === entry.ws);
      const works = over(m) ? null : given(m, entry).some((d) => missions.UNFINISHED.includes(d.state)) ? 'work'
        : unfinished(m).some((d) => d.from === entry.ws) ? 'waiting' : null;
      const why = works || (sessionHold(own) === 'busy' ? 'busy' : null) ||
        (which === 'finished' ? sessionHold(own) || (over(m) ? null : needed(m, entry)) || await drafted(own) : null);
      if (why && !(force && which !== 'finished')) { keep(why); continue; }
      chosen.push(entry);
    }
    for (const entry of chosen) {
      if (entry.released) entry.released = null; // one the user had started again
      const open = unfinished(m).filter((d) => given(m, entry).includes(d) || d.from === entry.ws);
      if (open.length && !over(m)) missions.cancel(m, open, by === 'human' ? 'released by the user' : 'released by the lead');
    }
    const released = (await Promise.all(chosen.map((entry) => release(m, entry, { by, rule: by === 'human' ? 'user' : 'lead' })
      .then((r) => r && entry, (e) => { kept.push({ name: entry.name, ws: entry.ws, reason: 'failed', message: clip(e.message, 200) }); return null; })))).filter(Boolean);
    tellLead(m, released, by);
    return {
      released: released.map((e) => ({
        name: e.name, member: e.member, ws: e.ws, branch: (app.workspaces.get(e.ws) || {}).branch || null,
        sessions: e.released ? e.released.sessions : 0, uncommitted: e.released ? e.released.uncommitted : null
      })),
      kept
    };
  }

  const REASONS = {
    work: 'has unfinished work', waiting: 'waits for work it delegated', busy: 'is in the middle of a turn', question: 'waits for an answer',
    message: 'has a message on its way', check: 'has a check or a review running', draft: 'has something typed at its prompt', released: 'is released already', lead: 'leads an open mission',
    starting: 'is being started', failed: 'could not be closed'
  };

  // From the lead: { to } a name, or { which: 'finished' | 'all' }; { force } also those at work.
  async function byLead(workspaceId, { to, which, force }) {
    const { m, entry } = dispatch.locate(workspaceId);
    if (m.lead !== entry.ws) throw refuse(409, 'crew.notLead', 'only the lead of the mission releases members: tell the lead if somebody is no longer needed', { lead: false });
    if (which !== undefined && which !== null && which !== 'finished' && which !== 'all') {
      throw refuse(400, 'crew.releaseWhich', 'which must be finished or all', { field: 'which' });
    }
    let chosen = which;
    if (!which) {
      const key = oneLine(to || '').toLowerCase();
      if (!key) throw refuse(400, 'field.required', 'say who: a name, --finished or --all', { field: 'to' }, { field: 'to' });
      const named = m.agents.filter((a) => a.name.toLowerCase() === key);
      chosen = named.length ? named : m.agents.filter((a) => a.role.toLowerCase() === key && a.ws !== m.lead);
      if (!chosen.length) {
        const names = m.agents.filter((a) => a.ws !== m.lead).map((a) => a.name);
        throw refuse(404, 'crew.notStarted', `nobody called "${clip(key, 40)}" was started in this mission${names.length ? `: ${names.join(', ')}` : ''}`, {}, { to: clip(key, 40) });
      }
      if (chosen.some((a) => a.ws === m.lead)) throw refuse(409, 'crew.self', 'you cannot release yourself: finish the mission with ghostdev report', { loop: true });
    }
    rateLimit(workspaceId);
    const result = await many(m, chosen, { by: workspaceId, force: force === true });
    if (Array.isArray(chosen) && !result.released.length) throw stillNeeded(result.kept);
    return result;
  }
  function stillNeeded(kept) {
    const [first] = kept;
    const reason = first ? first.reason : 'released';
    const hint = ['work', 'waiting', 'busy'].includes(reason) ? '. --force releases it anyway and cancels its open work (its files stay)' : '';
    return refuse(409, 'crew.stillNeeded', `${first ? first.name : 'it'} ${REASONS[reason] || 'is still needed'}${hint}`, { reason }, { name: first ? first.name : '', reason });
  }

  function agentOf(m, ws) {
    const entry = typeof ws === 'string' ? entryOf(m, ws) : null;
    if (!entry) throw refuse(404, 'crew.notStarted', 'no such agent in this mission', {}, { to: '' });
    return entry;
  }
  // The user, one agent: { id: mission, ws, force }.
  async function one(body) {
    const m = missions.find(body.id);
    const result = await many(m, [agentOf(m, body.ws)], { by: 'human', force: body.force === true });
    if (!result.released.length) throw stillNeeded(result.kept);
    return Object.assign({ mission: missions.view(m) }, result);
  }
  // The user, a whole mission: { id, which, force }.
  async function several(body) {
    const m = missions.find(body.id);
    if (body.which !== 'finished' && body.which !== 'all') throw refuse(400, 'crew.releaseWhich', 'which must be finished or all', { field: 'which' });
    const result = await many(m, body.which, { by: 'human', force: body.force === true });
    return Object.assign({ mission: missions.view(m) }, result);
  }

  async function wakeByUser(body) {
    const m = missions.find(body.id);
    const entry = agentOf(m, body.ws);
    if (waking.has(entry.ws)) { await waking.get(entry.ws); return missions.view(m); }
    if (!await asleep(entry)) {
      if ((await dispatch.liveAgents()).has(entry.ws)) throw refuse(409, 'crew.awake', `${entry.name} is running`, { awake: true }, { name: entry.name });
    }
    if (waking.has(entry.ws)) { await waking.get(entry.ws); return missions.view(m); }
    if (!ready(entry.ws)) throw refuse(409, 'workspace.restoreFirst', 'restore the workspace first', { archived: true });
    const crew = crews.peek(m.crew);
    const spec = dispatch.specOf(crew, entry) || entry.memory;
    if (!spec) throw refuse(409, 'crew.memberGone', 'that member is no longer in the crew');
    if (isOpen(m) && crew) missions.needSlot(crew);
    entry.awake = true; // holds its slot from now on
    const options = { agent: spec.agent, model: spec.model, permission: spec.permission };
    try {
      await wake(m, entry, {
        options, by: 'human', line: null,
        briefing: () => briefings.woken({
          self: { name: entry.name, role: entry.role }, project: missions.project(m), crew: m.crewName, lead: isLead(m, entry),
          mission: { title: m.title, status: m.status, summary: m.summary }, done: doneBy(m, entry)
        })
      });
    } catch (e) { entry.awake = false; throw e; }
    return missions.view(m);
  }

  // A message or a task from the user to one released agent wakes it: what was sent is typed in
  // once the agent waits.
  messages.onSend((x) => {
    if (x.from !== 'human' || x.to === 'all' || x.recipients.length !== 1 || /^crew\./.test(x.code || '')) return;
    const id = x.recipients[0].id;
    const m = missions.all().find((y) => { const e = entryOf(y, id); return e && e.released && !reopened.has(id); });
    if (m && ready(id)) wakeByUser({ id: m.id, ws: id }).catch((e) => console.error(`[crews] ${e.message}`));
  });

  // ---- for the rest of the module --------------------------------------------

  // The mission is over from now on. `old`: it was before the server knew of releases.
  function endedAt(m, old = false) {
    m.over = { at: old ? m.updatedAt : Date.now(), settings: settingsOf(m) };
    if (old) Object.assign(m.over, { old: true }), m.tidied = true;
    else m.tidied = false;
    stale.set(m.id, 0);
    kick();
  }

  const entries = (ws) => missions.all().map((m) => ({ m, entry: entryOf(m, ws) })).filter((x) => x.entry);

  app.keepStopped.add((ws) => leftovers.some((x) => x.ws === ws) || entries(ws).some(({ m, entry }) => (entry.released && !reopened.has(ws)) ||
    (isOpen(m) && !isLead(m, entry) && !entry.awake && settingsOf(m).after !== null && !needed(m, entry))));
  // An agent that leaves because it was asked to is no news.
  app.quietFinish.add((ws) => releasing.has(ws));

  app.events.on('sessions', kick);
  app.events.on('message', kick);
  app.events.on('check-run', kick);
  app.events.on('handoff', kick);
  app.events.on('workspace', (ws) => branchMoved(ws.id));
  app.events.on('git', ({ ws } = {}) => { if (ws) branchMoved(ws); });

  return {
    sweep, kick, asleep, wake, doneBy, byLead, one, several, wakeByUser, many, entries, endedAt, sessionHold,
    reopened: (ws) => reopened.has(ws),
    releasing: (ws) => releasing.has(ws),
    // Wait until nobody of `m` is being closed.
    quiet: (m) => Promise.all(m.agents.map((a) => releasing.get(a.ws)).filter(Boolean).map((p) => p.catch(() => {}))),
    resumed(m) { m.over = null; m.tidied = false; for (const a of m.agents) a.toldAt = null; },

    // What a row of the mission shows of all this.
    of(m, entry) {
      const v = verdicts.get(entry.ws) || { due: null, hold: null };
      const gone = !!entry.released && !reopened.has(entry.ws);
      return {
        released: gone ? Object.assign({}, entry.released, { by: ref(m, entry.released.by) }) : null,
        idleSince: gone ? null : entry.idleSince || null, releaseAt: gone ? null : v.due, releaseHold: gone ? null : v.hold,
        merged: gone && !!entry.merged && ready(entry.ws)
      };
    },

    // A mission leaves the list: who still runs is closed all the same.
    farewell(m) {
      const set = settingsOf(m);
      const at = m.over ? m.over.at : Date.now();
      const left = m.agents.filter((a) => !a.released && ready(a.ws)).map((a) => ({
        ws: a.ws, lead: a.ws === m.lead, over: Math.max(at, a.wokenAt || 0) + 1000, minutes: a.ws === m.lead ? set.leadAfter : set.after
      })).filter((x) => x.minutes !== null);
      for (const a of m.agents) { verdicts.delete(a.ws); reopened.delete(a.ws); }
      stale.delete(m.id);
      if (!left.length) return;
      leftovers = leftovers.concat(left);
      saveLeftovers();
      kick();
    },

    stop() {
      stopped = true;
      clearTimeout(timer);
      clearTimeout(soon);
    }
  };
}

module.exports = { createRelease, isAgentSession };
