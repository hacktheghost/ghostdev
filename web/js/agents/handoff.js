// From one agent to another in the same workspace: "Continue with…", "Ask … to review", the
// notice over a session whose account ran out, and the change of model of a running session.
// The server writes the brief (server/modules/handoff.js); the user reads it before it is sent.
import { $, h, icon, iconButton, setClass, setText } from '../core/dom.js';
import { get, post } from '../core/api.js';
import * as store from '../core/store.js';
import { refresh, subscribe } from '../core/live.js';
import { toMs } from '../core/format.js';
import { schedule } from '../core/emitter.js';
import { settings } from '../core/settings.js';
import { onLang, t } from '../i18n/index.js';
import { COMMANDS } from '../app/commands.js';
import { createDialog, dialogHead, dialogShowing, openDialog } from '../ui/dialog.js';
import { fail, failTexts, toast } from '../ui/toast.js';
import { showLimitWarning } from '../ui/limit-warning.js';
import { moment } from '../topbar/usage.js';
import { coarsePointer } from '../terminal/keybar.js';
import * as wb from '../workbench/index.js';
import * as panels from '../panels/host.js';
import { render as markdown } from '../chat/markdown.js';
import { ability, agentById, agentMark, loadModels, modelName, modelPicker, onModels } from './index.js';
import { machineOf } from '../machines/ids.js';
import { can, noticeFor, quotaText, reviewState } from './model.js';

let records = [];
const listeners = new Set();
export const onNotices = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
const changed = () => { for (const fn of [...listeners]) fn(); schedule(paintStrips); };

const DISMISSED = 'ghost.dev.agents.dismissed';
let dismissed = new Set();
try { dismissed = new Set(JSON.parse(localStorage.getItem(DISMISSED) || '[]')); } catch (e) { /* storage may be off */ }
function dismiss(id) {
  dismissed.add(id);
  dismissed = new Set([...dismissed].slice(-100));
  try { localStorage.setItem(DISMISSED, JSON.stringify([...dismissed])); } catch (e) { /* storage may be off */ }
  changed();
}

const called = (side) => store.agentName(side.agent) + (side.model ? ' (' + modelName(side.agent, side.model) + ')' : '');
const button = (text, onclick, cls = '') => h('button', { type: 'button', class: ('btn ' + cls).trim(), text, onclick });
// Another machine hands work over by itself: its server, not this one, would have to be asked.
const agentIn = (session) => { if (machineOf(session)) return null; const info = store.session(session); return info?.workspaceId && info.agent && info.agent !== 'shell' ? info : null; };

// ---- the notice over a session ----

/** A strip for one session: { el, render() }. Used over its terminal and in its chat. */
export function noticeBanner(session) {
  const el = h('div', { class: 'ag-strip', role: 'status', hidden: true });
  let shown = '';
  function render() {
    const info = store.session(session);
    const notice = noticeFor(info, records, (name) => store.session(name), dismissed);
    const sig = notice ? JSON.stringify([notice.id, document.documentElement.lang, notice.resetsAt, notice.model, store.agentName(info.agent), notice.record && called(notice.record.to)]) : '';
    el.hidden = !notice;
    if (sig === shown) return;
    shown = sig;
    if (!notice) { el.replaceChildren(); return; }
    let text;
    let action;
    let agent = info.agent;
    if (notice.kind === 'limit') {
      const vars = { agent: store.agentName(info.agent) + (notice.model ? ` (${notice.model})` : '') };
      text = notice.resetsAt ? t('ag_limitResets', { ...vars, time: moment(toMs(notice.resetsAt), notice.resetsDay) }) : t('ag_limit', vars);
      action = button(t('ag_limitGo'), () => openHandoff(session, 'continue'), 'primary');
    } else {
      const { record, state } = notice;
      const names = { by: called(record.to), of: called(record.from) };
      agent = record.to.agent;
      text = t({ working: 'ag_rv_working', asks: 'ag_rv_asks', ready: 'ag_rv_ready', failed: 'ag_rv_failed', sending: 'ag_rv_sending' }[state], names);
      action = (state === 'asks' || state === 'failed') && session !== record.to.s
        ? button(t('ag_openTerminal'), () => wb.openSession(record.to.s))
        : button(t('ag_openReview'), () => openReview(record.id), state === 'ready' ? 'primary' : '');
    }
    setClass(el, 'ag-strip is-' + (notice.kind === 'limit' ? 'limit' : notice.state));
    el.replaceChildren(agentMark(agent), h('span', { class: 'ag-strip-text', text }), action, iconButton('x', t('dismiss'), () => dismiss(notice.id)));
  }
  render();
  return { el, render };
}

