// The thread: turns of a conversation, each with what was asked, what the agent said and the
// runs of steps in between. It follows the end while the reader is there, pages back at the
// top, and is walked with the arrow keys.
import { h, icon, reconcile, setAttr, setClass, setText } from '../core/dom.js';
import { t } from '../i18n/index.js';
import { clock } from '../core/format.js';
import { copyWithToast } from '../ui/clipboard.js';
import { openExternal } from '../core/external.js';
import { render as markdown } from './markdown.js';
import { RUN_WINDOW, groupTurns, runWindow, seconds, tokens, turnBlocks, turnMarkdown } from './model.js';
import { codeBlock, createStepRow, tickRows } from './steps.js';
import { createArt } from '../fx/art.js';

const NEAR_END = 48;
const NEAR_TOP = 400;
const CLAMP_LINES = 12;
let uid = 0;

const plural = (n, one, many) => t(n === 1 ? one : many, { n });

/**
 * ctx: { store, agent(), working(), since(), onChanges(step), onTerminal(), keep: 5000 }.
 * Returns { el, render(), toEnd(), toStart(), focus(), setAll(open), toggleMeta(), showsMeta(), plan(), destroy() }.
 */
export function createThread(ctx) {
  const { store } = ctx;
  const openSteps = new Set();
  const runChoice = new Map();  // run key -> the user's own open or closed
  const runShown = new Map();   // run key -> how many of its last steps are drawn
  const clampOff = new Set();
  let showMeta = false;
  let atEnd = true;
  let unseen = 0;
  let lastCount = 0;
  let dead = false;

  const topNote = h('p', { class: 'cv-note muted', role: 'status', hidden: true });
  const list = h('div', { class: 'cv-turns' });
  const stateBox = h('div', { class: 'cv-state', hidden: true });
  const col = h('div', { class: 'cv-col' }, topNote, list, stateBox);
  const scroller = h('div', { class: 'cv-thread', role: 'feed', 'aria-label': t('chat_thread'), tabindex: '-1' }, col);
  const latest = h('button', { type: 'button', class: 'btn cv-latest', hidden: true });
  const el = h('div', { class: 'cv-threadwrap' }, scroller, latest);

  const rowCtx = {
    agent: ctx.agent,
    detail: (step, max) => store.detail(step, max),
    isOpen: (id) => openSteps.has(id),
    setOpen: (id, on) => { if (on) openSteps.add(id); else openSteps.delete(id); },
    pendingIds: () => new Set(store.state.pending.map((p) => p.stepId).filter(Boolean)),
    onChanges: ctx.onChanges,
    live: () => lastCount > 0,
  };

  // ---- blocks ----

  function userBlock(block) {
    const who = h('div', { class: 'cv-who' });
    const body = h('div', { class: 'cv-user' });
    const more = h('button', { type: 'button', class: 'btn cv-mini', text: t('chat_showMore'), hidden: true });
    more.addEventListener('click', () => { clampOff.add(block.key); node.update(node.block); });
    const node = { el: h('div', { class: 'cv-block cv-said' }, who, body, more), block, rev: null };
    node.update = (b) => {
      node.block = b;
      const s = b.step;
      if (node.rev === s.rev + ':' + clampOff.has(b.key)) return;
      node.rev = s.rev + ':' + clampOff.has(b.key);
      const from = s.kind === 'message';
      who.replaceChildren(...[h('strong', { text: from ? t('chat_fromAgent') : t('chat_you') }), s.at ? h('span', { text: '· ' + clock(s.at) }) : null,
        s.kind === 'queued' ? h('span', { class: 'chip', text: t('chat_queuedChip') }) : null,
        s.images ? h('span', { class: 'chip', text: plural(s.images, 'chat_images1', 'chat_images') }) : null].filter(Boolean));
      setClass(body, 'cv-user' + (from ? ' is-agent' : '') + (clampOff.has(b.key) ? '' : ' is-clamped'));
      setText(body, s.text || '');
      const long = (s.text || '').split('\n').length > CLAMP_LINES || (s.text || '').length > 1200 || s.truncated;
      more.hidden = !long || clampOff.has(b.key);
      if (clampOff.has(b.key) && s.truncated) store.detail(s).then((d) => { if (d.text?.text) setText(body, d.text.text); }, () => {});
    };
    return node;
  }

  function textBlock(block) {
    const body = h('div', { class: 'cv-text' });
    const node = { el: h('div', { class: 'cv-block' }, body), block, rev: null };
    const paint = (text, truncated) => {
      body.replaceChildren(...markdown(text, { openLink: openExternal, codeBlock: (code, lang) => codeBlock(code, { label: lang }) }));
      if (truncated) {
        const all = h('button', { type: 'button', class: 'btn cv-mini', text: t('chat_showAll') });
        all.addEventListener('click', () => store.detail(node.block.step).then((d) => paint(d.text?.text || text, false), () => {}));
        body.append(all);
      }
    };
    node.update = (b) => {
      node.block = b;
      if (node.rev === b.step.rev) return;
      node.rev = b.step.rev;
      paint(b.step.text || '', b.step.truncated);
    };
    return node;
  }

  function runBlock(block, turn) {
    const id = 'cv-r' + (++uid);
    const label = h('span', { class: 'cv-title' });
    const meta = h('span', { class: 'cv-meta' });
    const summary = h('button', { type: 'button', class: 'cv-summary cv-row', 'aria-controls': id, tabindex: '-1' },
      h('span', { class: 'cv-twisty', 'aria-hidden': 'true' }, icon('chevron')), label, meta);
    const earlier = h('button', { type: 'button', class: 'btn cv-mini cv-earlier', hidden: true });
    const rows = h('div', { class: 'cv-rows', id });
    const node = { el: h('div', { class: 'cv-block cv-run' }, summary, earlier, rows), block, turn, summary };
    const isOpen = (b) => (runChoice.has(b.key) ? runChoice.get(b.key) : !b.folded);
    summary.addEventListener('click', () => { runChoice.set(node.block.key, !isOpen(node.block)); node.update(node.block, node.turn); });
    earlier.addEventListener('click', () => { runShown.set(node.block.key, (runShown.get(node.block.key) || RUN_WINDOW) + 200); node.update(node.block, node.turn); });
    node.update = (b, tn) => {
      node.block = b;
      node.turn = tn;
      const open = isOpen(b);
      const s = b.summary;
      summary.hidden = !b.foldable;
      setAttr(summary, 'aria-expanded', String(open));
      setText(label, [plural(s.n, 'chat_steps1', 'chat_steps'), s.files ? plural(s.files, 'chat_files1', 'chat_files') : '', s.failed ? plural(s.failed, 'chat_failed1', 'chat_failed') : '']
        .filter(Boolean).join(' · '));
      setClass(summary, 'cv-summary cv-row' + (s.failed ? ' has-failed' : ''));
      setText(meta, seconds(s.durationMs));
      rows.hidden = !open;
      // A folded run holds no rows at all; a long open one only its last steps.
      const win = open ? runWindow(b.steps, runShown.get(b.key) || RUN_WINDOW) : { hidden: 0, steps: [] };
      earlier.hidden = !win.hidden;
      if (win.hidden) setText(earlier, t('chat_earlierInTurn', { n: win.hidden }));
      reconcile(rows, win.steps, (st) => st.id, (st) => createStepRow(st, rowCtx), (row, st) => row.update(st));
    };
    return node;
  }

  // A question or plan in the thread: answered ones in a line; a pending one points at the dock.
  function askBlock(block) {
    const row = createStepRow(block.step, {
      ...rowCtx,
      isOpen: (id) => openSteps.has(id),
    });
    const node = { el: h('div', { class: 'cv-block cv-ask' }), block, rev: null };
    node.update = (b) => {
      node.block = b;
      const s = b.step;
      if (node.rev === s.rev) return;
      node.rev = s.rev;
      let text;
      if (s.kind === 'plan') text = s.status === 'answered' ? t('chat_planApproved') : s.status === 'dismissed' ? t('chat_planReturned') : t('chat_planTitle');
      else {
        const q = s.questions?.[0] || {};
        const answer = s.status === 'dismissed' ? t('chat_skipped') : (s.answers || []).map((a) => (Array.isArray(a.answers) ? a.answers.join(', ') : a.answer)).filter(Boolean).join(' · ');
        text = s.status === 'pending' ? t('chat_questionTitle', { header: q.header || q.question || '' }) : t('chat_asked', { header: q.header || q.question || '', answer });
      }
      const pending = s.status === 'pending';
      const line = h('div', { class: 'cv-askline' + (pending ? ' is-pending' : '') },
        h('span', { class: 'cv-mark is-' + (pending ? 'waiting' : 'ok') }, pending ? h('i', { 'aria-hidden': 'true' }) : icon('check')),
        h('span', { class: 'cv-title', text }), pending ? h('span', { class: 'cv-word is-waiting', text: t('chat_stWaiting') }) : null);
      const parts = [line];
      if (s.kind === 'plan' && s.plan) {
        const body = h('div', { class: 'cv-text cv-plan-body' }, markdown(s.plan, { openLink: openExternal }));
        parts.push(h('details', { class: 'cv-plan', open: pending ? true : null }, h('summary', { text: t('chat_planTitle') }), body));
      }
      node.el.dataset.plan = s.kind === 'plan' ? '1' : '';
      node.el.replaceChildren(...parts);
    };
    void row;
    return node;
  }

  function systemBlock(block) {
    const s = block.step;
    if (s.kind === 'compact_boundary') {
      const text = typeof s.preTokens === 'number' && typeof s.postTokens === 'number'
        ? t('chat_compacted', { before: new Intl.NumberFormat(document.documentElement.lang).format(s.preTokens), after: new Intl.NumberFormat(document.documentElement.lang).format(s.postTokens) })
        : t('chat_compactedPlain');
      return { el: h('div', { class: 'cv-block cv-divider', role: 'separator' }, h('span', { text })), update() {} };
    }
    const row = createStepRow(s, rowCtx);
    return { el: h('div', { class: 'cv-block' }, row.el), update: (b) => row.update(b.step) };
  }

  function makeBlock(block, turn) {
    if (block.kind === 'run') return runBlock(block, turn);
    if (block.kind === 'assistant') return textBlock(block);
    if (block.kind === 'question') return askBlock(block);
    if (block.kind === 'user' && ['prompt', 'queued', 'message'].includes(block.step.kind)) return userBlock(block);
    return systemBlock(block);
  }

  // ---- turns ----

  function makeTurn(turn) {
    const id = 'cv-t' + (++uid);
    const blocks = h('div', { class: 'cv-blocks' });
    const live = h('div', { class: 'cv-live', role: 'status', hidden: true },
      h('span', { class: 'cv-mark is-running', 'aria-hidden': 'true' }, h('i')), h('span', { class: 'cv-live-text' }), h('span', { class: 'cv-live-secs', 'aria-hidden': 'true' }));
    const figures = h('span');
    const copy = h('button', { type: 'button', class: 'cv-link', text: t('chat_copy') });
    const foot = h('div', { class: 'cv-foot', hidden: true }, figures, copy);
    const node = { el: h('article', { class: 'cv-turn', id, 'aria-setsize': '-1' }, blocks, live, foot), turn };
    copy.addEventListener('click', () => copyWithToast(turnMarkdown(node.turn), t('chat_copied')));
    node.update = (tn, index, isLast) => {
      node.turn = tn;
      const working = isLast && ctx.working();
      setAttr(node.el, 'aria-posinset', String(index + 1));
      reconcile(blocks, turnBlocks(tn, { live: working, showMeta }), (b) => b.key, (b) => makeBlock(b, tn), (b, block) => b.update(block, tn));
      const who = blocks.querySelector('.cv-who');
      if (who) { who.id = id + '-who'; node.el.setAttribute('aria-labelledby', who.id); } else node.el.removeAttribute('aria-labelledby');
      live.hidden = !working;
      if (working) setText(live.querySelector('.cv-live-text'), t('chat_working'));
      const said = !!turnMarkdown(tn);
      foot.hidden = working || (!tn.ended && isLast && !said) || (tn.durationMs === null && !tn.tokens && !said);
      const lower = tn.partial ? '≥ ' : '';
      setText(figures, [tn.durationMs !== null ? lower + seconds(tn.durationMs) : '', tn.tokens ? lower + tokens(tn.tokens) + ' tokens' : '',
        tn.files ? plural(tn.files, 'chat_files1', 'chat_files') : ''].filter(Boolean).join(' · '));
      copy.hidden = !said;
    };
    return node;
  }

  // ---- scrolling ----

  const distance = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
  const toEnd = () => { scroller.scrollTop = scroller.scrollHeight; atEnd = true; unseen = 0; paintLatest(); };

  function paintLatest() {
    const s = store.state;
    const count = unseen + s.missed;
    latest.hidden = atEnd && s.following;
    setText(latest, count ? t('chat_latestNew', { n: count }) : t('chat_latest'));
    setClass(latest, 'btn cv-latest' + (s.pending.length ? ' needs-you' : ''));
  }
  latest.addEventListener('click', async () => {
    if (!store.state.following) await store.reload();
    toEnd();
  });

  async function pageBack() {
    if (!store.state.more || store.state.loadingEarlier) return;
    const ok = await store.loadEarlier();
    if (!ok || dead) return;
    // What is on screen stays where it is while a page is put above it. The anchor is the
    // lower edge of the first turn in view: a turn keeps its element, and whatever is added
    // above it or at its start moves that edge by exactly as much.
    const top = scroller.getBoundingClientRect().top;
    const anchor = [...list.children].find((turn) => turn.getBoundingClientRect().bottom > top);
    const before = anchor ? anchor.getBoundingClientRect().bottom : 0;
    render({ keepScroll: true });
    if (anchor?.isConnected) scroller.scrollTop += anchor.getBoundingClientRect().bottom - before;
  }

  scroller.addEventListener('scroll', () => {
    atEnd = distance() <= NEAR_END;
    if (atEnd && unseen) unseen = 0;
    paintLatest();
    if (scroller.scrollTop < NEAR_TOP) pageBack();
  }, { passive: true });

  // The dock and the composer take room from the thread: a reader at the end stays there.
  const sized = new ResizeObserver(() => { if (atEnd && !dead) scroller.scrollTop = scroller.scrollHeight; });
  sized.observe(scroller);

  // ---- keyboard: the rows are one tab stop, walked with the arrows ----

  const rows = () => [...scroller.querySelectorAll('.cv-row:not([hidden]):not(:disabled)')].filter((r) => r.getClientRects().length);
  function setCurrent(row, focus = true) {
    for (const r of scroller.querySelectorAll('.cv-row[tabindex="0"]')) r.tabIndex = -1;
    if (!row) return;
    row.tabIndex = 0;
    if (focus) row.focus();
  }
  scroller.addEventListener('focusin', (e) => { const row = e.target.closest?.('.cv-row'); if (row) setCurrent(row, false); });
  scroller.addEventListener('keydown', (e) => {
    const row = e.target.closest?.('.cv-row');
    if (!row || e.ctrlKey || e.metaKey || e.altKey) return;
    const all = rows();
    const i = all.indexOf(row);
    const turnOf = (r) => r.closest('.cv-turn');
    const jumpTurn = (step) => {
      const turns = [...list.children];
      const next = turns[turns.indexOf(turnOf(row)) + step];
      const first = next && [...next.querySelectorAll('.cv-row:not([hidden]):not(:disabled)')][0];
      if (first) setCurrent(first); else if (next) next.scrollIntoView({ block: 'start' });
    };
    const open = row.getAttribute('aria-expanded') === 'true';
    const act = {
      ArrowDown: () => setCurrent(all[i + 1] || row),
      ArrowUp: () => setCurrent(all[i - 1] || row),
      Home: () => setCurrent(all[0]),
      End: () => { toEnd(); setCurrent(all[all.length - 1]); },
      ArrowRight: () => { if (!open) row.click(); },
      ArrowLeft: () => { if (open) row.click(); },
      ']': () => jumpTurn(1),
      '[': () => jumpTurn(-1),
      '/': () => ctx.onCompose?.(),
      d: () => row.closest('.cv-item')?.querySelector('.cv-diffbtn:not([hidden])')?.click(),
      c: () => turnOf(row)?.querySelector('.cv-foot .cv-link:not([hidden])')?.click(),
    }[e.key.length === 1 ? e.key.toLowerCase() : e.key];
    if (!act) return;
    e.preventDefault();
    act();
  });

  // ---- render ----

  function paintState() {
    const s = store.state;
    const agent = ctx.agent();
    const card = (title, text, ...actions) => h('div', { class: 'state-card' }, h('h2', { text: title }), text ? h('p', { class: 'muted', text }) : null,
      actions.length ? h('div', { class: 'cv-state-actions' }, actions) : null);
    const emptyArt = (node) => { const a = createArt('chat-empty', 'fx-art is-compact is-alive'); if (a) node.prepend(a); return node; };
    const terminal = h('button', { type: 'button', class: 'btn primary', text: t('chat_showTerminal'), onclick: ctx.onTerminal });
    let content = null;
    if (s.status === 'loading') content = h('p', { class: 'state-loading cv-delayed', text: t('loading') });
    else if (s.status === 'waiting') content = emptyArt(card(t('chat_emptyTitle'), t('chat_emptyText', { agent }), h('p', { class: 'muted', role: 'status', text: t('chat_waitingStart', { agent }) })));
    else if (ctx.blocked?.() && (s.status === 'none' || s.status === 'gone')) content = null; // the banner says what it waits for
    else if (s.status === 'none') content = card(t('chat_noRecordTitle'), t('chat_noRecordText'), terminal);
    else if (s.status === 'gone') content = card(t('chat_goneTitle'), t('chat_goneText', { agent }), terminal);
    else if (s.status === 'error') content = card(t('chat_loadFailed'), s.error?.message || '', h('button', { type: 'button', class: 'btn primary', text: t('retry'), onclick: () => store.retry() }));
    else if (!s.steps.length) content = emptyArt(card(t('chat_emptyTitle'), t('chat_emptyText', { agent })));
    stateBox.hidden = !content;
    list.hidden = s.status !== 'ready';
    // The same state is not rebuilt on every update: its buttons keep the focus.
    const sig = s.status + ':' + (content ? 1 : 0) + ':' + agent + ':' + (s.error?.message || '');
    if (stateBox.dataset.sig !== sig) { stateBox.dataset.sig = sig; stateBox.replaceChildren(...(content ? [content] : [])); }
  }

  function render({ keepScroll = false } = {}) {
    if (dead) return;
    const s = store.state;
    const wasAtEnd = atEnd;
    const turns = groupTurns(s.steps);
    reconcile(list, turns, (tn) => tn.key, makeTurn, (node, tn) => node.update(tn, turns.indexOf(tn), tn === turns[turns.length - 1] && s.following));
    paintState();
    setClass(scroller, 'cv-thread' + (s.stale ? ' is-stale' : ''));
    setAttr(scroller, 'aria-busy', s.loadingEarlier || s.status === 'loading' ? 'true' : null);
    let note = '';
    if (s.loadingEarlier) note = t('chat_loadingEarlier');
    else if (s.reset && !s.more) note = t('chat_newConversation');
    else if (!s.more && s.first > 1 && s.steps.length && s.steps[0].seq <= s.first) note = t('chat_earlierGone', { n: new Intl.NumberFormat(document.documentElement.lang).format(ctx.keep || 5000) });
    topNote.hidden = !note;
    setText(topNote, note);
    if (!scroller.querySelector('.cv-row[tabindex="0"]')) { const all = rows(); if (all.length) all[all.length - 1].tabIndex = 0; }
    const grew = s.steps.length - lastCount;
    lastCount = s.steps.length;
    if (!keepScroll) {
      if (wasAtEnd) toEnd();
      else if (grew > 0) unseen += grew;
    }
    paintLatest();
    tick();
  }

  function tick() {
    if (dead || document.hidden) return;
    tickRows(scroller);
    const since = ctx.since();
    for (const secs of scroller.querySelectorAll('.cv-live:not([hidden]) .cv-live-secs')) setText(secs, since ? ' · ' + seconds(Math.max(0, Date.now() - since)) : '');
  }
  const timer = setInterval(tick, 1000);

  return {
    el,
    render,
    toEnd,
    atEnd: () => atEnd,
    toStart: () => { scroller.scrollTop = 0; },
    focus: () => (scroller.querySelector('.cv-row[tabindex="0"]') || scroller).focus({ preventScroll: true }),
    setAll(open) {
      for (const tn of groupTurns(store.state.steps)) for (const b of turnBlocks(tn, { showMeta })) if (b.kind === 'run' && b.foldable) runChoice.set(b.key, open);
      render({ keepScroll: true });
    },
    toggleMeta: () => { showMeta = !showMeta; render({ keepScroll: true }); },
    showsMeta: () => showMeta,
    plan() {
      const plans = [...list.querySelectorAll('.cv-ask[data-plan="1"]')];
      const last = plans[plans.length - 1];
      if (last) { last.querySelector('details')?.setAttribute('open', ''); last.scrollIntoView({ block: 'start' }); }
      return !!last;
    },
    scroll: () => scroller.scrollTop,
    restore: (top) => { if (atEnd) toEnd(); else scroller.scrollTop = top; },
    destroy() { dead = true; clearInterval(timer); sized.disconnect(); },
  };
}
