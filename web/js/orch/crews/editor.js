// The crew editor: start from a template or from nothing, pick members from the role catalogue,
// set the limits. The draft outlives a rebuild (a language change).
import { h, iconButton, setText } from '../../core/dom.js';
import * as store from '../../core/store.js';
import { settings } from '../../core/settings.js';
import { refresh } from '../../core/live.js';
import { t, has, lang } from '../../i18n/index.js';
import { askDialog, createDialog, dialogHead, openDialog } from '../../ui/dialog.js';
import { toast } from '../../ui/toast.js';
import { button, field, option, stateBlock } from '../ui.js';
import { errorText } from '../text.js';
import { modelPicker } from '../../agents/index.js';
import { draftChanges, draftProblems, rebaseDraft, searchRoles, withLead } from './model.js';
import * as data from './data.js';
import { localized, portrait, roleName } from './ui.js';
import { closeView, openCrewView } from './views.js';
import { openOffice } from './office.js';
import { openDesign } from './design.js';
import { sourceSection } from './source.js';
import { importer } from './import.js';
import * as proposals from './proposals.js';

const drafts = new Map(); // view key -> draft
const bases = new Map(); // view key -> the crew a draft was made from
const PERMS = ['manual', 'auto', 'yolo'];
const LIMITS = [['maxActive', 4, 1, 12], ['maxDepth', 1, 1, 2], ['maxSpawnsPerMission', 8, 0, 40]];
const MAX_MEMBERS = 12;
// Minutes until an agent no longer in use is closed; 0: at once, null: never.
const RELEASE = { after: 10, leadAfter: 30, archiveHelpers: true, archiveMembers: false };
const AFTER = [0, 5, 10, 30, 60, 240, null];

const usableAgents = () => store.data.agents.filter((a) => a.available && a.id !== 'shell' && a.promptArg !== 'none');
const agentList = () => store.data.agents.filter((a) => a.available && a.id !== 'shell');
const defaultAgent = () => {
  const list = usableAgents();
  return [settings.lastAgent, 'claude'].find((id) => list.some((a) => a.id === id)) || list[0]?.id || agentList()[0]?.id || '';
};

export function templateText(template, part) {
  const key = 'or_tpl_' + template.id.replace(/-/g, '_') + (part === 'name' ? '' : '_d');
  return has(key) ? t(key) : template[part === 'name' ? 'name' : 'description'];
}

// The server applies the member's permission; an empty one is the server's manual default.
const rank = (p) => Math.max(0, PERMS.indexOf(p || 'manual'));

const blank = () => ({
  id: null, name: '', description: '', projects: 'all', members: [], approveSpawns: false, autoAllowCrewCommands: true, paused: false,
  limits: Object.fromEntries(LIMITS.map(([k, v]) => [k, v])), release: { ...RELEASE },
});

const fromCrew = (crew) => ({
  ...structuredClone(crew),
  members: withFiles(crew.members, crew.source, (f) => f.member === undefined ? null : f.member, 'id'),
  autoAllowCrewCommands: crew.autoAllowCrewCommands !== false,
  release: { ...RELEASE, ...crew.release },
});

// Each member knows the agent file it came from, whatever it is called later.
function withFiles(members, source, of, by) {
  return members.map((m) => ({ ...structuredClone(m), ...(source?.files.some((f) => of(f) === m[by]) ? { file: source.files.find((f) => of(f) === m[by]).path } : {}) }));
}
const sourceOf = (draft) => ({ files: draft.members.filter((m) => m.file).map((m) => ({ path: m.file, member: m.name })) });

/** A draft of members that came from files or from a proposal; `source` names the member of each file. */
const fromParts = (parts, projects) => ({ ...blank(), ...parts, limits: { ...blank().limits, ...parts.limits }, projects, members: withFiles(parts.members, parts.source, (f) => f.member, 'name') });

function fromProposal(p) {
  const draft = fromParts({ ...p.crew, source: p.source }, p.project ? [p.project] : []);
  return { ...draft, members: proposals.tagged(draft.members), version: p.version, mission: { title: p.mission?.title || '', body: p.mission?.body || '', gate: 'none' } };
}

