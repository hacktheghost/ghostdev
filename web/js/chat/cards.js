// What the agent is waiting for, docked above the composer: a permission request, a question
// or a plan. Answers are typed into the agent's own dialog (keys.js); every card can also
// send the user to the terminal, where the dialog itself is.
import { h, setText } from '../core/dom.js';
import { t } from '../i18n/index.js';
import { openExternal } from '../core/external.js';
import { render as markdown } from './markdown.js';
import { isDestructive } from './model.js';
import { dismissSends, permissionSends, planSends, questionSends } from './keys.js';

const requestKey = (p) => p.kind + ':' + (p.stepId || p.tool + '/' + p.title) + ':' + (p.at || '');

/**
 * ctx: { store, agent(), send(sends) -> Promise<boolean>, onTerminal(), mode() }.
 * Returns { el, render(), key(event) -> handled, focus() }.
 */
export function createDock(ctx) {
  const { store } = ctx;
  const el = h('div', { class: 'cv-dock', hidden: true });
  const alert = h('div', { class: 'offscreen', role: 'alert' });
  let shown = 0;
  let sig = '';
  let known = new Set();
  let busy = false;
  // A phone on its side, or with its keyboard open: the request is one line until it is opened.
  const short = window.matchMedia('(pointer: coarse) and (max-height: 500px)');
  let open = false;
  let digits = null; // what the number keys do on the card shown

  const stepOf = (p) => (p.stepId ? store.state.steps.find((s) => s.id === p.stepId) : null);
  const terminalButton = () => h('button', { type: 'button', class: 'btn', text: t('chat_openTerminal'), onclick: ctx.onTerminal });

  async function answer(sends) {
    if (busy || !sends || !sends.length) return;
    busy = true;
    for (const b of el.querySelectorAll('button, input, textarea')) b.disabled = true;
    const ok = await ctx.send(sends);
    busy = false;
    // The card goes when the server says the request is over. If it does not (the keys did
    // not mean what was expected, or the send failed), it is usable again.
    if (!ok) { sig = ''; render(); return; }
    const was = sig;
    setTimeout(() => { if (sig === was && !el.hidden) { sig = ''; render(); } }, 4000);
  }

  function permissionCard(p) {
    const step = stepOf(p);
    const command = step?.input?.command || step?.input?.file_path || step?.input?.url || step?.input?.pattern || '';
    const destructive = isDestructive(p.title, command, step?.title);
    // Without the call it is about, what it would run is unknown: no number keys either.
    const keyed = !destructive && !!p.stepId;
    const allow = h('button', { type: 'button', class: 'btn primary', onclick: () => answer(permissionSends('allow')) }, keyed ? h('kbd', { text: '1' }) : null, t('chat_allowOnce'));
    const session = h('button', { type: 'button', class: 'btn', onclick: () => answer(permissionSends('allow_session')) }, keyed ? h('kbd', { text: '2' }) : null, t('chat_allowSession'));
    const deny = h('button', { type: 'button', class: 'btn', onclick: () => answer(permissionSends('deny', instead.value)) }, keyed ? h('kbd', { text: '3' }) : null, t('chat_deny'));
    const instead = h('input', { type: 'text', class: 'cv-instead', placeholder: t('chat_instead'), 'aria-label': t('chat_instead') });
    instead.addEventListener('input', () => setText(deny.lastChild, instead.value.trim() ? t('chat_denySend') : t('chat_deny')));
    instead.addEventListener('keydown', (e) => { if (e.key === 'Enter' && instead.value.trim()) { e.preventDefault(); deny.click(); } });
    digits = !keyed ? null : { 1: () => allow.click(), 2: () => session.click(), 3: () => deny.click() };
    const body = [];
    if (!p.stepId) body.push(h('p', { text: t('chat_unmatched', { agent: ctx.agent(), tool: p.tool || '', title: p.title || '' }) }));
    else {
      if (p.title && p.title !== command) body.push(h('p', { class: 'cv-card-what', text: p.title }));
      if (command) body.push(h('pre', { class: 'cv-code', tabindex: '0', text: command }));
    }
    if (destructive) body.push(h('p', { class: 'cv-warn', text: t('chat_destructive') }));
    return {
      title: t('chat_permTitle', { tool: p.tool || '' }) + (p.subagent ? ' · ' + t('chat_fromSubagent') : ''),
      said: t('chat_alertPerm', { tool: p.tool || '', title: p.title || '' }),
      destructive,
      body,
      actions: [allow, session, deny, instead, h('span', { class: 'spacer' }), terminalButton()],
    };
  }

  function questionCard(p) {
    const step = stepOf(p);
    const questions = step?.questions || [];
    const said = t('chat_alertQuestion', { agent: ctx.agent() });
    if (!questions.length || questions.some((q) => q.multiSelect) || questions.some((q) => q.options.length > 8)) {
      digits = null;
      return { title: t('chat_question'), said, body: [h('p', { text: questions[0]?.question || '' }), h('p', { class: 'muted', text: questions.length ? t('chat_multiTerminal') : t('chat_inTerminal') })], actions: [h('span', { class: 'spacer' }), terminalButton()] };
    }
    const answers = questions.map(() => null);
    const others = [];
    const body = [];
    const name = 'cv-q' + Date.now();
    const submit = h('button', { type: 'button', class: 'btn primary', text: t('chat_answer'), disabled: true });
    const check = () => { submit.disabled = answers.some((a, i) => !a || (a.other !== undefined && !others[i].value.trim())); };
    questions.forEach((q, i) => {
      const other = h('input', { type: 'text', class: 'cv-instead', 'aria-label': t('chat_other') });
      others.push(other);
      const pick = (a, radio) => { answers[i] = a; if (radio) radio.checked = true; check(); };
      const group = h('div', { class: 'cv-options', role: 'radiogroup', 'aria-label': q.question },
        q.options.map((o, n) => {
          const radio = h('input', { type: 'radio', name: name + i, onchange: () => pick({ option: n }) });
          return h('label', { class: 'cv-option' }, radio, questions.length === 1 ? h('kbd', { text: String(n + 1) }) : null,
            h('span', {}, h('strong', { text: o.label }), o.description ? h('span', { class: 'muted', text: ' — ' + o.description }) : null));
        }));
      const otherRadio = h('input', { type: 'radio', name: name + i, onchange: () => { pick({ other: '' }); other.focus(); } });
      other.addEventListener('input', () => { answers[i] = { other: other.value }; otherRadio.checked = true; check(); });
      other.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !submit.disabled) { e.preventDefault(); submit.click(); } });
      group.append(h('label', { class: 'cv-option' }, otherRadio, h('span', { text: t('chat_other') }), other));
      body.push(h('p', { class: 'cv-card-what', text: (questions.length > 1 ? (q.header ? q.header + ' · ' : '') : '') + q.question }), group);
    });
    submit.addEventListener('click', () => answer(questionSends(questions, answers.map((a, i) => (a?.other !== undefined ? { other: others[i].value } : a)))));
    // One question: a digit picks and answers at once, as in the agent's own dialog.
    digits = questions.length === 1 ? Object.fromEntries(questions[0].options.map((o, n) => [n + 1, () => answer(questionSends(questions, [{ option: n }]))])) : null;
    return {
      title: questions.length === 1 && questions[0].header ? t('chat_questionTitle', { header: questions[0].header }) : t('chat_question'),
      said,
      body,
      actions: [submit, h('button', { type: 'button', class: 'btn', text: t('chat_skip'), onclick: () => answer(dismissSends()) }), h('span', { class: 'spacer' }), terminalButton()],
    };
  }

  function planCard(p) {
    const step = stepOf(p);
    const change = h('input', { type: 'text', class: 'cv-instead', placeholder: t('chat_planChange'), 'aria-label': t('chat_planChange') });
    const hint = h('span', { class: 'cv-warn', role: 'status' });
    const approve = h('button', { type: 'button', class: 'btn primary', text: t('chat_planApprove'), onclick: () => answer(planSends(true, { mode: ctx.mode() })) });
    const keep = h('button', { type: 'button', class: 'btn', text: t('chat_planKeep') });
    keep.addEventListener('click', () => {
      if (!change.value.trim()) { setText(hint, t('chat_planNeedText')); change.focus(); return; }
      answer(planSends(false, { text: change.value }));
    });
    change.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); keep.click(); } });
    digits = null;
    return {
      title: t('chat_planTitle'),
      said: t('chat_alertPlan', { agent: ctx.agent() }),
      body: [step?.plan ? h('div', { class: 'cv-text cv-plan-body' }, markdown(step.plan, { openLink: openExternal })) : h('p', { class: 'muted', text: t('chat_inTerminal') })],
      actions: [approve, keep, change, hint, h('span', { class: 'spacer' }), terminalButton()],
    };
  }

  function render() {
    const pending = store.state.status === 'ready' ? store.state.pending : [];
    // The step of a question arrives with the request: its text is part of what is shown.
    const next = pending.map((p) => requestKey(p) + ':' + (stepOf(p)?.rev ?? '')).join('|') + '#' + Math.min(shown, Math.max(0, pending.length - 1));
    el.hidden = !pending.length;
    if (!pending.length) { sig = ''; shown = 0; digits = null; known = new Set(); el.replaceChildren(); return; }
    if (next === sig) return;
    sig = next;
    shown = Math.min(shown, pending.length - 1);
    const p = pending[shown];
    const card = p.kind === 'permission' ? permissionCard(p) : p.kind === 'plan' ? planCard(p) : questionCard(p);
    const nav = pending.length > 1 ? h('span', { class: 'cv-card-nav' },
      h('button', { type: 'button', class: 'btn cv-mini', 'aria-label': t('chat_reqPrev'), text: '‹', disabled: shown === 0, onclick: () => { shown -= 1; render(); } }),
      h('span', { text: t('chat_reqOf', { i: shown + 1, n: pending.length }) }),
      h('button', { type: 'button', class: 'btn cv-mini', 'aria-label': t('chat_reqNext'), text: '›', disabled: shown === pending.length - 1, onclick: () => { shown += 1; render(); } })) : null;
    const title = h('h3', { class: 'cv-card-title', id: 'cv-card-title-' + shown, text: card.title });
    el.replaceChildren(h('div', { class: 'cv-card' + (card.destructive ? ' is-destructive' : ''), role: 'group', 'aria-labelledby': title.id },
      h('div', {
        class: 'cv-card-head',
        // Folded, the whole line opens it.
        onclick: (e) => { if (el.classList.contains('is-folded') && !e.target.closest('button')) { open = true; fold(); } },
      }, h('span', { class: 'cv-mark is-waiting', 'aria-hidden': 'true' }, h('i')), title,
        h('span', { class: 'cv-card-peek', text: p.title || stepOf(p)?.questions?.[0]?.question || '' }), h('span', { class: 'spacer' }), nav,
        h('button', { type: 'button', class: 'btn cv-card-fold', onclick: () => { open = !open; fold(); } })),
      h('div', { class: 'cv-card-body' }, card.body), h('div', { class: 'cv-card-actions' }, card.actions)), alert);
    // A request is announced once, when it arrives.
    const keys = new Set(pending.map(requestKey));
    if (!known.has(requestKey(p))) setText(alert, card.said);
    if (known.size && !known.has(requestKey(p))) open = false;
    known = keys;
    fold();
  }

  function fold() {
    el.classList.toggle('is-folded', short.matches && !open);
    el.classList.toggle('is-unfolded', short.matches && open);
    const button = el.querySelector('.cv-card-fold');
    if (!button) return;
    button.setAttribute('aria-expanded', String(open));
    setText(button, t(open ? 'chat_reqFold' : 'chat_reqOpen'));
  }
  short.addEventListener('change', () => {
    // The keyboard that made the screen short was opened by a field of the card.
    if (short.matches) open = el.contains(document.activeElement);
    fold();
  });

  return {
    el,
    render,
    count: () => (el.hidden ? 0 : store.state.pending.length),
    /** A number key pressed outside a text field answers the card shown, unless it can delete work. */
    key(e) {
      if (el.hidden || busy || !digits || e.ctrlKey || e.metaKey || e.altKey) return false;
      const run = digits[e.key];
      if (!run) return false;
      e.preventDefault();
      run();
      return true;
    },
    focus: () => el.querySelector('.cv-card-actions button:not(:disabled)')?.focus(),
  };
}
