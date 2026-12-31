// The MCP hub: the section of the settings where servers are added, and the question an agent's
// call waits for. What an agent or a server wrote is only ever put in as text. docs/mcp-hub.md.
import { h, icon } from '../core/dom.js';
import { get, post } from '../core/api.js';
import { subscribe } from '../core/live.js';
import { isOwner } from '../core/role.js';
import * as store from '../core/store.js';
import { addStrings, has, onLang, t } from '../i18n/index.js';
import { askDialog, createDialog, dialogHead, openDialog } from '../ui/dialog.js';
import { fail, failTexts, sayError, toast } from '../ui/toast.js';
import { noticeOpeners, noticeTexts } from '../topbar/inbox.js';
import { agentName, frameOf, stackAt } from '../drop/index.js';
import { registerSection } from '../settings/surface.js';
import * as wb from '../workbench/index.js';
import strings from './i18n.js';
import { parsePairs, printPairs } from './pairs.js';

const SLOW = { timeout: 60000 }; // connecting to a server
let view = null;
let paint = () => {};

async function load() {
  view = await get('mcp-hub');
  paint();
  cards();
}
const quiet = () => load().catch((e) => { if (e.status === 404) view = null; });

// ---- the question ----------------------------------------------------------------

const open = new Map(); // id of a call -> its card
let asking = null;

function cards() {
  const waiting = view?.waiting || [];
  for (const [id, card] of open) if (!waiting.some((w) => w.id === id) || card.frame !== frameOf(card.session)) { card.el.remove(); open.delete(id); }
  for (const w of waiting) {
    if (open.has(w.id)) continue;
    const frame = frameOf(w.session);
    const el = h('section', { class: 'dr-ask', 'data-mcp-call': w.id },
      h('strong', { text: t('mh_asks', { agent: agentName(w.session), server: w.server }) }),
      h('p', { class: 'dr-meta', text: w.tool }),
      h('div', { class: 'dr-actions' }, h('button', { type: 'button', class: 'btn primary', text: t('mh_look'), onclick: () => ask(w.id) })));
    open.set(w.id, { el, frame, session: w.session });
    stackAt(frame).prepend(el);
  }
  if (asking && !waiting.some((w) => w.id === asking.id)) asking.close();
}

function ask(id) {
  const w = view?.waiting.find((x) => x.id === id);
  if (!w || asking) return false;
  const reason = h('input', { type: 'text', maxlength: '500', 'aria-label': t('mh_reason'), placeholder: t('mh_reason') });
  const answer = async (allow) => {
    for (const b of dialog.querySelectorAll('.ask-actions .btn')) b.disabled = true;
    try { await post('mcp-hub/decide', { id, allow, reason: reason.value.trim() }); } catch (e) { fail(e); }
    dialog.close();
    quiet();
  };
  const cut = [w.args, w.preview || ''].some((s) => /… \(\+\d+\)$/.test(s));
  const part = (title, text) => [h('h3', { text: t(title) }), h('pre', { class: 'mh-text', dir: 'auto', tabindex: '0', text })];
  const no = h('button', { type: 'button', class: 'btn', text: t('mh_deny'), onclick: () => answer(false) });
  const dialog = createDialog('modal mh-ask');
  dialog.append(dialogHead(t('mh_asks', { agent: agentName(w.session), server: w.server }), dialog, 'mh-ask-title'),
    h('div', { class: 'mh-body' },
      h('p', { class: 'mh-tool' }, h('b', { text: w.tool }), ' ', h('bdi', { text: store.workspace(w.workspaceId)?.name || '' })),
      w.preview ? part('mh_would', w.preview) : null, part('mh_with', w.args),
      cut ? h('p', { class: 'is-warn', text: t('mh_cut') }) : null, h('p', { class: 'field-hint', text: t('mh_once') }), reason,
      h('div', { class: 'ask-actions' }, no, h('button', { type: 'button', class: 'btn primary', text: t('mh_allow'), onclick: () => answer(true) }))));
  dialog.setAttribute('aria-labelledby', 'mh-ask-title');
  asking = { id, close: () => dialog.close() };
  dialog.addEventListener('close', () => { asking = null; });
  openDialog(dialog);
  no.focus();
  return true;
}

// ---- adding and editing -------------------------------------------------------------

