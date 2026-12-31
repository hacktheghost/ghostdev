// An installation, an update or a way back as it goes: its steps, what is behind them, Cancel,
// and how it ended with what can be done next. The same view in the dialog, on the setup page
// and in the list of agents; it changes what differs, so an open "Details" stays open.
import { h, icon, setAttr, setText } from '../core/dom.js';
import { has, t } from '../i18n/index.js';
import { copyWithToast } from '../ui/clipboard.js';
import { fail } from '../ui/toast.js';
import { onSoftware, order, software, watching } from './software-state.js';
import { endText, itemOf, jobOf, stepsOf, titleOf, waitText, waysOut, whyText, working } from './software-model.js';

const say = ({ key, vars }) => t(key, vars);
const FACT = { command: 'sw_f_command', file: 'sw_f_file', script: 'sw_f_script', package: 'sw_f_package' };

function factRows(job) {
  return job.facts.map((f) => {
    const sum = f.sha256 ? `SHA-256 ${f.sha256}` : f.sha512 ? `SHA-512 ${f.sha512}` : '';
    const more = [
      f.from && f.from !== (f.text || f.url) ? `${t('sw_f_from')}: ${f.from}` : '',
      sum ? `${sum} (${t(f.checked ? 'sw_checked' : 'sw_notChecked')})` : '',
      f.checked && !sum ? t(f.checked === 'npm' ? 'sw_checkedNpm' : 'sw_checked') : '',
      f.path ? `${t('sw_f_path')}: ${f.path}` : '',
      f.note || '',
    ].filter(Boolean);
    return [h('dt', { text: t(FACT[f.kind] || 'sw_f_file') }), h('dd', {}, h('code', { text: f.text || f.url }), more.map((line) => h('span', { text: line })))];
  });
}

/** The details as text, for whoever asks for help with them. */
export const plainDetails = (job) => [`${job.name}: ${job.action} (${job.method})`, `${job.from || '-'} -> ${job.to || '-'}`, job.cause ? `cause: ${job.cause}` : '', '',
  ...job.facts.map((f) => [f.kind, f.text || f.url, f.sha256 || f.sha512 || '', f.path || ''].filter(Boolean).join('  ')), '', job.detail || job.output].join('\n');

/**
 * onSignIn(): offered at the end of an agent's installation. onWay(way): another way after a
 * failure ('terminal' among them). onClose(): puts a finished one away. onBackground(): stops
 * looking while it goes on. manual: what to show
 * after a failure of something that has no terminal way. title: off where the place has one.
 * Returns { el, stop() }.
 */
