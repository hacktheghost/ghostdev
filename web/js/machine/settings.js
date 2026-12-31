// Settings, Machine: whether the guard acts, how many heavy commands at a time, when each level
// begins, and what this system really offers as protection.
import { h, setText } from '../core/dom.js';
import { has, onLang, t } from '../i18n/index.js';
import { registerSection } from '../settings/surface.js';
import { fail, toast } from '../ui/toast.js';
import * as data from './data.js';
import { limitsPatch } from './model.js';

const MB_PER_GB = 1024;
const GROUPS = [
  ['ma_setMem', ['memWarning', 'memContain', 'memEmergency'], MB_PER_GB, '0.1'],
  ['ma_setLoad', ['loadWarning', 'loadContain', 'loadEmergency'], 1, '0.1'],
  ['ma_setDisk', ['diskWarning', 'diskContain'], MB_PER_GB, '0.1'],
];
const LEVEL = ['warning', 'contain', 'emergency'];
const round = (n) => Math.round(n * 100) / 100;

let box = null;

export function protectionLines(p) {
  return [
    t(p.limits ? 'ma_pScope' : 'ma_pNoScope') + (!p.limits && has('ma_why_' + p.why) ? ' ' + t('ma_why_' + p.why) : ''),
    t(p.freeze === 'none' ? 'ma_pNoFreeze' : 'ma_pFreeze'),
    p.oom ? t('ma_pOom') + (p.oom.server < 0 ? ' ' + t('ma_pOomServer', { n: p.oom.server }) : '') : null,
  ].filter(Boolean);
}

function render() {
  const m = data.data.view;
  if (!box || !m) return;
  const save = async (change) => {
    try { await data.configure(change); toast(t('ma_saved')); } catch (e) { fail(e); }
    render();
  };
  const name = (title, hint) => h('span', {}, h('span', { text: t(title) }), h('small', { text: t(hint) }));
  const mode = h('select', { id: 'set-guard', disabled: m.locked, onchange: () => save({ mode: mode.value }) }, ['on', 'watch', 'off'].map((v) => h('option', { value: v, text: t({ on: 'ma_modeOn', watch: 'ma_modeWatch', off: 'ma_modeOff' }[v]) })));
  mode.value = m.mode;
  const slots = h('select', { id: 'set-heavy', disabled: m.locked, onchange: () => save({ heavySlots: Number(slots.value) }) }, [1, 2, 3, 4, 6, 8].concat([1, 2, 3, 4, 6, 8].includes(m.jobs.slots) ? [] : [m.jobs.slots]).map((n) => h('option', { value: String(n), text: String(n) })));
  slots.value = String(m.jobs.slots);
  const rows = [
    h('label', { class: 'field' }, name('ma_setMode', 'ma_setModeHint'), mode),
    m.locked ? h('p', { class: 'note', text: t('ma_e_locked') }) : null,
    h('label', { class: 'field' }, name('ma_setSlots', 'ma_setSlotsHint'), slots),
  ];
  if (m.limits && !m.locked) {
    const inputs = new Map();
    const table = h('div', { class: 'ma-limits' }, GROUPS.map(([title, keys, unit, step]) => h('fieldset', {}, h('legend', { text: t(title) }), keys.map((key, i) => {
      const input = h('input', { type: 'number', step, min: '0', inputmode: 'decimal', value: String(round(m.limits[key] / unit)) });
      inputs.set(key, { input, unit, was: input.value });
      return h('label', {}, h('span', { text: t('ma_l_' + LEVEL[i]) }), input);
    }))));
    rows.push(h('form', { class: 'ma-form', onsubmit: (e) => {
      e.preventDefault();
      // An untouched field keeps its exact value: what is shown is rounded.
      save({ limits: limitsPatch(Object.fromEntries([...inputs].map(([key, f]) => [key, f.input.value === f.was ? m.limits[key] : Math.round(Number(f.input.value) * f.unit * 100) / 100])), m.defaults) });
    } }, h('p', { class: 'field-hint', text: t('ma_setLimitsHint') }), table, h('div', { class: 'ma-form-acts' },
      h('button', { type: 'button', class: 'btn', text: t('ma_setReset'), onclick: () => save({ limits: Object.fromEntries([...inputs.keys()].map((key) => [key, null])) }) }),
      h('button', { type: 'submit', class: 'btn primary', text: t('ma_setSave') }))));
  }
  rows.push(h('div', { class: 'ma-prot' }, h('h4', { text: t('ma_prot') }), h('ul', {}, protectionLines(m.protection).map((text) => h('li', { text })))));
  box.replaceChildren(...rows.filter(Boolean));
}

export function initSettings(when) {
  registerSection({
    id: 'machine', title: 'ma_set', icon: 'gauge', order: 65, when,
    build: (body) => { box = h('div', { class: 'ma-set' }, h('p', { class: 'muted', text: t('loading') })); body.append(box); },
    shown: () => data.readView().then(render, (e) => { setText(box, e.message); }),
  });
  onLang(render);
}
