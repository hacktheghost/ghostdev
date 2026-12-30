// "By SSH" in the form that adds a machine: the address, the checks one by one, and the key of
// a machine that ssh does not know yet, which the user compares and accepts (docs/machines.md).
import { h } from '../core/dom.js';
import { get, post } from '../core/api.js';
import { t } from '../i18n/index.js';
import { toast } from '../ui/toast.js';
import { sshText } from './model.js';

const POLL_MS = 400;

export function sshForm({ done, cancel, textOf }) {
  const address = h('input', { type: 'text', id: 'mc-ssh-address', class: 'mono', inputmode: 'url', placeholder: 'user@host:22', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off' });
  const name = h('input', { type: 'text', id: 'mc-ssh-name', maxlength: '40', autocomplete: 'off', spellcheck: 'false' });
  const field = (label, control) => h('label', { class: 'field-block' }, h('span', { class: 'field-label', text: label }), control);
  const steps = h('ol', { class: 'mc-steps', id: 'mc-steps', 'aria-label': t('mc_sshSteps'), hidden: true });
  const key = h('div', { class: 'mc-key', hidden: true });
  const alert = h('div', { class: 'form-error', role: 'alert', id: 'mc-ssh-error', hidden: true });
  const submit = h('button', { type: 'submit', class: 'btn primary', id: 'mc-ssh-submit', text: t('mc_connect') });
  const form = h('form', { class: 'mc-form', novalidate: true },
    h('p', { class: 'field-hint', text: t('mc_sshHow') }),
    field(t('mc_sshAddress'), address), field(t('mc_nameOptional'), name), steps, key, alert,
    h('div', { class: 'mc-actions' }, h('button', { type: 'button', class: 'btn', text: t('cancel'), onclick: () => { stop(); cancel(); } }), submit));

  let job = null, timer = null, drawn = '';
  function stop() {
    clearTimeout(timer);
    if (job && job.state !== 'done') post('machines/ssh/cancel', { id: job.id }).catch(() => {});
    job = null;
  }
  function say(text, detail = '') {
    alert.replaceChildren(...[h('p', { text }), detail && h('p', { class: 'mono mc-detail', text: detail })].filter(Boolean));
    alert.hidden = false;
  }
  function show(next) {
    job = next;
    const now = JSON.stringify([job.state, job.steps]);
    if (now === drawn) return;
    drawn = now;
    const running = job.state === 'running';
    submit.disabled = running || job.state === 'hostkey';
    submit.textContent = t(job.state === 'failed' ? 'mc_retry' : 'mc_connect');
    address.readOnly = name.readOnly = submit.disabled;
    steps.hidden = false;
    steps.replaceChildren(...job.steps.map((s) => h('li', { class: `mc-step is-${s.state}`, 'data-step': s.name, 'data-state': s.state },
      h('span', { class: 'mc-step-name', text: t(`mc_step_${s.name}`) }),
      h('span', { class: 'mc-step-state', text: [t(`mc_is_${s.state}`), s.state === 'done' && s.detail].filter(Boolean).join(' · ') }))));
    key.hidden = job.state !== 'hostkey';
    if (!key.hidden) {
      const { host, type, fingerprint, file } = job.hostKey;
      key.replaceChildren(h('strong', { text: t('mc_keyTitle', { host }) }), h('code', { class: 'mc-code', id: 'mc-fingerprint', text: `${type}\n${fingerprint}` }),
        h('p', { class: 'field-hint', text: t('mc_keyHow') }), h('code', { class: 'mc-code', text: 'ssh-keygen -lf /etc/ssh/ssh_host_' + type.replace(/^ssh-|-sha2-nistp\d+$/g, '') + '_key.pub' }),
        h('p', { class: 'field-hint warn', text: t('mc_keyWarn', { file }) }),
        h('div', { class: 'mc-actions' }, h('button', { type: 'button', class: 'btn', id: 'mc-key-accept', text: t('mc_keyAccept'), onclick: accept })));
    }
    if (job.state === 'failed') say(sshText(job.reason, { version: job.detail || '?', name: job.target }), job.detail);
  }
  async function follow() {
    clearTimeout(timer);
    const mine = job;
    if (!mine) return;
    if (mine.state === 'done') { toast(t('mc_added', { name: mine.machine.name })); job = null; done(); return; }
    if (mine.state !== 'running') return;
    timer = setTimeout(async () => {
      try {
        const next = await get('machines/ssh/job', { id: mine.id }, { timeout: 10000 });
        if (job?.id !== mine.id) return;
        show(next);
      } catch (e) {
        if (job?.id !== mine.id) return;
        if (e.code === 'machine.noJob') { failed(e); return; }
      }
      follow();
    }, POLL_MS);
  }
  function failed(e) {
    say(textOf(e));
    submit.disabled = address.readOnly = name.readOnly = false;
  }
  async function ask(call, body) {
    alert.hidden = true;
    submit.disabled = true;
    drawn = '';
    try { show(await post(call, body, { timeout: 15000 })); follow(); } catch (e) { failed(e); }
  }
  const accept = () => { key.hidden = true; ask('machines/ssh/accept', { id: job.id, fingerprint: job.hostKey.fingerprint }); };
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (submit.disabled) return;
    stop();
    ask('machines/ssh/add', { address: address.value, name: name.value });
  });
  return { el: form, focus: () => address.focus(), stop };
}
