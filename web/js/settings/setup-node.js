// ghostdev's own Node in the agents dialog: its download while it runs, what uses it, and its
// removal. Nothing is shown while there is none.
import { h } from '../core/dom.js';
import { post } from '../core/api.js';
import { t } from '../i18n/index.js';
import { askDialog } from '../ui/dialog.js';
import { fail } from '../ui/toast.js';
import { downloading, progressOf } from './setup-model.js';
import { setState } from './setup-state.js';

const act = (action) => post('agents/runtime', { action }).then(setState, fail);

async function remove(agents) {
  const body = agents ? t('as_nodeRemoveBody', { agents }) : t('as_nodeRemoveNone');
  if (await askDialog({ title: t('as_nodeRemoveTitle'), body, okLabel: t('as_nodeRemove'), danger: true })) act('remove');
}

/** item, onUpdate: when a newer Node of that line is out (GET /software). */
export function nodeRow(runtime, item, onUpdate) {
  if (!runtime || (!runtime.installed && !downloading(runtime))) return null;
  const agents = runtime.agents.map((a) => a.name).join(', ');
  const busy = downloading(runtime);
  const p = busy ? progressOf(runtime) : null;
  const text = busy ? t(p.key, p.vars) : t(agents ? 'as_nodeFor' : 'as_nodeUnused', { version: runtime.installed.version, agents });
  return h('div', { class: 'as-node-row', id: 'as-node-row' },
    h('div', { class: 'repo-text' }, h('span', { class: 'repo-name', text: t('as_nodeTitle') }), h('span', { class: 'field-hint', text })),
    !busy && item?.update && !item.skipped ? h('button', { type: 'button', class: 'btn primary', id: 'as-node-update', text: t('sw_updateTo', { version: item.latest }), onclick: () => onUpdate(item) }) : null,
    busy ? h('button', { type: 'button', class: 'btn', text: t('as_nodeCancel'), onclick: () => act('cancel') })
      : h('button', { type: 'button', class: 'btn danger', id: 'as-node-remove', text: t('as_nodeRemove'), onclick: () => remove(agents) }));
}
