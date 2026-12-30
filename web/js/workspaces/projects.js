// Projects: add one (from the repositories found, or by path), edit its settings, remove it.
import { h, setText } from '../core/dom.js';
import * as store from '../core/store.js';
import { get, post } from '../core/api.js';
import { refresh } from '../core/live.js';
import { fold } from '../core/format.js';
import { t } from '../i18n/index.js';
import { askDialog, closeThen, createDialog, dialogHead, dialogShowing, openDialog } from '../ui/dialog.js';
import { combobox } from '../ui/combobox.js';
import { fail, sayError, toast } from '../ui/toast.js';
import { baseName } from '../panels/files/paths.js';
import * as wb from '../workbench/index.js';
import { createWorkspace } from './actions.js';
import { showFolderError, suggestFolders } from './folder-help.js';
import { byId, machineOf } from '../machines/index.js';
import { closeDrawer } from '../app/shell.js';
import { coarsePointer } from '../terminal/keybar.js';

const field = (label, control, hint) => h('label', { class: 'field-block' }, h('span', { class: 'field-label', text: label }), control, hint ? h('span', { class: 'field-hint', text: hint }) : null);

// discover returns paths or {path, name} objects.
const repoList = (data) => (Array.isArray(data) ? data : data?.repos || []).map((r) => (typeof r === 'string' ? { path: r, name: baseName(r) } : { ...r, name: r.name || baseName(r.path) }));

// machine: the id of another machine to add it on. onFolder(path): what to do with a folder that
// is to be used without git; by default it becomes a workspace with a terminal.
export function openAddProject({ onAdded, onFolder, machine } = {}) {
  if (dialogShowing('add-project')) return;
  let repos = null;

  const filter = h('input', { type: 'search', id: 'ap-filter', placeholder: t('filterRepos'), 'aria-label': t('filterRepos') });
  const list = h('ul', { class: 'repo-list', id: 'ap-repos' });
  const empty = h('p', { class: 'muted pad', text: t('searchingRepos') });
  const path = h('input', { type: 'text', id: 'ap-path', class: 'mono', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', placeholder: '/home/you/code/app' });
  const name = h('input', { type: 'text', id: 'ap-name', spellcheck: 'false', autocomplete: 'off', maxlength: '40' });
  const alert = h('div', { class: 'form-error folder-error', role: 'alert', hidden: true });
  const submit = h('button', { type: 'submit', class: 'btn primary', id: 'ap-add', text: t('addProject') });
  const form = h('form', { class: 'form', novalidate: true },
    h('div', { class: 'form-body' },
      h('section', {}, h('h3', { text: t('reposFound') }), filter, empty, list),
      h('section', {}, h('h3', { text: t('addByPath') }),
        h('div', { class: 'field-row path-row' }, field(t('repoPath'), path), field(t('projectNameOptional'), name)),
        alert)),
    h('div', { class: 'form-actions' },
      h('button', { type: 'button', class: 'btn', text: t('cancel'), onclick: () => dialog.close() }),
      submit));
  const dialog = createDialog('modal form-dialog', form);
  dialog.id = 'add-project';
  dialog.dataset.sticky = '1';
  dialog.prepend(dialogHead([t('addProject'), byId(machine)?.name].filter(Boolean).join(' · '), dialog, 'ap-title'));
  dialog.setAttribute('aria-labelledby', 'ap-title');

  async function add(repoPath, repoName, button, call = 'projects/add') {
    alert.hidden = true;
    button.disabled = true;
    try {
      const project = await post(call, { path: repoPath, name: repoName || undefined, machine }, { timeout: 30000 });
      store.upsertProject(project);
      refresh('projects');
      dialog.close();
      toast(t('projectAdded', { name: project.name }));
      onAdded?.(project);
    } catch (e) {
      button.disabled = false;
      showFolderError(alert, e, {
        machine,
        retry: () => add(repoPath, repoName, button),
        useRoot: (root) => add(root, repoName, submit),
        openFolder: (folder) => openFolder(folder, repoName),
        makeRepo: async (folder) => {
          if (await askDialog({ title: t('root_initTitle'), body: t('root_initBody'), command: 'git -C ' + folder + ' init --quiet', okLabel: t('root_initRun') })) add(folder, repoName, submit, 'projects/init');
        },
      });
    }
  }

  // A folder without git: a workspace of its own, not a project.
  async function openFolder(folder, folderName) {
    if (onFolder) { closeThen(dialog, () => onFolder(folder)); return; }
    submit.disabled = true;
    const result = await createWorkspace({ projectId: null, path: folder, name: folderName || baseName(folder), machine });
    submit.disabled = false;
    const other = result.error?.id && store.workspace(result.error.id);
    if (result.ok || other) closeThen(dialog, () => { closeDrawer(); wb.select(result.ok ? result.workspace.id : other.id); });
    else showFolderError(alert, result.error, { machine });
  }

  function render() {
    if (!repos) return;
    const added = new Set(store.allProjects().filter((p) => machineOf(p.id) === (machine || null)).map((p) => p.path));
    const query = fold(filter.value.trim());
    const shown = repos.filter((r) => fold(r.path + ' ' + r.name).includes(query));
    empty.hidden = shown.length > 0;
    setText(empty, t(repos.length ? 'noMatches' : 'noReposFound'));
    list.replaceChildren(...shown.slice(0, 100).map((repo) => {
      const button = h('button', { type: 'button', class: 'btn', text: t(added.has(repo.path) ? 'added' : 'add'), 'aria-label': t('addNamed', { name: repo.name }) });
      button.disabled = added.has(repo.path);
      button.addEventListener('click', () => add(repo.path, '', button));
      return h('li', { class: 'repo' },
        h('span', { class: 'repo-text' }, h('span', { class: 'repo-name', text: repo.name }), h('span', { class: 'repo-path', text: repo.path, title: repo.path })),
        button);
    }));
  }

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const value = path.value.trim();
    if (!value) {
      setText(alert, t('needPath'));
      alert.hidden = false;
      path.focus();
      return;
    }
    add(value, name.value.trim(), submit);
  });
  filter.addEventListener('input', render);
  suggestFolders(path, () => machine);

  openDialog(dialog);
  if (!coarsePointer.matches) filter.focus();
  get('projects/discover', machine ? { machine } : null, { timeout: 30000 })
    .then((data) => { repos = repoList(data); render(); })
    .catch((e) => { repos = []; render(); setText(empty, sayError(e)); empty.hidden = false; });
}

