// Confirmations that say what will run and where, the three-way choice after a conflict, the
// differences view (drawn by the diff viewer) and creating an item from a template.
import { h } from '../core/dom.js';
import { t } from '../i18n/index.js';
import { closeThen, createDialog, dialogHead, openDialog } from '../ui/dialog.js';
import { renderBody } from '../diff/body.js';
import { cleanLine, countChanges, digits, findGaps, markPairs, oneSided, widestColumns } from '../diff/model.js';
import { diffHunks, splitLines } from './linediff.js';
import { button, factText, field, input, select, stateNote } from './text.js';

const run = (dialog, resolve, answer) => closeThen(dialog, () => resolve(answer));

/*
 * facts: [{code, value, danger}]. Resolves true when the person agrees. Cancel has the focus:
 * nothing that widens permissions happens by pressing Enter.
 */
export function confirmFacts({ path, facts, extra = [], okLabel, title }) {
  return new Promise((resolve) => {
    let done = false;
    const danger = facts.some((f) => f.danger);
    const cancel = button(t('cancel'), () => dialog.close());
    const ok = button(okLabel || t('hn_confirmSave'), () => { done = true; run(dialog, resolve, true); }, { kind: danger ? 'danger' : 'primary' });
    const dialog = createDialog('modal hn-dialog',
      h('div', { class: 'form' },
        h('div', { class: 'form-body' },
          h('h2', { id: 'hn-confirm-title', text: title || t('hn_confirmTitle') }),
          h('p', { class: 'hn-path', text: t('hn_confirmIn', { path }) }),
          h('ul', { class: 'hn-facts' }, facts.map((f) => h('li', { class: f.danger ? 'is-danger' : '', text: factText(f) }))),
          extra.length ? h('ul', { class: 'hn-facts is-extra' }, extra.map((f) => h('li', { text: factText(f) }))) : null,
          danger ? h('p', { class: 'hn-danger', role: 'alert', text: t('hn_danger') }) : null),
        h('div', { class: 'form-actions' }, cancel, ok)));
    dialog.setAttribute('aria-labelledby', 'hn-confirm-title');
    dialog.addEventListener('close', () => { if (!done) resolve(false); });
    openDialog(dialog);
    cancel.focus();
  });
}

// Resolves 'mine', 'theirs', 'diff' or null.
export function conflictDialog({ path }) {
  return new Promise((resolve) => {
    let done = false;
    const pick = (answer) => () => { done = true; run(dialog, resolve, answer); };
    const dialog = createDialog('modal hn-dialog',
      h('div', { class: 'form' },
        h('div', { class: 'form-body' },
          h('h2', { id: 'hn-conflict-title', text: t('hn_conflictTitle') }),
          h('p', { text: t('hn_conflictBody', { path }) })),
        h('div', { class: 'form-actions' },
          button(t('cancel'), () => dialog.close()),
          button(t('hn_compare'), pick('diff')),
          button(t('hn_takeTheirs'), pick('theirs')),
          button(t('hn_keepMine'), pick('mine'), { kind: 'primary' }))));
    dialog.setAttribute('aria-labelledby', 'hn-conflict-title');
    dialog.addEventListener('close', () => { if (!done) resolve(null); });
    openDialog(dialog);
  });
}

// A unified diff of two texts, drawn by the diff viewer.
export function diffModel(before, after) {
  const { hunks: raw, lines, total } = diffHunks(before, after);
  const hunks = raw.map((hunk, index) => ({ ...hunk, index, lines: hunk.lines.map(cleanLine) }));
  for (const hunk of hunks) markPairs(hunk.lines);
  const byNew = new Map(lines.filter((l) => l.t === 'ctx').map((l) => [l.new, cleanLine(l)]));
  return {
    model: {
      hunks, gaps: findGaps(hunks, { totalNew: total }), digits: digits(hunks), cols: widestColumns(hunks),
      oneSided: oneSided(hunks), counts: countChanges(hunks), lines: hunks.reduce((n, x) => n + x.lines.length, 0), crlf: false,
    },
    context: async () => ({ byNew, total: splitLines(after).length }),
  };
}

export function diffInto(container, before, after, label) {
  const scroll = h('div', { class: 'df-scroll', tabindex: '0', role: 'region', 'aria-label': label });
  const root = h('div', { class: 'df hn-diff' }, scroll);
  container.append(root);
  const { model, context } = diffModel(before, after);
  if (!model.hunks.length) {
    scroll.append(stateNote(t('df_metaOnly')));
    return () => root.remove();
  }
  const body = renderBody(scroll, model, {
    layout: 'unified', wrap: true, syntax: false, words: true, lang: null, t: (key) => t(key), label,
    hunkActions: null, decorate: null, context, onExpandError: () => {},
  });
  return () => { body?.destroy?.(); root.remove(); };
}

/*
 * The differences, with the choice again below. Resolves 'mine', 'theirs' or null.
 * `choose` false only shows them.
 */
