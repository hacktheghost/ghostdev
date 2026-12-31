// The address and secret of a webhook automation. The server gives the secret once, when it is
// made or replaced, so this dialog is the only place it is ever on screen.
import { h, icon, iconButton } from '../core/dom.js';
import { post } from '../core/api.js';
import { t } from '../i18n/index.js';
import { askDialog, createDialog, openDialog } from '../ui/dialog.js';
import { copyWithToast } from '../ui/clipboard.js';
import { hookAddress } from './model.js';
import { stateBlock, whenFull } from './ui.js';
import { errorText } from './text.js';

const describe = (id, renew) => post('automations/webhook/secret', renew ? { id, renew: true } : { id }, { timeout: 15000 });

// A value to copy: read-only, selected on focus, with a button beside it.
function copyRow(label, value, { secret = false } = {}) {
  const input = h('input', { type: 'text', class: 'mono', readonly: true, spellcheck: 'false', 'aria-label': label });
  input.value = value;
  input.addEventListener('focus', () => input.select());
  const copy = h('button', { type: 'button', class: 'btn', onclick: () => copyWithToast(value) }, icon('copy'), h('span', { text: t('copy') }));
  return h('div', { class: 'field-block' + (secret ? ' or-hook-secret' : '') }, h('span', { class: 'field-label', text: label }), h('div', { class: 'or-hook-copy' }, input, copy));
}

export function openWebhook(automation) {
  const body = h('div', { class: 'or-hook-body' });
  const close = () => dialog.close();
  const dialog = createDialog('modal or-hook',
    h('div', { class: 'dialog-head' }, h('h2', { id: 'or-hook-title', text: t('or_whTitle', { name: automation.name }) }), iconButton('x', t('close'), close)),
    body,
    h('div', { class: 'form-actions' }, h('span', { class: 'spacer' }), h('button', { type: 'button', class: 'btn primary', text: t('or_whDone'), onclick: close })));
  dialog.setAttribute('aria-labelledby', 'or-hook-title');

  function show(hook) {
    const signature = hook.auth === 'signature';
    const secret = hook.secret
      ? [copyRow(t('or_whSecret'), hook.secret, { secret: true }), h('p', { class: 'field-hint warn', role: 'status', text: t('or_whSecretOnce') })]
      : [h('div', { class: 'field-block' }, h('span', { class: 'field-label', text: t('or_whSecret') }),
        h('p', { class: 'or-hook-kept', text: hook.secretAt ? t('or_whSecretKept', { date: whenFull(hook.secretAt) }) : t('or_whSecretKeptOld') }))];
    const replace = h('button', { type: 'button', class: 'btn', onclick: renew }, icon('refresh'), h('span', { text: t('or_whReplace') }));
    body.replaceChildren(
      copyRow(t('or_whAddress'), hookAddress(hook.path, document.baseURI)),
      h('p', { class: 'field-hint', text: t('or_whAddressHint') }),
      ...secret,
      h('div', { class: 'or-hook-row' }, replace),
      h('div', { class: 'field-block' }, h('span', { class: 'field-label', text: t('or_whHow') }),
        h('p', { class: 'or-hook-how' }, t(signature ? 'or_whHowSignature' : 'or_whHowToken'), ' ', h('code', { text: signature ? hook.header + ': sha256=<hex>' : hook.header + ': <secret>' }))),
      h('p', { class: 'field-hint', text: t('or_whLimits', { kb: Math.round(hook.maxBytes / 1024), n: hook.perMinute }) }),
      h('p', { class: 'field-hint warn', text: t('or_untrusted') }));
  }

  async function renew() {
    const ok = await askDialog({ title: t('or_whReplaceTitle'), body: t('or_whReplaceBody'), okLabel: t('or_whReplace'), danger: true });
    if (!ok) return;
    await load(true);
  }

  async function load(replace) {
    body.replaceChildren(stateBlock(t('git_loading'), { kind: 'loading' }));
    try { show(await describe(automation.id, replace)); }
    catch (e) {
      body.replaceChildren(stateBlock(errorText(e), { kind: 'error', actions: [h('button', { type: 'button', class: 'btn', text: t('git_retry'), onclick: () => load(replace) })] }));
    }
  }

  openDialog(dialog);
  load(false);
  return dialog;
}
