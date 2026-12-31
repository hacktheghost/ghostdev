// How server codes, scopes and facts read in the person's language, and small shared elements.
import { h, icon } from '../core/dom.js';
import { has, lang, t } from '../i18n/index.js';

export const camel = (code) => String(code).replace(/-(\w)/g, (m, c) => c.toUpperCase());

const vars = (params = {}) => Object.fromEntries(Object.entries(params).map(([k, v]) => [k, Array.isArray(v) ? v.join(', ') : v]));

export function problemText(p) {
  const key = 'hn_p_' + camel(p.code);
  return has(key) ? t(key, vars(p.params)) : p.message;
}

export function errorText(e) {
  const code = e?.data?.code || e?.code || '';
  if (code === 'harness.json' && e.data?.line) return t('hn_invalidJson', { line: e.data.line, column: e.data.column || 1 });
  const key = 'hn_e_' + camel(String(code).replace(/^harness\./, ''));
  return String(code).startsWith('harness.') && has(key) ? t(key) : e?.message || String(e);
}

export const scopeName = (scope) => (has('hn_sc_' + scope) ? t('hn_sc_' + scope) : scope);
export const scopeChip = (scope) => h('span', { class: 'chip hn-scope', text: scopeName(scope) });

export function worst(problems = []) {
  if (problems.some((p) => p.severity === 'error')) return 'error';
  return problems.some((p) => p.severity === 'warning') ? 'warning' : null;
}

// A dot plus its words for screen readers: validity of one item.
export function validityMark(problems) {
  const level = worst(problems);
  if (!level) return null;
  const count = problems.filter((p) => p.severity !== 'info').length;
  const label = t(level === 'error' ? 'hn_errorsCount' : 'hn_warningsCount', { n: count });
  return h('span', { class: 'hn-mark is-' + level, title: label }, h('span', { class: 'hn-sr', text: label }));
}

export function problemList(problems, onLine) {
  if (!problems?.length) return null;
  return h('ul', { class: 'hn-problems' }, problems.map((p) => h('li', { class: 'is-' + p.severity },
    h('span', { class: 'hn-mark is-' + p.severity, 'aria-hidden': 'true' }),
    h('span', { class: 'hn-problem-text', text: problemText(p) }),
    p.line && onLine ? h('button', { type: 'button', class: 'hn-link', text: t('hn_line', { n: p.line }), onclick: () => onLine(p.line, p.column) }) : null)));
}

export const factText = (f) => t('hn_f_' + f.code, { value: f.value });

export const whenText = (ms) => new Intl.DateTimeFormat(lang(), { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(ms));

export const button = (label, onclick, { kind = '', icon: name = null, type = 'button' } = {}) =>
  h('button', { type, class: ('btn ' + kind).trim(), onclick }, name ? icon(name) : null, h('span', { text: label }));

export const field = (label, control, hint) => h('label', { class: 'field-block' }, h('span', { class: 'field-label', text: label }), control, hint ? h('span', { class: 'hn-hint', text: hint }) : null);

export function select(options, value, onChange, attrs = {}) {
  const el = h('select', attrs, options.map(([v, label]) => h('option', { value: v, text: label })));
  el.value = value;
  if (onChange) el.addEventListener('change', () => onChange(el.value));
  return el;
}

export function input(value, onInput, attrs = {}) {
  const el = h(attrs.rows ? 'textarea' : 'input', { type: attrs.rows ? null : 'text', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', ...attrs });
  el.value = value ?? '';
  el.addEventListener('input', () => onInput(el.value));
  return el;
}

export function check(label, checked, onChange, attrs = {}) {
  const box = h('input', { type: 'checkbox', ...attrs });
  box.checked = !!checked;
  box.addEventListener('change', () => onChange(box.checked, box));
  return h('label', { class: 'hn-check' }, box, h('span', { text: label }));
}

export const stateNote = (text, ...actions) => h('div', { class: 'hn-state', role: 'status' }, h('p', { text }), actions);

/*
 * Name/value rows: [{key, value, kept, ref}]. A kept row holds a value the server already has:
 * it shows as set, is never filled in, and stays unless something is typed over it.
 */
export function rowsEditor(label, rows, { secret = false, onChange }) {
  const box = h('div', { class: 'hn-rows', role: 'group', 'aria-label': label });
  const paint = (focus) => {
    const children = [h('span', { class: 'field-label', text: label })];
    rows.forEach((row, i) => {
      const name = input(row.key, (v) => { row.key = v; onChange(); }, { 'aria-label': t('hn_name'), placeholder: t('hn_name'), class: 'hn-row-key' });
      name.readOnly = !!row.kept;
      const value = input(row.value, (v) => { row.value = v; onChange(); }, {
        'aria-label': `${t('hn_value')} ${row.key}`.trim(), class: 'hn-row-value', type: secret ? 'password' : 'text',
        autocomplete: secret ? 'new-password' : 'off',
        placeholder: row.kept ? (row.ref ? `\${${row.ref}}` : secret ? t('hn_setHint') : '') : t('hn_value'),
      });
      const drop = h('button', { type: 'button', class: 'iconbtn', 'aria-label': t('hn_removeRow', { name: row.key || i + 1 }), title: t('hn_removeRow', { name: row.key || i + 1 }), onclick: () => { rows.splice(i, 1); onChange(); paint(Math.min(i, rows.length - 1)); } }, icon('x'));
      children.push(h('div', { class: 'hn-row' }, name, value, drop));
    });
    const add = h('button', { type: 'button', class: 'btn hn-mini', onclick: () => { rows.push({ key: '', value: '', kept: false }); onChange(); paint(rows.length - 1); } }, icon('plus'), h('span', { text: t('hn_add') }));
    children.push(add);
    box.replaceChildren(...children);
    if (focus !== undefined) (box.querySelectorAll('.hn-row-key')[focus] || add).focus();
  };
  paint();
  return box;
}
