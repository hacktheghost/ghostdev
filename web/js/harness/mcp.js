// MCP servers: where each comes from, whether it is used and approved, and a form for the ones
// in .mcp.json that becomes mcp.* operations. Stored env and header values never come back.
import { h } from '../core/dom.js';
import { t } from '../i18n/index.js';
import { askDialog } from '../ui/dialog.js';
import { toast } from '../ui/toast.js';
import * as model from './model.js';
import { button, check, errorText, field, input, problemList, rowsEditor, scopeChip, scopeName, select, stateNote } from './text.js';

const APPROVAL = '.claude/settings.local.json';
const mcpFile = (app) => app.data().settings.find((f) => f.kind === 'mcp');

async function patchSafely(app, change) {
  try { return await app.patch(change); } catch (e) { toast(errorText(e), 'error'); return false; }
}

export function mcpView(app) {
  const el = h('div', { class: 'hn-view' });

  const summary = (server) => app.markers.show(model.serverText(server));

  function approve(server, value, box) {
    const local = app.settingsFile(APPROVAL);
    const facts = value === 'approved' ? [{ code: 'mcpApprove', value: `${server.name}: ${summary(server)}` }]
      : server.approval === 'rejected' ? [{ code: 'mcpUnreject', value: server.name }] : [];
    patchSafely(app, { path: APPROVAL, hash: local?.hash ?? null, ops: [{ op: 'mcp.approval', name: server.name, value }], facts })
      .then((ok) => { if (ok !== true) box.value = server.approval === 'pending' ? 'ask' : server.approval; });
  }

  async function remove(server) {
    const file = mcpFile(app);
    if (!await askDialog({ title: t('hn_removeServerTitle', { name: server.name }), body: file.path, okLabel: t('hn_remove'), danger: true })) return;
    patchSafely(app, { path: file.path, hash: file.hash ?? null, ops: [{ op: 'mcp.remove', name: server.name }] });
  }

  const values = (label, map) => {
    const entries = Object.entries(map || {});
    if (!entries.length) return null;
    return h('div', { class: 'hn-meta-line' }, h('span', { class: 'hn-meta-label', text: label }),
      h('span', { class: 'hn-chips' }, entries.map(([key, v]) => h('span', { class: 'chip mono', text: `${key}: ${v.ref ? `\${${v.ref}}` : t('hn_set')}` }))));
  };

  function card(server) {
    const canApprove = server.approval !== undefined && app.settingsFile(APPROVAL)?.writable;
    let approval = null;
    if (canApprove) {
      approval = select([['approved', t('hn_ap_approved')], ['rejected', t('hn_ap_rejected')], ['ask', t('hn_ap_ask')]],
        server.approval === 'pending' ? 'ask' : server.approval, (v) => approve(server, v, approval), { 'aria-label': t('hn_approval', { name: server.name }) });
    }
    return h('article', { class: 'hn-card' + (!server.effective ? ' is-off' : ''), 'aria-label': server.name },
      h('div', { class: 'hn-card-head' },
        h('strong', { class: 'mono', text: server.name }),
        h('span', { class: 'chip', text: server.transport }),
        scopeChip(server.scope),
        server.disabled ? h('span', { class: 'chip warn', text: t('hn_off') }) : null,
        h('span', { class: 'spacer' }),
        approval,
        server.editable ? button(t('hn_edit'), () => app.go({ type: 'mcp-form', server, key: 'mcp:' + server.name }), { kind: 'hn-mini' }) : null,
        server.editable ? button(t('hn_remove'), () => remove(server), { kind: 'hn-mini danger' }) : null),
      h('pre', { class: 'hn-code', text: summary(server) }),
      values(t('hn_env'), server.env),
      values(t('hn_headers'), server.headers),
      server.shadowedBy ? h('p', { class: 'hn-note', text: t('hn_shadowedBy', { scope: scopeName(server.shadowedBy) }) }) : null,
      !server.editable && server.source === '~/.claude.json' ? h('p', { class: 'hn-note', text: t('hn_inClaudeJson') }) : null,
      h('div', { class: 'hn-card-foot' }, h('span', { class: 'mono', text: server.source })),
      problemList(server.problems));
  }

  function paint() {
    const data = app.data();
    const file = mcpFile(app);
    const head = app.head(t('hn_s_mcp'), { actions: file?.writable ? [button(t('hn_addServer'), () => app.go({ type: 'mcp-form', server: null, key: 'mcp:new' }), { icon: 'plus' })] : [] });
    el.replaceChildren(head, h('div', { class: 'hn-body' }, data.mcp.length ? data.mcp.map(card) : stateNote(t('hn_noServers'))));
  }

  paint();
  return { el, update: paint };
}

