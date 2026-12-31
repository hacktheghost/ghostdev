// Automations: saved prompts that start a workspace on a schedule, an interval, an event, a
// change on the forge, an incoming webhook or a click. The list with its run history, and the
// editor beside it.
import { h, iconButton, reconcile, setAttr, setClass, setText } from '../core/dom.js';
import * as store from '../core/store.js';
import { post } from '../core/api.js';
import { refresh } from '../core/live.js';
import { ago } from '../core/format.js';
import { t } from '../i18n/index.js';
import { askDialog } from '../ui/dialog.js';
import { openMenu } from '../ui/menu.js';
import { toast } from '../ui/toast.js';
import { keyLabel } from '../core/platform.js';
import * as wb from '../workbench/index.js';
import { automations, deleteAutomation, loadAutomations, loadRuns, on, runAutomation, runs, saveAutomation, status as loadState, toggleAutomation } from './data.js';
import { describeCron, describeInterval, forgeState, parseHookEvents } from './model.js';
import { button, field, isShown, isSubmitKey, listText, minuteText, openView, option, stateBlock, timeOfDay, weekdayName, when, whenFull, wsName } from './ui.js';
import { errorText, failText, reasonText } from './text.js';
import { openWebhook } from './webhook.js';
import { modelName, modelPicker } from '../agents/index.js';
import { can } from '../agents/model.js';

const EVENTS = ['workspace-ready', 'workspace-archived', 'notice'];
const FORGE_EVENTS = ['check-failed', 'review-comment', 'pr-opened', 'issue-labeled'];
const key = (value) => value.replace(/-/g, '_');
let intent = null;
const views = new Set();

export function openAutomations(next) {
  if (next) intent = next;
  openView({ key: 'automations', title: () => t('or_automations'), icon: 'or-clock', build: automationsView });
  for (const view of views) view.takeIntent();
}

// ---- in words ----

export function cronText(cron) {
  const d = describeCron(cron);
  const at = d.hour === undefined ? '' : timeOfDay(d.hour, d.minute);
  if (d.kind === 'everyMinutes') return d.n === 1 ? t('or_everyMinute') : t('or_everyMinutes', { n: d.n });
  if (d.kind === 'hourly') return t('or_hourlyAt', { minute: minuteText(d.minute) });
  if (d.kind === 'everyHours') return t('or_everyHoursAt', { n: d.n, minute: minuteText(d.minute) });
  if (d.kind === 'daily') return t('or_dailyAt', { time: at });
  if (d.kind === 'weekdays') return t('or_weekdaysAt', { time: at });
  if (d.kind === 'weekly') return t('or_weeklyAt', { days: listText(d.days.map((day) => weekdayName(day))), time: at });
  if (d.kind === 'monthly') return t('or_monthlyAt', { day: d.day, time: at });
  return t('or_cronRaw', { cron: d.cron });
}

export function triggerText(trigger) {
  if (trigger.type === 'manual') return t('or_manual');
  if (trigger.type === 'interval') {
    const { unit, n } = describeInterval(trigger.minutes);
    return t('or_every_' + unit + (n === 1 ? '_one' : ''), { n });
  }
  if (trigger.type === 'schedule') return cronText(trigger.cron) + (trigger.tz ? ' · ' + trigger.tz : '');
  if (trigger.type === 'forge') {
    return [t('or_fg_' + key(trigger.on)), trigger.label ? t('or_fgLabelIs', { label: trigger.label }) : null, t('or_fgEvery', { n: trigger.minutes })].filter(Boolean).join(' · ');
  }
  if (trigger.type === 'webhook') {
    return [t('or_type_webhook'), t('or_wh_auth_' + trigger.auth), trigger.events ? t('or_whOnly', { events: listText(trigger.events) }) : null].filter(Boolean).join(' · ');
  }
  const f = trigger.filter || {};
  const parts = [
    f.project ? t('or_inProject', { name: store.project(f.project)?.name || f.project }) : null,
    f.agent ? t('or_fromAgent', { name: store.agentName(f.agent) }) : null,
    f.contains ? t('or_containing', { text: f.contains }) : null,
    f.level ? t('or_levelIs', { level: t('or_level_' + f.level) }) : null,
  ].filter(Boolean);
  return [t('or_on_' + trigger.on.replace('-', '_')), ...parts].join(' · ');
}

const usableAgents = () => store.data.agents.filter((a) => a.available && a.id !== 'shell' && a.promptArg !== 'none');

// ---- editor ----

