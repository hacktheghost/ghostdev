// Giving a mission to a crew: a new one, or a task that is already on the board.
import { h, setText } from '../../core/dom.js';
import * as store from '../../core/store.js';
import { t } from '../../i18n/index.js';
import { createDialog, dialogHead, openDialog } from '../../ui/dialog.js';
import { button, field, isSubmitKey, option } from '../ui.js';
import { errorText } from '../text.js';
import { openAddProject } from '../../workspaces/projects.js';
import { takes } from './model.js';
import * as data from './data.js';
import { portrait, projectName, roleName } from './ui.js';

/** { projectId, crewId, task, onDone(mission), onNewCrew } */
export async function openAssign({ projectId, crewId, task, onDone, onNewCrew } = {}) {
  if (data.status.crews !== 'ready') await data.loadCrews();
  data.loadCatalogue().catch(() => {});

  const dialog = createDialog('modal cr-assign');
  dialog.setAttribute('aria-labelledby', 'cr-assign-title');
  const head = dialogHead(task ? t('or_crAssignTaskTitle', { title: task.title }) : t('or_crAssignTitle'), dialog, 'cr-assign-title');
  // What is missing before anything can be assigned, and the way to it.
  const instead = (text, label, action) => {
    dialog.append(head, h('div', { class: 'ask' }, h('p', { text }),
      h('div', { class: 'ask-actions' }, button(t('cancel'), () => dialog.close()),
        button(label, () => { dialog.close(); action(); }, { kind: 'primary' }))));
    openDialog(dialog);
  };
  const again = () => openAssign({ projectId, crewId, task, onDone, onNewCrew });
  if (data.status.crews === 'error') { instead(errorText(data.status.error), t('retry'), again); return; }
  if (!store.projects().length) { instead(t('or_crNoProjectsYet'), t('addProject'), () => openAddProject({ onAdded: again })); return; }
  if (!data.crews.size) { instead(t('or_crNoCrewsYet'), t('or_crNew'), () => onNewCrew?.()); return; }

  const crewSelect = h('select', { id: 'cr-as-crew' });
  // Opened from a crew: on a project that crew works on, not on whichever comes first.
  const asked = data.crews.get(crewId);
  const start = task?.project || projectId
    || (Array.isArray(asked?.projects) && asked.projects.find((id) => store.projects().some((p) => p.id === id)));
  const project = h('select', { id: 'cr-as-project' }, store.projects().map((p) => option(p.id, p.name, p.id === start)));
  if (task) project.disabled = true;
  const who = h('div', { class: 'cr-as-who' });
  const noteText = h('span');
  const add = h('button', { type: 'button', class: 'btn', id: 'cr-as-add' });
  const note = h('div', { class: 'or-banner is-warn cr-as-note', role: 'status', hidden: true }, noteText, add);
  const title = h('input', { type: 'text', id: 'cr-as-title', maxlength: '200', autocomplete: 'off' });
  const body = h('textarea', { rows: '6', maxlength: '8000', id: 'cr-as-body', placeholder: t('or_crBodyPlaceholder') });
  const base = h('input', { type: 'text', id: 'cr-as-base', autocomplete: 'off', spellcheck: 'false', placeholder: t('or_crBasePlaceholder') });
  const gate = h('input', { type: 'checkbox', id: 'cr-as-gate' });
  gate.checked = task?.gate === 'human';
  const error = h('p', { class: 'or-banner is-warn', role: 'alert', hidden: true });
  const submit = h('button', { type: 'submit', class: 'btn primary', text: t('or_crAssign') });

  // The crew the user means: the one the dialog was opened for, then the one they chose.
  let wanted = crewId || '';
  function paintCrews() {
    const list = [...data.crews.values()].sort((a, b) => a.name.localeCompare(b.name));
    // Every crew can be chosen: one that does not work on the project can be given it below.
    crewSelect.replaceChildren(...list.map((c) => option(c.id, takes(c, project.value) ? c.name : t('or_crNotForProject', { name: c.name }), c.id === wanted)));
    // With nothing chosen yet, start on a crew that can actually take it.
    if (!data.crews.has(wanted)) {
      crewSelect.value = (list.find((c) => !c.paused && takes(c, project.value)) || list.find((c) => takes(c, project.value)) || list[0])?.id || '';
    }
    paintWho();
  }
  function paintWho() {
    const crew = data.crews.get(crewSelect.value);
    who.replaceChildren(...(crew?.members || []).map((m) => h('span', { class: 'cr-as-member' },
      portrait(m.avatar, m.name, { size: 's' }),
      h('span', { text: m.name + (m.lead ? ` · ${t('or_crLead')}` : '') }),
      h('span', { class: 'muted', text: roleName(m.role) }))));
    const outside = !!crew && !takes(crew, project.value);
    note.hidden = !!crew && !crew.paused && !outside;
    add.hidden = !outside && !crew?.paused;
    setText(add, outside ? t('or_crAddProject', { project: projectName(project.value) }) : crew?.paused ? t('or_crUnpause') : '');
    setText(noteText, !crew ? t('or_crNoneForProject', { name: projectName(project.value) })
      : outside ? t('or_crNotInProject', { crew: crew.name, project: projectName(project.value) }) : crew.paused ? t('or_c_crew_paused') : '');
    submit.disabled = !crew || crew.paused || outside;
  }
  add.addEventListener('click', async () => {
    const crew = data.crews.get(crewSelect.value);
    if (!crew) return;
    const change = takes(crew, project.value) ? { paused: false } : { projects: [...crew.projects, project.value] };
    wanted = crew.id;
    add.disabled = true;
    error.hidden = true;
    try {
      await data.saveCrew({ id: crew.id, ...change });
      paintCrews();
    } catch (err) {
      setText(error, errorText(err));
      error.hidden = false;
    }
    add.disabled = false;
  });
  crewSelect.addEventListener('change', () => { wanted = crewSelect.value; paintWho(); });
  project.addEventListener('change', paintCrews);

  const form = h('form', { class: 'cr-as-form', novalidate: true },
    field(t('or_crCrew'), crewSelect), who, note,
    field(t('or_crProject'), project),
    task ? null : field(t('or_crMissionTitle'), title),
    task ? null : field(t('or_crMissionBody'), body),
    field(t('or_crBase'), base),
    h('label', { class: 'check-row' }, gate, h('span', { text: t('or_crGate') })),
    h('p', { class: 'muted', text: t('or_crAssignNote') }),
    error,
    h('div', { class: 'form-actions' }, button(t('cancel'), () => dialog.close()), submit));
  form.addEventListener('keydown', (e) => { if (isSubmitKey(e)) { e.preventDefault(); form.requestSubmit(); } });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!task && !title.value.trim()) {
      setText(error, errorText({ code: 'field.required', params: { field: t('or_crMissionTitle') } }));
      error.hidden = false;
      title.setAttribute('aria-invalid', 'true');
      title.focus();
      return;
    }
    error.hidden = true;
    submit.disabled = true;
    setText(submit, t('or_crAssigning'));
    try {
      const request = { crew: crewSelect.value, project: project.value, gate: gate.checked ? 'human' : 'none' };
      if (base.value.trim()) request.base = base.value.trim();
      if (task) request.task = task.id;
      else Object.assign(request, { title: title.value.trim(), body: body.value.trim() });
      const mission = await data.assignMission(request);
      dialog.close();
      onDone?.(mission);
    } catch (err) {
      setText(error, errorText(err));
      error.hidden = false;
      submit.disabled = false;
      setText(submit, t('or_crAssign'));
    }
  });
  paintCrews();
  dialog.append(head, form);
  openDialog(dialog);
  (task ? crewSelect : title).focus();
}
