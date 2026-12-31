// What agents propose (a crew, a company): kept current, shown as cards on top of the crews, and
// answered. Only the owner is asked, and nothing an agent wrote is ever more than text.
import { get, post } from '../../core/api.js';
import { h, setText } from '../../core/dom.js';
import { subscribe } from '../../core/live.js';
import { createEmitter } from '../../core/emitter.js';
import { isOwner } from '../../core/role.js';
import * as store from '../../core/store.js';
import { t } from '../../i18n/index.js';
import { createDialog, dialogHead, openDialog } from '../../ui/dialog.js';
import { toast } from '../../ui/toast.js';
import { button, field, when } from '../ui.js';
import { errorText } from '../text.js';
import { portrait, projectName, roleName } from './ui.js';
import { openAddProject } from '../../workspaces/projects.js';
import { openProposedCrew } from './editor.js';
import { openCompanyForm } from '../company/form.js';

const events = createEmitter();
export const on = events.on; // 'proposals'
export const all = new Map();
export const pending = () => [...all.values()].filter((p) => p.state === 'pending');

export async function load() {
  if (!isOwner()) return;
  try {
    const list = await get('crews/proposals');
    all.clear();
    for (const p of list) all.set(p.id, p);
    events.emit('proposals');
  } catch { /* an older server has none; the next event asks again */ }
}
let started = false;
export function start() {
  if (started) return;
  started = true;
  subscribe('crew-proposal', load);
  store.on('online', () => { if (store.data.online) load(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });
  load();
}

export async function accept(body) {
  const done = await post('crews/proposals/accept', body, { timeout: 90000 });
  all.set(done.proposal.id, done.proposal);
  events.emit('proposals');
  return done;
}

export function openProposal(id) {
  const p = all.get(id);
  if (!p || p.state !== 'pending') { toast(t('pr_gone')); return; }
  if (p.kind === 'company') openCompanyForm(null, { proposal: p.id });
  else openProposedCrew(p.id);
}

const placeOf = (p) => (p.project ? projectName(p.project) : p.folder);
const agentName = (id) => store.data.agents.find((a) => a.id === id)?.name || id;
export const byLine = (p) => t('pr_by', { agent: agentName(p.agent), workspace: store.workspace(p.ws)?.name || p.wsName });

/** Asks for a note and declines; resolves true when it was declined. */
export function decline(p) {
  return new Promise((resolve) => {
    let done = false;
    const note = h('textarea', { rows: '4', maxlength: '2000', id: 'pr-note' });
    const error = h('p', { class: 'or-banner is-warn', role: 'alert', hidden: true });
    const no = h('button', { type: 'submit', class: 'btn danger', text: t('pr_decline') });
    const dialog = createDialog('modal cr-decline');
    dialog.setAttribute('aria-labelledby', 'pr-decline-title');
    const form = h('form', { class: 'cr-as-form', novalidate: true }, h('p', { class: 'muted', text: t('pr_declineBody') }), field(t('pr_note'), note), error,
      h('div', { class: 'form-actions' }, button(t('cancel'), () => dialog.close()), no));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      no.disabled = true;
      try {
        const said = await post('crews/proposals/decline', { id: p.id, note: note.value.trim() });
        all.set(said.id, said);
        done = true;
        dialog.close();
        toast(t('pr_declined'), 'success');
        events.emit('proposals');
      } catch (err) { no.disabled = false; setText(error, errorText(err)); error.hidden = false; }
    });
    dialog.append(dialogHead(t('pr_declineTitle', { name: p.name }), dialog, 'pr-decline-title'), form);
    dialog.addEventListener('close', () => resolve(done));
    openDialog(dialog);
    note.focus();
  });
}

/** The cards on top of the crews view; hidden while nothing waits. */
export function createCards() {
  const el = h('section', { class: 'cr-first cr-proposals', hidden: true, 'aria-label': t('pr_title') });
  function card(p) {
    const people = p.kind === 'company' ? p.company.crews.flatMap((c) => c.members) : p.crew.members;
    const open = button(t('pr_review'), () => openProposal(p.id), { kind: 'primary' });
    open.setAttribute('aria-label', t('pr_reviewNamed', { name: p.name }));
    const no = button(t('pr_decline'), () => decline(p));
    return h('li', { dataset: { proposal: p.id } },
      h('div', { class: 'cr-first-crew' },
        h('span', { class: 'cr-prop-name' }, h('span', { class: 'chip', text: t('pr_' + p.kind) }), h('strong', { text: p.name })),
        h('span', { class: 'muted', text: [byLine(p), placeOf(p), when(p.at)].join(' · ') }),
        h('span', { class: 'cr-stack' }, people.slice(0, 10).map((m) => portrait(m.avatar, m.name, { size: 's', label: `${m.name}: ${roleName(m.role)}` }))),
        h('span', { class: 'cr-flags' },
          p.asked.length ? h('span', { class: 'chip warn', text: t(p.asked.length === 1 ? 'pr_asksOne' : 'pr_asks', { n: p.asked.length }) }) : null,
          p.mission ? h('span', { class: 'chip', text: t('pr_withMission') }) : null)),
      h('div', { class: 'cr-prop-do' }, no, open));
  }
  function paint() {
    const list = pending();
    el.hidden = !list.length;
    const held = el.contains(document.activeElement) ? document.activeElement.closest('[data-proposal]')?.dataset.proposal : null;
    el.replaceChildren(...(list.length ? [h('h3', { text: t('pr_title') }), h('ul', null, list.map(card))] : []));
    if (held) el.querySelector(`[data-proposal="${CSS.escape(held)}"] .primary`)?.focus();
  }
  const offs = [on('proposals', paint), store.on('projects', paint)];
  paint();
  return { el, destroy() { for (const off of offs) off(); } };
}