export function jobView(id, { onSignIn = null, onWay = null, onClose = null, onBackground = null, manual = null, title = true } = {}) {
  const head = h('p', { class: 'sw-job-title' });
  const list = h('ol', { class: 'sw-steps' });
  const bar = h('progress', { class: 'as-progress', max: '1' });
  const line = h('p', { class: 'sw-line', role: 'status' });
  const why = h('div', { class: 'sw-why' });
  const facts = h('dl', { class: 'sw-facts' });
  const output = h('pre', { class: 'mono', tabindex: '0', 'aria-label': t('sw_output') });
  const details = h('details', { class: 'as-details sw-details' }, h('summary', { text: t('sw_details') }), facts, output,
    h('button', { type: 'button', class: 'btn', text: t('sw_copy'), onclick: () => { const job = now(); if (job) copyWithToast(plainDetails(job)); } }));
  const buttons = h('div', { class: 'sw-actions' });
  const el = h('div', { class: 'sw-job', 'data-software': id }, title ? head : null, list, bar, line, why, details, buttons);
  const now = () => jobOf(software(), id);
  let drawn = '', stepsDrawn = '', factsDrawn = '', cancelling = false;

  const button = (key, onclick, { cls = '', act, vars } = {}) => h('button', { type: 'button', class: ('btn ' + cls).trim(), 'data-act': act, text: t(key, vars), onclick });
  async function cancel() {
    cancelling = true;
    draw();
    try { await order('cancel', { id }); } catch (e) { if (e.code !== 'software.noJob') fail(e); }
    cancelling = false;
    draw();
  }
  async function again(job, way) {
    if (way === 'terminal') { onWay?.('terminal', job); return; }
    try {
      if (job.action === 'rollback') await order('rollback', { id });
      else await order('install', { id, action: job.action, method: ['managed', 'script', 'own'].includes(way) ? way : null });
    } catch (e) { fail(e); }
  }
  const anyway = (job) => order('install', { id, action: job.action === 'rollback' ? 'update' : job.action }, { timeout: 60000, anyway: true }).catch(fail);
  const close = async () => { onClose?.(); try { await order('dismiss', { id }); } catch (e) { /* it is gone already */ } };

  // The buttons and the sentence of the end: only when the state changes, so the focus stays.
  function drawEnd(job) {
    const had = buttons.contains(document.activeElement);
    const item = itemOf(software(), id);
    why.replaceChildren();
    buttons.replaceChildren();
    if (working(job)) {
      if (cancelling) return;
      if (job.wait?.code === 'machine' && job.action !== 'rollback') buttons.append(button('sw_anyway', () => anyway(job), { act: 'anyway' }));
      buttons.append(button('cancel', cancel, { act: 'cancel' }));
      if (onBackground) buttons.append(button('sw_background', onBackground, { act: 'background' }));
    } else if (job.state === 'done') {
      why.append(h('p', { class: 'acc-end ok' }, icon('check'), h('span', { text: say(endText(job)) })));
      if (item?.older) why.append(h('p', { class: 'field-hint', text: t('sw_running', { count: item.older }) }));
      if (id === 'pwsh') why.append(h('p', { class: 'field-hint', text: t('sw_newTerminals') }));
      const signIn = onSignIn && job.kind === 'agent' && job.action === 'install';
      if (signIn) buttons.append(button('acc_signIn', onSignIn, { cls: 'primary', act: 'signin' }));
      buttons.append(button('close', close, { act: 'close', cls: signIn ? '' : 'primary' }));
    } else if (job.state === 'cancelled') {
      why.append(h('p', { text: t('sw_cancelled') }));
      buttons.append(button('as_retry', () => again(job, job.method), { cls: 'primary', act: 'retry' }), button('close', close, { act: 'close' }));
    } else {
      why.append(h('p', { class: 'as-cause sw-cause', text: say(whyText(job.cause, job.params, has)) }));
      for (const more of job.also.slice(0, 2)) why.append(h('p', { class: 'as-cause', text: say(whyText(more.cause, more.params, has)) }));
      why.append(h('p', { class: 'field-hint', text: job.kept ? t('sw_kept', { version: job.kept }) : t('sw_nothingLeft') }));
      waysOut(job).filter((w) => w.way !== 'terminal' || onWay).forEach((w, i) => buttons.append(button(w.again ? 'as_retry' : 'sw_way_' + w.way, () => again(job, w.way), { cls: i ? '' : 'primary', act: w.again ? 'retry' : w.way })));
      buttons.append(button('close', close, { act: 'close' }));
      if (manual) why.append(manual());
      if (whyText(job.cause, job.params, has).key === 'sw_unknown') details.open = true;
    }
    if (had) buttons.querySelector('.primary, .btn')?.focus({ preventScroll: true });
  }

  function draw() {
    const job = now();
    el.hidden = !job;
    if (!job) return;
    setAttr(el, 'data-state', job.state);
    setText(head, say(titleOf(job)));
    head.hidden = !['queued', 'running', 'failed'].includes(job.state);
    const steps = stepsOf(job, { signIn: !!onSignIn });
    list.hidden = job.state === 'cancelled' || (job.state === 'done' && !steps.some((s) => s.state === 'next'));
    const look = JSON.stringify(steps.map((s) => [s.id, s.state]));
    if (look !== stepsDrawn) {
      stepsDrawn = look;
      list.replaceChildren(...steps.map((s) => h('li', { 'data-step': s.id, 'data-state': s.state, 'aria-current': s.state === 'running' ? 'step' : null },
        h('span', { class: 'sw-dot', 'aria-hidden': 'true' }, s.state === 'done' ? icon('check') : s.state === 'failed' ? icon('x') : null),
        h('span', { text: t('sw_s_' + s.id) }), h('span', { class: 'sw-amount' }), h('span', { class: 'sw-sr', text: t('sw_st_' + s.state) }))));
    }
    steps.forEach((s, i) => setText(list.children[i].querySelector('.sw-amount'), s.amount && s.state !== 'waiting' ? say(s.amount) : ''));
    const active = steps.find((s) => s.state === 'running');
    bar.hidden = !working(job) || !!job.wait;
    if (active && active.value !== null) bar.value = active.value; else bar.removeAttribute('value');
    setAttr(bar, 'aria-label', active ? t('sw_s_' + active.id) : null);
    const text = !working(job) ? '' : cancelling ? t('sw_cancelling') : job.wait ? say(waitText(job.wait)) : active ? '' : t('sw_starting');
    setText(line, text);
    line.hidden = !text;
    details.hidden = job.state === 'queued' && !job.facts.length;
    const f = JSON.stringify(job.facts);
    if (f !== factsDrawn) { factsDrawn = f; facts.replaceChildren(...factRows(job).flat()); }
    const tail = output.scrollTop + output.clientHeight >= output.scrollHeight - 8;
    setText(output, (job.output || job.detail || '').trim() || t('sw_noOutput'));
    if (tail) output.scrollTop = output.scrollHeight;
    const key = [job.key, job.state, job.wait?.code, cancelling, job.kept].join();
    if (key !== drawn) { drawn = key; drawEnd(job); }
  }
  const off = onSoftware(draw);
  const unwatch = watching(id);
  let stopped = false;
  draw();
  return { el, draw, stop() { if (stopped) return; stopped = true; off(); unwatch(); } };
}