// Over the terminals: one strip per tab on screen, laid on its frame as the chat view is.
const strips = new Map(); // tabId -> { session, banner }
function paintStrips() {
  const tabs = new Map(wb.terminalTabs().map((tab) => [tab.id, tab]));
  for (const [id, strip] of strips) if (tabs.get(id)?.session !== strip.session || !$('content-' + id)) { strip.banner.el.remove(); strips.delete(id); }
  for (const tab of tabs.values()) {
    const frame = $('content-' + tab.id);
    if (!frame) continue;
    let strip = strips.get(tab.id);
    if (!strip) {
      strip = { session: tab.session, banner: noticeBanner(tab.session) };
      strip.banner.el.classList.add('over');
      strips.set(tab.id, strip);
    }
    const { banner } = strip;
    banner.render();
    const { el } = banner;
    el.classList.add('over');
    // In the chat it is part of the view.
    if (!frame.classList.contains('on') || frame.classList.contains('cv-behind')) el.hidden = true;
    if (el.hidden) { el.remove(); delete frame.dataset.strip; continue; }
    for (const prop of ['left', 'width', 'zIndex']) el.style[prop] = frame.style[prop];
    el.style.top = frame.style.top;
    if (el.parentNode !== $('layer')) $('layer').append(el);
    // The "Chat" button in the corner of the terminal moves below it.
    if (frame.dataset.strip !== String(el.offsetHeight)) frame.dataset.strip = String(el.offsetHeight);
  }
}

// ---- continue, review ----

function permissionField(select) {
  return h('label', { class: 'field-block' }, h('span', { class: 'field-label', text: t('permissions') }), select);
}

