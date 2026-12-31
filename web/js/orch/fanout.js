// "Run with several agents": one prompt, 2 to 8 variants, each in its own worktree. Says what
// will be created before creating it.
import { h, iconButton, setText } from '../core/dom.js';
import * as store from '../core/store.js';
import { get, post } from '../core/api.js';
import { refresh } from '../core/live.js';
import { settings, saveSetting } from '../core/settings.js';
import { keyLabel } from '../core/platform.js';
import { t } from '../i18n/index.js';
import { createDialog, dialogHead, dialogShowing, openDialog } from '../ui/dialog.js';
import { combobox } from '../ui/combobox.js';
import { modelName, modelPicker } from '../agents/index.js';
import { can } from '../agents/model.js';
import { coarsePointer } from '../terminal/keybar.js';
import * as wb from '../workbench/index.js';
import { branchSlug } from '../workspaces/new-dialog.js';
import { openAddProject } from '../workspaces/projects.js';
import { openAgents } from '../settings/agents.js';
import { LIMITS, fanoutProblem, firstFree, groupName, memberNames } from './model.js';
import { upsertGroup } from './data.js';
import { showLimitWarning } from '../ui/limit-warning.js';
import { button, field, isSubmitKey, option, stateBlock } from './ui.js';

let draft = null; // what was typed in a dialog that got closed

const usableAgents = () => store.data.agents.filter((a) => a.available && a.id !== 'shell' && a.promptArg !== 'none');

function variantDefaults(wanted) {
  const agents = usableAgents();
  const id = [wanted, settings.lastAgent, 'claude'].find((x) => agents.some((a) => a.id === x)) || agents[0]?.id || '';
  return { agent: id, model: '', permission: settings.lastPermission || 'manual' };
}

