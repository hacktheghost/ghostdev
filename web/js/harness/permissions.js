// Permissions: the rules in effect with the file each comes from, and per file the lists and
// default mode, changed through permission.* operations.
import { h, icon } from '../core/dom.js';
import { t } from '../i18n/index.js';
import { toast } from '../ui/toast.js';
import * as model from './model.js';
import { button, errorText, field, input, problemList, scopeChip, select, stateNote } from './text.js';

const LISTS = ['deny', 'ask', 'allow'];
const EMPTY = { allow: [], ask: [], deny: [], additionalDirectories: [], defaultMode: null };

export function permissionsView(app) {
  const el = h('div', { class: 'hn-view' });
  const drafts = app.state.drafts;

  async function change(file, op, facts, undo) {
    try {
      const ok = await app.patch({ path: file.path, hash: file.hash ?? null, ops: [op], facts, okLabel: op.op === 'permission.remove' ? t('hn_remove') : undefined });
      if (ok !== true) undo?.();
      return ok;
    } catch (e) {
      toast(errorText(e), 'error');
      undo?.();
      return false;
    }
  }

  async function add(file, list, box) {
    const rule = app.markers.hide(box.value.trim());
    if (!rule) { box.focus(); return; }
    const shown = app.markers.show(rule);
    const facts = list === 'allow' ? [{ code: 'allow', value: shown, danger: model.allowsEverything(shown) }] : [];
    if (await change(file, { op: 'permission.add', list, rule }, facts) === true) {
      drafts[file.path] = { list, rule: '' };
      paint();
      el.querySelector(`[data-add="${CSS.escape(file.path)}"]`)?.focus();
    }
  }

  function removeRule(file, list, rule) {
    const value = app.markers.show(rule);
    const facts = list === 'deny' ? [{ code: 'undeny', value }] : list === 'ask' ? [{ code: 'unask', value }] : [];
    change(file, { op: 'permission.remove', list, rule }, facts);
  }

  function mode(file, current, box) {
    const next = box.value || null;
    const facts = model.widensMode(current, next) ? [{ code: 'mode', value: next || 'default', danger: next === 'bypassPermissions' }] : [];
    change(file, { op: 'permission.defaultMode', mode: next }, facts, () => { box.value = current || ''; });
  }

  const ruleItem = (rule, list, extra) => {
    const shown = app.markers.show(rule);
    return h('li', { class: 'hn-rule' },
      h('code', { text: shown }),
      list === 'allow' && model.allowsEverything(shown) ? h('span', { class: 'chip warn', text: t('hn_everything') }) : null,
      extra);
  };

  function effective() {
    const e = app.data().permissions.effective;
    const mode = e.defaultMode;
    return h('section', { class: 'hn-group' },
      h('h3', { text: t('hn_inEffect') }),
      h('p', { class: 'muted hn-small', text: t('hn_precedence') }),
      h('div', { class: 'hn-effective' }, LISTS.map((list) => h('div', {},
        h('h4', { text: t('hn_' + list) }),
        e[list].length ? h('ul', { class: 'hn-rules' }, e[list].map((r) => ruleItem(r.rule, list,
          h('span', { class: 'hn-sources muted', text: t('hn_from', { path: r.sources.join(', ') }) }))))
          : h('p', { class: 'muted hn-small', text: t('hn_none') })))),
      h('p', { class: 'hn-mode' }, h('span', { class: 'hn-meta-label', text: t('hn_defaultMode') }),
        h('code', { text: mode ? mode.value : t('hn_modeNone') }), mode ? h('span', { class: 'muted', text: t('hn_from', { path: mode.source }) }) : null));
  }

  function fileSection(file) {
    const data = app.data();
    const p = data.permissions.files.find((x) => x.path === file.path) || EMPTY;
    const draft = drafts[file.path] || (drafts[file.path] = { list: 'ask', rule: '' });
    const lists = LISTS.map((list) => (p[list].length ? h('div', {},
      h('h4', { text: t('hn_' + list) }),
      h('ul', { class: 'hn-rules' }, p[list].map((rule) => ruleItem(rule, list, file.writable
        ? h('button', { type: 'button', class: 'iconbtn hn-x', 'aria-label': t('hn_removeRule', { rule: app.markers.show(rule) }), title: t('hn_removeRule', { rule: app.markers.show(rule) }), onclick: () => removeRule(file, list, rule) }, icon('x'))
        : null)))) : null));
    let form = null;
    if (file.writable) {
      const listBox = select(LISTS.map((l) => [l, t('hn_' + l)]).reverse(), draft.list, (v) => { draft.list = v; }, { 'aria-label': t('hn_list') });
      const ruleBox = input(draft.rule, (v) => { draft.rule = v; }, { class: 'mono', 'aria-label': t('hn_rule'), placeholder: 'Bash(npm test)', 'data-add': file.path });
      form = h('form', { class: 'hn-add-rule' }, listBox, ruleBox, button(t('hn_addRule'), () => {}, { type: 'submit' }));
      form.addEventListener('submit', (e) => { e.preventDefault(); add(file, listBox.value, ruleBox); });
    }
    let modeBox = null;
    if (file.writable) {
      modeBox = select([['', t('hn_modeNone')], ...model.MODES.map((m) => [m, m])], p.defaultMode || '', () => mode(file, p.defaultMode, modeBox));
    }
    const problems = (file.problems || []).filter((x) => /rule|allow|wildcard|mode|bypass|mcp-all/.test(x.code));
    return h('section', { class: 'hn-group' },
      h('h3', {}, h('button', { type: 'button', class: 'hn-link mono', text: file.path, onclick: () => app.go({ type: 'doc', path: file.path }) }), ' ', scopeChip(file.scope)),
      !file.writable && data.writable ? h('p', { class: 'hn-note', text: app.readOnlyReason(file.scope) }) : null,
      lists.some(Boolean) ? lists : h('p', { class: 'muted hn-small', text: t('hn_noRules') }),
      p.additionalDirectories?.length ? h('p', { class: 'hn-mode' }, h('span', { class: 'hn-meta-label', text: t('hn_dirs') }), h('code', { text: p.additionalDirectories.join(', ') })) : null,
      form,
      modeBox ? field(t('hn_defaultMode'), modeBox) : p.defaultMode ? h('p', { class: 'hn-mode' }, h('span', { class: 'hn-meta-label', text: t('hn_defaultMode') }), h('code', { text: p.defaultMode })) : null,
      problemList(problems));
  }

  function paint() {
    const files = app.data().settings.filter((f) => f.kind === 'settings' && (f.writable || f.exists));
    const focused = el.contains(document.activeElement) ? document.activeElement.getAttribute('data-add') : null;
    el.replaceChildren(app.head(t('hn_s_permissions'), {}),
      h('div', { class: 'hn-body' }, effective(), files.length ? files.map(fileSection) : stateNote(t('hn_noRules'))));
    if (focused) el.querySelector(`[data-add="${CSS.escape(focused)}"]`)?.focus();
  }

  paint();
  return { el, update: paint };
}
