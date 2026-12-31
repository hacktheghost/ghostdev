// The agent files of a crew: whether the ones it came from changed since, and writing its members
// as Claude Code agents.
import { get, post } from '../../core/api.js';
import { h, setText } from '../../core/dom.js';
import * as store from '../../core/store.js';
import { t } from '../../i18n/index.js';
import { askDialog } from '../../ui/dialog.js';
import { toast } from '../../ui/toast.js';
import { button, field, option } from '../ui.js';
import { errorText, failText } from '../text.js';

export function sourceSection(crew, draft, { repaint, gone }) {
  const list = h('ul', { class: 'cr-source' });
  const said = h('p', { class: 'muted', role: 'status' });
  const acts = h('div', { class: 'cr-source-do', hidden: true });
  const from = h('div', { hidden: true }, h('p', { class: 'muted', text: t('af_from') }), list, acts, said);

  let seen = [];
  async function look() {
    let files;
    try { ({ files } = await get('crews/source', { id: crew.id })); } catch { return; }
    if (gone()) return;
    seen = files;
    from.hidden = !files.length;
    list.replaceChildren(...files.map((f) => h('li', { class: 'is-' + f.state }, h('span', { class: 'mono', text: f.path }), h('span', { class: 'chip' + (f.state === 'same' ? '' : ' warn'), text: t('af_' + f.state) }))));
    const changed = files.filter((f) => f.state === 'changed');
    // The crew as saved would be written over what somebody changed there.
    write.disabled = !!changed.length;
    wait.hidden = !changed.length;
    acts.hidden = !changed.length || !!draft.relink;
    const apply = button(t('af_apply'), () => {
      for (const f of changed) {
        const m = draft.members.find((x) => x.id === f.member);
        if (m && f.now) Object.assign(m, { role: f.now.role, instructions: f.now.instructions, model: f.now.agent === m.agent ? f.now.model : m.model });
      }
      done('af_applied');
      repaint();
    });
    apply.disabled = !changed.some((f) => f.now);
    acts.replaceChildren(apply, button(t('af_keep'), () => done('af_kept')));
  }
  // The files as they are now count as read: the ones that are gone are not followed any more.
  function done(key) {
    for (const f of seen) {
      const m = draft.members.find((x) => x.id === f.member);
      if (m) m.file = f.state === 'gone' ? null : f.path;
    }
    draft.relink = true; acts.hidden = true; setText(said, t(key));
  }

  const own = store.projects().filter((p) => crew.projects === 'all' || crew.projects.includes(p.id));
  const project = h('select', { id: 'cr-export-project' }, own.map((p) => option(p.id, p.name)));
  const write = button(t('af_export'), async () => {
    write.disabled = true;
    try {
      let r = await post('crews/export', { id: crew.id, project: project.value });
      if (!r.written.length && r.exists.length) {
        if (!await askDialog({ title: t('af_overwriteTitle'), body: r.exists.join('\n'), okLabel: t('af_overwrite'), danger: true })) return;
        r = await post('crews/export', { id: crew.id, project: project.value, overwrite: true });
      }
      toast(t('af_exported', { n: r.written.length, dir: r.dir }), 'success');
    } catch (e) { failText(e); } finally { write.disabled = false; }
  });
  const wait = h('p', { class: 'muted', hidden: true, text: t('af_exportWait') });
  look();
  return h('section', { class: 'cr-section cr-files' }, h('h3', { text: t('af_title') }), from,
    own.length ? h('div', { class: 'cr-export' }, own.length > 1 ? field(t('or_crProject'), project) : null, write) : null, wait, h('p', { class: 'muted', text: t('af_exportNote') }));
}
