// Agents: what is installed, which version, by whom, whether it is kept up to date and signed in
// to; the tools they use; and custom command-line agents added by the user.
import { ability, featuresText, agentMark } from '../agents/index.js';
import { h, icon, iconButton } from '../core/dom.js';
import * as store from '../core/store.js';
import { get, post } from '../core/api.js';
import { ago } from '../core/format.js';
import { refresh } from '../core/live.js';
import { has, lang, t } from '../i18n/index.js';
import { askDialog, closeThen, createDialog, dialogHead, dialogShowing, openDialog } from '../ui/dialog.js';
import { fail, toast } from '../ui/toast.js';
import { coarsePointer } from '../terminal/keybar.js';
import { dayText, noAgentInstalled } from './agent-model.js';
import { startSetup } from './agent-setup.js';
import { causeText } from './setup-model.js';
import { openSettings } from './surface.js';
import { nodeRow } from './setup-node.js';
import { installSoftware, manualWay, signInTo } from './software-install.js';
import { jobView } from './software-job.js';
import { historyText, itemOf, jobOf, rowOf, signedIn, updatesOf, whyText, working } from './software-model.js';
import { loadSoftware, onSoftware, order, software } from './software-state.js';
import { onSetup, setupState, watchSetup } from './setup-state.js';