// ---- on top of the form that a proposal opens in ----

/** Marks the members so that what was asked for is still found after they are moved or renamed. */
export const tagged = (members, at = '') => members.map((m, i) => ({ ...structuredClone(m), tag: `${at}members.${i}` }));

function holderOf(draft, path) {
  const key = path.slice(path.lastIndexOf('.') + 1);
  const where = path.slice(0, path.lastIndexOf('.'));
  const crew = /^crews\.(\d+)\./.exec(path) ? draft.crews[Number(/^crews\.(\d+)\./.exec(path)[1])] : draft;
  const holder = where.endsWith('limits') ? crew?.limits : crew?.members.find((m) => m.tag === where);
  return holder ? { holder, key, limit: where.endsWith('limits') } : null;
}

export function noteText(n) {
  const p = n.params || {};
  return t('pr_n_' + n.code, { ...p, name: n.member || '', to: p.to ? agentName(p.to) : '', mode: p.mode ? t('perm_' + p.mode) : '' });
}

/** Who proposes it and why, and what was asked for with a way to grant it. changed(): the draft was.
 *  renew(keep): read it again; `keep` what was edited, for it only got its project. */
export function proposalHead(p, draft, { changed, renew }) {
  const asked = h('ul', { class: 'cr-asked' });
  const value = (a, v) => (v === null || v === undefined ? t('or_crPermDefault') : a.field.endsWith('.permission') ? t('perm_' + v) : a.field.endsWith('.agent') ? agentName(v) : String(v));
  function row(a) {
    const at = holderOf(draft, a.field);
    if (!at) return null; // the member was removed
    const on = at.holder[at.key] === a.asked;
    const what = at.limit ? t('pr_a_limit', { name: t('or_crL_' + at.key), value: a.asked }) : t('pr_a_' + at.key, { name: at.holder.name, value: value(a, a.asked) });
    const risk = a.asked === 'yolo' ? t('pr_risk_yolo') : at.key === 'agent' ? t('pr_risk_agent') : '';
    const act = button(t(on ? 'pr_ungrant' : 'pr_grant'), () => {
      at.holder[at.key] = on ? a.granted : a.asked;
      if (at.key === 'agent') at.holder.model = on ? null : a.model || null;
      paint();
      changed();
      asked.querySelector(`[data-ask="${CSS.escape(a.field)}"] button`)?.focus();
    }, { kind: 'or-mini' });
    act.setAttribute('aria-label', t(on ? 'pr_ungrantNamed' : 'pr_grantNamed', { what }));
    return h('li', { class: on ? 'is-granted' : null, dataset: { ask: a.field } },
      h('div', null, h('strong', { text: what }), h('span', { class: 'muted', text: [on ? t('pr_granted') : t('pr_a_now', { value: value(a, at.holder[at.key]) }), risk].filter(Boolean).join(' · ') })), act);
  }
  const paint = () => asked.replaceChildren(...p.asked.map(row).filter(Boolean));
  paint();
  const stale = h('div', { class: 'or-banner is-warn cr-prop-stale', role: 'status', hidden: true }, h('span', { text: t('pr_changed') }), button(t('pr_readNew'), () => renew()));
  const homeless = p.project ? null : h('div', { class: 'or-banner is-warn cr-prop-stale' }, h('span', { text: t('pr_noProject') }),
    button(t('pr_addProject'), () => openAddProject({ folder: p.folder, onAdded: async () => { await load(); renew(true); } }), { kind: 'primary' }));
  const el = h('section', { class: 'cr-prop-head' }, stale, homeless,
    h('p', null, h('strong', { text: byLine(p) }), h('span', { class: 'muted', text: ` · ${placeOf(p)} · ${when(p.at)}` })),
    h('p', { class: 'muted', text: t('pr_nothing') }),
    p.why ? h('div', null, h('h3', { text: t('pr_why') }), h('p', { class: 'cr-prop-why', text: p.why })) : null,
    notesBox(p.notes),
    p.asked.length ? h('div', { class: 'cr-asked-box' }, h('h3', { text: t('pr_asked') }), h('p', { class: 'muted', text: t('pr_askedNote') }), asked) : null);
  const look = () => { stale.hidden = (all.get(p.id)?.version ?? p.version) === p.version; };
  const off = on('proposals', look);
  look();
  return { el, repaint: paint, destroy: off };
}

export const notesBox = (notes) => (notes?.length ? h('details', { class: 'cr-prop-notes' }, h('summary', { text: `${t('pr_notes')} (${notes.length})` }), h('ul', null, notes.map((n) => h('li', { text: noteText(n) })))) : null);
