// The dialog that says what a plugin asks for before it is enabled or updated. What it shows
// comes from the server's reading of the files, and the digest of exactly those files goes back
// with the answer.
import { h } from '../core/dom.js';
import { get, post } from '../core/api.js';
import { t } from '../i18n/index.js';
import { createDialog, dialogHead, dialogShowing, openDialog } from '../ui/dialog.js';
import { sayError } from '../ui/toast.js';
import { agentsOf, asks, placesFor } from './model.js';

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
 * For which agents, and the very text each gets (GET plugins/writes). With `choose` it has a box
 * per agent; otherwise it shows those in `ids`. { el, load({ typed, user }), chosen() }.
 */
function agentsPart(plugin, { next, choose, ids, onchange }) {
  const chosen = new Set(ids);
  const list = h('div', { class: 'plugin-agents' });
  const el = h('section', { class: 'plugin-part', id: 'plugin-agents' }, h('h3', { text: t('pl_for') }), list);
  let agents = [], user = false, turn = 0;
  const fits = (a) => !a.problems.length && (!user || a.id === 'claude');
  function row(a) {
    const on = chosen.has(a.id) && fits(a);
    const box = choose ? h('input', { type: 'checkbox', id: `plugin-agent-${a.id}`, checked: on, disabled: !fits(a) }) : null;
    box?.addEventListener('change', () => { if (box.checked) chosen.add(a.id); else chosen.delete(a.id); draw(a.id); onchange(); });
    const name = h('span', { text: a.installed ? a.name : `${a.name} (${t('pl_forMissing')})` });
    const path = (w) => (user ? `~/${w.path}` : w.path);
    return h('div', { class: 'plugin-agent', dataset: { agent: a.id } },
      box ? h('label', { class: 'check-row' }, box, name) : h('p', {}, name),
      a.problems.map((p) => h('p', { class: 'is-warn', text: sayError(p) })),
      on ? [a.skipsSkills ? h('p', { class: 'is-warn', text: t('pl_forNoSkills') }) : null,
        ...a.writes.flatMap((w) => [h('p', {}, h('code', { text: path(w) })), w.text ? h('pre', { class: 'ask-command', text: w.text }) : h('p', { text: t('pl_forSkill', { name: w.skill }) })]),
        a.writes.some((w) => w.text?.includes('••••••')) ? h('p', { text: t('pl_forDots') }) : null] : null);
  }
  function draw(focus) {
    list.replaceChildren(...agents.filter((a) => (choose ? !user || a.id === 'claude' : chosen.has(a.id))).map(row));
    if (focus) document.getElementById(`plugin-agent-${focus}`)?.focus();
  }
  return {
    el,
    chosen: () => agents.filter((a) => chosen.has(a.id) && fits(a)).map((a) => a.id),
    async load({ typed = [], inUser = false } = {}) {
      const mine = ++turn;
      const got = await get('plugins/writes', { id: plugin.id, next: next ? 1 : null, typed: typed.join(',') || null }, { timeout: 15000 });
      if (mine !== turn) return;
      agents = got.agents;
      user = inUser;
      draw();
      onchange?.();
    },
  };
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
    const next = mode === 'update';
    const agents = plugin.needsProject ? agentsPart(plugin, { next, choose: mode === 'enable', ids: mode === 'enable' ? ['claude'] : agentsOf(current || plugin), onchange: () => ready() }) : null;
    const body = h('div', { class: 'form-body' },
      mode === 'update' ? h('p', { class: 'plugin-change', text: t('pl_fromTo', { from: current.version, to: plugin.version }) }) : null,
      ...describe(plugin, { next }), where, secrets, agents?.el,
      mode === 'look' ? null : h('p', { class: 'note', text: t(mode === 'update' ? 'pl_trustUpdate' : 'pl_trust') }), alert);
    const form = h('form', { class: 'form', novalidate: true }, body, h('div', { class: 'ask-actions plugin-actions' }, cancel, ok));
    const dialog = createDialog('modal form-dialog plugin-review', form);
    dialog.id = 'plugin-review';
    dialog.dataset.sticky = '1';
    dialog.prepend(dialogHead(t(mode === 'enable' ? 'pl_enableTitle' : mode === 'update' ? 'pl_updateTitle' : 'pl_lookTitle', { name: plugin.name }), dialog, 'plugin-review-title'));
    dialog.setAttribute('aria-labelledby', 'plugin-review-title');
    dialog.addEventListener('close', () => resolve(done));

    let places = [], busy = false;
    const ready = () => {
      if (mode !== 'enable') return;
      const some = agents.chosen().length > 0;
      if (places.length) { alert.hidden = some; if (!some) alert.textContent = t('pl_forNone'); }
      ok.disabled = busy || !places.length || !some;
    };
    const typedNames = () => inputs.filter((x) => x.input.value).map((x) => `${x.server}:${x.name}`);
    const showWrites = () => agents.load({ typed: typedNames(), inUser: places[Number(place.value)]?.scope === 'user' }).catch(problem);
    async function findPlaces() {
      ok.disabled = true;
      try { places = placesFor(plugin, (await get('plugins/places', null, { timeout: 15000 })).projects); } catch (e) { problem(e); return; }
      if (!places.length) { alert.textContent = t('pl_nowhere'); alert.hidden = false; return; }
      place.replaceChildren(...places.map((p, i) => h('option', { value: String(i), text: p.scope === 'user' ? t('pl_whereUser') : p.name })));
      where.hidden = false;
      await showWrites();
    }
    place.addEventListener('change', showWrites);
    // An update never has values typed here; what is in the files stays where it may.
    if (agents && mode !== 'enable') agents.load().catch(problem);
    if (mode === 'enable' && plugin.needsProject) {
      findPlaces();
      for (const server of plugin.servers) {
        for (const secret of server.secrets) {
          const input = h('input', { type: 'password', autocomplete: 'off', spellcheck: 'false', id: `plugin-secret-${server.name}-${secret.name}` });
          inputs.push({ server: server.name, name: secret.name, input });
          let had = false;
          input.addEventListener('input', () => { if (had !== !!input.value) { had = !!input.value; showWrites(); } });
          secrets.append(h('label', { class: 'field-block' }, h('span', { class: 'field-label', text: secret.label }), input, h('small', { class: 'field-hint', text: t('pl_secretHint', { name: secret.name }) })));
        }
      }
    }

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!ok || ok.disabled) return;
      ok.disabled = busy = true;
      alert.hidden = true;
      try {
        if (mode === 'update') done = await post('plugins/update', { id: plugin.id, digest: plugin.digest }, { timeout: 60000 });
        else {
          const target = plugin.needsProject ? places[Number(place.value)] : null;
          const typed = {};
          for (const { server, name, input } of inputs) if (input.value) (typed[server] ||= {})[name] = input.value;
          done = await post('plugins/enable', { id: plugin.id, digest: plugin.digest, ...(target && { project: target.project, scope: target.scope, agents: agents.chosen() }), ...(Object.keys(typed).length && { secrets: typed }) }, { timeout: 60000 });
        }
        dialog.close();
      } catch (err) { problem(err); ok.disabled = busy = false; }
    });
    openDialog(dialog);
    cancel.focus();
  });
}