function memberFromRole(role, taken, lead) {
  const base = (role ? localized(role.name) : t('or_crRoleCustomName')).slice(0, 36);
  let name = base;
  for (let i = 2; taken.includes(name.toLowerCase()); i++) name = `${base} ${i}`;
  return {
    name, role: role?.id || '', agent: defaultAgent(), model: null, permission: null,
    instructions: role?.instructions || '', avatar: role?.id || '', canSpawn: !!role?.canSpawn, lead,
  };
}

const fromTemplate = (template) => ({
  ...blank(),
  name: templateText(template, 'name'),
  description: templateText(template, 'desc'),
  limits: { ...blank().limits, ...template.limits },
  members: template.members.map((m) => ({ ...m, agent: agentList().some((a) => a.id === m.agent) ? m.agent : defaultAgent() })),
});

/** Browse the catalogue by department or search; resolves the role, { id: '' } for a custom one, or null. */
export function pickRole() {
  return new Promise((resolve) => {
    let domain = '';
    let chosen = null;
    const domains = data.catalogue?.domains || [];
    const roles = data.catalogue?.roles || [];
    const search = h('input', { type: 'search', placeholder: t('or_crSearchRoles'), 'aria-label': t('or_crSearchRoles') });
    const nav = h('div', { class: 'cr-domains', role: 'group', 'aria-label': t('or_crDepartment') });
    const list = h('div', { class: 'cr-roles' });
    const count = h('p', { class: 'muted cr-count', 'aria-live': 'polite' });
    const select = h('select', { class: 'cr-domain-select', 'aria-label': t('or_crDepartment') },
      option('', t('or_crAllDepartments')), domains.map((d) => option(d.id, localized(d.name))));
    const chips = [['', t('or_crAllDepartments')], ...domains.map((d) => [d.id, localized(d.name)])].map(([id, label]) => {
      const n = id ? roles.filter((r) => r.domain === id).length : roles.length;
      const el = h('button', { type: 'button', class: 'cr-domain', 'aria-pressed': String(id === ''), onclick: () => choose(id) },
        h('span', { text: label }), h('span', { class: 'muted', text: String(n) }));
      el.dataset.domain = id;
      return el;
    });
    nav.append(...chips);
    const choose = (id) => {
      domain = id;
      select.value = id;
      for (const c of chips) c.setAttribute('aria-pressed', String(c.dataset.domain === id));
      paint();
    };
    const card = (role) => h('button', { type: 'button', class: 'cr-role', onclick: () => { chosen = role; dialog.close(); } },
      portrait(role.id, localized(role.name), { size: 'l' }),
      h('span', { class: 'cr-role-text' },
        h('strong', { text: localized(role.name) }),
        h('span', { class: 'muted', text: localized(role.summary) })));
    function paint() {
      const found = searchRoles(roles, { domain, query: search.value, lang: lang() });
      list.replaceChildren(...(found.length ? found.map(card) : [stateBlock(t('or_crNoRole'))]));
      list.scrollTop = 0;
      setText(count, t(found.length === 1 ? 'or_crRoleOne' : 'or_crRoleCount', { n: found.length }));
    }
    search.addEventListener('input', () => { if (search.value && domain) choose(''); else paint(); });
    search.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); list.querySelector('.cr-role')?.click(); }
    });
    select.addEventListener('change', () => choose(select.value));
    const dialog = createDialog('modal cr-picker');
    dialog.setAttribute('aria-labelledby', 'cr-picker-title');
    dialog.append(
      dialogHead(t('or_crPickRole'), dialog, 'cr-picker-title'),
      h('div', { class: 'cr-picker-tools' }, search, select),
      h('div', { class: 'cr-picker-body' }, nav, list),
      h('div', { class: 'cr-picker-foot' }, count,
        button(t('or_crCustomRole'), () => { chosen = { id: '' }; dialog.close(); }, { icon: 'plus' })));
    dialog.addEventListener('close', () => resolve(chosen));
    paint();
    openDialog(dialog);
    search.focus();
  });
}

