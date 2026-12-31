// Choosing the agent files a crew is made from (GET crews/import, POST crews/import/read). What
// they make goes into the crew form; nothing is created here.
import { get, post } from '../../core/api.js';
import { h, setText } from '../../core/dom.js';
import * as store from '../../core/store.js';
import { t } from '../../i18n/index.js';
import { button, field, option, stateBlock } from '../ui.js';
import { errorText } from '../text.js';

/** use(parts, project): what was read, for the form. */
export function importer(root, { projectId, use, cancel, gone }) {
  const project = h('select', { id: 'cr-im-project' }, store.projects().map((p) => option(p.id, p.name, p.id === projectId)));
  const lead = h('select', { id: 'cr-im-lead' });
  const list = h('div', { class: 'cr-im-list' });
  const error = h('p', { class: 'or-banner is-warn cr-error', role: 'alert', hidden: true });
  const go = h('button', { type: 'submit', class: 'btn primary', text: t('im_continue') });
  const say = (text) => { setText(error, text); error.hidden = !text; };
  let boxes = []; // [{ box, file }]
  let asked = 0;

  const chosen = () => boxes.filter((b) => b.box.checked).map((b) => b.file);
  function sync() {
    const names = chosen().map((f) => f.name);
    const before = lead.value;
    lead.replaceChildren(option('', t('im_leadAuto')), ...names.map((n) => option(n, n, n === before)));
    go.disabled = !names.length;
  }
  const group = (g) => h('fieldset', { class: 'cr-section' }, h('legend', { text: `${g.name} · ${t('im_' + g.scope)}` }), h('p', { class: 'muted mono cr-im-dir', text: g.dir }),
    g.files.map((file) => {
      const box = h('input', { type: 'checkbox', disabled: !!file.problem });
      box.checked = !file.problem && g.scope === 'project';
      box.addEventListener('change', sync);
      if (!file.problem) boxes.push({ box, file });
      return h('label', { class: 'check-row cr-im-file' }, box, h('span', null, h('strong', { text: file.name }), h('span', { class: 'muted', text: file.problem ? t('im_unread', { why: file.problem }) : file.description })));
    }));

  async function look() {
    const mine = ++asked;
    say('');
    boxes = [];
    go.disabled = true;
    list.replaceChildren(stateBlock(t('loading'), { kind: 'loading' }));
    try {
      const found = await get('crews/import', { project: project.value });
      if (mine !== asked || gone()) return;
      list.replaceChildren(...(found.length ? found.map(group) : [stateBlock(t('im_none'))]));
      sync();
    } catch (e) { if (mine === asked && !gone()) list.replaceChildren(stateBlock(errorText(e), { kind: 'error', actions: [button(t('retry'), look)] })); }
  }
  project.addEventListener('change', look);
  const form = h('form', { class: 'cr-page', novalidate: true }, h('p', { class: 'muted', text: t('im_note') }), field(t('or_crProject'), project), list, field(t('im_lead'), lead),
    h('div', { class: 'form-actions cr-actions' }, h('span', { class: 'spacer' }), button(t('cancel'), cancel), go));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    go.disabled = true;
    say('');
    try {
      const read = await post('crews/import/read', { project: project.value, paths: chosen().map((f) => f.path), lead: lead.value }, { timeout: 30000 });
      if (gone()) return;
      const notes = [...read.notes, ...read.skipped.map((s) => ({ member: null, code: 'skipped', params: s })), ...(read.added ? [{ member: null, code: 'lead', params: {} }] : [])];
      use({ members: read.members, source: read.source, notes }, store.project(project.value));
    } catch (err) { go.disabled = false; say(errorText(err)); }
  });
  root.replaceChildren(h('div', { class: 'or-head' }, h('h2', { class: 'or-title', text: t('im_title') })), error, form);
  look();
}
