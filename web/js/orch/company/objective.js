// One objective: what is wanted, how it is measured, whose it is, and where it stands.
import { h, setText } from '../../core/dom.js';
import { t } from '../../i18n/index.js';
import { askDialog, createDialog, dialogHead, openDialog } from '../../ui/dialog.js';
import { button, field, isSubmitKey, option, when } from '../ui.js';
import { errorText } from '../text.js';
import * as data from './data.js';
import { PRIORITIES } from './model.js';

export function openObjective(company, id = null) {
  const o = company.objectives.find((x) => x.id === id) || null;
  const dialog = createDialog('modal cr-assign co-dialog');
  dialog.setAttribute('aria-labelledby', 'co-objective-title');
  const title = h('input', { type: 'text', maxlength: '160', autocomplete: 'off', id: 'co-o-title', placeholder: t('or_coObjectivePlaceholder') });
  title.value = o?.title || '';
  const result = h('textarea', { rows: '3', maxlength: '600', id: 'co-o-result', placeholder: t('or_coResultPlaceholder') });
  result.value = o?.result || '';
  const priority = h('select', {}, PRIORITIES.map((p) => option(p, t('or_coPriority_' + p), p === (o?.priority || 'normal'))));
  const department = h('select', { id: 'co-o-department' }, company.departments.map((d) => option(d.id, d.name, d.id === o?.department)));
  const autonomy = h('select', {}, option('', t('or_coAutonomySame'), !o?.autonomy), ['proposes', 'acts'].map((a) => option(a, t('or_coAutonomy_' + a), a === o?.autonomy)));
  const status = h('select', {}, ['open', 'achieved', 'dropped'].map((s) => option(s, t('or_coStatus_' + s), s === o?.status)));
  const progress = h('input', { type: 'number', min: '0', max: '100', inputmode: 'numeric', class: 'co-number' });
  progress.value = o?.progress ?? '';
  const error = h('p', { class: 'or-banner is-warn', role: 'alert', hidden: true });
  const save = h('button', { type: 'submit', class: 'btn primary', text: t(o ? 'save' : 'or_coAdd') });
  const remove = o ? button(t('or_coRemove'), async () => {
    if (!await askDialog({ title: t('or_coRemoveObjective', { title: o.title }), body: t('or_coRemoveObjectiveBody'), okLabel: t('or_coRemove'), danger: true })) return;
    try { await data.act('companies/objectives/remove', { company: company.id, id: o.id }); dialog.close(); } catch (e) { fail(e); }
  }) : null;
  const fail = (e) => { setText(error, errorText(e)); error.hidden = false; save.disabled = false; };
  const notes = o?.notes.length ? h('div', { class: 'co-block' }, h('h4', { text: t('or_coEvidence') }), h('ul', {}, [...o.notes].reverse().map((n) => h('li', {}, h('span', { class: 'muted', text: `${t('or_coCycleN', { n: n.n })} · ${when(n.at)} ` }), n.text)))) : null;
  const form = h('form', { class: 'cr-as-form', novalidate: true },
    field(t('or_coObjective'), title), field(t('or_coResult'), result, h('span', { class: 'field-hint', text: t('or_coResultHint') })),
    h('div', { class: 'co-pair' }, field(t('or_coOwnedBy'), department), field(t('or_coPriority'), priority)),
    field(t('or_coWhoDecides'), autonomy),
    o ? h('div', { class: 'co-pair' }, field(t('or_coStatus'), status), field(t('or_coProgress'), progress)) : null,
    notes, error, h('div', { class: 'form-actions' }, remove, button(t('cancel'), () => dialog.close()), save));
  form.addEventListener('keydown', (e) => { if (isSubmitKey(e)) { e.preventDefault(); form.requestSubmit(); } });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    save.disabled = true;
    error.hidden = true;
    const body = { company: company.id, title: title.value, result: result.value, priority: priority.value, department: department.value, autonomy: autonomy.value || null };
    // What the chief may have changed meanwhile is sent only when the user touched it.
    if (o) {
      body.id = o.id;
      if (status.value !== o.status) body.status = status.value;
      if (progress.value !== String(o.progress ?? '')) body.progress = progress.value === '' ? null : Number(progress.value);
    }
    try { await data.act('companies/objectives/save', body); dialog.close(); } catch (err) { fail(err); }
  });
  dialog.append(dialogHead(t(o ? 'or_coEditObjective' : 'or_coAddObjective'), dialog, 'co-objective-title'), form);
  openDialog(dialog);
  title.focus();
}