export function diffDialog({ path, before, after, title, choose = true }) {
  return new Promise((resolve) => {
    let done = false;
    let drop = null;
    const pick = (answer) => () => { done = true; run(dialog, resolve, answer); };
    const body = h('div', { class: 'hn-diffbox' });
    const dialog = createDialog('modal hn-dialog hn-wide',
      h('div', { class: 'form' },
        dialogHead(title, { close: () => dialog.close() }, 'hn-diff-title'),
        h('p', { class: 'hn-path', text: path }),
        body,
        choose ? h('div', { class: 'form-actions' },
          button(t('cancel'), () => dialog.close()),
          button(t('hn_takeTheirs'), pick('theirs')),
          button(t('hn_keepMine'), pick('mine'), { kind: 'primary' })) : null));
    dialog.setAttribute('aria-labelledby', 'hn-diff-title');
    dialog.addEventListener('close', () => { drop?.(); if (!done) resolve(null); });
    openDialog(dialog);
    drop = diffInto(body, before, after, title);
  });
}

const fill = (content, name) => content.split('{{name}}').join(name);

function previewOf(starter, name, description) {
  let text = fill(starter.content, name.split(':').pop() || 'name');
  if (description && starter.kind !== 'rule') text = text.replace(/^description:.*$/m, () => `description: ${description.replace(/\s+/g, ' ').trim()}`);
  return text;
}

const starterText = (starter, part) => {
  const key = `hn_${part}_${starter.id.replace(/-/g, '_')}`;
  const found = t(key);
  return found === key ? starter[part === 'st' ? 'title' : 'description'] : found;
};

/*
 * New skill, subagent, command or rule. `submit(values)` creates it and resolves on success;
 * its errors stay in the dialog.
 */
export function createItemDialog({ starters, kind = 'skill', userWritable, submit, errorText }) {
  const values = { kind, starter: null, name: '', description: '', scope: 'project' };
  const list = h('div', { class: 'hn-starters', role: 'radiogroup', 'aria-label': t('hn_template') });
  const preview = h('pre', { class: 'hn-preview', tabindex: '0', 'aria-label': t('hn_preview') });
  const error = h('p', { class: 'form-error', role: 'alert', hidden: true });
  const starter = () => starters.find((s) => s.id === values.starter);
  const paintPreview = () => { const s = starter(); preview.textContent = s ? previewOf(s, values.name || 'name', values.description) : ''; };
  const description = input('', (v) => { values.description = v; paintPreview(); });
  const descriptionField = field(t('hn_description'), description);
  const paintStarters = () => {
    const mine = starters.filter((s) => s.kind === values.kind);
    if (!mine.some((s) => s.id === values.starter)) values.starter = mine[0]?.id || null;
    list.replaceChildren(...mine.map((s) => {
      const radio = h('input', { type: 'radio', name: 'hn-starter', value: s.id });
      radio.checked = s.id === values.starter;
      radio.addEventListener('change', () => { values.starter = s.id; paintPreview(); });
      return h('label', { class: 'hn-starter' }, radio, h('span', {}, h('strong', { text: starterText(s, 'st') }), h('span', { class: 'muted', text: starterText(s, 'sd') })));
    }));
    descriptionField.hidden = values.kind === 'rule';
    paintPreview();
  };
  const name = input('', (v) => { values.name = v.trim(); paintPreview(); }, { required: true, maxlength: '260' });
  const scope = userWritable ? field(t('hn_where'), select([['project', t('hn_sc_project')], ['user', t('hn_sc_user')]], 'project', (v) => { values.scope = v; })) : null;
  const ok = button(t('hn_create'), () => {}, { kind: 'primary', type: 'submit' });
  const form = h('form', { class: 'form' },
    dialogHead(t('hn_createTitle'), { close: () => dialog.close() }, 'hn-create-title'),
    h('div', { class: 'form-body' },
      field(t('hn_kind'), select(['skill', 'agent', 'command', 'rule'].map((k) => [k, t('hn_k_' + k)]), values.kind, (v) => { values.kind = v; paintStarters(); })),
      list,
      field(t('hn_name'), name, t('hn_nameHint')),
      descriptionField,
      scope,
      h('div', { class: 'field-block' }, h('span', { class: 'field-label', text: t('hn_preview') }), preview),
      error),
    h('div', { class: 'form-actions' }, button(t('cancel'), () => dialog.close()), ok));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!values.name) { name.focus(); return; }
    ok.disabled = true;
    error.hidden = true;
    try {
      await submit({ ...values });
      dialog.close();
    } catch (err) {
      error.textContent = errorText(err);
      error.hidden = false;
      ok.disabled = false;
    }
  });
  const dialog = createDialog('modal hn-dialog', form);
  dialog.dataset.sticky = '1';
  dialog.setAttribute('aria-labelledby', 'hn-create-title');
  paintStarters();
  openDialog(dialog);
  name.focus();
  return dialog;
}