export async function openHandoff(session, kind) {
  if (dialogShowing('handoff')) return;
  const info = agentIn(session);
  if (!info) { toast(t('ag_err_noAgent')); return; }
  const from = store.agentName(info.agent);
  const review = kind === 'review';
  const body = h('div', { class: 'form-body' }, h('p', { class: 'muted', role: 'status', text: t('ag_loading') }));
  const submit = h('button', { type: 'submit', class: 'btn primary', disabled: true, text: t(review ? 'ag_goReview' : 'ag_goContinue', { agent: '…' }) });
  const form = h('form', { class: 'form', novalidate: true }, body,
    h('div', { class: 'form-actions' }, button(t('cancel'), () => dialog.close()), submit));
  const dialog = createDialog('modal form-dialog ag-dialog', form);
  dialog.id = 'handoff';
  dialog.dataset.sticky = '1';
  dialog.prepend(dialogHead(t(review ? 'ag_reviewTitle' : 'ag_continueTitle', { agent: from }), dialog, 'handoff-title'));
  dialog.setAttribute('aria-labelledby', 'handoff-title');
  openDialog(dialog);

  let options;
  let draft;
  try {
    [options, draft] = await Promise.all([get('handoff/options', { s: session }, { timeout: 20000 }), get('handoff/draft', { s: session, kind }, { timeout: 20000 })]);
  } catch (e) {
    body.replaceChildren(h('p', { class: 'form-error', role: 'alert', text: failTexts.reduce((found, say) => found || say(e), null) || e.message }));
    return;
  }
  if (!dialog.isConnected) return;
  const agents = options.agents.filter((a) => !a.superseded);
  if (!agents.length) { body.replaceChildren(h('p', { class: 'note', text: t('ag_noOther') })); return; }
  // A review by the one who did the work is worth less: another agent first.
  const order = (a) => (a.id === options.suggested ? 0 : a.same ? 2 : 1);
  agents.sort((a, b) => order(a) - order(b));
  let chosen = agents[0].id;

  const choices = h('div', { class: 'ag-choices', role: 'radiogroup', 'aria-label': t('ag_who') });
  for (const a of agents) {
    const quota = quotaText(a.quota);
    const input = h('input', { type: 'radio', name: 'ag-agent', value: a.id });
    input.checked = a.id === chosen;
    input.addEventListener('change', () => { chosen = a.id; model.value = ''; sync(); });
    choices.append(h('label', { class: 'ag-choice' + (a.quota?.exhausted ? ' is-out' : '') }, input, agentMark(a.id, 'large'),
      h('span', { class: 'ag-choice-text' },
        h('span', { class: 'ag-choice-name' }, a.name, a.id === options.suggested ? h('span', { class: 'chip', text: t('ag_suggested') }) : null),
        h('span', { class: 'ag-choice-sub' + (quota ? ' lv-' + quota.level : ''), text: [a.same && t('ag_sameAgent'), quota ? t(quota.key, quota.vars) : t('ag_quotaUnknown')].filter(Boolean).join(' · ') }))));
  }
  const model = h('input', { type: 'text', class: 'mono', id: 'ag-model', placeholder: t('modelDefault'), spellcheck: 'false', autocapitalize: 'off' });
  const modelField = h('label', { class: 'field-block' }, h('span', { class: 'field-label', text: t('model') }), model);
  const permission = h('select', { id: 'ag-permission' });
  const permissionBox = permissionField(permission);
  const rule = h('p', { class: 'field-hint', id: 'ag-rule' });
  const text = h('textarea', { id: 'ag-text', rows: '14', spellcheck: 'false' });
  text.value = draft.text;
  const alert = h('p', { class: 'form-error', role: 'alert', hidden: true });
  const limitNote = h('p', { class: 'limit-warning', role: 'status', hidden: true });
  const notes = [t(draft.source === 'conversation' ? 'ag_briefConversation' : 'ag_briefTerminal', { agent: from }), t('ag_shares')];
  body.replaceChildren(
    h('div', { class: 'field-block' }, h('span', { class: 'field-label', text: t('ag_who') }), choices),
    h('div', { class: 'field-row' }, modelField, permissionBox),
    limitNote,
    h('label', { class: 'field-block' }, h('span', { class: 'field-label', text: t('ag_brief') }), text),
    h('p', { class: 'field-hint', text: notes.join(' ') }),
    rule,
    alert);
  const sayRule = () => setText(rule, !review ? t('ag_sameFolder', { agent: from }) : t(permission.value === 'readonly' ? 'ag_reviewLocked' : 'ag_reviewOnly'));
  permission.addEventListener('change', () => { sayRule(); picker.tell(); });
  const syncLimit = () => showLimitWarning(limitNote, {
    agent: chosen, model: modelField.hidden ? '' : model.value, pick: (name) => { model.value = name; syncLimit(); model.focus(); },
  });
  const picker = modelPicker(model, { agent: () => chosen, mode: () => permission.value, onPick: () => syncLimit() });
  modelField.append(picker.note);

  function sync() {
    const def = agentById(chosen);
    const modes = def?.permissionModes ? ['manual', 'auto', 'yolo'].filter((m) => m in def.permissionModes) : [];
    if (review && def?.capabilities?.readOnly) modes.unshift('readonly');
    permission.replaceChildren(...modes.map((m) => h('option', { value: m, text: m === 'readonly' ? t('ag_permReadonly') : t('perm_' + m) })));
    // Never more freedom than usual for somebody new to the work.
    permission.value = !review && modes.includes(settings.lastPermission) && settings.lastPermission !== 'yolo' ? settings.lastPermission : modes[0] || '';
    permissionBox.hidden = !modes.length;
    sayRule();
    modelField.hidden = !can(def, 'model').ok;
    picker.sync();
    syncLimit();
    submit.disabled = false;
    setText(submit, t(review ? 'ag_goReview' : 'ag_goContinue', { agent: store.agentName(chosen) }));
  }
  sync();
  (coarsePointer.matches ? dialog.querySelector('.dialog-head button') : choices.querySelector('input:checked')).focus();

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    alert.hidden = true;
    if (!text.value.trim()) { setText(alert, t('ag_needText')); alert.hidden = false; text.focus(); return; }
    submit.disabled = true;
    setText(submit, t('ag_starting'));
    try {
      const record = await post('handoff/start', { s: session, kind, agent: chosen, model: modelField.hidden ? undefined : model.value.trim() || undefined, permission: permission.value || undefined, text: text.value }, { timeout: 40000 });
      put(record);
      dialog.close();
      refresh('sessions');
      if (review) {
        // The reviewed session stays in front: the strip over it says how the review goes.
        wb.adoptSession(record.ws, record.to.s, record.to.agent);
        wb.openSession(session);
      } else {
        wb.adoptSession(record.ws, record.to.s, record.to.agent);
        wb.openSession(record.to.s);
      }
    } catch (error) {
      setText(alert, failTexts.reduce((found, say) => found || say(error), null) || error.message);
      alert.hidden = false;
      sync();
    }
  });
}