function edit(server) {
  const area = (value, attrs) => { const el = h('textarea', { rows: '3', class: 'mono', spellcheck: 'false', autocapitalize: 'off', ...attrs }); el.value = value; return el; };
  const input = (value, attrs) => h('input', { type: 'text', class: 'mono', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', value: value || '', ...attrs });
  const field = (label, control, hint) => h('label', { class: 'field-block' }, h('span', { class: 'field-label', text: t(label) }), control, hint ? h('small', { class: 'field-hint', text: t(hint) }) : null);
  const choice = (label, options, value, attrs) => { const el = h('select', attrs, options.map(([v, text]) => h('option', { value: v, text: t(text) }))); el.value = value; return field(label, el); };
  const name = input(server?.id, { id: 'mh-name', maxlength: '24', disabled: !!server });
  const kind = choice('mh_kind', [['program', 'mh_program'], ['address', 'mh_address']], server?.url ? 'address' : 'program', { id: 'mh-kind' });
  const command = input(server?.command, { id: 'mh-command' });
  const args = area((server?.args || []).join('\n'), { id: 'mh-args' });
  const env = area(printPairs(server?.env), { id: 'mh-env' });
  const url = input(server?.url, { id: 'mh-url', inputmode: 'url' });
  const headers = area(printPairs(server?.headers), { id: 'mh-headers' });
  const program = h('div', { class: 'mh-fields' }, field('mh_command', command), field('mh_args', args), field('mh_env', env, server ? 'mh_kept' : null));
  const address = h('div', { class: 'mh-fields' }, field('mh_address', url), field('mh_headers', headers, server ? 'mh_kept' : null));
  const changes = choice('mh_changes', ['ask', 'never', 'allow'].map((c) => [c, `mh_c_${c}`]), server?.changes || 'ask', { id: 'mh-changes' });
  const tick = (label, checked, value) => h('label', { class: 'check-row' }, h('input', { type: 'checkbox', value, checked }), h('span', { text: label }));
  const everywhere = tick(t('mh_everywhere'), server?.projects === 'all', '*');
  const some = h('div', { class: 'mh-projects' }, store.projects().map((p) => tick(p.name, server ? server.projects !== 'all' && server.projects.includes(p.id) : false, p.id)));
  const alert = h('p', { class: 'form-error', role: 'alert', hidden: true });
  const send = h('button', { type: 'submit', class: 'btn primary', text: t('mh_save') });
  const form = h('form', { class: 'mh-body', novalidate: true }, field('mh_name', name), kind, program, address, changes,
    h('fieldset', { class: 'set-group' }, h('legend', { class: 'field-label', text: t('mh_projects') }), everywhere, some),
    h('p', { class: 'field-hint', text: t('mh_trust') }), alert, h('div', { class: 'ask-actions' }, send));
  const dialog = createDialog('modal mh-edit');
  dialog.append(dialogHead(server ? server.id : t('mh_add'), dialog, 'mh-edit-title'), form);
  dialog.setAttribute('aria-labelledby', 'mh-edit-title');
  const all = everywhere.querySelector('input'), which = kind.querySelector('select');
  const follow = () => { program.hidden = which.value !== 'program'; address.hidden = which.value === 'program'; some.hidden = all.checked; };
  form.addEventListener('change', follow);
  follow();
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    alert.hidden = true;
    send.disabled = true;
    const body = which.value === 'program'
      ? { command: command.value.trim(), args: args.value.split('\n').filter((l) => l !== ''), env: parsePairs(env.value) }
      : { url: url.value.trim() || ' ', headers: parsePairs(headers.value) };
    try {
      const made = await post('mcp-hub/save', { id: name.value.trim(), isNew: !server, ...body, changes: changes.querySelector('select').value,
        projects: all.checked ? 'all' : [...some.querySelectorAll('input:checked')].map((x) => x.value) }, SLOW);
      dialog.close();
      if (made.error) toast(t('mh_failed', { error: made.error }), 'error');
      quiet();
    } catch (err) { alert.textContent = sayError(err); alert.hidden = false; }
    send.disabled = false;
  });
  openDialog(dialog);
  (server ? command.offsetParent ? command : url : name).focus();
}

