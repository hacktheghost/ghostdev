// A workspace's activity: what the agents did (turns, tool calls, permission dialogs,
// subagents, files), how long they worked and how long they waited for the user. Everything
// drawn here is a fact the server recorded; what it cannot know is said to be unknown.
import { h, reconcile, setAttr, setClass, setText } from '../core/dom.js';
import * as store from '../core/store.js';
import { subscribe } from '../core/live.js';
import { has, t } from '../i18n/index.js';
import { terminalLabel } from '../sessions/labels.js';
import { openFileAt } from '../panels/ctx.js';
import * as wb from '../workbench/index.js';
import { filterBlocks, groupEntries, stepState, turnState } from './model.js';
import {
  button, count, debounce, errorText, getJson, isLive, money, percent, stateBlock, streaming, timeEl, took, unsupported, whileShown,
} from './ui.js';

const LIMIT = 1000;
const FILTERS = ['all', 'failed', 'permissions'];
const OUTCOMES = new Set(['running', 'waiting', 'unfinished', 'finished', 'interrupted', 'error', 'continued', 'ended']);

// A translated phrase when there is one, else the server's own word.
const phrase = (prefix, value) => (has(prefix + value) ? t(prefix + value) : String(value));
const tone = (state) => (['failed', 'denied', 'auto-denied', 'error'].includes(state) ? 'bad' : state === 'waiting' ? 'warn' : '');