export function openCrewEditor(id = null) {
  const key = 'crew:' + (id || 'new');
  openCrewView({
    key,
    title: () => (id ? t('or_crEditTitle', { name: data.crews.get(id)?.name || '' }) : t('or_crNewTitle')),
    icon: 'or-crew',
    build: (root) => editorView(root, key, id),
  });
}

/** The crew an agent proposes, in the same form: nothing exists until it is sent. */
export function openProposedCrew(proposal) {
  const key = 'crew:proposal-' + proposal;
  openCrewView({ key, title: () => t('pr_reviewTitle', { name: proposals.all.get(proposal)?.name || '' }), icon: 'or-crew', build: (root) => editorView(root, key, null, { proposal }) });
}
/** A crew from the agent files of other tools. */
export function openImport({ projectId } = {}) {
  openCrewView({ key: 'crew:import', title: () => t('im_title'), icon: 'or-crew', build: (root) => editorView(root, 'crew:import', null, { files: true, projectId }) });
}

function editorView(root, key, id, extra = {}) {
  root.classList.add('cr-editor');
  let gone = false;
  let head = null; // of a proposal: it listens while it is shown
  const close = () => { drafts.delete(key); bases.delete(key); closeView(key); };

  async function start() {
    root.replaceChildren(stateBlock(t('loading'), { kind: 'loading' }));
    try {
      await Promise.all([data.loadCatalogue(), store.data.agents.length ? null : refresh('agents'), id && !data.crews.has(id) ? data.loadCrews() : null]);
    } catch (e) {
      if (!gone) root.replaceChildren(stateBlock(errorText(e), { kind: 'error', actions: [button(t('retry'), start)] }));
      return;
    }
    if (gone) return;
    if (id) {
      const crew = data.crews.get(id);
      if (!crew) {
        root.replaceChildren(stateBlock(t('or_c_crew_notFound'), { kind: 'error', actions: [button(t('close'), close)] }));
        return;
      }
      // A draft can be older than the crew: its tab was closed, and a project was added meanwhile.
      const now = fromCrew(crew);
      drafts.set(key, drafts.has(key) ? rebaseDraft(drafts.get(key), bases.get(key), now) : structuredClone(now));
      bases.set(key, now);
    }
    if (extra.proposal) {
      const p = proposals.all.get(extra.proposal);
      if (p?.state !== 'pending') {
        drafts.delete(key);
        root.replaceChildren(stateBlock(t('pr_gone'), { actions: [button(t('close'), close)] }));
        return;
      }
      if (!drafts.has(key)) drafts.set(key, fromProposal(p));
      read = read?.version === drafts.get(key).version ? read : p;
    }
    if (drafts.has(key)) form(drafts.get(key));
    else if (extra.files) {
      importer(root, { projectId: extra.projectId, cancel: close, gone: () => gone, use(parts, project) {
        const draft = { ...fromParts(parts, [project.id]), name: t('im_crewName', { name: project.name }).slice(0, 60), notes: parts.notes };
        drafts.set(key, draft);
        form(draft);
      } });
    } else chooser();
  }
  let read = null; // the proposal as it was when this form was made

  function chooser() {
    const use = (draft) => { drafts.set(key, draft); form(draft); root.querySelector('#cr-name')?.focus(); };
    const way = (name, title, note, go) => h('button', { type: 'button', class: 'cr-template', dataset: { way: name }, onclick: go }, h('strong', { text: title }), h('span', { class: 'muted', text: note }));
    const card = (template) => h('button', { type: 'button', class: 'cr-template', dataset: { id: template.id }, onclick: () => use(fromTemplate(template)) },
      h('strong', { text: templateText(template, 'name') }),
      h('span', { class: 'muted', text: templateText(template, 'desc') }),
      h('span', { class: 'cr-stack' }, template.members.map((m) => portrait(m.avatar, roleName(m.role), { size: 's', label: roleName(m.role) + (m.lead ? ` (${t('or_crLead')})` : '') }))),
      h('span', { class: 'muted', text: template.members.map((m) => roleName(m.role)).join(' · ') }));
    root.replaceChildren(
      h('div', { class: 'or-head' }, h('h2', { class: 'or-title', text: t('or_crNewTitle') })),
      h('div', { class: 'cr-page' },
        h('h3', { text: t('or_crFromTemplate') }),
        data.templates.length ? h('div', { class: 'cr-templates' }, data.templates.map(card)) : h('p', { class: 'muted', text: t('or_crNoTemplates') }),
        h('div', { class: 'cr-templates cr-ways' },
          way('design', t('de_open'), t('de_openNote'), () => openDesign()),
          way('import', t('im_open'), t('im_openNote'), () => { close(); openImport(); })),
        h('div', null, button(t('or_crFromScratch'), () => use(blank()), { icon: 'plus' }))));
  }

  function form(draft) {
    const error = h('p', { class: 'or-banner is-warn cr-error', role: 'alert', hidden: true });
    const errorAt = (message, fieldPath) => {
      setText(error, message);
      error.hidden = !message;
      for (const el of root.querySelectorAll('[aria-invalid]')) el.removeAttribute('aria-invalid');
      if (!message) return;
      const target = fieldPath && [...root.querySelectorAll('[data-field]')].find((el) => el.dataset.field === fieldPath);
      if (target) {
        target.setAttribute('aria-invalid', 'true');
        target.closest('details')?.setAttribute('open', '');
        target.focus();
      } else error.scrollIntoView({ block: 'nearest' });
    };

    const name = h('input', { type: 'text', id: 'cr-name', maxlength: '60', 'data-field': 'name', autocomplete: 'off' });
    name.value = draft.name;
    name.addEventListener('input', () => { draft.name = name.value; });
    const description = h('textarea', { rows: '2', maxlength: '1000', 'data-field': 'description' });
    description.value = draft.description;
    description.addEventListener('input', () => { draft.description = description.value; });

    // ---- projects ----
    const projectBox = h('div', { class: 'cr-projects' });
    // One that was removed has no box to untick, and the crew could not be saved with it.
    if (Array.isArray(draft.projects) && store.data.loaded.projects) draft.projects = draft.projects.filter((p) => store.project(p));
    let picked = Array.isArray(draft.projects) ? draft.projects : []; // kept while "all" is tried
    const scope = (value, label) => {
      const radio = h('input', { type: 'radio', name: 'cr-scope-' + key, value, 'data-field': 'projects' });
      radio.checked = (draft.projects === 'all') === (value === 'all');
      radio.addEventListener('change', () => { draft.projects = value === 'all' ? 'all' : picked; paintProjects(); });
      return h('label', { class: 'check-row' }, radio, h('span', { text: label }));
    };
    function paintProjects() {
      projectBox.replaceChildren(...(draft.projects === 'all' ? [] : store.projects().map((p) => {
        const box = h('input', { type: 'checkbox' });
        box.checked = draft.projects.includes(p.id);
        box.addEventListener('change', () => {
          draft.projects = picked = box.checked ? [...draft.projects, p.id] : draft.projects.filter((x) => x !== p.id);
        });
        return h('label', { class: 'check-row' }, box, h('span', { text: p.name }));
      })));
    }

    // ---- members ----
    const members = h('div', { class: 'cr-members' });
    const addMember = button(t('or_crAddMember'), async () => {
      const role = await pickRole();
      if (!role || gone) return;
      draft.members.push(memberFromRole(role.id ? role : null, draft.members.map((m) => m.name.toLowerCase()), !draft.members.length));
      paintMembers();
      members.lastElementChild?.querySelector('.cr-member-name')?.focus();
    }, { icon: 'plus' });

    function paintWarnings() {
      const lead = draft.members.find((m) => m.lead);
      members.querySelectorAll('.cr-member').forEach((el, i) => {
        const m = draft.members[i];
        const note = el.querySelector('.cr-wider');
        const wider = lead && !m.lead && rank(m.permission) > rank(lead.permission);
        note.hidden = !wider;
        if (wider) setText(note, t('or_crWider', { name: m.name, mode: t('perm_' + (m.permission || 'manual')), lead: t('perm_' + (lead.permission || 'manual')) }));
      });
    }

    function memberCard(m, i) {
      const at = (part) => `members.${i}.${part}`;
      const face = portrait(m.avatar, m.name, { size: 'l' });
      const nameInput = h('input', { type: 'text', class: 'cr-member-name', maxlength: '40', value: m.name, 'data-field': at('name'), 'aria-label': t('or_crMemberName'), autocomplete: 'off' });
      nameInput.addEventListener('input', () => { m.name = nameInput.value; paintWarnings(); });
      const known = data.roleOf(m.role);
      const roleLine = known
        ? h('span', { class: 'cr-role-line' }, h('strong', { text: localized(known.name) }), h('span', { class: 'muted', text: localized(known.summary) }))
        : h('input', { type: 'text', maxlength: '60', value: m.role, placeholder: t('or_crRolePlaceholder'), 'aria-label': t('or_crRole'), 'data-field': at('role') });
      if (!known) roleLine.addEventListener('input', () => { m.role = roleLine.value; });
      const change = button(t('or_crChangeRole'), async () => {
        const role = await pickRole();
        if (!role || gone) return;
        const before = data.roleOf(m.role);
        // Instructions the user rewrote stay; the catalogue's follow the role.
        if (!m.instructions || m.instructions === before?.instructions) m.instructions = role.instructions || '';
        if (before && m.name === localized(before.name)) m.name = role.name ? localized(role.name).slice(0, 40) : m.name;
        m.role = role.id;
        m.avatar = role.id;
        m.canSpawn = !!role.canSpawn;
        paintMembers();
      }, { kind: 'or-mini' });

      const lead = h('input', { type: 'radio', name: 'cr-lead-' + key, 'data-field': 'members' });
      lead.checked = !!m.lead;
      lead.addEventListener('change', () => { draft.members = withLead(draft.members, i); paintMembers(); members.children[i]?.querySelector('input[type="radio"]')?.focus(); });
      const remove = iconButton('trash', t('or_crRemoveMember', { name: m.name }), () => {
        const wasLead = m.lead;
        draft.members.splice(i, 1);
        if (wasLead) draft.members = withLead(draft.members, 0);
        paintMembers();
        (members.children[Math.min(i, draft.members.length - 1)]?.querySelector('.cr-member-name') || addMember).focus();
      });

      const agent = h('select', { 'data-field': at('agent') }, agentList().map((a) => option(a.id, a.label || a.name || a.id, a.id === m.agent)));
      if (!agentList().some((a) => a.id === m.agent)) agent.append(option(m.agent, t('or_crAgentGone', { id: m.agent }), true));
      agent.addEventListener('change', () => { m.agent = agent.value; models.sync(); });
      const model = h('input', { type: 'text', maxlength: '100', value: m.model || '', placeholder: t('or_crModelDefault'), 'data-field': at('model'), autocomplete: 'off', spellcheck: 'false' });
      const modelBox = h('span', { class: 'ag-model-box' }, model);
      const models = modelPicker(model, { agent: () => m.agent, mode: () => m.permission, label: t('or_crModel'), onPick: (value) => { m.model = value.trim() || null; } });
      model.addEventListener('input', () => { m.model = model.value.trim() || null; });
      const perm = h('select', { 'data-field': at('permission') }, option('', t('or_crPermDefault'), !m.permission),
        PERMS.map((p) => option(p, t('perm_' + p), m.permission === p)));
      perm.addEventListener('change', () => { m.permission = perm.value || null; models.tell(); paintWarnings(); });
      const spawn = h('input', { type: 'checkbox' });
      spawn.checked = !!m.canSpawn;
      spawn.addEventListener('change', () => { m.canSpawn = spawn.checked; });

      const text = h('textarea', { rows: '6', maxlength: '8000', 'data-field': at('instructions'), 'aria-label': t('or_crInstructionsFor', { name: m.name }) });
      text.value = m.instructions;
      const origin = h('span', { class: 'muted' });
      const restore = button(t('or_crRestore'), () => { m.instructions = text.value = data.roleOf(m.role)?.instructions || ''; paintOrigin(); }, { kind: 'or-mini' });
      const paintOrigin = () => {
        const def = data.roleOf(m.role)?.instructions;
        setText(origin, !def ? '' : m.instructions === def ? t('or_crFromCatalogue') : m.instructions.startsWith(def) ? t('or_crExtended') : t('or_crEdited'));
        restore.hidden = !def || m.instructions === def;
      };
      text.addEventListener('input', () => { m.instructions = text.value; paintOrigin(); });
      paintOrigin();

      return h('fieldset', { class: 'cr-member' + (m.lead ? ' is-lead' : '') },
        h('legend', { class: 'cr-sr', text: t('or_crMemberN', { n: i + 1 }) }),
        h('div', { class: 'cr-member-top' }, face,
          h('div', { class: 'cr-member-id' }, nameInput, roleLine),
          h('div', { class: 'cr-member-side' }, h('label', { class: 'check-row' }, lead, h('span', { text: t('or_crLead') })), change, remove)),
        h('div', { class: 'cr-member-run' },
          field(t('or_crAgent'), agent), field(t('or_crModel'), modelBox), field(t('or_crPermission'), perm),
          h('label', { class: 'check-row cr-spawn' }, spawn, h('span', { text: t('or_crCanSpawn') }))),
        h('p', { class: 'cr-wider', role: 'status', hidden: true }),
        h('details', { class: 'cr-instructions' },
          h('summary', { text: t('or_crInstructions') }),
          text, h('div', { class: 'cr-origin' }, origin, restore)));
    }

    const memberCount = h('span', { class: 'muted' });
    function paintMembers() {
      members.replaceChildren(...draft.members.map(memberCard));
      if (!draft.members.length) members.append(h('p', { class: 'muted', text: t('or_crNoMembers') }));
      addMember.disabled = draft.members.length >= MAX_MEMBERS;
      setText(memberCount, `${draft.members.length} / ${MAX_MEMBERS}`);
      paintWarnings();
    }

    // ---- limits and autonomy ----
    const limit = ([k, , min, max]) => {
      const input = h('input', { type: 'number', min: String(min), max: String(max), step: '1', inputmode: 'numeric', 'data-field': 'limits.' + k, id: 'cr-' + k });
      input.value = draft.limits[k];
      input.addEventListener('input', () => { draft.limits[k] = input.value === '' ? NaN : Number(input.value); });
      return h('div', { class: 'cr-limit' }, h('label', { for: 'cr-' + k, text: t('or_crL_' + k) }), input,
        h('p', { class: 'muted', text: t('or_crL_' + k + '_d', { min, max }) }));
    };
    const toggle = (prop, label, note) => {
      const box = h('input', { type: 'checkbox', role: 'switch', 'data-field': prop, id: 'cr-' + prop });
      box.checked = !!draft[prop];
      box.addEventListener('change', () => { draft[prop] = box.checked; });
      return h('div', { class: 'cr-toggle' }, h('label', { class: 'check-row' }, box, h('span', { text: label })), h('p', { class: 'muted', text: note }));
    };

    // ---- closing agents that are no longer in use ----
    const afterText = (n) => (n === null ? t('or_crAfterNever') : n === 0 ? t('or_crAfterNow') : t('or_crAfterMinutes', { n }));
    const after = (prop) => {
      const now = draft.release[prop];
      const values = AFTER.includes(now) ? AFTER : [...AFTER.filter((n) => n !== null), now].sort((a, b) => a - b).concat(null);
      const select = h('select', { id: 'cr-release-' + prop, 'data-field': 'release.' + prop }, values.map((n) => option(String(n), afterText(n), n === now)));
      select.addEventListener('change', () => { draft.release[prop] = select.value === 'null' ? null : Number(select.value); });
      return h('div', { class: 'cr-limit' }, h('label', { for: 'cr-release-' + prop, text: t('or_crR_' + prop) }), select, h('p', { class: 'muted', text: t('or_crR_' + prop + '_d') }));
    };
    const tidy = (prop) => {
      const box = h('input', { type: 'checkbox', role: 'switch', 'data-field': 'release.' + prop, id: 'cr-release-' + prop });
      box.checked = !!draft.release[prop];
      box.addEventListener('change', () => { draft.release[prop] = box.checked; });
      return h('div', { class: 'cr-toggle' }, h('label', { class: 'check-row' }, box, h('span', { text: t('or_crR_' + prop) })), h('p', { class: 'muted', text: t('or_crR_' + prop + '_d') }));
    };

    // ---- what a proposal has besides: who asks for what, a first mission, and the way to say no ----
    const p = extra.proposal ? read : null;
    head?.destroy();
    head = p ? proposals.proposalHead(p, draft, {
      changed: () => { paintMembers(); for (const [k] of LIMITS) root.querySelector('#cr-' + k).value = draft.limits[k]; },
      renew: (keep) => { read = null; if (keep) drafts.get(key).projects = [proposals.all.get(p.id).project].filter(Boolean); else drafts.delete(key); start(); if (!keep) root.scrollTop = 0; },
    }) : null;
    const mission = p ? missionSection(draft.mission) : null;
    const startToo = p ? h('button', { type: 'submit', class: 'btn' + (p.mission ? ' primary' : ''), value: 'start', text: t('pr_createStart') }) : null;
    const no = p ? button(t('pr_decline'), async () => { if (await proposals.decline(p)) close(); }) : null;

    const save = h('button', { type: 'submit', class: 'btn' + (p?.mission ? '' : ' primary'), text: id ? t('save') : t('or_crCreate') });
    const formEl = h('form', { class: 'cr-page', novalidate: true },
      head?.el, proposals.notesBox(draft.notes),
      field(t('or_crName'), name),
      field(t('or_crDescription'), description),
      h('fieldset', { class: 'cr-section' }, h('legend', { text: t('or_crProjects') }),
        h('div', { class: 'cr-scope' }, scope('all', t('or_crAllProjects')), scope('some', t('or_crSomeProjects'))), projectBox),
      h('section', { class: 'cr-section' },
        h('div', { class: 'cr-section-head' }, h('h3', { text: t('or_crMembers') }), memberCount, h('span', { class: 'spacer' }), addMember),
        h('p', { class: 'muted', text: t('or_crMembersHint') }),
        members),
      h('section', { class: 'cr-section' }, h('h3', { text: t('or_crLimits') }), h('div', { class: 'cr-limits' }, LIMITS.map(limit))),
      h('section', { class: 'cr-section' }, h('h3', { text: t('or_crUnused') }), h('p', { class: 'muted', text: t('or_crUnusedNote') }),
        h('div', { class: 'cr-limits' }, after('after'), after('leadAfter')), tidy('archiveHelpers'), tidy('archiveMembers')),
      h('section', { class: 'cr-section' }, h('h3', { text: t('or_crAutonomy') }),
        toggle('autoAllowCrewCommands', t('or_crAutoAllow'), t('or_crAutoAllowNote')),
        h('ul', { class: 'cr-allow muted' },
          h('li', null, h('span', { text: t('or_crAllowList') + ' ' }), h('code', { text: 'ghostdev delegate, spawn, report, crew say, crew release, task block, check, checks, msg send' })),
          h('li', { text: t('or_crAllowRisk') }),
          h('li', { text: t('or_crAllowScope') }),
          h('li', { text: t('or_crAllowEdits') })),
        toggle('approveSpawns', t('or_crApprove'), t('or_crApproveNote')),
        toggle('paused', t('or_crPaused'), t('or_crPausedNote'))),
      id ? sourceSection(data.crews.get(id), draft, { repaint: paintMembers, gone: () => gone }) : null,
      mission,
      h('div', { class: 'form-actions cr-actions' }, no, h('span', { class: 'spacer' }),
        button(t(p ? 'close' : 'cancel'), p ? () => closeView(key) : close), save, startToo));
    if (head) formEl.addEventListener('change', () => head.repaint());

    formEl.addEventListener('submit', async (e) => {
      e.preventDefault();
      errorAt('');
      const problem = draftProblems(draft)[0];
      if (problem?.code === 'field.required') problem.params.field = t('or_crName');
      if (problem) { errorAt(errorText(problem), problem.field); return; }
      const bad = LIMITS.find(([k, , min, max]) => !Number.isInteger(draft.limits[k]) || draft.limits[k] < min || draft.limits[k] > max);
      if (bad) { errorAt(errorText({ code: 'crew.range', params: { min: bad[2], max: bad[3] } }), 'limits.' + bad[0]); return; }
      const begin = !!p && e.submitter === startToo;
      if (begin && !draft.mission.title.trim()) { errorAt(errorText({ code: 'field.required', params: { field: t('or_crMissionTitle') } }), 'mission.title'); return; }
      const buttons = [save, startToo, no].filter(Boolean);
      for (const b of buttons) b.disabled = true;
      try {
        draft.name = draft.name.trim();
        draft.description = draft.description.trim();
        // Only what was changed here: the crew may have been given a project or paused meanwhile.
        const body = id ? { id, ...draftChanges(draft, bases.get(key)) } : draftChanges(draft, {});
        if (!id || draft.relink) body.source = sourceOf(draft);
        if (p) {
          const done = await proposals.accept({ id: p.id, version: p.version, crew: body, assign: begin, mission: begin ? { ...draft.mission, title: draft.mission.title.trim() } : undefined });
          data.upsertCrew(done.crew);
          close();
          if (done.missionError) toast(t('pr_missionFailed', { name: done.crew.name, why: errorText(done.missionError) }), 'error');
          else toast(t('or_crCreated', { name: done.crew.name }), 'success');
          if (done.mission) { data.upsertMission(done.mission); openOffice(done.mission.id); }
          return;
        }
        const crew = await data.saveCrew(body);
        toast(t(id ? 'or_crSaved' : 'or_crCreated', { name: crew.name }));
        close();
      } catch (err) {
        for (const b of buttons) b.disabled = false;
        errorAt(errorText(err), err.field);
      }
    });

    paintProjects();
    paintMembers();
    root.replaceChildren(
      h('div', { class: 'or-head' }, h('h2', { class: 'or-title', text: id ? t('or_crEditTitle', { name: draft.name }) : p ? t('pr_reviewTitle', { name: p.name }) : t(extra.files ? 'im_title' : 'or_crNewTitle') })),
      error, formEl);
  }

  function missionSection(m) {
    const title = h('input', { type: 'text', maxlength: '200', autocomplete: 'off', 'data-field': 'mission.title' });
    title.value = m.title;
    title.addEventListener('input', () => { m.title = title.value; });
    const body = h('textarea', { rows: '6', maxlength: '8000', 'data-field': 'mission.body', placeholder: t('or_crBodyPlaceholder') });
    body.value = m.body;
    body.addEventListener('input', () => { m.body = body.value; });
    const gate = h('input', { type: 'checkbox' });
    gate.checked = m.gate === 'human';
    gate.addEventListener('change', () => { m.gate = gate.checked ? 'human' : 'none'; });
    return h('section', { class: 'cr-section cr-prop-mission' }, h('h3', { text: t('pr_mission') }), h('p', { class: 'muted', text: t('pr_missionNote') }),
      field(t('or_crMissionTitle'), title), field(t('or_crMissionBody'), body), h('label', { class: 'check-row' }, gate, h('span', { text: t('or_crGate') })));
  }

  start();
  return { destroy() { gone = true; head?.destroy(); } };
}

export async function confirmDeleteCrew(crew) {
  const ok = await askDialog({ title: t('or_crDeleteTitle', { name: crew.name }), body: t('or_crDeleteBody'), okLabel: t('del'), danger: true });
  if (!ok) return;
  try { await data.deleteCrew(crew.id); } catch (e) { toast(errorText(e), 'error'); }
}