function createEditor(automation, preset, done) {
  // A duplicate starts from another automation's values and is saved as a new one.
  const seed = automation || preset?.copy || null;
  const trigger = seed?.trigger || { type: 'schedule', cron: '0 9 * * 1-5' };
  let saving = false;
  let previewTimer = null;
  let previewSeq = 0;

  const name = h('input', { type: 'text', maxlength: '60', autocomplete: 'off' });
  const project = h('select', {});
  const agent = h('select', {});
  const model = h('input', { type: 'text', class: 'mono', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', placeholder: t('modelDefault') });
  const base = h('input', { type: 'text', class: 'mono', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off' });
  const permission = h('select', {});
  const prompt = h('textarea', { rows: '6', spellcheck: 'true' });
  const type = h('select', {}, ['schedule', 'interval', 'event', 'forge', 'webhook', 'manual'].map((x) => option(x, t('or_type_' + x), x === trigger.type)));

  const cron = h('input', { type: 'text', class: 'mono', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off' });
  cron.value = trigger.cron || '0 9 * * 1-5';
  const zones = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
  const zoneList = h('datalist', { id: 'or-zones' }, zones.map((z) => h('option', { value: z })));
  const tz = h('input', { type: 'text', list: 'or-zones', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', placeholder: t('or_serverZone') });
  tz.value = trigger.tz || '';
  const cronWords = h('p', { class: 'field-hint' });
  const nextRuns = h('ol', { class: 'or-next-list' });
  const nextLabel = h('span', { class: 'field-label' });
  const next = h('div', { class: 'or-next', 'aria-live': 'polite' }, nextLabel, nextRuns);

  const every = h('input', { type: 'number', min: '1', step: '1', inputmode: 'numeric' });
  const unit = h('select', { 'aria-label': t('or_unit') }, [['1', 'minute'], ['60', 'hour'], ['1440', 'day']].map(([v, u]) => option(v, t('or_unit_' + u))));
  const interval = trigger.type === 'interval' ? describeInterval(trigger.minutes) : { unit: 'hour', n: 1 };
  every.value = String(interval.n);
  unit.value = { minute: '1', hour: '60', day: '1440' }[interval.unit];

  const eventOn = h('select', {}, EVENTS.map((x) => option(x, t('or_on_' + x.replace('-', '_')), x === trigger.on)));
  const filter = trigger.filter || {};
  const eventProject = h('select', {});
  const eventAgent = h('select', {});
  const contains = h('input', { type: 'text', maxlength: '200', autocomplete: 'off' });
  contains.value = filter.contains || '';
  const level = h('select', {}, [['', t('or_anyLevel')], ...['info', 'attention', 'error'].map((l) => [l, t('or_level_' + l)])].map(([v, l]) => option(v, l, v === (filter.level || ''))));

  const forgeOn = h('select', {}, FORGE_EVENTS.map((x) => option(x, t('or_fg_' + key(x)), x === trigger.on)));
  const forgeLabel = h('input', { type: 'text', maxlength: '50', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false' });
  forgeLabel.value = trigger.label || '';
  const forgeEvery = h('input', { type: 'number', min: '2', max: '1440', step: '1', inputmode: 'numeric' });
  forgeEvery.value = String(trigger.type === 'forge' ? trigger.minutes : 5);
  const forgeWhere = h('p', { class: 'field-hint' });

  const hookAuth = h('select', {}, ['signature', 'token'].map((x) => option(x, t('or_wh_auth_' + x), x === trigger.auth)));
  const hookEvents = h('input', { type: 'text', class: 'mono', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', placeholder: 'push, pull_request' });
  hookEvents.value = (trigger.type === 'webhook' && trigger.events ? trigger.events : []).join(', ');
  const hookAuthHint = h('p', { class: 'field-hint' });
  const untrusted = h('p', { class: 'field-hint', hidden: true, text: t('or_untrusted') });

  const concurrent = h('input', { type: 'number', min: '1', max: '10', step: '1', inputmode: 'numeric' });
  concurrent.value = String(seed?.limits.maxConcurrent ?? 1);
  const perDay = h('input', { type: 'number', min: '1', max: '100', step: '1', inputmode: 'numeric' });
  perDay.value = String(seed?.limits.maxPerDay ?? 10);
  const enabled = h('input', { type: 'checkbox' });
  enabled.checked = automation ? automation.enabled : true;

  const yolo = h('p', { class: 'field-hint warn', hidden: true, text: t('yoloWarning') });
  const unattended = h('p', { class: 'field-hint', text: t('or_unattended') });
  const error = h('p', { class: 'form-error', role: 'alert', hidden: true });
  const submit = h('button', { type: 'submit', class: 'btn primary', text: automation ? t('save') : t('or_createAutomation') });

  // Each field has room for its own refusal, under the control.
  const slots = {};
  const slot = (key, node) => {
    const message = h('p', { class: 'or-field-error', hidden: true, id: 'or-err-' + key.replace('.', '-') });
    slots[key] = { message, node };
    return h('div', { class: 'or-field' }, node, message);
  };

  const scheduleBox = h('div', { class: 'or-trigger-box' },
    h('div', { class: 'field-row' },
      slot('trigger.cron', field(t('or_cron'), cron, h('span', { class: 'field-hint', text: t('or_cronHint') }))),
      slot('trigger.tz', field(t('or_timeZone'), tz))),
    zoneList, cronWords, next);
  const intervalBox = h('div', { class: 'or-trigger-box' }, slot('trigger.minutes', h('div', { class: 'field-block' }, h('span', { class: 'field-label', text: t('or_every') }), h('div', { class: 'or-every' }, every, unit))));
  const eventBox = h('div', { class: 'or-trigger-box' },
    slot('trigger.on', field(t('or_when'), eventOn)),
    slot('trigger.filter', h('fieldset', { class: 'or-fieldset' }, h('legend', { class: 'field-label', text: t('or_onlyWhen') }),
      h('div', { class: 'field-row' }, field(t('project'), eventProject), field(t('agent'), eventAgent)),
      h('div', { class: 'field-row' }, field(t('or_textContains'), contains), field(t('or_level'), level)))),
    h('p', { class: 'field-hint', text: t('or_noSelfTrigger') }));
  const manualBox = h('div', { class: 'or-trigger-box' }, h('p', { class: 'field-hint', text: t('or_manualHint') }));
  const forgeBox = h('div', { class: 'or-trigger-box' },
    slot('forge.on', field(t('or_when'), forgeOn)),
    slot('trigger.label', field(t('or_fgLabel'), forgeLabel)),
    slot('forge.minutes', h('div', { class: 'field-block' }, h('span', { class: 'field-label', text: t('or_fgCheckEvery') }),
      h('div', { class: 'or-every' }, forgeEvery, h('span', { class: 'or-every-unit', text: t('or_unit_minute') })))),
    forgeWhere,
    h('p', { class: 'field-hint', text: t('or_fgHint') }));
  const webhookBox = h('div', { class: 'or-trigger-box' },
    slot('trigger.auth', field(t('or_whAuth'), hookAuth, hookAuthHint)),
    slot('trigger.events', field(t('or_whEvents'), hookEvents, h('span', { class: 'field-hint', text: t('or_whEventsHint') }))),
    h('p', { class: 'field-hint', text: t(automation?.trigger.type === 'webhook' ? 'or_whSavedHint' : 'or_whAfterSave') }));

  const form = h('form', { class: 'form', novalidate: true },
    h('div', { class: 'form-body' },
      slot('name', field(t('or_name'), name)),
      h('div', { class: 'field-row' }, slot('project', field(t('project'), project)), slot('agent', field(t('agent'), agent))),
      h('div', { class: 'field-row' }, slot('model', field(t('model'), model)), slot('permission', field(t('or_permission'), permission))),
      yolo,
      slot('prompt', field(t('or_prompt'), prompt)),
      slot('base', field(t('baseBranch'), base, h('span', { class: 'field-hint', text: t('or_baseDefault') }))),
      slot('trigger.type', field(t('or_trigger'), type)),
      scheduleBox, intervalBox, eventBox, forgeBox, webhookBox, manualBox, untrusted,
      h('fieldset', { class: 'or-fieldset' }, h('legend', { class: 'field-label', text: t('or_limits') }),
        h('div', { class: 'field-row' },
          slot('limits.maxConcurrent', field(t('or_maxConcurrent'), concurrent)),
          slot('limits.maxPerDay', field(t('or_maxPerDay'), perDay))),
        unattended),
      h('label', { class: 'or-check' }, enabled, h('span', { text: t('or_enabledCheck') })),
      error),
    h('div', { class: 'form-actions' }, h('span', { class: 'spacer' }), button(t('cancel'), () => requestClose()), submit));

  const heading = h('h3', { tabindex: '-1', text: automation ? t('or_editAutomation') : t('or_newAutomation') });
  const el = h('aside', { class: 'or-drawer or-drawer-wide', 'aria-label': heading.textContent },
    h('header', { class: 'or-drawer-head' }, heading, iconButton('x', t('close'), () => requestClose())), form);

  function fillSelect(select, options, value) {
    select.replaceChildren(...options.map(([v, l]) => option(v, l, v === value)));
    if (value !== undefined && options.some(([v]) => v === value)) select.value = value;
  }

  function fillChoices() {
    const list = store.projects();
    const projectValue = project.value || seed?.project || preset?.project || wb.currentWorkspace()?.projectId || list[0]?.id;
    const projectOptions = list.map((p) => [p.id, p.name]);
    if (automation && !list.some((p) => p.id === automation.project)) projectOptions.push([automation.project, t('or_projectGoneShort')]);
    fillSelect(project, projectOptions, projectValue);

    const agents = usableAgents();
    const agentValue = agent.value || seed?.agent || (agents.some((a) => a.id === 'claude') ? 'claude' : agents[0]?.id);
    const agentOptions = agents.map((a) => [a.id, a.name]);
    if (agentValue && !agents.some((a) => a.id === agentValue)) agentOptions.push([agentValue, t('or_notInstalledName', { name: store.agentName(agentValue) })]);
    fillSelect(agent, agentOptions, agentValue);
    fillSelect(eventProject, [['', t('or_anyProject')], ...list.map((p) => [p.id, p.name])], eventProject.value || filter.project || '');
    fillSelect(eventAgent, [['', t('or_anyAgent')], ...store.data.agents.filter((a) => a.id !== 'shell').map((a) => [a.id, a.name])], eventAgent.value || filter.agent || '');
    syncAgent();
  }

  // Made at the first look: the field has to be in the form by then.
  let models = null;
  function syncAgent() {
    models ||= modelPicker(model, { agent: () => agent.value, mode: () => permission.value });
    const def = store.data.agents.find((a) => a.id === agent.value);
    const modes = def?.permissionModes ? ['manual', 'auto', 'yolo'].filter((m) => m in def.permissionModes) : [];
    const value = permission.value || seed?.permission || '';
    fillSelect(permission, [['', t('or_agentDefault')], ...modes.map((m) => [m, t('perm_' + m)])], modes.includes(value) ? value : '');
    permission.disabled = !modes.length;
    model.closest('.or-field').hidden = !can(def, 'model').ok && !model.value;
    models.sync();
    yolo.hidden = permission.value !== 'yolo';
  }

  function syncType() {
    scheduleBox.hidden = type.value !== 'schedule';
    intervalBox.hidden = type.value !== 'interval';
    eventBox.hidden = type.value !== 'event';
    manualBox.hidden = type.value !== 'manual';
    forgeBox.hidden = type.value !== 'forge';
    webhookBox.hidden = type.value !== 'webhook';
    forgeLabel.closest('.or-field').hidden = forgeOn.value !== 'issue-labeled';
    setText(forgeWhere, t(forgeOn.value === 'check-failed' || forgeOn.value === 'review-comment' ? 'or_fgWhereSame' : forgeOn.value === 'pr-opened' ? 'or_fgWherePr' : 'or_fgWhereNew'));
    setText(hookAuthHint, t('or_wh_hint_' + hookAuth.value));
    syncUntrusted();
    level.closest('.field-block').hidden = eventOn.value !== 'notice';
    if (type.value === 'schedule') preview();
  }

  // What strangers write reaches the prompt with these triggers: louder with no permission checks.
  function syncUntrusted() {
    untrusted.hidden = type.value !== 'forge' && type.value !== 'webhook';
    setClass(untrusted, 'field-hint' + (permission.value === 'yolo' ? ' warn' : ''));
  }

  function clearErrors(only) {
    for (const [key, { message, node }] of Object.entries(slots)) {
      if (only && !only.includes(key)) continue;
      message.hidden = true;
      for (const c of node.querySelectorAll('[aria-invalid]')) { c.removeAttribute('aria-invalid'); c.removeAttribute('aria-describedby'); }
    }
    if (!only) error.hidden = true;
  }

  function setFieldError(key, text) {
    const target = slots[key];
    if (!target) return false;
    setText(target.message, text);
    target.message.hidden = false;
    const control = target.node.querySelector('input, select, textarea');
    control?.setAttribute('aria-invalid', 'true');
    control?.setAttribute('aria-describedby', target.message.id);
    return control || true;
  }

  // The next five times the expression fires, as the server computes them.
  function preview() {
    clearTimeout(previewTimer);
    const seq = ++previewSeq;
    const expression = cron.value.trim();
    setText(cronWords, '');
    previewTimer = setTimeout(async () => {
      if (!expression) { nextRuns.replaceChildren(); setText(nextLabel, ''); return; }
      try {
        const data = await post('automations/preview-schedule', { trigger: { type: 'schedule', cron: expression, tz: tz.value.trim() || undefined } }, { timeout: 15000 });
        if (seq !== previewSeq) return;
        clearErrors(['trigger.cron', 'trigger.tz']);
        const words = describeCron(expression).kind === 'raw' ? '' : cronText(expression);
        setText(cronWords, words);
        setText(nextLabel, t('or_nextFive', { zone: data.tz }));
        nextRuns.replaceChildren(...data.next.map((ms) => h('li', { text: whenFull(ms, data.tz) })));
        next.classList.remove('is-stale');
      } catch (e) {
        if (seq !== previewSeq) return;
        clearErrors(['trigger.cron', 'trigger.tz']);
        setFieldError(e.field === 'trigger.tz' ? 'trigger.tz' : 'trigger.cron', errorText(e));
        setText(nextLabel, '');
        nextRuns.replaceChildren();
      }
    }, 250);
    next.classList.add('is-stale');
  }

  function values() {
    const triggerValue = type.value === 'manual' ? { type: 'manual' }
      : type.value === 'interval' ? { type: 'interval', minutes: Number(every.value) * Number(unit.value) }
        : type.value === 'schedule' ? { type: 'schedule', cron: cron.value.trim(), tz: tz.value.trim() || undefined }
          : type.value === 'forge' ? { type: 'forge', on: forgeOn.value, minutes: Number(forgeEvery.value), label: forgeOn.value === 'issue-labeled' ? forgeLabel.value.trim() : undefined }
            : type.value === 'webhook' ? { type: 'webhook', auth: hookAuth.value, events: parseHookEvents(hookEvents.value).events }
              : {
                type: 'event',
                on: eventOn.value,
                filter: {
                  project: eventProject.value || undefined,
                  agent: eventAgent.value || undefined,
                  contains: contains.value.trim() || undefined,
                  level: eventOn.value === 'notice' ? level.value || undefined : undefined,
                },
              };
    return {
      id: automation?.id,
      name: name.value,
      project: project.value,
      agent: agent.value,
      model: model.value.trim() || null,
      base: base.value.trim() || null,
      permission: permission.value || null,
      prompt: prompt.value,
      enabled: enabled.checked,
      trigger: triggerValue,
      limits: { maxConcurrent: Number(concurrent.value), maxPerDay: Number(perDay.value) },
    };
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (saving) return;
    clearErrors();
    const body = values();
    // The same requirements as the server, said in the user's language.
    const badEvents = type.value === 'webhook' ? parseHookEvents(hookEvents.value).bad : [];
    const missing = !body.name.trim() ? ['name', t('or_needName')] : !body.prompt.trim() ? ['prompt', t('or_needPrompt')]
      : type.value === 'forge' && forgeOn.value === 'issue-labeled' && !forgeLabel.value.trim() ? ['trigger.label', t('or_fgNeedLabel')]
        : badEvents.length ? ['trigger.events', t('or_whBadEvents', { names: listText(badEvents) })] : null;
    if (missing) { setFieldError(missing[0], missing[1])?.focus?.(); return; }
    saving = true;
    submit.disabled = true;
    setText(submit, t('saving'));
    try {
      const saved = await saveAutomation(body);
      toast(t(automation ? 'or_automationSaved' : 'or_automationCreated', { name: saved.name }));
      // A webhook that is new, or new for this automation: its address and its secret, shown once.
      done(saved.id, saved.trigger.type === 'webhook' && automation?.trigger.type !== 'webhook' ? saved : null);
    } catch (err) {
      const forge = type.value === 'forge' && { 'trigger.on': 'forge.on', 'trigger.minutes': 'forge.minutes' }[err.field];
      const control = err.field && setFieldError(forge || (err.field === 'limits' ? 'limits.maxConcurrent' : err.field), errorText(err));
      if (control) control.focus?.();
      else {
        setText(error, errorText(err));
        error.hidden = false;
        error.scrollIntoView({ block: 'nearest' });
      }
      if (!err.status) failText(err);
    } finally {
      saving = false;
      submit.disabled = false;
      setText(submit, automation ? t('save') : t('or_createAutomation'));
    }
  });

  name.value = automation?.name || (preset?.copy ? t('or_copyOf', { name: preset.copy.name }).slice(0, 60) : '');
  model.value = seed?.model || '';
  base.value = seed?.base || '';
  prompt.value = seed?.prompt || '';
  fillChoices();
  syncType();

  agent.addEventListener('change', syncAgent);
  permission.addEventListener('change', () => { yolo.hidden = permission.value !== 'yolo'; syncUntrusted(); models?.tell(); });
  type.addEventListener('change', () => { clearErrors(); syncType(); });
  eventOn.addEventListener('change', syncType);
  forgeOn.addEventListener('change', syncType);
  hookAuth.addEventListener('change', syncType);
  cron.addEventListener('input', preview);
  tz.addEventListener('input', preview);
  for (const [key, { node }] of Object.entries(slots)) {
    if (key === 'trigger.cron' || key === 'trigger.tz') continue;
    node.addEventListener('input', () => clearErrors([key]));
  }
  form.addEventListener('keydown', (e) => { if (isSubmitKey(e)) { e.preventDefault(); form.requestSubmit(); } });
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !e.defaultPrevented) { e.preventDefault(); e.stopPropagation(); requestClose(); }
  });
  submit.title = keyLabel('Mod+Enter');

  const initial = JSON.stringify(values());
  async function mayClose() {
    if (saving || JSON.stringify(values()) === initial) return true;
    return !!(await askDialog({ title: t('or_discardTitle'), body: t('or_discardBody'), okLabel: t('or_discard'), danger: true }));
  }
  async function requestClose() {
    if (await mayClose()) done(null);
  }

  const offAgents = store.on('agents', fillChoices);
  const offProjects = store.on('projects', fillChoices);
  return {
    el, id: automation?.id || '', mayClose,
    focus: () => (automation ? heading : name).focus({ preventScroll: true }),
    destroy() {
      clearTimeout(previewTimer);
      previewSeq += 1;
      offAgents();
      offProjects();
      el.remove();
    },
  };
}

// ---- list ----

function runLine(run) {
  const ws = run.workspace && store.workspace(run.workspace);
  return { status: t('or_run_' + run.status), ws, reason: reasonText(run) };
}

function openWorkspace(ws) {
  if (ws.status === 'archived') return;
  wb.select(ws.id);
}

function createRow(id, api) {
  const toggle = h('input', { type: 'checkbox', role: 'switch', class: 'or-switchbox' });
  const name = h('button', { type: 'button', class: 'or-auto-name', onclick: () => api.edit(id) });
  const about = h('span', { class: 'muted or-auto-about' });
  const triggerEl = h('span', { class: 'or-auto-trigger' });
  const forgeNote = h('span', { class: 'or-auto-note', hidden: true });
  const hook = button(t('or_whOpen'), () => api.webhook(id), { kind: 'or-mini or-hook-open', icon: 'link' });
  hook.hidden = true;
  const nextEl = h('span', { class: 'or-auto-next' });
  const lastStatus = h('span', { class: 'or-run-status' });
  const lastTime = h('span', { class: 'muted' });
  const lastReason = h('span', { class: 'or-run-reason muted' });
  const run = button(t('or_runNow'), () => api.run(id, run), { kind: 'or-mini', icon: 'right' });
  const history = h('button', { type: 'button', class: 'btn or-mini', 'aria-expanded': 'false', onclick: () => api.history(id) }, h('span', { text: t('or_history') }));
  const menu = iconButton('dots', t('options'), () => {
    openMenu([
      { label: t('or_edit'), icon: 'edit', action: () => api.edit(id) },
      { label: t('or_duplicate'), icon: 'copy', action: () => api.duplicate(id) },
      ...(automations.get(id)?.trigger.type === 'webhook' ? [{ label: t('or_whOpen'), icon: 'link', action: () => api.webhook(id) }] : []),
      '-',
      { label: t('or_deleteAutomation'), icon: 'trash', danger: true, action: () => api.remove(id) },
    ], menu);
  });
  const runList = h('ol', { class: 'or-runs' });
  const runNote = h('p', { class: 'muted', role: 'status' });
  const runsBox = h('div', { class: 'or-runs-box', hidden: true }, runNote, runList);
  const el = h('li', { class: 'or-auto' },
    h('div', { class: 'or-auto-row' },
      h('label', { class: 'or-auto-toggle' }, toggle),
      h('div', { class: 'or-auto-main' }, name, about),
      h('div', { class: 'or-auto-cell' }, h('span', { class: 'or-cell-label', text: t('or_trigger') }), triggerEl, forgeNote, hook),
      h('div', { class: 'or-auto-cell' }, h('span', { class: 'or-cell-label', text: t('or_nextRun') }), nextEl),
      h('div', { class: 'or-auto-cell or-auto-last' }, h('span', { class: 'or-cell-label', text: t('or_lastRun') }), h('span', {}, lastStatus, ' ', lastTime), lastReason),
      h('div', { class: 'or-auto-actions' }, run, history, menu)),
    runsBox);
  toggle.addEventListener('change', () => api.toggle(id, toggle.checked));
  return { el, toggle, name, about, triggerEl, forgeNote, hook, nextEl, lastStatus, lastTime, lastReason, run, history, menu, runsBox, runList, runNote };
}

function updateRow(node, a, api) {
  node.toggle.checked = a.enabled;
  setAttr(node.toggle, 'aria-label', t('or_enabledName', { name: a.name }));
  setAttr(node.toggle, 'title', a.enabled ? t('or_on') : t('or_off'));
  setText(node.name, a.name);
  setText(node.about, [store.project(a.project)?.name || t('or_projectGoneShort'), store.agentName(a.agent), modelName(a.agent, a.model), a.permission ? t('perm_' + a.permission) : null].filter(Boolean).join(' · '));
  setText(node.triggerEl, triggerText(a.trigger));
  const outside = a.trigger.type === 'forge' || a.trigger.type === 'webhook';
  setText(node.nextEl, !a.enabled ? t('or_off') : a.nextRun ? when(a.nextRun) : a.trigger.type === 'event' || a.trigger.type === 'forge' ? t('or_onEvent')
    : a.trigger.type === 'webhook' ? t('or_onRequest') : t('or_onDemand'));
  // What the last look at the forge said: an error stays until a poll works again.
  const state = a.trigger.type === 'forge' && a.enabled ? forgeState(a) : 'none';
  node.forgeNote.hidden = state !== 'error' && state !== 'ok';
  setClass(node.forgeNote, 'or-auto-note' + (state === 'error' ? ' is-error' : ''));
  setText(node.forgeNote, state === 'error' ? t('or_fgFailing', { message: errorText(a.forge.error) }) : state === 'ok' ? t('or_fgChecked', { time: ago(a.forge.checkedAt) }) : '');
  setAttr(node.forgeNote, 'title', state === 'error' ? errorText(a.forge.error) : null);
  node.hook.hidden = a.trigger.type !== 'webhook';
  setAttr(node.hook, 'aria-label', t('or_whOpenName', { name: a.name }));
  setClass(node.el, 'or-auto' + (a.enabled ? '' : ' is-off') + (outside ? ' is-outside' : ''));
  setAttr(node.nextEl, 'title', a.enabled && a.nextRun ? whenFull(a.nextRun) : null);
  const last = a.lastRun ? runLine(a.lastRun) : null;
  setText(node.lastStatus, last ? last.status : t('or_neverRun'));
  setClass(node.lastStatus, 'or-run-status' + (a.lastRun ? ' is-' + a.lastRun.status : ' muted'));
  setText(node.lastTime, a.lastRun ? ago(a.lastRun.startedAt) : '');
  node.lastReason.hidden = !last?.reason;
  setText(node.lastReason, last?.reason || '');
  setAttr(node.lastReason, 'title', last?.reason || null);
  setAttr(node.run, 'aria-label', t('or_runName', { name: a.name }));
  setAttr(node.history, 'aria-label', t('or_historyName', { name: a.name }));
  setAttr(node.menu, 'aria-label', t('optionsFor', { name: a.name }));

  const open = api.expanded.has(a.id);
  node.history.setAttribute('aria-expanded', String(open));
  node.runsBox.hidden = !open;
  if (!open) return;
  const list = runs.get(a.id);
  node.runNote.hidden = !!list?.length;
  setText(node.runNote, list ? t('or_noRuns') : api.runErrors.get(a.id) || t('git_loading'));
  reconcile(node.runList, list || [], (r) => r.id, () => {
    const time = h('time', { class: 'or-run-time' });
    const status = h('span', { class: 'or-run-status' });
    const by = h('span', { class: 'muted or-run-by' });
    const reason = h('span', { class: 'or-run-reason' });
    const link = h('button', { type: 'button', class: 'btn or-mini or-run-link' });
    link.addEventListener('click', () => { const ws = store.workspace(link.dataset.ws); if (ws) openWorkspace(ws); });
    return { el: h('li', {}, time, status, by, reason, link), time, status, by, reason, link };
  }, (row, r) => {
    const line = runLine(r);
    setText(row.time, whenFull(r.startedAt));
    setText(row.status, line.status);
    setClass(row.status, 'or-run-status is-' + r.status);
    setText(row.by, t('or_by_' + r.trigger));
    setText(row.reason, line.reason);
    const usable = line.ws && line.ws.status !== 'archived';
    row.link.hidden = !r.workspace;
    row.link.disabled = !usable;
    row.link.dataset.ws = r.workspace || '';
    setText(row.link, !r.workspace ? '' : !line.ws ? t('or_wsRemoved') : line.ws.status === 'archived' ? t('or_wsArchived', { name: line.ws.name }) : t('or_openNamed', { name: wsName(r.workspace) }));
  });
}

function automationsView(root) {
  root.classList.add('or-automations');
  let editor = null;
  let projectFilter = '';
  const expanded = new Set();
  const runErrors = new Map();
  let rows = new Map();

  const projects = h('select', { class: 'or-project', 'aria-label': t('project') });
  const create = button(t('or_newAutomation'), () => edit(null), { kind: 'primary', icon: 'plus' });
  const head = h('header', { class: 'or-head' }, h('div', { class: 'or-head-row' }, h('h2', { class: 'or-title', text: t('or_automations') }), projects), h('div', { class: 'or-head-tools' }, create));
  const banner = h('p', { class: 'or-banner is-warn', role: 'status', hidden: true, text: t('or_stale') });
  const list = h('ul', { class: 'or-auto-list', 'aria-label': t('or_automations') });
  const fill = h('div', { class: 'or-fill', hidden: true });
  const main = h('div', { class: 'or-auto-scroll' }, banner, fill, list);
  const split = h('div', { class: 'or-split' }, main);
  root.append(head, split);

  projects.addEventListener('change', () => { projectFilter = projects.value; render(); });

  function closeEditor() {
    editor?.destroy();
    editor = null;
    root.classList.remove('has-drawer');
  }

  async function edit(id, preset) {
    if (editor && id && editor.id === id) { editor.focus(); return; }
    if (editor && !await editor.mayClose()) return;
    closeEditor();
    if (!store.projects().length) { toast(t('or_needProjectFirst'), 'error'); return; }
    const automation = id ? automations.get(id) : null;
    editor = createEditor(automation, preset, (savedId, hooked) => {
      closeEditor();
      render();
      (rows.get(savedId || id)?.name || create).focus({ preventScroll: true });
      if (hooked) openWebhook(hooked);
    });
    split.append(editor.el);
    root.classList.add('has-drawer');
    editor.focus();
  }

  const api = {
    expanded,
    runErrors,
    edit: (id) => edit(id),
    webhook: (id) => { const a = automations.get(id); if (a) openWebhook(a); },
    duplicate: (id) => {
      const a = automations.get(id);
      if (a) edit(null, { copy: a });
    },
    async remove(id) {
      const a = automations.get(id);
      if (!a) return;
      const ok = await askDialog({ title: t('or_deleteAutomationTitle', { name: a.name }), body: t('or_deleteAutomationBody'), okLabel: t('or_deleteAutomation'), danger: true });
      if (!ok) return;
      try {
        if (editor?.id === id) closeEditor();
        await deleteAutomation(id);
        create.focus();
      } catch (e) { failText(e); }
    },
    async toggle(id, enabled) {
      try { await toggleAutomation(id, enabled); } catch (e) { failText(e); render(); }
    },
    async run(id, control) {
      control.disabled = true;
      setText(control.querySelector('span'), t('or_starting'));
      try {
        const run = await runAutomation(id);
        if (run.status === 'started') toast(t('or_runStarted'), '', { action: t('open'), onAction: () => wb.select(run.workspace) });
        else toast(t(run.status === 'skipped' ? 'or_runSkipped' : 'or_runFailed', { reason: reasonText(run) }), 'error');
      } catch (e) {
        failText(e);
      } finally {
        control.disabled = false;
        setText(control.querySelector('span'), t('or_runNow'));
        if (expanded.has(id)) fetchRuns(id);
      }
    },
    history(id) {
      if (expanded.has(id)) expanded.delete(id);
      else {
        expanded.add(id);
        fetchRuns(id);
      }
      render();
    },
  };

  async function fetchRuns(id) {
    runErrors.delete(id);
    try { await loadRuns(id); } catch (e) { runErrors.set(id, errorText(e)); render(); }
  }

  function render() {
    const all = [...automations.values()].sort((a, b) => a.createdAt - b.createdAt);
    const list2 = store.projects();
    const options = [['', t('or_allProjects')], ...list2.map((p) => [p.id, p.name])];
    const sig = JSON.stringify(options);
    if (projects.dataset.sig !== sig) {
      projects.dataset.sig = sig;
      if (!list2.some((p) => p.id === projectFilter)) projectFilter = '';
      projects.replaceChildren(...options.map(([v, l]) => option(v, l, v === projectFilter)));
    }
    const state = loadState.automations;
    const shown = all.filter((a) => !projectFilter || a.project === projectFilter);
    let blocked = null;
    if (!state.loaded && state.error) blocked = [errorText(state.error), 'error', [button(t('git_retry'), () => loadAutomations())]];
    else if (!state.loaded) blocked = [t('git_loading'), 'loading', []];
    else if (!shown.length) blocked = [t(all.length ? 'or_noAutomationsHere' : 'or_noAutomations'), 'empty', [button(t('or_newAutomation'), () => edit(null, { project: projectFilter }), { kind: 'primary', icon: 'plus' })]];
    fill.hidden = !blocked;
    if (blocked) {
      const key = blocked[0] + blocked[1];
      if (fill.dataset.sig !== key) {
        fill.dataset.sig = key;
        fill.replaceChildren(stateBlock(blocked[0], { kind: blocked[1], actions: blocked[2] }));
      }
    } else delete fill.dataset.sig;
    banner.hidden = !(state.loaded && (state.error || !store.data.online));
    projects.hidden = !all.length;
    list.hidden = !!blocked;
    rows = reconcile(list, blocked ? [] : shown, (a) => a.id, (a) => createRow(a.id, api), (node, a) => updateRow(node, a, api));
  }

  function takeIntent() {
    if (!intent || !isShown(root) || !loadState.automations.loaded) return;
    const next2 = intent;
    intent = null;
    if (next2.create !== undefined) edit(null, { project: next2.create });
    else if (next2.edit && automations.has(next2.edit)) edit(next2.edit);
  }

  const offs = [
    on('automations', () => { render(); takeIntent(); }),
    on('runs', render),
    store.on('projects', render),
    store.on('agents', render),
    store.on('workspaces', render),
    store.on('online', render),
  ];
  // "in 3 minutes" goes stale on its own.
  const tick = setInterval(() => { if (isShown(root)) render(); }, 30000);
  const view = { takeIntent };
  views.add(view);
  render();
  takeIntent();
  if (!loadState.automations.loaded) loadAutomations();
  refresh('agents');

  return {
    destroy() {
      views.delete(view);
      clearInterval(tick);
      offs.forEach((off) => off());
      editor?.destroy();
    },
  };
}
