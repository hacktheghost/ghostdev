// Setting a company up, from a template or from the crews there are, and changing it later. On one
// page, in the order one thinks about it; nothing is saved, and nothing runs, before the end.
import { h, iconButton, setText } from '../../core/dom.js';
import * as store from '../../core/store.js';
import { settings } from '../../core/settings.js';
import { refresh } from '../../core/live.js';
import { has, t } from '../../i18n/index.js';
import { toast } from '../../ui/toast.js';
import { modelPicker } from '../../agents/index.js';
import { openAddProject } from '../../workspaces/projects.js';
import { button, field, option, stateBlock, weekdayName, whenFull } from '../ui.js';
import { errorText } from '../text.js';
import * as crews from '../crews/data.js';
import { portrait, roleName } from '../crews/ui.js';
import { closeView, openCrewView } from '../crews/views.js';
import * as data from './data.js';
import { PRIORITIES, agentsOf, draftFrom, draftOf, requestOf, runOn, triggerOf } from './model.js';
import { brakeText, limitName, percent } from './ui.js';
import * as proposals from '../crews/proposals.js';

const drafts = new Map(); // view key -> draft: it outlives a change of language
const LIMITS = ['missionsPerCycle', 'missionsPerDay', 'maxAgents', 'chiefMinutes'];
const RHYTHMS = ['daily', 'weekdays', 'weekly', 'hours', 'manual', 'cron'];
const say = (key, text) => (has(key) ? t(key) : text);

const usable = () => store.data.agents.filter((a) => a.available && a.id !== 'shell' && a.promptArg !== 'none');
function usual() {
  const list = usable();
  return [settings.lastAgent, 'claude'].find((id) => list.some((a) => a.id === id)) || list[0]?.id || '';
}

/** `proposal`: the id of what an agent proposes, read and answered in the same form. */
export function openCompanyForm(id = null, { onSaved, proposal } = {}) {
  const key = proposal ? 'company:proposal-' + proposal : id ? 'company:' + id : 'company:new';
  openCrewView({
    key,
    title: () => (id ? t('or_coSettingsOf', { name: data.companies.get(id)?.name || '' }) : proposal ? t('pr_reviewTitle', { name: proposals.all.get(proposal)?.name || '' }) : t('or_coNew')),
    icon: 'or-company',
    build: (root) => formView(root, key, id, onSaved, proposal),
  });
}