function buildSection() {
  const body = h('div', { class: 'mh-section' });
  const act = async (work) => { try { await work(); } catch (e) { fail(e); } await quiet(); };
  const button = (text, name, fn, cls = 'btn') => h('button', { type: 'button', class: cls, text: t(text), 'aria-label': name ? `${t(text)}: ${name}` : t(text), dataset: { act: text, of: name || '' }, onclick: fn });
  const whose = (s) => (s.projects === 'all' ? t('mh_everywhere') : s.projects.map((id) => store.projects().find((p) => p.id === id)?.name).filter(Boolean).join(', ') || t('mh_nowhere'));
  function row(s) {
    const state = !s.enabled ? t('mh_isOff') : s.error ? t('mh_failed', { error: s.error }) : !s.tools ? t('mh_connecting') : t('mh_tools', { r: s.tools.filter((x) => x.reads).length, c: s.tools.filter((x) => !x.reads).length });
    return h('li', { class: 'plugin-row', dataset: { server: s.id } },
      h('div', { class: 'plugin-about' }, h('span', { class: 'plugin-name' }, h('b', { text: s.id })),
        h('span', { class: 'plugin-state' + (s.error ? ' is-warn' : s.enabled && s.tools ? ' is-on' : ''), text: state }),
        h('span', { class: 'field-hint', text: `${whose(s)} · ${t(`mh_c_${s.changes}`)}` }),
        s.tools?.length ? h('details', { class: 'plugin-source' }, h('summary', { text: t('mh_toolList') }),
          h('ul', { class: 'mh-tools' }, s.tools.map((x) => h('li', {}, h('code', { text: x.name }), x.reads ? null : h('span', { class: 'plugin-kind', text: t('mh_changesTag') }), h('span', { class: 'field-hint', text: x.description }))))) : null),
      h('div', { class: 'plugin-buttons' }, button('mh_edit', s.id, () => edit(s)),
        s.enabled ? button('mh_check', s.id, () => act(() => post('mcp-hub/check', { id: s.id }, SLOW))) : null,
        button(s.enabled ? 'mh_off' : 'mh_on', s.id, () => act(() => post('mcp-hub/save', { id: s.id, enabled: !s.enabled }, SLOW))),
        button('remove', s.id, async () => {
          if (await askDialog({ title: t('mh_removeTitle', { name: s.id }), body: t('mh_removeBody'), okLabel: t('remove'), danger: true })) act(() => post('mcp-hub/remove', { id: s.id }));
        })));
  }
  paint = () => {
    const at = body.contains(document.activeElement) ? document.activeElement.dataset : null;
    const opened = new Set([...body.querySelectorAll('.plugin-row details[open]')].map((d) => d.closest('.plugin-row').dataset.server));
    const servers = view?.servers || [];
    body.replaceChildren(h('p', { class: 'field-hint', text: t('mh_intro') }),
      servers.length ? h('ul', { class: 'plugin-list', id: 'mh-list' }, servers.map(row)) : h('p', { class: 'field-hint', text: t('mh_none') }),
      h('div', { class: 'mh-actions' }, button('mh_add', '', () => edit(null), 'btn primary')),
      ...(servers.length && typeof view.antigravity === 'boolean' ? [h('p', { class: 'field-hint', text: t('mh_agy') }),
        h('div', { class: 'mh-actions' }, button(view.antigravity ? 'mh_agyOff' : 'mh_agyOn', '', () => act(() => post('mcp-hub/antigravity', { on: !view.antigravity }, SLOW))))] : []),
      ...(view?.log.length ? [h('h4', { class: 'field-label', text: t('mh_log') }), h('ul', { class: 'mh-log' }, view.log.slice(0, 10).map((l) => h('li', { class: 'field-hint',
        text: `${new Date(l.at).toLocaleString()} · ${l.server}: ${l.tool} · ${store.workspace(l.ws)?.name || l.ws} · ${t(`mh_l_${l.how}`)}` })))] : []));
    for (const d of body.querySelectorAll('.plugin-row details')) d.open = opened.has(d.closest('.plugin-row').dataset.server);
    if (at?.act) [...body.querySelectorAll('.btn')].find((b) => b.dataset.act === at.act && b.dataset.of === at.of)?.focus({ preventScroll: true });
  };
  onLang(paint);
  registerSection({ id: 'mcp', title: 'mh_title', icon: 'plugin', order: 104, build: (el) => { el.append(body); paint(); }, shown: () => load().catch(fail) });
}

export function init() {
  if (!isOwner()) return;
  addStrings(strings);
  document.head.append(h('link', { rel: 'stylesheet', href: 'css/mcp-hub.css?v=3.0.0' }));
  failTexts.push((e) => { const m = /^mcpHub\.(\w+)$/.exec(e?.data?.code || ''); return m && has(`mh_e_${m[1]}`) ? t(`mh_e_${m[1]}`, e.data.params) : null; });
  noticeTexts.push((n) => (n.code === 'mcpHub.ask' ? { title: n.title, body: t('mh_notice', n.params) } : null));
  noticeOpeners.push((n) => {
    if (n.code !== 'mcpHub.ask' || !view?.waiting.some((w) => w.id === n.params?.id)) return false;
    if (n.session && store.session(n.session)) wb.openSession(n.session, { focus: false });
    return ask(n.params.id);
  });
  buildSection();
  wb.onWorkbench('rendered', cards);
  subscribe('mcp-hub', quiet);
  store.on('online', () => { if (store.data.online) quiet(); });
  quiet();
}