// ---- the review, next to the work ----

// What changed in the folder while the reviewer worked, which should be nothing; null if so.
function changedNode(changed, agent) {
  if (!changed) return null;
  if (changed.unknown) return h('p', { class: 'field-hint', text: t('ag_changedUnknown') });
  const { files, head, staged } = changed;
  if (!files.length && !head && !staged) return null;
  const kinds = { added: 'ag_kindAdded', modified: 'ag_kindModified', deleted: 'ag_kindDeleted' };
  return h('div', { class: 'ag-changed', role: 'alert' }, icon('blocked'), h('div', {},
    h('p', {}, h('strong', { text: files.length ? t('ag_changedFiles', { n: files.length }) : t(head ? 'ag_changedHead' : 'ag_changedStaged') })),
    files.length ? h('ul', { class: 'ag-files' }, files.slice(0, 30).map((f) => h('li', {}, h('code', { text: f.path }), h('span', { class: 'muted', text: t(kinds[f.kind]) }))),
      files.length > 30 ? h('li', { class: 'muted', text: t('ag_moreFiles', { n: files.length - 30 }) }) : null) : null,
    files.length && head ? h('p', { text: t('ag_changedHead') }) : null,
    h('p', { text: t('ag_changedWho', { agent }) })));
}

function answerNode(said, agent) {
  if (!said) return h('p', { class: 'muted', text: t('ag_nothingSaid') });
  if (said.source === 'terminal') return h('div', {}, h('p', { class: 'field-hint', text: t('ag_fromTerminal', { agent }) }), h('pre', { class: 'ag-screen', text: said.text }));
  return h('div', { class: 'cv-text ag-said' }, markdown(said.text));
}

