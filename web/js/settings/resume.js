// What happens to sessions that are not running: resume everything when the server starts, and
// put idle agents to sleep. Both are the server's (GET sessions/restore/settings), off by default.
import { $, h } from '../core/dom.js';
import { get, post } from '../core/api.js';
import { duration } from '../core/format.js';
import { onLang, t } from '../i18n/index.js';
import { fail } from '../ui/toast.js';
import { addToSection, onShown } from './surface.js';

let state = null;

function paint() {
  const auto = $('set-resume-auto'), sleep = $('set-sleep');
  auto.disabled = !state || state.fixed;
  auto.checked = !!state?.auto;
  $('set-resume-fixed').hidden = !state?.fixed;
  sleep.disabled = !state;
  if (!state) return;
  sleep.replaceChildren(...state.sleepChoices.map((n) => h('option', { value: String(n), text: n ? t('sleepAfter', { time: duration(n * 60000) }) : t('sleepNever') })));
  sleep.value = String(state.sleepMinutes);
}

const load = () => get('sessions/restore/settings', null, { timeout: 8000 }).then((s) => { state = s; }, () => {}).then(paint);
async function save(change) {
  try { state = await post('sessions/restore/settings', change); } catch (e) { fail(e); }
  paint();
}

export function initResume() {
  const label = (title, hint) => h('span', {}, h('span', { 'data-i18n': title, text: t(title) }), h('small', { 'data-i18n': hint, text: t(hint) }));
  addToSection('agents',
    h('label', { class: 'field check' }, label('resumeAuto', 'resumeAutoHint'), h('input', { type: 'checkbox', id: 'set-resume-auto', disabled: true, onchange: (e) => save({ auto: e.target.checked }) })),
    h('p', { class: 'note', id: 'set-resume-fixed', hidden: true, 'data-i18n': 'resumeFixed', text: t('resumeFixed') }),
    h('label', { class: 'field' }, label('sleepIdle', 'sleepIdleHint'), h('select', { id: 'set-sleep', disabled: true, onchange: (e) => save({ sleepMinutes: Number(e.target.value) }) })));
  onShown('agents', load);
  onLang(paint);
}