export function openProjectSettings(id) {
  const project = store.project(id);
  if (!project || dialogShowing('project-settings')) return;
  let refs = null;

  const name = h('input', { type: 'text', id: 'ps-name', value: project.name, maxlength: '40', spellcheck: 'false' });
  const base = h('input', { type: 'text', id: 'ps-base', class: 'mono', value: project.defaultBase || '', spellcheck: 'false', autocapitalize: 'off' });
  const setup = h('textarea', { id: 'ps-setup', class: 'mono', rows: '2', spellcheck: 'false', autocapitalize: 'off', placeholder: 'npm ci' });
  setup.value = project.setup || '';
  const alert = h('p', { class: 'form-error', role: 'alert', hidden: true });
  const form = h('form', { class: 'form', novalidate: true },
    h('div', { class: 'form-body' },
      h('p', { class: 'repo-path', text: project.path }),
      field(t('projectName'), name),
      field(t('defaultBase'), base, t('defaultBaseHint')),
      field(t('setupCommand'), setup, t('setupHint')),
      alert),
    h('div', { class: 'form-actions' },
      h('button', { type: 'button', class: 'btn danger', text: t('removeProject'), onclick: () => removeProject() }),
      h('span', { class: 'spacer' }),
      h('button', { type: 'button', class: 'btn', text: t('cancel'), onclick: () => dialog.close() }),
      h('button', { type: 'submit', class: 'btn primary', text: t('save') })));
  const dialog = createDialog('modal form-dialog', form);
  dialog.id = 'project-settings';
  dialog.dataset.sticky = '1';
  dialog.prepend(dialogHead(t('projectSettings', { name: project.name }), dialog, 'ps-title'));
  dialog.setAttribute('aria-labelledby', 'ps-title');

  // The server refuses to drop a project that still has workspaces unless told to.
  async function removeProject() {
    let count = store.workspaces().filter((w) => w.projectId === id && !store.isTemp(w.id)).length;
    for (;;) {
      const ok = await askDialog({
        title: t('removeProjectTitle', { name: project.name }),
        body: count ? t(count === 1 ? 'removeProjectWorkspaceOne' : 'removeProjectWorkspaces', { n: count }) : t('removeProjectBody'),
        okLabel: t('removeProject'),
        danger: true,
      });
      if (!ok) return;
      try {
        await post('projects/remove', { id, force: count > 0 }, { timeout: 60000 });
        break;
      } catch (e) {
        if (e.status === 409 && e.workspaces && e.workspaces !== count) {
          count = e.workspaces;
          continue;
        }
        fail(e);
        return;
      }
    }
    store.removeProject(id);
    refresh('projects');
    refresh('workspaces');
    refresh('sessions');
    dialog.close();
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    alert.hidden = true;
    try {
      const updated = await post('projects/update', { id, name: name.value.trim() || project.name, defaultBase: base.value.trim(), setup: setup.value.trim() || null });
      store.upsertProject(updated);
      refresh('projects');
      dialog.close();
    } catch (err) {
      setText(alert, err.message);
      alert.hidden = false;
    }
  });

  openDialog(dialog);
  combobox(base, {
    label: t('defaultBase'),
    getOptions: () => (refs ? [...(refs.remotes || []).map((value) => ({ value, group: t('remoteBranches') })), ...(refs.branches || []).map((value) => ({ value, group: t('localBranches') }))] : []),
  });
  get('projects/refs', { id }, { timeout: 15000 }).then((data) => { refs = data; }).catch(() => {});
  if (!coarsePointer.matches) name.focus();
}