export async function openReview(id) {
  if (dialogShowing('ag-review')) return;
  const work = h('section', { class: 'ag-side' });
  const review = h('section', { class: 'ag-side is-review' });
  const foot = h('div', { class: 'ag-feed' });
  const status = h('p', { class: 'field-hint', role: 'status' });
  const dialog = createDialog('modal form-dialog ag-review-dialog', h('div', { class: 'form' }, h('div', { class: 'form-body ag-sides' }, review, work), foot));
  dialog.id = 'ag-review';
  dialog.prepend(dialogHead(t('ag_sideTitle'), dialog, 'ag-review-title'));
  dialog.setAttribute('aria-labelledby', 'ag-review-title');
  review.append(h('p', { class: 'muted', role: 'status', text: t('ag_loading') }));
  openDialog(dialog);

  const text = h('textarea', { rows: '5', id: 'ag-feed-text', spellcheck: 'false' });
  const editor = h('details', { class: 'ag-feed-edit' });
  const send = button('', () => act('handoff/feed', { id, text: text.value }), 'primary');
  const back = button(t('ag_unfeed'), () => act('handoff/unfeed', { id }));
  const terminal = button(t('ag_openTerminal'), () => { const s = data?.to.s; dialog.close(); wb.openSession(s); });
  foot.append(editor, h('div', { class: 'form-actions' }, status, h('span', { class: 'spacer' }), terminal, back, send));
  let edited = false;
  text.addEventListener('input', () => { edited = true; });
  let data = null;
  let sig = '';

  async function act(path, payload) {
    send.disabled = back.disabled = true;
    try { put(await post(path, payload)); await load(); } catch (e) { fail(e); }
    back.disabled = false;
    paint();
  }
  const statusOf = (who) => { const info = store.session(who.s); return info ? store.sessionStatus(info) : who.state; };
  function side(el, title, who, ...content) {
    el.replaceChildren(h('header', { class: 'ag-side-head' }, agentMark(who.agent), h('h3', { text: t(title, { agent: called(who) }) }), h('span', { class: 'dot st-' + (who.state === 'ended' ? 'shell' : statusOf(who)) })), ...content.filter(Boolean));
  }
  function paint() {
    if (!data) return;
    const of = store.agentName(data.from.agent);
    const next = JSON.stringify([data.from.said, data.result, data.files, data.changed, statusOf(data.from), statusOf(data.to), document.documentElement.lang]);
    if (next !== sig) {
      sig = next;
      const at = [work.scrollTop, review.scrollTop];
      side(review, 'ag_sideReview', data.to, changedNode(data.changed, store.agentName(data.to.agent)), answerNode(data.result, store.agentName(data.to.agent)));
      const files = data.files || [];
      side(work, 'ag_sideWork', data.from, answerNode(data.from.said, of),
        h('h4', { text: files.length ? t('ag_files', { n: files.length }) : t('ag_noFiles') }),
        files.length ? h('ul', { class: 'ag-files' }, files.slice(0, 30).map((f) => h('li', {}, h('code', { text: f.path }), f.untracked ? h('span', { class: 'muted', text: t('ag_newFile') }) : f.added === null ? null
          : h('span', {}, h('span', { class: 'add', text: '+' + f.added }), ' ', h('span', { class: 'del', text: '−' + f.removed })))),
        files.length > 30 ? h('li', { class: 'muted', text: t('ag_moreFiles', { n: files.length - 30 }) }) : null) : null,
        files.length ? button(t('ag_showChanges'), () => { dialog.close(); wb.select(data.ws); panels.open('changes'); }) : null);
      [work.scrollTop, review.scrollTop] = at;
    }
    if (!edited && data.result) text.value = data.result.text.trim();
    if (!editor.childElementCount) editor.append(h('summary', { text: t('ag_editFeed', { agent: of }) }), text);
    const gone = data.from.state === 'ended' || data.from.state === 'shell' || data.from.state === 'done';
    const feed = data.feed;
    setText(send, t('ag_feed', { agent: of }));
    send.hidden = !!feed;
    send.disabled = !data.done || gone;
    back.hidden = !feed || !!feed.deliveredAt;
    editor.hidden = !!feed || !data.done || gone;
    setText(status, feed ? (feed.readAt ? t('ag_feedRead', { agent: of }) : feed.deliveredAt ? t('ag_feedSent', { agent: of }) : t('ag_feedWaits', { agent: of }))
      : data.done ? (gone ? t('ag_feedGone', { agent: of }) : '') : t(reviewState(data, store.session(data.to.s)) === 'asks' ? 'ag_rv_asks' : 'ag_rv_working', { by: store.agentName(data.to.agent), of }));
  }
  let asking = false;
  async function load() {
    if (asking) return;
    asking = true;
    try { data = await get('handoff/get', { id }, { timeout: 20000 }); paint(); }
    catch (e) { if (!data) review.replaceChildren(h('p', { class: 'form-error', text: failTexts.reduce((found, say) => found || say(e), null) || e.message })); }
    finally { asking = false; }
  }
  await load();
  const timer = setInterval(() => { if (!document.hidden) load(); }, 2500);
  const offs = [onLang(paint), onModels(() => { sig = ''; paint(); })];
  dialog.addEventListener('close', () => { clearInterval(timer); for (const off of offs) off(); });
}

// ---- the model of a running session ----

export function openModel(session) {
  const info = agentIn(session);
  if (!info || dialogShowing('ag-model-dialog')) return;
  const def = agentById(info.agent);
  const agent = store.agentName(info.agent);
  const change = (model, done) => post('handoff/model', { s: session, model }).then((r) => {
    done?.();
    wb.openSession(session);
    toast(t(r.menu ? 'ag_modelMenu' : 'ag_modelSent', { agent }) + (r.menu && r.saved ? ' ' + t('ag_changeModelSaved', { agent }) : ''));
  });
  // Its own picker is the only documented way: it opens in the terminal.
  if (def?.capabilities?.modelSwitch === 'menu') { change().catch(fail); return; }
  const input = h('input', { type: 'text', class: 'mono', spellcheck: 'false', autocapitalize: 'off', 'aria-label': t('model') });
  input.value = info.usage?.model && !/\s/.test(info.usage.model) ? info.usage.model : info.model || '';
  const ok = h('button', { type: 'submit', class: 'btn primary', text: t('ag_changeModelOk') });
  const fieldBox = h('label', { class: 'field-block' }, h('span', { class: 'field-label', text: t('model') }), input);
  const form = h('form', { class: 'ask', method: 'dialog' }, h('h2', { text: t('ag_changeModelTitle', { agent }) }), fieldBox,
    def?.capabilities?.modelSaved ? h('p', { class: 'field-hint', text: t('ag_changeModelSaved', { agent }) }) : null,
    h('div', { class: 'ask-actions' }, button(t('cancel'), () => dialog.close()), ok));
  const dialog = createDialog('modal small', form);
  dialog.id = 'ag-model-dialog';
  fieldBox.append(modelPicker(input, { agent: () => info.agent }).note);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!input.value.trim()) { input.focus(); return; }
    ok.disabled = true;
    change(input.value.trim(), () => dialog.close()).catch((error) => { ok.disabled = false; fail(error); });
  });
  openDialog(dialog);
  input.select();
}

