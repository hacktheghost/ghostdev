// The dialog that says what a plugin asks for before it is enabled or updated. What it shows
// comes from the server's reading of the files, and the digest of exactly those files goes back
// with the answer.
import { h } from '../core/dom.js';
import { get, post } from '../core/api.js';
import { t } from '../i18n/index.js';
import { createDialog, dialogHead, dialogShowing, openDialog } from '../ui/dialog.js';
import { sayError } from '../ui/toast.js';
import { asks, placesFor } from './model.js';

const sizeOf = (n) => (n < 1024 ? `${n} B` : `${Math.round(n / 102.4) / 10} KB`);

function fileRow(plugin, file, next) {
  const text = h('pre', { class: 'plugin-file', tabindex: '0' });
  const row = h('details', { class: 'plugin-source' }, h('summary', {}, h('code', { text: file.name }), ` ${sizeOf(file.size)}`), text);
  row.addEventListener('toggle', async () => {
    if (!row.open || text.dataset.read) return;
    text.dataset.read = '1';
    try {
      const got = await get('plugins/file', { id: plugin.id, path: file.path, next: next ? 1 : null }, { timeout: 15000 });
      text.textContent = got.binary ? t('pl_binary') : got.text + (got.truncated ? `\n${t('pl_cut')}` : '');
    } catch (e) { text.textContent = sayError(e); delete text.dataset.read; }
  });
  return row;
}

/** The parts of the dialog that say what `plugin` is and asks for. */
export function describe(plugin, { next = false } = {}) {
  const facts = [[t('pl_version'), plugin.version], plugin.author && [t('pl_author'), plugin.author], plugin.homepage && [t('pl_homepage'), plugin.homepage], plugin.license && [t('pl_license'), plugin.license],
    plugin.source && [t('pl_from'), plugin.source.type === 'catalog' ? t('pl_catalog') : plugin.source.location + (plugin.source.commit ? ` @ ${plugin.source.commit.slice(0, 12)}` : '')]].filter(Boolean);
  const line = (item) => (item.files ? h('div', { class: 'plugin-files' }, item.files.map((f) => fileRow(plugin, f, next)))
    : item.code ? h('pre', { class: 'ask-command', text: item.code })
      : h('p', { class: item.warn ? 'is-warn' : '', text: t(item.key, item.vars) }));
  return [
    h('p', { text: plugin.description }),
    h('dl', { class: 'root-facts plugin-facts' }, facts.flatMap(([label, value]) => [h('dt', { text: label }), h('dd', { text: value })])),
    ...asks(plugin).map((part) => h('section', { class: 'plugin-part' }, h('h3', { text: part.name ? `${t(part.title)}: ${part.name}` : t(part.title) }), part.lines.map(line))),
  ];
}

/**
 * mode 'enable': plugin is what is installed; 'update': plugin is the version found, and
 * `current` the one in use; 'look': only shows. Resolves the server's answer, or null.
 */
export function reviewPlugin(plugin, { mode, current = null } = {}) {
  if (dialogShowing('plugin-review')) return Promise.resolve(null);
  return new Promise((resolve) => {
    let done = null;
    const alert = h('p', { class: 'form-error', role: 'alert', hidden: true });
    const problem = (e) => { alert.textContent = sayError(e); alert.hidden = false; };
    const cancel = h('button', { type: 'button', class: 'btn', text: t(mode === 'look' ? 'close' : 'cancel'), onclick: () => dialog.close() });
    const ok = mode === 'look' ? null : h('button', { type: 'submit', class: 'btn primary', id: 'plugin-ok', text: t(mode === 'update' ? 'pl_update' : 'pl_enable') });
    const place = h('select', { id: 'plugin-place' });
    const where = h('label', { class: 'field-block', hidden: true }, h('span', { class: 'field-label', text: t('pl_where') }), place);
    const secrets = h('div', { class: 'plugin-secrets' });
    const inputs = [];
    const body = h('div', { class: 'form-body' },
      mode === 'update' ? h('p', { class: 'plugin-change', text: t('pl_fromTo', { from: current.version, to: plugin.version }) }) : null,
      ...describe(plugin, { next: mode === 'update' }), where, secrets,
      mode === 'look' ? null : h('p', { class: 'note', text: t(mode === 'update' ? 'pl_trustUpdate' : 'pl_trust') }), alert);
    const form = h('form', { class: 'form', novalidate: true }, body, h('div', { class: 'ask-actions plugin-actions' }, cancel, ok));
    const dialog = createDialog('modal form-dialog plugin-review', form);
    dialog.id = 'plugin-review';
    dialog.dataset.sticky = '1';
    dialog.prepend(dialogHead(t(mode === 'enable' ? 'pl_enableTitle' : mode === 'update' ? 'pl_updateTitle' : 'pl_lookTitle', { name: plugin.name }), dialog, 'plugin-review-title'));
    dialog.setAttribute('aria-labelledby', 'plugin-review-title');
    dialog.addEventListener('close', () => resolve(done));

    let places = [];
    async function findPlaces() {
      ok.disabled = true;
      try { places = placesFor(plugin, (await get('plugins/places', null, { timeout: 15000 })).projects); } catch (e) { problem(e); return; }
      if (!places.length) { alert.textContent = t('pl_nowhere'); alert.hidden = false; return; }
      place.replaceChildren(...places.map((p, i) => h('option', { value: String(i), text: p.scope === 'user' ? t('pl_whereUser') : p.name })));
      where.hidden = false;
      ok.disabled = false;
    }
    if (mode === 'enable' && plugin.needsProject) {
      findPlaces();
      for (const server of plugin.servers) {
        for (const secret of server.secrets) {
          const input = h('input', { type: 'password', autocomplete: 'off', spellcheck: 'false', id: `plugin-secret-${server.name}-${secret.name}` });
          inputs.push({ server: server.name, name: secret.name, input });
          secrets.append(h('label', { class: 'field-block' }, h('span', { class: 'field-label', text: secret.label }), input, h('small', { class: 'field-hint', text: t('pl_secretHint', { name: secret.name }) })));
        }
      }
    }

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!ok || ok.disabled) return;
      ok.disabled = true;
      alert.hidden = true;
      try {
        if (mode === 'update') done = await post('plugins/update', { id: plugin.id, digest: plugin.digest }, { timeout: 60000 });
        else {
          const target = plugin.needsProject ? places[Number(place.value)] : null;
          const typed = {};
          for (const { server, name, input } of inputs) if (input.value) (typed[server] ||= {})[name] = input.value;
          done = await post('plugins/enable', { id: plugin.id, digest: plugin.digest, ...(target && { project: target.project, scope: target.scope }), ...(Object.keys(typed).length && { secrets: typed }) }, { timeout: 60000 });
        }
        dialog.close();
      } catch (err) { problem(err); ok.disabled = false; }
    });
    openDialog(dialog);
    cancel.focus();
  });
}
