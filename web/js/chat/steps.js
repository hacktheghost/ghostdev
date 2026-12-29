// One row of the thread per step, and what opening it shows. A row keeps its element while
// its step changes (a tool call that gets its result), so nothing flickers and focus stays.
import { h, icon, setAttr, setClass, setText } from '../core/dom.js';
import { t } from '../i18n/index.js';
import { clock } from '../core/format.js';
import { copyWithToast } from '../ui/clipboard.js';
import { MARK_KEYS, fileLabel, markOf, permissionKey, resultKey, seconds, tokens } from './model.js';

let uid = 0;
const sr = (text) => h('span', { class: 'offscreen', text });

function markEl() {
  const el = h('span', { class: 'cv-mark' });
  let shown = null;
  return {
    el,
    set(mark) {
      if (mark === shown) return;
      shown = mark;
      setClass(el, 'cv-mark is-' + mark);
      const glyph = mark === 'ok' ? icon('check') : mark === 'error' ? icon('x') : mark === 'denied' ? icon('blocked') : h('i', { 'aria-hidden': 'true' });
      el.replaceChildren(glyph, sr(t(MARK_KEYS[mark] || 'chat_stDone')));
    },
  };
}

/** A block of text that scrolls, with Copy and, when it was cut, Show all. */
export function codeBlock(text, { label = '', more = null } = {}) {
  const pre = h('pre', { class: 'cv-code', tabindex: '0', text });
  const tools = h('div', { class: 'cv-code-tools' },
    label ? h('span', { class: 'cv-code-label', text: label }) : null,
    h('span', { class: 'spacer' }),
    h('button', { type: 'button', class: 'btn cv-mini', text: t('chat_copy'), onclick: () => copyWithToast(pre.textContent, t('chat_copied')) }));
  if (more) {
    const all = h('button', { type: 'button', class: 'btn cv-mini', text: t('chat_showAll') });
    all.addEventListener('click', async () => {
      all.disabled = true;
      try {
        const full = await more();
        setText(pre, full.text);
        if (full.truncated) all.replaceWith(h('span', { class: 'muted', text: t('chat_tooLong') }));
        else all.remove();
      } catch (e) { all.disabled = false; }
    });
    tools.append(all);
  }
  return h('div', { class: 'cv-codewrap' }, tools, pre);
}

// The hunks of an edit as coloured lines: read-only, nothing to stage here.
function hunk(text) {
  return h('pre', { class: 'cv-code cv-hunk', tabindex: '0' }, text.split('\n').map((line) => h('span', {
    class: line.startsWith('@@') ? 'cv-hunk-head' : line.startsWith('+') ? 'cv-hunk-add' : line.startsWith('-') ? 'cv-hunk-del' : null, text: line + '\n',
  })));
}

const facts = (input) => h('dl', { class: 'cv-facts' }, Object.entries(input || {}).map(([key, value]) => h('div', { class: 'fact' },
  h('dt', { text: key }), h('dd', {}, h('span', { class: 'fact-value code', text: typeof value === 'string' ? value : JSON.stringify(value) })))));

// What a row shows when open. The list's own text first; "Show all" asks for the rest.
function fillDetail(region, step, ctx) {
  const full = (pick) => () => ctx.detail(step).then((d) => pick(d) || { text: '', truncated: false });
  const parts = [];
  if (step.type === 'tool') {
    if (Object.keys(step.input || {}).length) parts.push(h('div', { class: 'cv-detail-head', text: t('chat_input') }), facts(step.input));
    if (step.file) {
      const slot = h('div', { class: 'cv-diffslot' }, h('p', { class: 'muted', text: t('loading') }));
      parts.push(h('p', { class: 'cv-caption muted', text: t('chat_editCaption') }), slot);
      ctx.detail(step).then((d) => slot.replaceChildren(d.diff?.text ? hunk(d.diff.text) : h('p', { class: 'muted', text: t('chat_noOutput') })),
        (e) => slot.replaceChildren(h('p', { class: 'muted', text: e.message })));
    }
    if (step.output?.text) parts.push(codeBlock(step.output.text, { label: t('chat_output'), more: step.output.truncated ? full((d) => d.output) : null }));
    else if (step.status !== 'running' && !step.file) parts.push(h('p', { class: 'muted', text: t('chat_noOutput') }));
    if (step.status === 'error' && step.tool) {
      // Shell commands keep what they wrote to stderr apart; it is in the detail only.
      const slot = h('div');
      parts.push(slot);
      ctx.detail(step).then((d) => { if (d.stderr?.text) slot.replaceChildren(codeBlock(d.stderr.text, { label: t('chat_errors') })); }, () => {});
    }
  } else if (step.type === 'unknown') {
    const slot = h('div', {}, h('button', { type: 'button', class: 'btn cv-mini', text: t('chat_showRaw'), onclick: () => ctx.detail(step).then((d) => slot.replaceChildren(codeBlock(d.raw?.text || '')), () => {}) }));
    parts.push(slot);
  } else {
    parts.push(codeBlock(step.text || '', { more: step.truncated ? full((d) => d.text) : null }));
  }
  region.replaceChildren(...parts);
}