function formView(root, key, id, onSaved, proposal) {
  let head = null; // of a proposal
  let read = null; // and the proposal, as it was when this form was made
  root.classList.add('co-form-view');
  let gone = false;
  let timer = 0;
  const close = () => { drafts.delete(key); closeView(key); };

  async function start() {
    root.replaceChildren(stateBlock(t('loading'), { kind: 'loading' }));
    let base;
    try {
      [base] = await Promise.all([data.loadCatalogue(), crews.loadCatalogue(), crews.status.crews === 'ready' ? null : crews.loadCrews(), store.data.agents.length ? null : refresh('agents')]);
    } catch (e) {
      if (!gone) root.replaceChildren(stateBlock(errorText(e), { kind: 'error', actions: [button(t('retry'), start)] }));
      return;
    }
    if (gone) return;
    if (id && !data.companies.has(id)) {
      root.replaceChildren(stateBlock(t('or_c_company_notFound'), { kind: 'error', actions: [button(t('close'), close)] }));
      return;
    }
    if (id && !drafts.has(key)) drafts.set(key, draftOf(data.companies.get(id), base.defaults));
    if (proposal) {
      const p = proposals.all.get(proposal);
      if (p?.state !== 'pending') {
        drafts.delete(key);
        root.replaceChildren(stateBlock(t('pr_gone'), { actions: [button(t('close'), close)] }));
        return;
      }
      if (!drafts.has(key)) {
        const draft = draftFrom({ id: 'proposal', ...p.company }, base.defaults, { projects: p.project ? [p.project] : [] });
        // By its own names and words, also for the chief: they are not a template's.
        draft.crews = p.company.crews.map((c, i) => ({ ...structuredClone(c), members: proposals.tagged(c.members, `crews.${i}.`) }));
        drafts.set(key, { ...draft, version: p.version });
      }
      read = read?.version === drafts.get(key).version ? read : p;
    }
    if (drafts.has(key)) form(drafts.get(key), base);
    else chooser(base);
  }

  function chooser(base) {
    const projects = store.projects();
    const use = (template) => {
      const draft = draftFrom(template, base.defaults, { projects: projects.length === 1 ? [projects[0].id] : [], say });
      if (template) runOn(draft, usual(), null);
      drafts.set(key, draft);
      form(draft, base);
      root.scrollTop = 0;
    };
    const card = (tpl) => {
      const T = 'or_cot_' + tpl.id.replace(/-/g, '_') + '_';
      return h('button', { type: 'button', class: 'cr-template co-template', dataset: { id: tpl.id }, onclick: () => use(tpl) },
        h('strong', { text: say(T + 'name', tpl.name) }), h('span', { class: 'muted', text: say(T + 'purpose', tpl.purpose) }),
        h('ul', { class: 'co-template-depts' }, tpl.departments.map((d) => h('li', {},
          h('span', { text: say(T + d.crew, d.name) }),
          h('span', { class: 'cr-stack' }, tpl.crews.find((c) => c.key === d.crew).members.map((m) => portrait(m.avatar, roleName(m.role), { size: 's', label: roleName(m.role) })))))),
        h('span', { class: 'muted', text: t('or_coTemplateSize', { crews: tpl.crews.length, objectives: tpl.objectives.length }) }));
    };
    root.replaceChildren(
      h('div', { class: 'or-head' }, h('h2', { class: 'or-title', text: t('or_coNew') })),
      h('div', { class: 'cr-page co-form' },
        h('p', { class: 'co-intro', text: t('or_coIntro') }),
        h('h3', { text: t('or_coFromTemplate') }),
        h('div', { class: 'cr-templates' }, base.templates.map(card)),
        h('div', {}, button(t('or_coFromCrews'), () => use(null), { icon: 'plus' }))));
  }

  // ---- the form ---------------------------------------------------------------------------

  function form(d, base) {
    const error = h('p', { class: 'or-banner is-warn cr-error', role: 'alert', hidden: true });
    const errorAt = (message, path) => {
      setText(error, message);
      error.hidden = !message;
      for (const el of root.querySelectorAll('[aria-invalid]')) el.removeAttribute('aria-invalid');
      if (!message) return;
      // crews.2.members.0.agent is shown at the department it belongs to; the nearest that exists.
      let target = null;
      for (let at = path || ''; at && !target; at = at.includes('.') ? at.slice(0, at.lastIndexOf('.')) : '') target = [...root.querySelectorAll('[data-field]')].find((el) => el.dataset.field === at);
      if (target) { target.setAttribute('aria-invalid', 'true'); target.focus(); target.scrollIntoView({ block: 'center' }); } else error.scrollIntoView({ block: 'nearest' });
    };
    const input = (value, set, props = {}) => {
      const el = h('input', { type: 'text', autocomplete: 'off', ...props });
      el.value = value ?? '';
      el.addEventListener('input', () => set(el.value));
      return el;
    };
    const area = (value, set, props = {}) => {
      const el = h('textarea', { rows: '2', ...props });
      el.value = value ?? '';
      el.addEventListener('input', () => set(el.value));
      return el;
    };
    const select = (values, value, set, props = {}) => {
      const el = h('select', props, values.map(([v, label]) => option(v, label, v === value)));
      el.addEventListener('change', () => set(el.value));
      return el;
    };
    const tick = (checked, set, label, hint = null, props = {}) => {
      const el = h('input', { type: 'checkbox', ...props });
      el.checked = checked;
      el.addEventListener('change', () => set(el.checked));
      return h('div', { class: 'cr-toggle' }, h('label', { class: 'check-row' }, el, h('span', { text: label })), hint ? h('p', { class: 'muted', text: hint }) : null);
    };
    const part = (title, hint, ...children) => h('fieldset', { class: 'cr-section' }, h('legend', { text: title }), hint ? h('p', { class: 'muted', text: hint }) : null, ...children);

    // ---- which projects ----
    const projectBox = h('div', { class: 'cr-projects' });
    if (store.data.loaded.projects) d.projects = d.projects.filter((p) => store.project(p));
    function paintProjects() {
      const list = store.projects();
      projectBox.replaceChildren(...(list.length ? list.map((p, n) => {
        const box = h('input', { type: 'checkbox', 'data-field': n ? null : 'projects' });
        box.checked = d.projects.includes(p.id);
        box.addEventListener('change', () => { d.projects = box.checked ? [...d.projects, p.id] : d.projects.filter((x) => x !== p.id); });
        return h('label', { class: 'check-row' }, box, h('span', { text: p.name }));
      }) : [button(t('addProject'), () => openAddProject({ onAdded: () => { if (!gone) paintProjects(); } }), { icon: 'plus' })]));
    }

    // ---- who works ----
    const crewName = (ref) => d.crews.find((c) => c.key === ref)?.name || crews.crews.get(ref)?.name || '';
    const membersOf = (ref) => (d.crews.find((c) => c.key === ref) || crews.crews.get(ref))?.members || [];
    const crewChoices = () => [...d.crews.map((c) => [c.key, t('or_coNewCrew', { name: c.name })]), ...[...crews.crews.values()].sort((a, b) => a.name.localeCompare(b.name)).map((c) => [c.id, c.name])];
    const team = (ref) => h('span', { class: 'co-team' }, membersOf(ref).map((m) => h('span', { class: 'cr-as-member' }, portrait(m.avatar, m.name, { size: 's' }), h('span', { text: m.name }), h('span', { class: 'muted', text: [roleName(m.role), store.data.agents.find((a) => a.id === m.agent)?.name || m.agent].join(' · ') }))));

    let runner = null;
    if (d.crews.length) {
      const first = d.crews[0].members[0];
      const agent = select(usable().map((a) => [a.id, a.name]), first.agent, (v) => { runOn(d, v, model.value.trim()); models.sync(); paintPeople(); meters(); }, { id: 'co-agent' });
      const model = h('input', { type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: t('or_coModelDefault') });
      model.value = first.model || '';
      const set = () => { runOn(d, agent.value, model.value.trim()); meters(); };
      model.addEventListener('change', set);
      const modelBox = field(t('or_coModel'), model);
      const models = modelPicker(model, { agent: () => agent.value, label: t('or_coModel'), onPick: () => set() });
      modelBox.append(models.note);
      runner = part(t('or_coRunOn'), t('or_coRunOnHint'), h('div', { class: 'co-pair' }, field(t('or_coAgent'), agent), modelBox));
    }

    const chiefBox = h('div', { class: 'co-chief-pick' });
    const deptBox = h('div', { class: 'co-rows' });
    function paintPeople() {
      const choices = crewChoices();
      const pick = (value, set, path) => select([...(choices.some(([c]) => c === value) ? [] : [['', t('or_coChooseCrew')]]), ...choices], value, (v) => { set(v); paintPeople(); meters(); }, { 'data-field': path, 'aria-label': t('or_coCrew') });
      chiefBox.replaceChildren(field(t('or_coChiefCrew'), pick(d.chief, (v) => { d.chief = v; }, 'chief.crew')), team(d.chief));
      deptBox.replaceChildren(...d.departments.map((x, n) => h('div', { class: 'co-row' },
        h('div', { class: 'co-row-top' }, field(t('or_coDeptName'), input(x.name, (v) => { x.name = v; for (const s of root.querySelectorAll('select.co-owner')) for (const o of s.options) if (o.value === x.crew) o.textContent = v; }, { maxlength: '40', 'data-field': `departments.${n}.name` })),
          field(t('or_coCrew'), pick(x.crew, (v) => { for (const o of d.objectives) if (o.department === x.crew) o.department = v; if (!x.name || x.name === crewName(x.crew)) x.name = crewName(v).slice(0, 40); x.crew = v; paintObjectives(); }, `departments.${n}.crew`)),
          iconButton('trash', t('or_coRemoveDept', { name: x.name }), () => { d.departments.splice(n, 1); paintPeople(); paintObjectives(); meters(); })),
        field(t('or_coRemit'), input(x.remit, (v) => { x.remit = v; }, { maxlength: '300', 'data-field': `departments.${n}.remit`, placeholder: t('or_coRemitPlaceholder') })),
        team(x.crew))),
      button(t('or_coAddDept'), () => { d.departments.push({ crew: '', name: '', remit: '' }); paintPeople(); paintObjectives(); deptBox.querySelector(`[data-field="departments.${d.departments.length - 1}.crew"]`)?.focus(); }, { icon: 'plus' }));
      deptBox.lastElementChild.dataset.field = 'departments';
    }

    // ---- what for ----
    const objectiveBox = h('div', { class: 'co-rows' });
    function paintObjectives() {
      if (id) return;
      const owners = d.departments.filter((x) => x.crew);
      for (const o of d.objectives) if (!owners.some((x) => x.crew === o.department)) o.department = owners[0]?.crew || '';
      objectiveBox.replaceChildren(...d.objectives.map((o, n) => h('div', { class: 'co-row' },
        h('div', { class: 'co-row-top' }, field(t('or_coObjective'), input(o.title, (v) => { o.title = v; }, { maxlength: '160', 'data-field': `objectives.${n}.title` })),
          iconButton('trash', t('or_coRemoveObjective', { title: o.title }), () => { d.objectives.splice(n, 1); paintObjectives(); })),
        field(t('or_coResult'), area(o.result, (v) => { o.result = v; }, { maxlength: '600', 'data-field': `objectives.${n}.result`, placeholder: t('or_coResultPlaceholder') })),
        h('div', { class: 'co-pair' }, field(t('or_coOwnedBy'), select(owners.map((x) => [x.crew, x.name]), o.department, (v) => { o.department = v; }, { class: 'co-owner', 'data-field': `objectives.${n}.department` })),
          field(t('or_coPriority'), select(PRIORITIES.map((p) => [p, t('or_coPriority_' + p)]), o.priority, (v) => { o.priority = v; }))))),
      button(t('or_coAddObjective'), () => { d.objectives.push({ title: '', result: '', priority: 'normal', department: owners[0]?.crew || '' }); paintObjectives(); objectiveBox.querySelector(`[data-field="objectives.${d.objectives.length - 1}.title"]`)?.focus(); }, { icon: 'plus' }));
    }

    // ---- when ----
    const day = (at, after) => select([1, 2, 3, 4, 5, 6, 0].map((n) => [String(n), weekdayName(n)]), String(at.day), (v) => { at.day = Number(v); after?.(); });
    const rhythmBox = h('div', { class: 'co-pair' });
    const nextLine = h('p', { class: 'muted', 'aria-live': 'polite' });
    const r = d.rhythm;
    function paintRhythm() {
      const set = (k) => (v) => { r[k] = v; next(); };
      const time = () => field(t('or_coAt'), input(r.time, set('time'), { type: 'time', 'data-field': 'rhythm.cron' }));
      rhythmBox.replaceChildren(field(t('or_coRhythm'), select(RHYTHMS.map((k) => [k, t('or_coEvery_' + k)]), r.kind, (v) => { r.kind = v; paintRhythm(); next(); rhythmBox.querySelector('select')?.focus(); }, { 'data-field': 'rhythm' })),
        ...({
          daily: () => [time()], weekdays: () => [time()],
          weekly: () => [field(t('or_coDay'), day(r, next)), time()],
          hours: () => [field(t('or_coHours'), input(r.hours, set('hours'), { type: 'number', min: '1', max: '168', inputmode: 'numeric', class: 'co-number', 'data-field': 'rhythm.minutes' }))],
          cron: () => [field(t('or_coCron'), input(r.cron, set('cron'), { class: 'mono', spellcheck: 'false', 'data-field': 'rhythm.cron' }))], manual: () => [],
        })[r.kind]());
    }

    // ---- the brakes ----
    const number = (value, set, path, min, max) => input(value, (v) => { set(v === '' ? '' : Number(v)); }, { type: 'number', min: String(min), max: String(max), inputmode: 'numeric', class: 'co-number', 'data-field': path });
    const meterBox = h('div', { class: 'co-services', 'aria-live': 'polite' });
    const own = (path) => (v) => { d.ceilings.all[path] = v; later(meters); };
    const quietBox = h('div', { class: 'co-pair' });
    function paintQuiet() {
      quietBox.hidden = !d.quiet;
      quietBox.replaceChildren(...(d.quiet ? [field(t('or_coQuietFrom'), input(d.quiet.from, (v) => { d.quiet.from = d.lastQuiet.from = v; }, { type: 'time', 'data-field': 'quiet' })), field(t('or_coQuietTo'), input(d.quiet.to, (v) => { d.quiet.to = d.lastQuiet.to = v; }, { type: 'time' }))] : []));
    }

    const digestBox = h('div', { class: 'co-pair' });
    function paintDigest() {
      const at = d.digestAt;
      // One that the API made something else (say, the 1st of the month) is left as it is.
      digestBox.hidden = !d.digest || at.kind !== 'weekly';
      digestBox.replaceChildren(...(digestBox.hidden ? [] : [field(t('or_coDay'), day(at)), field(t('or_coAt'), input(at.time, (v) => { at.time = v; }, { type: 'time', 'data-field': 'digest' }))]));
    }

    let asked = 0;
    const later = (fn) => { clearTimeout(timer); timer = setTimeout(fn, 350); };
    // The rhythm in words, and the usage as it is now: whether the company could work at all.
    async function next() {
      later(async () => {
        const mine = ++asked;
        setText(nextLine, '');
        if (r.kind === 'manual') { setText(nextLine, t('or_coNextManual')); return; }
        try {
          const got = await data.preview({ trigger: triggerOf(r) });
          if (mine === asked && !gone) setText(nextLine, got.next.length ? t('or_coFirst', { times: got.next.map((x) => whenFull(x)).join(' · ') }) : '');
        } catch (e) { if (mine === asked && !gone) setText(nextLine, errorText(e)); }
      });
    }
    let metering = 0;
    async function meters() {
      const mine = ++metering;
      const agents = agentsOf(d, crews.crews);
      let list = [];
      try { list = agents.length ? (await data.preview({ agents, ceilings: { all: { window: Number(d.ceilings.all.window), weekly: Number(d.ceilings.all.weekly) }, services: d.ceilings.services } })).meters : []; } catch { return; }
      if (mine !== metering || gone) return;
      meterBox.replaceChildren(...list.map((m) => {
        const waived = m.ceiling === null;
        const blind = waived || m.brakes.some((b) => ['usage.missing', 'usage.expired', 'usage.stale', 'provider.noCap'].includes(b.code));
        return h('div', { class: 'co-service-now' }, h('strong', { text: m.name }),
          h('span', { class: 'muted', text: m.rows.filter((x) => x.pct !== null).map((x) => `${limitName(x)} ${percent(x.pct)}`).join(' · ') || (m.free ? t('or_coFree') : t('or_coNoReading')) }),
          m.brakes.map((b) => h('p', { class: 'co-hold', text: brakeText(b) })),
          blind ? tick(waived, (on) => { if (on) d.ceilings.services[m.service] = null; else delete d.ceilings.services[m.service]; meters(); }, t('or_coWaive', { name: m.name }), t(m.money ? 'or_coWaiveMoney' : 'or_coWaiveHint'), { class: 'co-waive' }) : null);
      }));
    }

    const mode = (value) => {
      const radio = h('input', { type: 'radio', name: 'co-autonomy-' + key, value });
      radio.checked = d.autonomy === value;
      radio.addEventListener('change', () => { d.autonomy = value; });
      return h('label', { class: 'co-mode' }, radio, h('span', {}, h('strong', { text: t('or_coAutonomy_' + value) }), h('span', { class: 'muted', text: t('or_coAutonomy_' + value + '_d') })));
    };

    const p = proposal ? read : null;
    head?.destroy();
    head = p ? proposals.proposalHead(p, d, { changed: () => { paintPeople(); meters(); }, renew: (keep) => { read = null; if (keep) drafts.get(key).projects = [proposals.all.get(p.id).project].filter(Boolean); else drafts.delete(key); start(); if (!keep) root.scrollTop = 0; } }) : null;
    const no = p ? button(t('pr_decline'), async () => { if (await proposals.decline(p)) close(); }) : null;
    const save = h('button', { type: 'submit', class: 'btn primary', text: t(id ? 'save' : 'or_coCreate') });
    const title = h('h2', { class: 'or-title', text: id ? t('or_coSettingsOf', { name: d.name }) : p ? t('pr_reviewTitle', { name: p.name }) : t('or_coNew') });
    const el = h('form', { class: 'cr-page co-form', novalidate: true }, error, head?.el,
      part(t('or_coWhat'), null, field(t('or_coName'), input(d.name, (v) => { d.name = v; }, { maxlength: '60', id: 'co-name', 'data-field': 'name' })),
        field(t('or_coPurpose'), area(d.purpose, (v) => { d.purpose = v; }, { maxlength: '2000', 'data-field': 'purpose', placeholder: t('or_coPurposePlaceholder') })),
        h('div', { class: 'field-block' }, h('span', { class: 'field-label', text: t('or_coProjects') }), projectBox)),
      runner,
      part(t('or_coDepartments'), t('or_coDepartmentsHint'), deptBox),
      part(t('or_coChief'), t('or_coChiefHint'), chiefBox),
      id ? null : part(t('or_coObjectives'), t('or_coObjectivesHint'), objectiveBox),
      part(t('or_coWhoDecides'), null, h('div', { class: 'co-modes', role: 'radiogroup', 'aria-label': t('or_coWhoDecides') }, mode('proposes'), mode('acts')),
        tick(d.gate === 'human', (on) => { d.gate = on ? 'human' : 'none'; }, t('or_coGate'), t('or_coGateHint'))),
      part(t('or_coRhythm'), t('or_coRhythmHint'), rhythmBox, nextLine),
      part(t('or_coBrakes'), t('or_coBrakesHint'),
        h('div', { class: 'cr-limits' }, LIMITS.map((k) => h('label', { class: 'cr-limit' }, h('span', { text: t('or_coL_' + k) }), number(d.limits[k], (v) => { d.limits[k] = v; }, 'limits.' + k, base.defaults.ranges[k].min, base.defaults.ranges[k].max), h('span', { class: 'muted', text: t('or_coL_' + k + '_d') }))),
          h('label', { class: 'cr-limit' }, h('span', { text: t('or_coCeilWindow') }), number(d.ceilings.all.window, own('window'), 'ceilings.all.window', 1, 100), h('span', { class: 'muted', text: t('or_coCeilWindow_d') })),
          h('label', { class: 'cr-limit' }, h('span', { text: t('or_coCeilWeekly') }), number(d.ceilings.all.weekly, own('weekly'), 'ceilings.all.weekly', 1, 100), h('span', { class: 'muted', text: t('or_coCeilWeekly_d') }))),
        h('div', { class: 'field-block' }, h('span', { class: 'field-label', text: t('or_coUsageNow') }), meterBox),
        tick(d.afterReset === 'chief', (on) => { d.afterReset = on ? 'chief' : 'hold'; }, t('or_coAfterReset'), t('or_coAfterResetHint')),
        tick(!!d.quiet, (on) => { d.quiet = on ? { ...d.lastQuiet } : null; paintQuiet(); }, t('or_coQuiet'), t('or_coQuietHint')), quietBox),
      part(t('or_coReports'), t('or_coReportsHint'), tick(d.telegram, (on) => { d.telegram = on; }, t('or_coTelegram'), t('or_coTelegramHint')), tick(d.digest, (on) => { d.digest = on; paintDigest(); }, t('or_coWeekDigest'), t('or_coWeekDigestHint')), digestBox),
      h('div', { class: 'form-actions cr-actions' }, id ? null : h('p', { class: 'muted co-calm', text: t('or_coStartsPaused') }), p ? [no, button(t('close'), () => closeView(key))] : button(id ? t('cancel') : t('or_coBack'), () => { drafts.delete(key); if (id) close(); else chooser(base); }), save));
    if (head) el.addEventListener('change', () => head.repaint());
    el.addEventListener('submit', async (e) => {
      e.preventDefault();
      errorAt('');
      const lost = d.departments.findIndex((x) => !x.crew);
      if (!d.projects.length) { errorAt(errorText({ code: 'company.projects', params: {} }), 'projects'); return; }
      if (lost >= 0) { errorAt(t('or_coChooseCrew'), `departments.${lost}.crew`); return; }
      if (!d.chief) { errorAt(t('or_coChooseCrew'), 'chief.crew'); return; }
      save.disabled = true;
      setText(save, t('or_coSaving'));
      const request = requestOf(d);
      try {
        const saved = p ? data.put((await proposals.accept({ id: p.id, version: p.version, company: request.body })).company) : await data.act(request.path, request.body);
        toast(t(id ? 'or_coSaved' : 'or_coCreated', { name: saved.name }), 'success');
        close();
        onSaved?.(saved);
      } catch (err) {
        if (gone) return;
        save.disabled = false;
        setText(save, t(id ? 'save' : 'or_coCreate'));
        errorAt(errorText(err), err.field || err.data?.field);
      }
    });
    paintProjects();
    paintPeople();
    paintObjectives();
    paintRhythm();
    paintQuiet();
    paintDigest();
    next();
    meters();
    root.replaceChildren(h('div', { class: 'or-head' }, title), el);
  }

  start();
  return { destroy() { gone = true; clearTimeout(timer); head?.destroy(); } };
}