// The group opens in its comparison tab once created: `onCreated(group)`.
export function openFanout(preset = {}, onCreated = () => {}) {
  if (dialogShowing('fanout')) return;
  const projects = store.projects();
  if (!projects.length) {
    openAddProject({ onAdded: (p) => openFanout({ ...preset, projectId: p.id }, onCreated) });
    return;
  }
  const current = wb.currentWorkspace();
  const seed = preset.prompt ? preset : { ...draft, ...preset };
  const projectId = [seed.projectId, current?.projectId, settings.lastProject, projects[0].id].find((id) => projects.some((p) => p.id === id));
  let refs = null;
  let baseEdited = !!seed.base;
  let busy = false;
  let created = false;
  const variants = seed.variants?.map((v) => ({ ...v }))
    || [variantDefaults(seed.agent), variantDefaults(seed.agent)].map((v, i) => (i === 0 && seed.agent ? { ...v, model: seed.model || '', permission: seed.permission || v.permission } : v));

  const project = h('select', { id: 'fo-project' }, projects.map((p) => option(p.id, p.name, p.id === projectId)));
  const prompt = h('textarea', { id: 'fo-prompt', rows: '5', spellcheck: 'true', placeholder: t('or_fanoutPrompt') });
  prompt.value = seed.prompt || '';
  const name = h('input', { type: 'text', id: 'fo-name', maxlength: String(LIMITS.name), autocomplete: 'off', spellcheck: 'false' });
  name.value = seed.name || '';
  const base = h('input', { type: 'text', id: 'fo-base', class: 'mono', spellcheck: 'false', autocapitalize: 'off' });
  base.value = seed.base || '';
  const rows = h('ol', { class: 'or-variants' });
  const add = button(t('or_addVariant'), () => {
    if (variants.length >= LIMITS.variantsMax) return;
    variants.push({ ...variants[variants.length - 1] });
    renderVariants();
    rows.lastElementChild?.querySelector('select')?.focus();
  }, { icon: 'plus' });
  const plan = h('tbody');
  const planNote = h('p', { class: 'field-hint' });
  const yolo = h('p', { class: 'field-hint warn', hidden: true, text: t('yoloWarning') });
  const alert = h('p', { class: 'form-error', role: 'alert', hidden: true });
  const submit = h('button', { type: 'submit', class: 'btn primary', id: 'fo-create' });
  const cancel = button(t('cancel'), () => dialog.close());

  const form = h('form', { class: 'form', novalidate: true },
    h('div', { class: 'form-body' },
      field(t('project'), project),
      field(t('or_prompt'), prompt, h('span', { class: 'field-hint keys-hint', text: t('or_fanoutHint', { key: keyLabel('Mod+Enter') }) })),
      h('div', { class: 'field-row' }, field(t('or_groupName'), name), field(t('baseBranch'), base)),
      h('fieldset', { class: 'or-fieldset' },
        h('legend', { class: 'field-label', text: t('or_variants') }),
        rows,
        h('div', { class: 'or-variants-foot' }, add, h('span', { class: 'field-hint', text: t('or_variantsHint') }))),
      yolo,
      h('section', { class: 'or-plan' },
        h('h3', { text: t('or_willCreate') }),
        h('div', { class: 'or-plan-scroll' }, h('table', {},
          h('thead', {}, h('tr', {}, h('th', { scope: 'col', text: t('or_colWorkspace') }), h('th', { scope: 'col', text: t('branchName') }), h('th', { scope: 'col', text: t('agent') }))),
          plan)),
        planNote),
      alert),
    h('div', { class: 'form-actions' }, cancel, submit));

  const dialog = createDialog('modal form-dialog or-fanout', form);
  dialog.id = 'fanout';
  dialog.dataset.sticky = '1';
  dialog.prepend(dialogHead(t('or_runSeveral'), dialog, 'fo-title'));
  dialog.setAttribute('aria-labelledby', 'fo-title');

  const agentDef = (id) => usableAgents().find((a) => a.id === id);
  const modesOf = (def) => (def?.permissionModes ? ['manual', 'auto', 'yolo'].filter((m) => m in def.permissionModes) : []);
  const takesModel = (def) => can(def, 'model').ok;

  function renderVariants() {
    const agents = usableAgents();
    rows.replaceChildren(...variants.map((v, i) => {
      const n = i + 1;
      if (!agents.some((a) => a.id === v.agent)) v.agent = agents[0]?.id || '';
      const agent = h('select', { 'aria-label': t('or_variantAgent', { n }) }, agents.map((a) => option(a.id, a.name, a.id === v.agent)));
      const model = h('input', { type: 'text', class: 'mono', 'aria-label': t('or_variantModel', { n }), placeholder: t('modelDefault'), spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off' });
      model.value = v.model || '';
      const modelBox = h('span', { class: 'ag-model-box' }, model);
      const picker = modelPicker(model, { agent: () => v.agent, mode: () => v.permission, label: t('or_variantModel', { n }), onPick: (value) => { v.model = value.trim(); renderPlan(); } });
      const permission = h('select', { 'aria-label': t('or_variantPermission', { n }) });
      const sync = () => {
        const def = agentDef(v.agent);
        const modes = modesOf(def);
        if (!modes.includes(v.permission)) v.permission = modes.includes('manual') ? 'manual' : modes[0] || '';
        permission.replaceChildren(...modes.map((m) => option(m, t('perm_' + m), m === v.permission)));
        permission.hidden = !modes.length;
        modelBox.hidden = !takesModel(def);
        picker.sync();
      };
      const limit = h('p', { class: 'limit-warning', role: 'status', hidden: true });
      const syncLimit = () => showLimitWarning(limit, { agent: v.agent, model: modelBox.hidden ? '' : model.value, pick: (m) => { model.value = v.model = m; syncLimit(); renderPlan(); model.focus(); } });
      agent.addEventListener('change', () => { v.agent = agent.value; sync(); syncLimit(); renderPlan(); });
      model.addEventListener('input', () => { v.model = model.value.trim(); syncLimit(); renderPlan(); });
      permission.addEventListener('change', () => { v.permission = permission.value; picker.tell(); renderPlan(); });
      const remove = iconButton('x', t('or_removeVariant', { n }), () => {
        variants.splice(i, 1);
        renderVariants();
        (rows.children[Math.min(i, variants.length - 1)]?.querySelector('select') || add).focus();
      });
      remove.disabled = variants.length <= LIMITS.variantsMin;
      sync();
      syncLimit();
      return h('li', { class: 'or-variant' }, h('span', { class: 'or-variant-n', text: String(n) }), agent, modelBox, permission, remove, limit);
    }));
    add.disabled = variants.length >= LIMITS.variantsMax || !agents.length;
    renderPlan();
  }

  function renderPlan() {
    const full = groupName(name.value, prompt.value);
    name.placeholder = full ? groupName('', prompt.value) : t('or_groupNameAuto');
    const taken = new Set([...(refs?.branches || []), ...store.workspaces().filter((w) => w.projectId === project.value && w.branch).map((w) => w.branch)]);
    const names = memberNames(full || '…', variants);
    plan.replaceChildren(...variants.map((v, i) => {
      const branch = full ? firstFree(branchSlug(names[i]) || 'workspace', taken) : '…';
      taken.add(branch);
      const def = agentDef(v.agent);
      const modes = modesOf(def);
      const about = [def?.name || v.agent, takesModel(def) && modelName(v.agent, v.model), modes.length && v.permission ? t('perm_' + v.permission) : null].filter(Boolean).join(' · ');
      return h('tr', {}, h('td', { text: names[i] }), h('td', { class: 'mono', text: branch }), h('td', { text: about }));
    }));
    setText(planNote, t('or_planNote', { base: base.value.trim() || store.project(project.value)?.defaultBase || t('or_currentBranch') }));
    setText(submit, busy ? t('or_creating', { n: variants.length }) : t('or_createN', { n: variants.length }));
    yolo.hidden = !variants.some((v) => v.permission === 'yolo' && modesOf(agentDef(v.agent)).includes('yolo'));
  }

  async function loadRefs() {
    refs = null;
    const info = store.project(project.value);
    if (!info) return;
    if (!baseEdited) base.value = info.defaultBase || '';
    try {
      const data = await get('projects/refs', { id: info.id }, { timeout: 15000 });
      if (project.value !== info.id) return;
      refs = data;
      if (!baseEdited && !base.value) base.value = data.defaultBase || data.current || '';
      baseList.refresh();
      renderPlan();
    } catch (e) { /* free text still works */ }
  }

  const baseList = combobox(base, {
    label: t('baseBranch'),
    getOptions: () => (refs ? [...(refs.branches || []).map((value) => ({ value, group: t('localBranches') })), ...(refs.remotes || []).map((value) => ({ value, group: t('remoteBranches') }))] : []),
    onPick: () => { baseEdited = true; renderPlan(); },
  });

  function values() {
    return { projectId: project.value, prompt: prompt.value, name: name.value.trim(), base: base.value.trim(), variants: variants.map((v) => ({ ...v })) };
  }

  function showError(message, control) {
    setText(alert, message);
    alert.hidden = false;
    for (const el of form.querySelectorAll('[aria-invalid]')) el.removeAttribute('aria-invalid');
    if (control) {
      control.setAttribute('aria-invalid', 'true');
      control.focus();
    } else alert.scrollIntoView({ block: 'nearest' });
  }

  const controlFor = (fieldName) => ({ project, prompt, name, base }[fieldName] || (fieldName === 'variants' || fieldName === 'agent' || fieldName === 'model' || fieldName === 'permission' ? rows.querySelector('select') : null));

  function setBusy(next) {
    busy = next;
    for (const el of form.querySelectorAll('input, select, textarea, button')) {
      if (next) { el.dataset.was = el.disabled ? '1' : ''; el.disabled = true; } else { el.disabled = el.dataset.was === '1'; delete el.dataset.was; }
    }
    form.setAttribute('aria-busy', String(next));
    renderPlan();
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (busy) return;
    const v = values();
    const problem = fanoutProblem({ project: v.projectId, prompt: v.prompt, variants: v.variants, name: v.name });
    if (problem) return showError(t(problem.key), controlFor(problem.field));
    alert.hidden = true;
    setBusy(true);
    saveSetting('lastProject', v.projectId);
    try {
      const group = await post('fanout/create', {
        project: v.projectId,
        prompt: v.prompt,
        name: v.name || undefined,
        base: v.base || undefined,
        variants: v.variants.map((x) => {
          const def = agentDef(x.agent);
          return { agent: x.agent, model: takesModel(def) && x.model ? x.model : undefined, permission: modesOf(def).length ? x.permission : undefined };
        }),
      }, { timeout: 180000 });
      created = true;
      draft = null;
      dialog.close();
      refresh('workspaces');
      refresh('sessions');
      upsertGroup(group);
      onCreated(group);
    } catch (error) {
      setBusy(false);
      refresh('workspaces');
      let message = error.message;
      if (error.created?.length) message += ' ' + t('or_createdArchived', { n: error.created.length });
      showError(message, controlFor(error.field));
      // A dialog closed while waiting cannot show the refusal.
      if (!dialog.open) openFanout({ ...v }, onCreated);
    }
    return undefined;
  });

  prompt.addEventListener('keydown', (e) => { if (isSubmitKey(e)) { e.preventDefault(); form.requestSubmit(); } });
  prompt.addEventListener('input', renderPlan);
  name.addEventListener('input', renderPlan);
  base.addEventListener('input', () => { baseEdited = true; renderPlan(); });
  project.addEventListener('change', () => { baseEdited = false; loadRefs(); renderPlan(); });

  const offAgents = store.on('agents', () => { renderVariants(); });
  dialog.addEventListener('close', () => {
    offAgents();
    if (!created && prompt.value.trim()) draft = values();
  });

  if (!usableAgents().length && store.data.loaded.agents) {
    form.replaceChildren(stateBlock(t('or_noAgents'), { art: 'agents-empty', actions: [button(t('manageAgents'), () => { dialog.close(); openAgents(); })] }),
      h('div', { class: 'form-actions' }, cancel));
  } else renderVariants();
  refresh('agents');
  openDialog(dialog);
  loadRefs();
  if (!coarsePointer.matches) prompt.focus();
}