// A slash command is recorded inside tags: "/compact keep the plan" is what was typed.
function commandTitle(text) {
  const name = /<command-name>([^<]*)<\/command-name>/.exec(text);
  const args = /<command-args>([^<]*)<\/command-args>/.exec(text);
  return name ? (name[1].trim() + ' ' + (args ? args[1].trim() : '')).trim() : text.split('\n')[0];
}

// What kind of row a step is, apart from tools: the name in the tool column and its title.
function describe(step, ctx) {
  if (step.type === 'thinking') return { name: '', title: step.durationMs ? t('chat_thought', { time: seconds(step.durationMs) }) : t('chat_thoughtShort'), open: step.chars > 0, quiet: true };
  if (step.type === 'unknown') return { name: '', title: t('chat_unknownRow', { reason: step.reason || '' }), open: true, quiet: true };
  if (step.type === 'system') return { name: '', title: step.text || step.kind || '', open: false, quiet: step.level !== 'error', error: step.level === 'error' };
  if (step.type === 'user') {
    if (step.kind === 'command' || step.kind === 'command-output') return { name: '/', title: commandTitle(step.text || ''), open: true };
    if (step.kind === 'shell' || step.kind === 'shell-output') return { name: '!', title: (step.text || '').split('\n')[0], open: true };
    if (step.kind === 'notification') return { name: '', title: t('chat_notification'), open: !!step.text, quiet: true };
    if (step.kind === 'compact-summary') return { name: '', title: t('chat_summaryRow'), open: true, quiet: true };
    if (step.kind === 'meta') return { name: '', title: t('chat_metaRow', { agent: ctx.agent() }), open: !!step.text, quiet: true };
  }
  return { name: step.tool || '', title: step.title || '', open: true };
}

/**
 * A row. ctx: { agent(), detail(step) -> Promise, isOpen(id), setOpen(id, on), pendingIds(),
 * onChanges(step) }. Returns { el, update(step), button }.
 */
