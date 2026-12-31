// "Design a crew for this project": a session with a ready prompt, whose agent studies the
// repository and proposes a crew (proposals.js).
import { h, setText } from '../../core/dom.js';
import * as store from '../../core/store.js';
import { settings } from '../../core/settings.js';
import { t } from '../../i18n/index.js';
import { createDialog, dialogHead, openDialog } from '../../ui/dialog.js';
import { createWorkspace } from '../../workspaces/actions.js';
import { openAddProject } from '../../workspaces/projects.js';
import { button, field, isSubmitKey, option } from '../ui.js';
import { errorText } from '../text.js';

export function openDesign({ projectId } = {}) {
  if (!store.projects().length) { openAddProject({ onAdded: () => openDesign() }); return; }
  const agents = store.data.agents.filter((a) => a.available && a.id !== 'shell' && a.promptArg !== 'none');
  const usual = [settings.lastAgent, 'claude'].find((id) => agents.some((a) => a.id === id)) || agents[0]?.id;
  const project = h('select', { id: 'cr-de-project' }, store.projects().map((p) => option(p.id, p.name, p.id === projectId)));
  const agent = h('select', { id: 'cr-de-agent' }, agents.map((a) => option(a.id, a.name, a.id === usual)));
  const goal = h('textarea', { rows: '3', maxlength: '2000', id: 'cr-de-goal', placeholder: t('de_goalHint') });
  const error = h('p', { class: 'or-banner is-warn', role: 'alert', hidden: true });
  const start = h('button', { type: 'submit', class: 'btn primary', text: t('de_start') });
  start.disabled = !agents.length;
  const dialog = createDialog('modal cr-assign cr-design');
  dialog.setAttribute('aria-labelledby', 'cr-design-title');
  const form = h('form', { class: 'cr-as-form', novalidate: true }, h('p', { class: 'muted', text: t('de_note') }),
    field(t('or_crProject'), project), field(t('or_crAgent'), agent), field(t('de_goal'), goal), error,
    h('div', { class: 'form-actions' }, button(t('cancel'), () => dialog.close()), start));
  form.addEventListener('keydown', (e) => { if (isSubmitKey(e)) { e.preventDefault(); form.requestSubmit(); } });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    start.disabled = true;
    error.hidden = true;
    const said = goal.value.trim();
    // One line: a batch file on Windows takes no other prompt.
    const prompt = [t('de_prompt'), said && t('de_promptGoal', { goal: said })].filter(Boolean).join(' ').replace(/\s+/g, ' ');
    const done = await createWorkspace({ projectId: project.value, kind: 'worktree', name: t('de_workspace'), base: store.project(project.value)?.defaultBase || undefined, agent: agent.value, prompt });
    if (done.ok) { dialog.close(); return; }
    start.disabled = false;
    setText(error, errorText(done.error));
    error.hidden = false;
  });
  dialog.append(dialogHead(t('de_title'), dialog, 'cr-design-title'), form);
  openDialog(dialog);
  goal.focus();
}