export function activityView(root, wsId, { onCheckpoints }) {
  const entries = new Map(); // "session id" -> entry
  let summary = null;
  let latest = 0;            // newest `updated` seen, for catching up
  let truncated = false;
  let filter = 'all';
  let dead = false;
  let loaded = false;
  const toggled = new Map(); // turn key -> the user's choice to open or close it

  const title = h('h2', { class: 'in-h' });
  const source = h('span', { class: 'in-source' });
  const head = h('header', { class: 'in-head' }, h('div', { class: 'in-title' }, title, source),
    h('div', { class: 'in-actions' }, button(t('in_checkpoints'), () => onCheckpoints(), { icon: 'in-history' })));
  const waiting = h('p', { class: 'in-banner', role: 'status', hidden: true, text: t('in_waitingNow') });
  const stats = h('dl', { class: 'in-stats' });
  const note = h('p', { class: 'in-note muted', hidden: true });
  const chips = FILTERS.map((name) => h('button', {
    type: 'button', 'aria-pressed': String(name === filter), text: t('in_filter_' + name),
    onclick: () => { filter = name; for (const c of chips) c.setAttribute('aria-pressed', String(c === chips[FILTERS.indexOf(name)])); renderLog(); },
  }));
  const bar = h('div', { class: 'in-bar' }, h('div', { class: 'segmented-buttons in-filters', role: 'group', 'aria-label': t('in_filterLabel') }, chips),
    h('span', { class: 'spacer' }), h('span', { class: 'muted in-truncated' }));
  const log = h('ol', { class: 'in-log', 'aria-label': t('in_activity') });
  const empty = h('p', { class: 'muted pad', hidden: true });
  const files = h('section', { class: 'in-files', hidden: true });
  const fileList = h('ul', {});
  files.append(h('h3', { class: 'in-h3', text: t('in_filesByTools') }), fileList);
  const body = h('div', { class: 'in-body', tabindex: '0', role: 'region', 'aria-label': t('in_activity') }, waiting, stats, note, bar, empty, log, files);
  const state = h('div', { class: 'in-fill', hidden: true });
  root.classList.add('in-activity');
  root.append(head, state, body);
  body.hidden = true;

  // ---- summary ----

  function stat(key, label, value, detail) {
    return { key, label, value, detail };
  }
  function statsOf(s) {
    const screenOnly = s.source === 'screen';
    const unknown = t('in_unknown');
    const u = s.usage || {};
    const waited = (s.waitingMs?.permission || 0) + (s.waitingMs?.reply || 0);
    const rows = [
      stat('turns', t('in_turns'), screenOnly ? unknown : count(s.turns.total),
        screenOnly ? '' : [s.turns.running ? t('in_nRunning', { n: count(s.turns.running) }) : '', s.turns.interrupted ? t('in_nInterrupted', { n: count(s.turns.interrupted) }) : ''].filter(Boolean).join(' · ')),
      stat('failures', t('in_failures'), screenOnly ? unknown : count(s.tools.failed + s.turns.error),
        screenOnly || !s.permissions.denied ? '' : t('in_nDenied', { n: count(s.permissions.denied) })),
      stat('busy', t('in_working'), took(s.busyMs), screenOnly ? t('in_terminalBusy') : ''),
      stat('waiting', t('in_waitingForYou'), screenOnly ? unknown : took(waited),
        screenOnly ? '' : t('in_waitSplit', { permission: took(s.waitingMs.permission), reply: took(s.waitingMs.reply) })),
      stat('files', t('in_filesTouched'), screenOnly ? unknown : count(s.filesTouched)),
      stat('cost', t('in_cost'), u.costUsd === null || u.costUsd === undefined ? unknown : money(u.costUsd)),
      stat('context', t('in_context'), u.contextPct === null || u.contextPct === undefined ? unknown : percent(u.contextPct), u.model || ''),
    ];
    return rows;
  }

  function renderSummary() {
    if (!summary) return;
    const ws = store.workspace(wsId);
    setText(title, ws?.name || t('in_wsGone'));
    setText(source, summary.source ? t('in_source_' + summary.source) : '');
    waiting.hidden = !summary.waitingNow;
    if (!summary.source) {
      stats.hidden = true;
      note.hidden = true;
      return;
    }
    stats.hidden = false;
    reconcile(stats, statsOf(summary), (r) => r.key, (r) => {
      const dt = h('dt', { text: r.label });
      const value = h('dd', {});
      const detail = h('dd', { class: 'in-detail' });
      return { el: h('div', { class: 'in-stat', 'data-stat': r.key }, dt, value, detail), value, detail };
    }, (node, r) => {
      setText(node.value, r.value);
      setText(node.detail, r.detail || '');
      node.detail.hidden = !r.detail;
    });
    const why = summary.source === 'screen' ? t('in_screenOnly') : summary.source === 'mixed' ? t('in_mixed') : '';
    setText(note, why);
    note.hidden = !why;
    files.hidden = !summary.files?.length;
    reconcile(fileList, summary.files || [], (f) => f.path, (f) => {
      const name = h('button', { type: 'button', class: 'in-file', onclick: () => openFile(f.path) });
      const meta = h('span', { class: 'muted' });
      return { el: h('li', {}, name, meta), name, meta };
    }, (node, f) => {
      setText(node.name, f.path);
      setText(node.meta, t(f.edits === 1 ? 'in_oneEdit' : 'in_nEdits', { n: count(f.edits) }));
    });
  }

  function openFile(path) {
    const ws = store.workspace(wsId);
    if (!ws) return;
    const full = path.startsWith('/') ? path : ws.path.replace(/\/+$/, '') + '/' + path;
    openFileAt(full, { openTab: (def) => wb.openPanelTab(def, wsId), within: ws.path });
  }

  // ---- the log ----

  function stepText(e) {
    if (e.type === 'tool') return { kind: e.name, text: e.summary };
    if (e.type === 'permission') return { kind: t(e.kind === 'question' ? 'in_question' : e.kind === 'plan' ? 'in_plan' : 'in_permission'), text: [e.tool, e.summary].filter(Boolean).join(' ') };
    if (e.type === 'subagent') return { kind: t('in_subagent'), text: e.agentType || t('in_unknown') };
    if (e.type === 'span') return { kind: t('in_busy'), text: e.agent || '' };
    if (e.type === 'session') return { kind: t(e.event === 'start' ? 'in_sessionStart' : 'in_sessionEnd'), text: [e.event === 'start' ? e.model : '', e.event === 'start' ? e.source : e.reason].filter(Boolean).join(' · ') };
    return { kind: e.type, text: '' };
  }

  function createStep() {
    const kind = h('span', { class: 'in-kind' });
    const text = h('code', { class: 'in-what' });
    const agent = h('span', { class: 'chip in-agent', hidden: true });
    const meta = h('span', { class: 'in-meta' });
    const error = h('span', { class: 'in-error', hidden: true });
    return { el: h('li', { class: 'in-step' }, h('span', { class: 'in-step-main' }, kind, text, agent), meta, error), kind, text, agent, meta, error };
  }

  function updateStep(node, e) {
    const live = isLive(e.s);
    const status = stepState(e, live);
    const said = stepText(e);
    setText(node.kind, said.kind);
    setText(node.text, said.text);
    setAttr(node.text, 'title', said.text);
    node.agent.hidden = !(e.type === 'tool' && e.agentType);
    setText(node.agent, e.agentType || '');
    setClass(node.el, 'in-step is-' + e.type + (tone(status) ? ' is-' + tone(status) : ''));
    let meta = '';
    if (e.type === 'tool') {
      meta = status === 'ok' ? took(e.durationMs || 0) : status === 'running' ? '' : phrase('in_step_', status);
      if (status === 'failed' && e.durationMs) meta += ' · ' + took(e.durationMs);
    } else if (e.type === 'permission') {
      meta = phrase('in_answer_', status);
      if (e.waitMs !== null && e.waitMs !== undefined) meta = t('in_after', { what: meta, time: took(e.waitMs) });
    } else if (e.type === 'subagent' || e.type === 'span') {
      meta = status === 'running' ? '' : status === 'unfinished' ? phrase('in_step_', status) : took(e.durationMs || 0);
      if (e.type === 'span' && status !== 'running' && status !== 'unfinished') meta += ' · ' + phrase('in_span_', status);
    }
    const running = (status === 'running' || status === 'waiting') ? e.at : null;
    setAttr(node.meta, 'data-since', running);
    setText(node.meta, running ? took(Date.now() - e.at) : meta);
    node.error.hidden = !e.error;
    setText(node.error, e.error || '');
  }

  // Newest first; the latest turn and any still running start open.
  function isOpenBlock(block, newestTurn) {
    if (toggled.has(block.key)) return toggled.get(block.key);
    return block.key === newestTurn || (block.turn && block.turn.end === null && isLive(block.turn.s));
  }

  function createBlock(block) {
    if (!block.turn) {
      const step = createStep();
      const time = timeEl(block.at);
      step.el.classList.add('in-loose');
      step.el.prepend(time);
      return { el: h('li', { class: 'in-mark' }, h('ul', { class: 'in-steps' }, step.el)), step };
    }
    const time = timeEl(block.at);
    const prompt = h('span', { class: 'in-prompt' });
    const terminal = h('span', { class: 'chip', hidden: true });
    const toggle = h('button', { type: 'button', class: 'in-turn-head' }, time, h('span', { class: 'in-turn-text' }, prompt, terminal));
    const outcome = h('span', { class: 'in-outcome' });
    const elapsed = h('span', { class: 'in-elapsed' });
    const tally = h('span', { class: 'in-tally muted' });
    const line = h('div', { class: 'in-turn-meta' }, outcome, elapsed, tally);
    const error = h('p', { class: 'in-error', hidden: true });
    const steps = h('ul', { class: 'in-steps' });
    const node = { el: h('li', { class: 'in-turn' }, toggle, line, error, steps), toggle, prompt, terminal, outcome, elapsed, tally, error, steps, key: block.key };
    toggle.addEventListener('click', () => {
      toggled.set(node.key, toggle.getAttribute('aria-expanded') !== 'true');
      renderLog();
    });
    return node;
  }

  function updateBlock(node, block, newestTurn) {
    if (!block.turn) {
      updateStep(node.step, block.entry);
      node.step.el.classList.add('in-loose');
      return;
    }
    const turn = block.turn;
    const live = isLive(turn.s);
    const status = turnState(turn, live);
    const open = isOpenBlock(block, newestTurn);
    setClass(node.el, 'in-turn is-' + status);
    node.toggle.setAttribute('aria-expanded', String(!!open));
    const said = turn.auto ? t('in_autoTurn') : turn.prompt || t('in_noPrompt');
    setText(node.prompt, said);
    setAttr(node.toggle, 'title', said);
    const many = summary && summary.sessions && summary.sessions.length > 1;
    node.terminal.hidden = !many;
    setText(node.terminal, !many ? '' : live ? terminalLabel(turn.s, store.session(turn.s)) : t('in_endedTerminal', { n: store.sessionNumber(turn.s) }));
    const word = status === 'waiting' ? t('in_waitingOn', { what: phrase('in_wait_', turn.waiting) }) : OUTCOMES.has(status) ? t('in_turn_' + status) : status;
    setText(node.outcome, word);
    setClass(node.outcome, 'in-outcome' + (status === 'error' ? ' is-bad' : status === 'waiting' ? ' is-warn' : ''));
    const running = status === 'running' || status === 'waiting';
    setAttr(node.elapsed, 'data-since', running ? turn.at : null);
    setText(node.elapsed, running ? took(Date.now() - turn.at) : turn.durationMs !== null && turn.durationMs !== undefined ? took(turn.durationMs) : '');
    const tools = block.steps.filter((x) => x.type === 'tool').length;
    const bad = block.steps.filter((x) => tone(stepState(x, isLive(x.s))) === 'bad').length;
    const parts = [];
    if (tools) parts.push(t(tools === 1 ? 'in_oneTool' : 'in_nTools', { n: count(tools) }));
    if (bad) parts.push(t('in_nFailed', { n: count(bad) }));
    if (turn.pending) parts.push(t('in_nBackground', { n: count(turn.pending) }));
    setText(node.tally, parts.join(' · '));
    node.error.hidden = !turn.error;
    setText(node.error, turn.error || '');
    node.steps.hidden = !open || !block.steps.length;
    reconcile(node.steps, open ? block.steps : [], (x) => x.type + ':' + x.id, createStep, updateStep);
  }

  function renderLog() {
    const all = groupEntries(entries.values());
    const blocks = filterBlocks(all, filter, isLive);
    const newest = all.find((b) => b.turn)?.key;
    // A filtered view shows what matched, without a click.
    const shownNewest = filter === 'all' ? newest : null;
    reconcile(log, blocks, (b) => b.key, createBlock, (node, b) => {
      if (filter !== 'all' && b.turn && !toggled.has(b.key)) return updateBlock(node, b, b.key);
      return updateBlock(node, b, shownNewest);
    });
    empty.hidden = blocks.length > 0;
    setText(empty, t(all.length ? 'in_nothingMatches' : 'in_noEntries'));
    setText(bar.querySelector('.in-truncated'), truncated ? t('in_latestOnly', { n: count(LIMIT) }) : '');
    bar.hidden = !all.length;
  }

  // ---- loading ----

  function fail(e) {
    if (dead) return;
    body.hidden = true;
    state.hidden = false;
    if (unsupported(e)) state.replaceChildren(stateBlock(t('in_unsupported')));
    else state.replaceChildren(stateBlock(errorText(e), { kind: 'error', actions: [button(t('retry'), () => load())] }));
  }

  function add(list) {
    for (const e of list) {
      entries.set(e.s + ' ' + e.id, e);
      latest = Math.max(latest, e.updated || 0);
    }
  }

  function show() {
    state.hidden = true;
    body.hidden = false;
    renderSummary();
    renderLog();
  }

  async function loadSummary() {
    try {
      const next = await getJson('timeline/summary', { ws: wsId });
      if (dead) return;
      summary = next;
      renderSummary();
      renderLog();
    } catch (e) { if (!loaded) fail(e); }
  }
  const summarySoon = debounce(loadSummary, 700);

  async function load() {
    if (!loaded) {
      state.hidden = false;
      state.replaceChildren(stateBlock(t('loading'), { kind: 'loading' }));
    }
    try {
      const [list, sum] = await Promise.all([getJson('timeline', { ws: wsId, limit: LIMIT }), getJson('timeline/summary', { ws: wsId })]);
      if (dead) return;
      entries.clear();
      latest = 0;
      add(list);
      truncated = list.length >= LIMIT;
      summary = sum;
      loaded = true;
      show();
    } catch (e) { fail(e); }
  }

  // What changed while the event stream was away (or the whole time, when polling).
  async function catchUp() {
    if (!loaded) return;
    const list = await getJson('timeline', { ws: wsId, since: latest, limit: LIMIT });
    if (dead || !list.length) return;
    add(list);
    renderLog();
    summarySoon();
  }

  const offTimeline = subscribe('timeline', (event) => {
    if (event?.ws !== wsId || !loaded) return;
    add([event.entry]);
    renderLog();
    summarySoon();
  });
  const offSessions = store.on('sessions', () => { if (loaded) { renderLog(); summarySoon(); } });
  const offWorkspaces = store.on('workspaces', () => { if (loaded) renderSummary(); });
  const stopCatchUp = whileShown(root, () => (streaming() ? 30000 : 5000), catchUp);
  // Elapsed times of what is still running.
  const stopClock = whileShown(root, 1000, () => {
    for (const el of root.querySelectorAll('[data-since]')) setText(el, took(Date.now() - Number(el.dataset.since)));
  });

  load();
  return {
    destroy() {
      dead = true;
      offTimeline();
      offSessions();
      offWorkspaces();
      stopCatchUp();
      stopClock();
      summarySoon.cancel();
    },
  };
}