export function mcpForm(app, sel) {
  const el = h('div', { class: 'hn-view' });
  const before = sel.server;
  let form = app.state.form?.key === sel.key ? app.state.form : null;
  if (!form) {
    const show = app.markers.show;
    const kept = (map) => Object.entries(map || {}).map(([key, v]) => ({ key, value: '', kept: true, ref: v.ref }));
    form = app.state.form = {
      key: sel.key, name: before?.name || '', hash: mcpFile(app)?.hash ?? null, dirty: false, error: null,
      f: {
        transport: before?.transport || 'stdio', command: show(before?.command || ''), args: (before?.args || []).map(show).join('\n'),
        url: show(before?.url || ''), env: kept(before?.env), headers: kept(before?.headers),
        timeout: before?.timeout ?? '', alwaysLoad: !!before?.alwaysLoad,
      },
    };
  }
  const touched = () => { form.dirty = true; app.dirtyChanged(); };
  const set = (key, value) => { form.f[key] = value; touched(); };

  const done = () => { app.closeForm(); app.go({ type: 'mcp' }); };
  const cancel = async () => {
    if (form.dirty && !await askDialog({ title: t('hn_discardTitle'), okLabel: t('hn_discard'), danger: true })) return;
    done();
  };

  async function submit() {
    const name = form.name.trim();
    const f = form.f;
    const server = model.serverFromForm(before, f, app.markers);
    if (before && !Object.keys(server).length) { done(); return; }
    const stdio = f.transport === 'stdio';
    const facts = [{ code: stdio ? 'start' : 'connect', value: `${name}: ${stdio ? [f.command.trim(), ...model.lines(f.args)].join(' ') : f.url.trim()}` }];
    const rows = (stdio ? f.env : f.headers).map((r) => r.key.trim()).filter(Boolean);
    const extra = rows.length ? [{ code: stdio ? 'envNames' : 'headerNames', value: rows.join(', ') }] : [];
    try {
      const ok = await app.patch({ path: mcpFile(app)?.path || '.mcp.json', hash: form.hash, ops: [{ op: 'mcp.set', name, server }], facts, extra, okLabel: t(before ? 'hn_confirmSave' : 'hn_add') });
      if (ok) done();
    } catch (e) {
      form.error = errorText(e);
      paint();
    }
  }

  function paint() {
    const f = form.f;
    const stdio = f.transport === 'stdio';
    const head = app.head(before ? t('hn_editServer', { name: before.name }) : t('hn_addServer'), {});
    const name = input(form.name, (v) => { form.name = v; touched(); }, { class: 'mono', required: true, maxlength: '64', pattern: '[A-Za-z0-9_\\-]{1,64}' });
    name.readOnly = !!before;
    const transports = ['stdio', 'http', 'sse', 'ws'];
    const node = h('form', { class: 'hn-form' },
      field(t('hn_name'), name),
      field(t('hn_transport'), select(transports.map((x) => [x, x]), f.transport, (v) => { set('transport', v); paint(); el.querySelectorAll('select')[0]?.focus(); })),
      stdio ? [field(t('hn_commandField'), input(f.command, (v) => set('command', v), { class: 'mono', required: true })),
        field(t('hn_args'), input(f.args, (v) => set('args', v), { rows: '3', class: 'mono' })),
        rowsEditor(t('hn_env'), f.env, { secret: true, onChange: touched })]
        : [field(t('hn_url'), input(f.url, (v) => set('url', v), { class: 'mono', required: true })),
          rowsEditor(t('hn_headers'), f.headers, { secret: true, onChange: touched })],
      field(t('hn_timeoutMs'), input(String(f.timeout), (v) => set('timeout', v), { type: 'number', min: '1' })),
      check(t('hn_alwaysLoad'), f.alwaysLoad, (on) => set('alwaysLoad', on)),
      form.error ? h('p', { class: 'form-error', role: 'alert', text: form.error }) : null,
      h('div', { class: 'form-actions' }, button(t('cancel'), cancel), button(t(before ? 'hn_confirmSave' : 'hn_add'), () => {}, { kind: 'primary', type: 'submit' })));
    node.addEventListener('submit', (e) => { e.preventDefault(); form.error = null; submit(); });
    el.replaceChildren(head, h('div', { class: 'hn-body' }, node));
  }

  paint();
  return { el, update: () => {}, cancel };
}