// ---- wiring ----

function put(record) {
  const at = records.findIndex((r) => r.id === record.id);
  if (at < 0) records.unshift(record); else records[at] = record;
  changed();
}
const reload = () => get('handoff/list').then((list) => { records = Array.isArray(list) ? list : []; changed(); }).catch(() => {});

// Reviews of or by the agent in a session, newest first.
const reviewOf = (session) => records.find((r) => r.kind === 'review' && (r.from.s === session || r.to.s === session));

const ERRORS = { 'handoff.modelBusy': 'ag_err_modelBusy', 'handoff.noModelSwitch': 'ag_err_noModelSwitch', 'handoff.noAgent': 'ag_err_noAgent', 'handoff.notFound': 'ag_err_notFound', 'handoff.feeding': 'ag_err_feeding', 'handoff.fed': 'ag_err_fed' };

export function init() {
  failTexts.push((e) => (e?.code in ERRORS ? t(ERRORS[e.code], e.params || {}) : null));
  const active = () => { const s = wb.activeSession(); return s && agentIn(s) ? s : null; };
  const switchable = (session) => ability(agentIn(session)?.agent, 'modelSwitch');
  COMMANDS.push(
    { id: 'agent.continue', title: () => t('ag_continue'), icon: 'right', run: () => openHandoff(active(), 'continue'), when: () => !!active() },
    { id: 'agent.review', title: () => t('ag_review'), icon: 'eye', run: () => openHandoff(active(), 'review'), when: () => !!active() },
    { id: 'agent.openReview', title: () => t('ag_openReview'), icon: 'check', run: () => openReview(reviewOf(active()).id), when: () => !!active() && !!reviewOf(active()) },
    { id: 'agent.model', title: () => t('ag_changeModel'), icon: 'agent', run: () => openModel(active()), when: () => !!active() && switchable(active()).ok },
  );
  const item = (tab, build) => (tab.kind === 'terminal' && agentIn(tab.session) ? build(tab.session) : null);
  wb.tabMenuItems.push(
    (tab) => item(tab, (s) => ({ label: t('ag_continue'), icon: 'right', action: () => openHandoff(s, 'continue') })),
    (tab) => item(tab, (s) => ({ label: t('ag_review'), icon: 'eye', action: () => openHandoff(s, 'review') })),
    (tab) => item(tab, (s) => reviewOf(s) && { label: t('ag_openReview'), icon: 'check', action: () => openReview(reviewOf(s).id) }),
    (tab) => item(tab, (s) => { const { ok, text } = switchable(s); return { label: ok ? t('ag_changeModel') : text, icon: 'agent', disabled: !ok, action: () => openModel(s) }; }),
  );
  subscribe('handoff', put);
  subscribe('handoff-removed', ({ id }) => { records = records.filter((r) => r.id !== id); changed(); });
  for (const event of ['rendered', 'select', 'focus']) wb.onWorkbench(event, () => schedule(paintStrips));
  store.on('sessions', changed);
  store.on('agents', changed);
  store.on('online', () => { if (store.data.online) reload(); });
  onLang(changed);
  onModels(changed);
  // A chat put in front of a terminal, or a pane that moves, is seen on the frame.
  new MutationObserver((list) => { if (list.some((m) => !m.target.classList?.contains('ag-strip'))) schedule(paintStrips); })
    .observe($('layer'), { subtree: true, attributes: true, attributeFilter: ['class', 'style'] });
  reload();
  if (store.data.agents.some((a) => a.id === 'claude' && a.available)) loadModels('claude');
}
