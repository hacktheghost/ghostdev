// Adding a connection, or changing one. The password only travels when it was typed.
import { h } from '../core/dom.js';
import { get, post } from '../core/api.js';
import { t } from '../i18n/index.js';
import { askDialog, createDialog, dialogHead, dialogShowing, openDialog } from '../ui/dialog.js';
import { fail, sayError } from '../ui/toast.js';
import { ENGINES, PORTS } from './model.js';

const TLS = { prefer: 'db_tls_prefer', require: 'db_tls_require', verify: 'db_tls_verify', disable: 'db_tls_disable' };

// What this server cannot offer, and why.
export const missing = (engines) => [
  !engines.sqlite.available && t(engines.sqlite.reason === 'files' ? 'db_not_files' : 'db_not_sqlite'),
  !engines.mysql.available && t('db_not_mysql'),
].filter(Boolean);

/** `connection`: the one to change, or null. Resolves to the saved one, 'removed', or null. */
export function connectionDialog(ws, engines, connection) {
  if (dialogShowing('db-dialog')) return Promise.resolve(null);
  return new Promise((resolve) => {
    let answer = null;
    const offered = Object.keys(ENGINES).filter((id) => (connection ? id === connection.engine : engines[id].available));
    const text = (id, value, props = {}) => h('input', { type: 'text', id: 'db-' + id, value: value ?? '', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off', ...props });
    const block = (label, input, hint, cls = '') => h('div', { class: ('field-block ' + cls).trim() }, h('label', { class: 'field-label', for: input.id, text: t(label) }), input, hint ? h('p', { class: 'field-hint', text: t(hint) }) : null);
    const check = (id, label, hint, on) => {
      const box = h('input', { type: 'checkbox', id: 'db-' + id });
      box.checked = on;
      return { box, el: h('div', { class: 'db-check' }, h('label', { class: 'check-row' }, box, h('span', { text: t(label) })), h('p', { class: 'field-hint', text: t(hint) })) };
    };

    const engine = h('select', { id: 'db-engine', disabled: !!connection }, offered.map((id) => h('option', { value: id, text: ENGINES[id] })));
    const name = text('name', connection?.name, { maxlength: '60' });
    const files = h('datalist', { id: 'db-files' });
    const file = text('file', connection?.file, { class: 'mono', list: 'db-files' });
    const host = text('host', connection?.host ?? 'localhost');
    const port = text('port', connection?.port, { inputmode: 'numeric', maxlength: '5' });
    const database = text('database', connection?.database);
    const user = text('user', connection?.user);
    const password = text('password', '', { type: 'password', autocomplete: 'new-password', placeholder: connection?.hasPassword ? t('db_passwordKept') : '' });
    const tls = h('select', { id: 'db-tls' }, Object.entries(TLS).map(([id, key]) => h('option', { value: id, text: t(key) })));
    tls.value = connection?.tls || 'prefer';
    const writes = check('writes', 'db_writes', 'db_writesHint', !!connection?.writes);
    const agents = check('agents', 'db_agents', 'db_agentsHint', connection ? connection.agents : true);

    const forFile = h('div', { class: 'db-group' }, block('db_file', file, 'db_fileHint'), files);
    const forServer = h('div', { class: 'db-group' },
      h('div', { class: 'db-pair' }, block('db_host', host), block('db_port', port, null, 'db-port')),
      block('db_database', database), block('db_user', user), block('db_password', password, 'db_passwordHint'), block('db_tls', tls));
    const alert = h('p', { class: 'form-error', role: 'alert', hidden: true });
    const good = h('p', { class: 'db-good', role: 'status' });
    const test = h('button', { type: 'button', class: 'btn', id: 'db-test', text: t('db_test'), onclick: () => send('db/test') });
    const save = h('button', { type: 'submit', class: 'btn primary', id: 'db-save', text: t('db_save') });
    const remove = connection ? h('button', { type: 'button', class: 'btn danger', id: 'db-remove', text: t('db_remove'), onclick: drop }) : null;
    const form = h('form', { class: 'form', novalidate: true }, h('div', { class: 'form-body' },
      block('db_engine', engine), ...(connection ? [] : missing(engines).map((why) => h('p', { class: 'field-hint', text: why }))),
      block('db_name', name), forFile, forServer, writes.el, agents.el, good, alert),
    h('div', { class: 'form-actions' }, remove, h('span', { class: 'spacer' }), test, save));
    const dialog = createDialog('modal form-dialog', dialogHead(t(connection ? 'db_edit' : 'db_addTitle'), dialogProxy(), 'db-dialog-title'), form);
    // The head needs the dialog it closes, which is made with it.
    function dialogProxy() { return { close: () => dialog.close() }; }
    dialog.id = 'db-dialog';
    dialog.setAttribute('aria-labelledby', 'db-dialog-title');
    dialog.addEventListener('close', () => resolve(answer));

    function shape() {
      const isFile = engine.value === 'sqlite';
      forFile.hidden = !isFile;
      forServer.hidden = isFile;
      port.placeholder = String(PORTS[engine.value] || '');
    }
    const draft = () => {
      const base = { ws, id: connection?.id, engine: engine.value, name: name.value.trim(), writes: writes.box.checked, agents: agents.box.checked };
      if (engine.value === 'sqlite') return { ...base, name: base.name || file.value.trim().split(/[\\/]/).pop(), file: file.value.trim() };
      return { ...base, name: base.name || database.value.trim(), host: host.value.trim(), port: port.value.trim() || undefined, database: database.value.trim(), user: user.value.trim(), tls: tls.value,
        ...(password.value || !connection?.hasPassword ? { password: password.value } : {}) };
    };
    async function send(path) {
      alert.hidden = true;
      good.textContent = path === 'db/test' ? t('db_running') : '';
      test.disabled = save.disabled = true;
      try {
        const said = await post(path, draft(), { timeout: 60000 });
        if (path === 'db/save') { answer = said; dialog.close(); return; }
        good.textContent = t('db_testOk');
      } catch (e) {
        good.textContent = '';
        alert.textContent = sayError(e);
        alert.hidden = false;
        const at = { 'db.passwordAgain': password, 'db.noFile': file, 'db.outside': file, 'db.notFile': file, 'db.badHost': host, 'db.badPort': port, 'db.nameTaken': name }[e.code]
          || (e.data?.field && { name, file, host, database, user }[e.data.field]);
        if (at) at.focus();
      } finally { test.disabled = save.disabled = false; }
    }
    async function drop() {
      if (!await askDialog({ title: t('db_removeTitle', { name: connection.name }), body: t('db_removeBody'), okLabel: t('db_remove'), danger: true })) return;
      try { await post('db/remove', { ws, id: connection.id }); answer = 'removed'; dialog.close(); } catch (e) { fail(e); }
    }
    engine.addEventListener('change', shape);
    form.addEventListener('submit', (e) => { e.preventDefault(); send('db/save'); });
    shape();
    openDialog(dialog);
    (connection ? name : engine).focus({ preventScroll: true });
    if (offered.includes('sqlite')) {
      get('db/files', { ws }, { timeout: 15000 }).then((r) => {
        files.replaceChildren(...r.files.map((path) => h('option', { value: path })));
        if (!connection && !file.value && r.files.length) file.value = r.files[0];
      }).catch(() => {});
    }
  });
}