export function createStepRow(first, ctx) {
  const id = 'cv-d' + (++uid);
  const mark = markEl();
  const name = h('span', { class: 'cv-tool' });
  const title = h('bdi', { class: 'cv-title' });
  const chips = h('span', { class: 'cv-chips' });
  const meta = h('span', { class: 'cv-meta' });
  const twisty = h('span', { class: 'cv-twisty', 'aria-hidden': 'true' }, icon('chevron'));
  const button = h('button', { type: 'button', class: 'cv-step cv-row', 'aria-controls': id, tabindex: '-1' }, mark.el, name, title, chips, meta, twisty);
  const changes = h('button', { type: 'button', class: 'btn cv-mini cv-diffbtn', text: t('chat_changes'), title: t('chat_changesHint'), hidden: true, tabindex: '-1' });
  const region = h('div', { class: 'cv-detail', id, role: 'region', hidden: true });
  const el = h('div', { class: 'cv-item' }, h('div', { class: 'cv-steprow' }, button, changes), region);
  let step = first;
  let filledRev = null;

  function paintOpen() {
    const open = ctx.isOpen(step.id);
    setAttr(button, 'aria-expanded', button.disabled ? null : String(open));
    region.hidden = !open;
    if (open && filledRev !== step.rev) { filledRev = step.rev; fillDetail(region, step, ctx); }
    if (!open && filledRev !== null) { filledRev = null; region.replaceChildren(); } // closed rows hold no detail
  }
  button.addEventListener('click', () => { ctx.setOpen(step.id, !ctx.isOpen(step.id)); paintOpen(); });
  changes.addEventListener('click', () => ctx.onChanges(step));

  function update(next) {
    step = next;
    el.dataset.step = step.id;
    const what = describe(step, ctx);
    const state = step.type === 'tool' ? markOf(step, ctx.pendingIds()) : what.error ? 'error' : 'ok';
    mark.set(state);
    mark.el.style.visibility = step.type !== 'tool' && !what.error ? 'hidden' : '';
    setClass(el, 'cv-item' + (what.quiet ? ' is-quiet' : '') + (step.sidechain ? ' is-side' : ''));
    const agentCall = step.type === 'tool' && step.tool === 'Agent';
    setText(name, agentCall ? t('chat_subagent') : what.name);
    const label = step.file ? fileLabel(step.file) : what.title;
    setText(title, label);
    setAttr(title, 'title', step.file ? step.file.path : what.title);
    const bits = [];
    if (step.file) {
      if (step.file.added !== undefined && step.file.added !== null) bits.push(h('span', { class: 'add', text: '+' + step.file.added }), h('span', { class: 'del', text: '−' + (step.file.removed || 0) }));
      if (step.file.op === 'create') bits.push(h('span', { class: 'chip', text: t('chat_newFile') }));
      if (!step.file.rel) bits.push(h('span', { class: 'chip warn', text: t('chat_outside') }));
    }
    if (step.sidechain) bits.push(h('span', { class: 'chip', text: t('chat_fromSubagent') }));
    const allowed = permissionKey(step);
    if (allowed) bits.push(h('span', { class: 'chip', text: t(allowed) }));
    const result = step.type === 'tool' ? resultKey(step) : null;
    if (state === 'waiting') bits.push(h('span', { class: 'cv-word is-waiting', text: t('chat_stWaiting') }));
    else if (result) bits.push(h('span', { class: 'cv-word is-' + step.status, text: t(result).toLowerCase() }));
    const sig = bits.map((b) => b.className + b.textContent).join('|');
    if (chips.dataset.sig !== sig) { chips.dataset.sig = sig; chips.replaceChildren(...bits); }
    let time = '';
    if (agentCall && step.agent) time = t('chat_subagentMeta', { tools: step.agent.toolUses ?? 0, tokens: tokens(step.agent.tokens ?? 0), time: seconds(step.agent.durationMs ?? step.durationMs) });
    else if (step.type === 'tool' && step.status === 'running' && state !== 'waiting') time = seconds(Math.max(0, Date.now() - (step.startedAt || step.at || Date.now())));
    else if (step.type === 'tool') time = seconds(step.durationMs);
    else if (step.type === 'system' && step.at) time = clock(step.at);
    setText(meta, time);
    setAttr(meta, 'data-since', step.type === 'tool' && step.status === 'running' && state !== 'waiting' ? String(step.startedAt || step.at || '') : null);
    button.disabled = !what.open;
    twisty.style.visibility = what.open ? '' : 'hidden';
    setAttr(button, 'aria-label', [step.type === 'tool' ? t(MARK_KEYS[state]) : '', name.textContent, label, time].filter(Boolean).join(', '));
    changes.hidden = !(step.file && step.file.rel && step.status !== 'running' && step.status !== 'denied');
    if (what.error && !el.hasAttribute('role') && ctx.live?.()) el.setAttribute('role', 'alert');
    paintOpen();
  }
  update(first);
  return { el, update, button, get step() { return step; } };
}

/** Counters of running steps move once a second. */
export function tickRows(root) {
  for (const el of root.querySelectorAll('.cv-meta[data-since]')) {
    const since = Number(el.dataset.since);
    if (since) setText(el, seconds(Math.max(0, Date.now() - since)));
  }
}