const field = (label, control, hint) => h('label', { class: 'field-block' }, h('span', { class: 'field-label', text: label }), control, hint ? h('span', { class: 'field-hint', text: hint }) : null);
const lines = (text) => text.split('\n').map((x) => x.trim()).filter(Boolean);
const textInput = (id, extra = {}) => h('input', { type: 'text', id, spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', ...extra });
const area = (id) => h('textarea', { id, class: 'mono', rows: '2', spellcheck: 'false', autocapitalize: 'off' });

export function openAgents() {
  if (dialogShowing('agents-dialog')) return;
  const list = h('ul', { class: 'agent-list' });
  const body = h('div', { class: 'form-body' });
  const dialog = createDialog('modal form-dialog', body);
  dialog.id = 'agents-dialog';
  dialog.prepend(dialogHead(t('agents'), dialog, 'agents-title'));
  dialog.setAttribute('aria-labelledby', 'agents-title');

  let accounts = {}; // GET accounts, by agent id
  const open = new Set(); // the rows whose "more" is open
  const views = new Map(); // id -> the job shown in its row
  const updatesNote = h('p', { class: 'field-hint', id: 'sw-note' });
  const recheck = h('button', { type: 'button', class: 'btn', id: 'agent-recheck', onclick: () => checkNow() }, h('span', { text: t('sw_checkNow') }));
  const pause = h('button', { type: 'button', class: 'btn', id: 'sw-pause', onclick: () => change({ paused: !software()?.paused }) });
  const keepAll = h('input', { type: 'checkbox', id: 'sw-keep-all', onchange: () => change({ keep: keepAll.checked }) });
  const updates = h('section', { class: 'sw-updates', 'aria-labelledby': 'sw-updates-title' }, h('h3', { id: 'sw-updates-title', text: t('sw_updates') }),
    h('label', { class: 'check-row sw-keep' }, keepAll, h('span', {}, h('span', { text: t('sw_keepAll') }), h('small', { text: t('sw_keepAllHint') }))),
    updatesNote, h('div', { class: 'agent-foot' }, recheck, pause));
  const history = h('details', { class: 'as-details sw-history', id: 'sw-history' });
  const tools = h('ul', { class: 'agent-list', id: 'sw-tools' });
  const toolsBox = h('section', { hidden: true, 'aria-labelledby': 'sw-tools-title' }, h('h3', { id: 'sw-tools-title', text: t('sw_tools') }), tools);
  const node = h('div', { class: 'as-node-slot' });
  const none = h('p', { class: 'agent-none', role: 'status', hidden: true, text: t('noAgentHint') });

  async function change(body) {
    try { await order('settings', body); } catch (e) { fail(e); }
    renderList();
  }
  async function checkNow() {
    recheck.disabled = true;
    try {
      // With the look-ups turned off there is still this machine to look at again.
      if (software()?.updates !== false) await order('check', {}, { timeout: 120000 });
      const state = await loadSoftware({ refresh: true });
      await reload();
      if (state && !updatesOf(state).length && !state.jobs.some(working)) toast(t(state.updates ? 'sw_allNew' : 'su_checked'));
    } catch (e) { fail(e); }
    recheck.disabled = false;
  }
  const loadAccounts = () => get('accounts', undefined, { timeout: 30000 }).then((v) => { accounts = Object.fromEntries(v.agents.map((a) => [a.id, a])); renderList(); }, () => {});

  async function setup(target, action) {
    const how = await installSoftware(target, action);
    if (how === 'terminal' || how === 'signin') dialog.close();
  }
  async function goBack(item) {
    if (!await askDialog({ title: t('sw_back', { version: item.previous }) + ' (' + item.name + ')', body: t('sw_backBody', { version: item.previous, now: item.version }), okLabel: t('sw_back', { version: item.previous }) })) return;
    order('rollback', { id: item.id }).catch(fail);
  }
  async function removeSoftware(item) {
    if (!await askDialog({ title: t('sw_removeTitle', { name: item.name }), body: t('sw_removeBody'), okLabel: t('remove'), danger: true })) return;
    try { await order('remove', { id: item.id }); toast(t('sw_removed', { name: item.name })); await reload(); } catch (e) { fail(e); }
  }

  // The version, whether there is a newer one, and the one thing to do about it.
  function softwareParts(target, item) {
    const row = rowOf(item);
    if (!row.state || working(jobOf(software(), item.id))) return [];
    const labels = { install: ['agentInstall', 'agentInstallName'], update: ['agentUpdate', 'sw_updateName'], repair: ['as_repair', 'as_repairName'] }[row.action];
    return [
      row.state === 'broken' ? h('span', { class: 'chip warn agent-broken', text: t('as_cannotRun') }) : null,
      row.state === 'ok' && item.version ? h('span', { class: 'chip agent-version', title: t('agentVersion', { version: item.version }), text: item.version }) : null,
      row.newer ? h('span', { class: 'chip agent-newer', text: t('sw_newer', { version: row.newer }) }) : null,
      labels ? h('button', {
        type: 'button', class: 'btn agent-setup-btn' + (row.action === 'install' ? '' : ' primary'), 'data-agent': item.id, 'data-action': row.action,
        'aria-label': t(labels[1], { name: item.name, version: item.latest }), text: t(labels[0]), onclick: () => setup(target, row.action === 'install' ? 'install' : 'update'),
      }) : null,
    ];
  }

  // It is there and does not start: why, in place of its version.
  function brokenNote(item) {
    if (!item?.available || !item.problem) return null;
    const { key, vars } = causeText(item.problem.code, item.problem.params, has);
    return h('span', { class: 'field-hint agent-broken-note', text: `${t(key, vars)} ${item.path || ''}`.trim() });
  }

  // The vendor replaced this CLI: a chip where "Install" would be, and a line that says with
  // what, since when and for whom.
  const supersededChip = (item) => (item?.superseded ? h('span', { class: 'chip warn agent-superseded', text: t('agentSuperseded') }) : null);
  const supersededNote = (item) => (item?.superseded
    ? h('span', { class: 'field-hint agent-superseded-note', id: 'agent-superseded-' + item.id, text: t('agentSupersededNote_' + item.id, { name: item.superseded.name, date: dayText(item.superseded.since, lang()) }) }) : null);

  // Who installed it, where, whether it is kept up to date, and what can be undone.
  function moreButton(item) {
    if (!item?.available) return null;
    const button = iconButton('chevron', t('sw_more', { name: item.name }), () => { if (!open.delete(item.id)) open.add(item.id); renderList(); }, 'sw-more');
    button.id = 'sw-more-' + item.id;
    button.setAttribute('aria-expanded', String(open.has(item.id)));
    return button;
  }
  function more(item) {
    if (!item?.available || !open.has(item.id)) return null;
    const signed = signedIn(accounts[item.id]);
    const line = (key, value, cls = '') => [h('dt', { text: t(key) }), h('dd', { class: cls || null }, value)];
    const act = (id, text, onclick, cls = '') => h('button', { type: 'button', class: ('btn ' + cls).trim(), id: `sw-${id}-${item.id}`, text, onclick });
    const busy = working(jobOf(software(), item.id));
    return h('div', { class: 'sw-more-box' },
      h('dl', { class: 'sw-dl' },
        line('sw_by', t('sw_b_' + (has('sw_b_' + item.by) ? item.by : 'other'))),
        line('sw_where', item.path, 'mono'),
        line('sw_newest', !item.latest ? t('sw_unknownVersion') : item.skipped && item.update ? t('sw_skipped', { version: item.latest }) : item.update ? item.latest : t('sw_isNewest')),
        signed ? line('sw_account', t({ in: 'sw_in', out: 'sw_out', unknown: 'sw_accountUnknown' }[signed])) : null),
      item.older ? h('p', { class: 'field-hint', text: t('sw_older', { count: item.older }) }) : null,
      item.selfUpdates ? h('p', { class: 'field-hint', text: t('sw_selfUpdates') }) : null,
      h('label', { class: 'check-row sw-keep' }, h('input', { type: 'checkbox', id: 'sw-keep-' + item.id, 'aria-label': t('sw_keepName', { name: item.name }), checked: item.keep, onchange: (e) => change({ id: item.id, keep: e.target.checked }) }),
        h('span', {}, h('span', { text: t('sw_keepIt') }), item.mine ? null : h('small', { text: t('sw_keepBeside') }))),
      h('div', { class: 'sw-actions' },
        item.previous ? act('back', t('sw_back', { version: item.previous }), () => goBack(item)) : null,
        item.update ? (item.skipped ? act('unskip', t('sw_unskip', { version: item.latest }), () => change({ id: item.id, skip: null })) : act('skip', t('sw_skip'), () => change({ id: item.id, skip: item.latest }))) : null,
        signed === 'out' && accounts[item.id].signin ? act('signin', t('acc_signIn'), async () => { if (await signInTo(item.id)) dialog.close(); }) : null,
        item.notes ? h('a', { class: 'btn', href: item.notes, target: '_blank', rel: 'noopener noreferrer' }, icon('link'), h('span', { text: t('sw_notes') })) : null,
        item.mine && !busy ? act('remove', t('remove'), () => removeSoftware(item), 'danger') : null));
  }

  // The steps of what goes on, in the row; the same view stays while the list is drawn again.
  function jobPart(target, item) {
    const job = item && jobOf(software(), item.id);
    if (!job || document.querySelector(`#agent-setup-dialog .sw-job[data-software="${item.id}"]`)) { views.get(item?.id)?.stop(); views.delete(item?.id); return null; }
    if (!views.has(item.id)) {
      views.set(item.id, jobView(item.id, {
        onSignIn: async () => { if (await signInTo(item.id)) dialog.close(); },
        onWay: async () => { if (await startSetup(target, job.action === 'install' ? 'install' : 'update')) dialog.close(); },
        manual: item.kind === 'tool' ? () => manualWay(item.id) : null,
      }));
    }
    return h('div', { class: 'sw-row-job' }, views.get(item.id).el);
  }

  // What ghostdev can do with it, and what not, with the reason.
  function abilities(a) {
    const c = a.capabilities;
    if (!c) return '';
    const lacks = ['chat', 'approvals', 'model', 'modelSwitch'].map((what) => ability(a.id, what)).filter((x) => !x.ok).map((x) => x.text);
    return [t('ag_state_' + c.state), ...lacks, featuresText(a.id)].filter(Boolean).join(' ');
  }

  function agentRow(a) {
    const item = a.builtin ? itemOf(software(), a.id) : null;
    const available = item ? item.available : a.available;
    const target = { id: a.id, name: a.name };
    return h('li', { class: 'agent', 'data-id': a.id },
      h('span', { class: 'repo-text' },
        h('span', { class: 'repo-name' }, agentMark(a.id), ' ' + a.name),
        h('span', { class: 'repo-path', text: a.id === 'shell' ? t('shellHint') : a.modelProvider ? t('pv_runsIn', { model: a.modelProvider.model, cli: a.modelProvider.driverName }) : [a.command, ...(a.args || [])].join(' ') }),
        a.id === 'shell' || !available ? null : h('span', { class: 'field-hint agent-can', text: abilities(a) })),
      available ? null : h('span', { class: 'chip warn', text: t('notInstalled') }),
      supersededChip(item),
      ...softwareParts(target, item),
      a.builtin && !item ? h('span', { class: 'chip agent-builtin', text: t('builtIn') }) : null,
      a.modelProvider ? h('button', { type: 'button', class: 'btn', text: t('pv_title'), onclick: () => closeThen(dialog, () => openSettings('providers')) }) : null,
      a.builtin || a.modelProvider ? null : iconButton('edit', t('editAgent', { name: a.name }), () => showForm(a)),
      a.builtin || a.modelProvider ? null : iconButton('trash', t('removeAgent', { name: a.name }), () => removeAgent(a), 'danger'),
      moreButton(item), brokenNote(item), supersededNote(item), jobPart(target, item), more(item));
  }
  function toolRow(item) {
    const target = { id: item.id, name: item.name };
    return h('li', { class: 'agent', 'data-id': item.id }, h('span', { class: 'repo-text' }, h('span', { class: 'repo-name', text: item.name })),
      item.available ? null : h('span', { class: 'chip warn', text: t('notInstalled') }), ...softwareParts(target, item), moreButton(item), jobPart(target, item), more(item));
  }

  function historyRows(entries) {
    return [h('summary', { text: t('sw_history') }), h('ul', {}, entries.map((e) => {
      const said = historyText(e);
      const why = e.ok ? null : whyText(e.cause, e.params, has);
      const by = e.by === 'schedule' ? t('sw_h_schedule') : e.by === 'outside' ? t('sw_h_outside') : '';
      return h('li', { class: said.ok ? null : 'is-failed' }, h('span', { text: t(said.key, said.vars) }),
        h('small', { text: [ago(e.at), by].filter(Boolean).join(' · ') }), why ? h('small', { text: t(why.key, why.vars) }) : null,
        e.ok && e.notes && e.action !== 'remove' ? h('a', { href: e.notes, target: '_blank', rel: 'noopener noreferrer', text: t('sw_notes') }) : null);
    }))];
  }

  // Drawn whole each time; what had the focus gets it back, and nothing under the pointer moves.
  let historyDrawn = '';
  function renderList() {
    const state = software();
    const at = document.activeElement;
    const back = dialog.contains(at) && (at.id ? '#' + CSS.escape(at.id) : at.dataset?.agent ? `.agent-setup-btn[data-agent="${at.dataset.agent}"]` : at.dataset?.act ? `.sw-job[data-software="${at.closest('.sw-job').dataset.software}"] [data-act]` : null);
    none.hidden = !noAgentInstalled(store.data.agents);
    list.replaceChildren(...store.data.agents.map(agentRow));
    const extra = (state?.items || []).filter((i) => i.kind === 'tool' && i.id !== 'node');
    toolsBox.hidden = !extra.length;
    tools.replaceChildren(...extra.map(toolRow));
    updates.hidden = !state;
    if (state) {
      keepAll.checked = state.keep;
      keepAll.disabled = pause.disabled = !state.updates;
      pause.textContent = t(state.paused ? 'sw_resume' : 'sw_pause');
      updatesNote.textContent = !state.updates ? t('agentUpdatesOff') : state.paused ? t('sw_isPaused') : t('sw_next', { when: state.nextAt ? ago(Math.max(state.nextAt, Date.now() + 60000)) : '' });
      history.hidden = !state.history.length;
      const said = JSON.stringify(state.history.map((e) => e.key));
      if (said !== historyDrawn) { historyDrawn = said; history.replaceChildren(...historyRows(state.history)); }
    }
    if (back && !dialog.contains(document.activeElement)) dialog.querySelector(back)?.focus({ preventScroll: true });
  }

  async function removeAgent(a) {
    if (!await askDialog({ title: t('removeAgentTitle', { name: a.name }), body: t('removeAgentBody'), okLabel: t('remove'), danger: true })) return;
    try {
      await post('agents/delete', { id: a.id });
      await reload();
    } catch (e) {
      fail(e);
    }
  }

  async function reload() {
    try {
      store.setAgents(await get('agents'));
    } catch (e) {
      fail(e);
    }
    refresh('agents');
    renderList();
  }

  const add = h('button', { type: 'button', class: 'btn', id: 'agent-add', onclick: () => showForm(null) }, h('span', { text: t('addAgent') }));

  function showList() {
    body.replaceChildren(h('p', { class: 'field-hint', text: t('agentsHint') }), none, list, h('div', { class: 'agent-foot' }, add), toolsBox, node, updates, history);
    renderList();
  }

  function showForm(agent) {
    const name = textInput('agent-name', { maxlength: '60', value: agent?.name || '' });
    const command = textInput('agent-command', { class: 'mono', value: agent?.command || '', placeholder: 'aider' });
    const args = area('agent-args');
    args.value = (agent?.args || []).join('\n');
    const promptArg = agent?.promptArg || 'positional';
    const promptMode = h('select', { id: 'agent-prompt' }, ['positional', 'flag', 'stdin', 'none'].map((v) => h('option', { value: v, text: t('prompt_' + v) })));
    promptMode.value = promptArg.startsWith('flag:') ? 'flag' : promptArg;
    const flag = textInput('agent-flag', { class: 'mono', value: promptArg.startsWith('flag:') ? promptArg.slice(5) : '', placeholder: '--prompt' });
    const flagField = field(t('promptFlag'), flag);
    flagField.hidden = promptMode.value !== 'flag';
    promptMode.addEventListener('change', () => { flagField.hidden = promptMode.value !== 'flag'; });
    const resume = area('agent-resume');
    resume.value = (agent?.resumeArgs || []).join('\n');
    const modelFlag = textInput('agent-model-flag', { class: 'mono', value: agent?.modelArg ? agent.modelArg.slice(5) : '', placeholder: '--model' });
    const alert = h('p', { class: 'form-error', role: 'alert', hidden: true });

    const form = h('form', { class: 'agent-form', novalidate: true },
      h('h3', { text: agent ? t('editAgent', { name: agent.name }) : t('addAgent') }),
      h('div', { class: 'field-row' }, field(t('agentName'), name), field(t('command'), command, t('commandHint'))),
      field(t('arguments'), args, t('oneArgumentPerLine')),
      h('div', { class: 'field-row' }, field(t('promptPassing'), promptMode), flagField),
      h('div', { class: 'field-row' }, field(t('resumeArguments'), resume, t('oneArgumentPerLine')), field(t('modelFlag'), modelFlag, t('optional'))),
      alert,
      h('div', { class: 'form-actions' },
        h('button', { type: 'button', class: 'btn', text: t('cancel'), onclick: showList }),
        h('button', { type: 'submit', class: 'btn primary', text: t('save') })));

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const agentDef = {
        ...(agent ? { id: agent.id } : {}),
        name: name.value.trim(),
        command: command.value.trim(),
        args: lines(args.value),
        promptArg: promptMode.value === 'flag' ? 'flag:' + flag.value.trim() : promptMode.value,
        resumeArgs: lines(resume.value).length ? lines(resume.value) : null,
        modelArg: modelFlag.value.trim() ? 'flag:' + modelFlag.value.trim() : null,
        permissionModes: agent?.permissionModes || null,
        detect: agent?.detect || 'activity',
      };
      try {
        await post('agents/save', { agentDef });
        await reload();
        showList();
      } catch (err) {
        alert.textContent = err.message;
        alert.hidden = false;
      }
    });
    body.replaceChildren(form);
    if (!coarsePointer.matches) name.focus();
  }

  const off = store.on('agents', renderList);
  const drawNode = (state) => node.replaceChildren(...[nodeRow(state?.runtime, itemOf(software(), 'node'), (item) => setup(item, 'update'))].filter(Boolean));
  const offSetup = onSetup((state) => {
    drawNode(state);
  });
  // A job moves many times a second: its own view follows it, and the list only its state.
  let seen = '';
  const offSoftware = onSoftware((state) => {
    const now = JSON.stringify([state.items, state.history.length, state.keep, state.paused, state.jobs.map((j) => [j.key, working(j)])]);
    if (now === seen || !body.contains(list)) return;
    seen = now;
    renderList();
    drawNode(setupState());
  });
  // The dialog of an installation was closed while it goes on: its steps are in the row.
  const offDialog = (e) => { if (e.target.id === 'agent-setup-dialog') setTimeout(renderList); };
  document.addEventListener('close', offDialog, true);
  drawNode(setupState());
  watchSetup();
  dialog.addEventListener('close', () => { off(); offSetup(); offSoftware(); document.removeEventListener('close', offDialog, true); for (const view of views.values()) view.stop(); });
  showList();
  openDialog(dialog);
  reload();
  loadSoftware();
  loadAccounts();
}
