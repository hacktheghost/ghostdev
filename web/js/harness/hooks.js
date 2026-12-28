// Hooks: the list by event, turning them all off, and a form that becomes hook.* operations.
import { h } from '../core/dom.js';
import { t } from '../i18n/index.js';
import { askDialog } from '../ui/dialog.js';
import { toast } from '../ui/toast.js';
import * as model from './model.js';
import { button, check, errorText, field, input, problemList, rowsEditor, scopeChip, select, stateNote } from './text.js';

const matcherText = (matcher) => matcher || t('hn_every');
const describe = (app, hook) => `${hook.event}${hook.matcher ? ` (${hook.matcher})` : ''}: ${app.markers.show(hook.summary || '')}`;

const changed = () => Object.assign(new Error(), { data: { code: 'harness.changed' } });

async function handlerOf(app, hook, file) {
  const read = await app.api.file(hook.source);
  if (read.hash !== file?.hash) {
    app.refresh();
    throw changed();
  }
  const group = JSON.parse(read.content.replace(/^\ufeff/, '') || '{}').hooks?.[hook.event]?.[hook.group];
  const handler = group?.hooks?.[hook.index];
  if (!handler) throw Object.assign(new Error(), { data: { code: 'harness.hook-missing' } });
  return handler;
}

async function patchSafely(app, change) {
  try { return await app.patch(change); } catch (e) { toast(errorText(e), 'error'); return false; }
}

export function hooksView(app) {
  const el = h('div', { class: 'hn-view' });

  // The entry as the list showed it: a file that moved on since then is reloaded instead,
  // so an index never points at another hook.
  async function removeHook(hook) {
    let handler;
    const file = app.settingsFile(hook.source);
    try {
      handler = await handlerOf(app, hook, file);
    } catch (e) {
      toast(errorText(e), 'error');
      return;
    }
    const relocate = (content) => {
      const found = model.findHook(content, hook.event, hook.matcher, handler);
      return found.length === 1 ? [{ op: 'hook.remove', event: hook.event, ...found[0] }] : null;
    };
    const ok = await patchSafely(app, {
      path: hook.source, hash: file.hash, ops: [{ op: 'hook.remove', event: hook.event, group: hook.group, index: hook.index }],
      facts: [{ code: 'hookStop', value: describe(app, hook) }], okLabel: t('hn_remove'), title: t('hn_removeHookTitle'), relocate,
    });
    if (ok === true) el.querySelector('button')?.focus();
  }

  function toggle(file, on, box) {
    const hooks = app.data().hooks;
    patchSafely(app, {
      path: file.path, hash: file.hash, ops: [{ op: 'hooks.disableAll', value: on ? true : null }],
      facts: [{ code: on ? 'hooksOff' : 'hooksOn', value: '' }],
      extra: hooks.map((hook) => ({ code: on ? 'hookStop' : 'hookRun', value: describe(app, hook) })),
    }).then((ok) => { if (ok !== true) box.checked = !on; });
  }

  function card(hook) {
    const summary = app.markers.show(hook.summary || '');
    return h('article', { class: 'hn-card' + (hook.disabled ? ' is-off' : ''), 'aria-label': `${hook.event} ${matcherText(hook.matcher)}` },
      h('div', { class: 'hn-card-head' },
        h('strong', { class: 'mono', text: matcherText(hook.matcher) }),
        h('span', { class: 'chip', text: hook.type }),
        hook.disabled ? h('span', { class: 'chip warn', text: t('hn_off') }) : null,
        hook.async ? h('span', { class: 'chip', text: t('hn_async') }) : null,
        h('span', { class: 'spacer' }),
        hook.writable ? button(t('hn_edit'), () => app.go({ type: 'hook-form', hook, key: 'hook:' + hook.id }), { kind: 'hn-mini' }) : null,
        hook.writable ? button(t('hn_remove'), () => removeHook(hook), { kind: 'hn-mini danger' }) : null),
      h('pre', { class: 'hn-code', text: summary }),
      h('div', { class: 'hn-card-foot' }, h('button', { type: 'button', class: 'hn-link mono', text: hook.source, onclick: () => app.go({ type: 'doc', path: hook.source }) }), scopeChip(hook.scope)),
      problemList(hook.problems));
  }

  function paint() {
    const data = app.data();
    const targets = app.writableSettings();
    const head = app.head(t('hn_s_hooks'), { actions: targets.length ? [button(t('hn_addHook'), () => app.go({ type: 'hook-form', hook: null, key: 'hook:new' }), { icon: 'plus' })] : [] });
    const toggles = targets.filter((f) => f.exists).map((file) => check(t('hn_disableAll', { path: file.path }),
      file.problems.some((p) => p.code === 'hooks-disabled'), (on, box) => toggle(file, on, box)));
    const events = [...new Set(data.hooks.map((x) => x.event))];
    const groups = events.map((event) => h('section', { class: 'hn-group' }, h('h3', { class: 'mono', text: event }), data.hooks.filter((x) => x.event === event).map(card)));
    el.replaceChildren(head, h('div', { class: 'hn-body' }, toggles.length ? h('div', { class: 'hn-toggles' }, toggles) : null,
      groups.length ? groups : stateNote(t('hn_noHooks'))));
  }

  paint();
  return { el, update: paint };
}

const blank = () => ({
  event: 'PreToolUse', matcher: '', type: 'command', command: '', args: '', url: '', headers: [], allowedEnvVars: '',
  server: '', tool: '', input: [], prompt: '', model: '', timeout: '', async: false, statusMessage: '', if: '',
});

function fromHandler(handler, event, matcher) {
  const text = (value) => (typeof value === 'string' ? value : JSON.stringify(value));
  return {
    ...blank(), event, matcher,
    type: handler.type || 'command', command: handler.command || '', args: (handler.args || []).join('\n'), url: handler.url || '',
    headers: Object.entries(handler.headers || {}).map(([key, value]) => ({ key, value: '', kept: true, original: value })),
    allowedEnvVars: (handler.allowedEnvVars || []).join('\n'), server: handler.server || '', tool: handler.tool || '',
    input: Object.entries(handler.input || {}).map(([key, value]) => ({ key, value: text(value), original: value, originalText: text(value) })),
    prompt: handler.prompt || '', model: handler.model || '', timeout: handler.timeout ?? '', async: !!handler.async,
    statusMessage: handler.statusMessage || '', if: handler.if || '',
  };
}

const fileOption = (file) => [file.path, t(file.scope === 'user' ? 'hn_fileUser' : file.scope === 'local' ? 'hn_fileLocal' : 'hn_fileShared', { path: file.path })];

export function hookForm(app, sel) {
  const el = h('div', { class: 'hn-view' });
  const hook = sel.hook;
  let form = app.state.form?.key === sel.key ? app.state.form : null;
  if (!form) {
    const targets = app.writableSettings();
    const path = hook ? hook.source : (targets.find((f) => f.scope === 'local') || targets[0])?.path;
    form = app.state.form = { key: sel.key, path, f: blank(), original: null, originalMatcher: '', hash: app.settingsFile(path)?.hash ?? null, loading: !!hook, dirty: false, error: null };
  }

  const touched = () => { form.dirty = true; app.dirtyChanged(); };
  const set = (key, value) => { form.f[key] = value; touched(); };

  async function load() {
    try {
      const handler = await handlerOf(app, hook, app.settingsFile(hook.source));
      const matcher = hook.matcher || '';
      Object.assign(form, { original: handler, originalMatcher: matcher, hash: app.settingsFile(hook.source).hash, loading: false });
      form.f = fromHandler(app.markers.showAll(handler), hook.event, app.markers.show(matcher));
      form.initial = structuredClone(form.f);
    } catch (e) {
      Object.assign(form, { loading: false, error: errorText(e), broken: true });
    }
    paint();
  }

  async function submit() {
    const clean = app.markers.hideAll(form.f);
    const next = model.handlerFromForm(clean);
    const event = clean.event;
    const typed = model.NO_MATCHER.has(event) ? '' : clean.matcher;
    const matcher = hook && typed === form.originalMatcher ? typed : typed.trim();
    let ops;
    if (!hook) ops = [{ op: 'hook.add', event, ...(matcher ? { matcher } : {}), hook: next }];
    else {
      const patch = model.hookPatch(model.handlerFromForm(app.markers.hideAll(form.initial)), next);
      const moved = matcher !== form.originalMatcher;
      if (!Object.keys(patch).length && !moved) { done(); return; }
      ops = [{ op: 'hook.replace', event, group: hook.group, index: hook.index, ...(moved ? { matcher: matcher || null } : {}), hook: patch }];
    }
    const shown = app.markers.showAll(next);
    const facts = [{ code: 'hookRun', value: `${event}${matcher ? ` (${matcher})` : ''}: ${model.handlerText(shown)}` }];
    const extra = [];
    if (next.headers) extra.push({ code: 'headerNames', value: Object.keys(next.headers).join(', ') });
    if (next.allowedEnvVars) extra.push({ code: 'envNames', value: next.allowedEnvVars.join(', ') });
    const relocate = hook ? (content) => {
      const found = model.findHook(content, event, form.originalMatcher, form.original);
      return found.length === 1 ? [{ ...ops[0], ...found[0] }] : null;
    } : null;
    try {
      const ok = await app.patch({ path: form.path, hash: form.hash, ops, facts, extra, okLabel: t(hook ? 'hn_confirmSave' : 'hn_add'), relocate });
      if (ok) done();
    } catch (e) {
      form.error = errorText(e);
      paint();
    }
  }

  function done() {
    app.closeForm();
    app.go({ type: 'hooks' });
  }

  const cancel = async () => {
    if (form.dirty && !await askDialog({ title: t('hn_discardTitle'), okLabel: t('hn_discard'), danger: true })) return;
    done();
  };

  function typeFields() {
    const f = form.f;
    if (f.type === 'command') {
      return [field(t('hn_commandField'), input(f.command, (v) => set('command', v), { rows: '2', class: 'mono' })),
        field(t('hn_args'), input(f.args, (v) => set('args', v), { rows: '2', class: 'mono' })),
        check(t('hn_async'), f.async, (on) => set('async', on))];
    }
    if (f.type === 'http') {
      return [field(t('hn_url'), input(f.url, (v) => set('url', v), { class: 'mono' })),
        rowsEditor(t('hn_headers'), f.headers, { secret: true, onChange: touched }),
        field(t('hn_allowedEnv'), input(f.allowedEnvVars, (v) => set('allowedEnvVars', v), { rows: '2', class: 'mono' }))];
    }
    if (f.type === 'mcp_tool') {
      return [field(t('hn_mcpServer'), input(f.server, (v) => set('server', v), { class: 'mono' })),
        field(t('hn_tool'), input(f.tool, (v) => set('tool', v), { class: 'mono' })),
        rowsEditor(t('hn_input'), f.input, { onChange: touched })];
    }
    return [field(t('hn_prompt'), input(f.prompt, (v) => set('prompt', v), { rows: '5' })),
      field(t('hn_modelField'), input(f.model, (v) => set('model', v), { class: 'mono' }))];
  }

  function paint() {
    const head = app.head(t(hook ? 'hn_editHook' : 'hn_addHook'), {});
    if (form.loading || form.broken) {
      el.replaceChildren(head, h('div', { class: 'hn-body' }, stateNote(form.loading ? t('hn_loading') : form.error, form.broken ? button(t('cancel'), done) : null)));
      return;
    }
    const f = form.f;
    const targets = app.writableSettings().map(fileOption);
    const fileSelect = select(targets, form.path, (v) => { form.path = v; form.hash = app.settingsFile(v)?.hash ?? null; touched(); });
    fileSelect.disabled = !!hook;
    const eventSelect = select(model.HOOK_EVENTS.concat(model.HOOK_EVENTS.includes(f.event) ? [] : [f.event]).map((e) => [e, e]), f.event, (v) => { set('event', v); paint(); });
    eventSelect.disabled = !!hook;
    const noMatcher = model.NO_MATCHER.has(f.event);
    const matcher = input(noMatcher ? '' : f.matcher, (v) => set('matcher', v), { class: 'mono', placeholder: noMatcher ? '' : 'Bash, Edit|Write' });
    matcher.disabled = noMatcher;
    const more = h('details', { class: 'hn-more' },
      h('summary', { text: t('hn_more') }),
      field(t('hn_timeoutS'), input(String(f.timeout), (v) => set('timeout', v), { type: 'number', min: '1' })),
      field(t('hn_statusMessage'), input(f.statusMessage, (v) => set('statusMessage', v))),
      model.IF_EVENTS.has(f.event) ? field(t('hn_ifField'), input(f.if, (v) => set('if', v), { class: 'mono', placeholder: 'Bash(git *)' })) : null);
    more.open = !!(f.timeout || f.statusMessage || f.if);
    const node = h('form', { class: 'hn-form' },
      field(t('hn_file'), fileSelect),
      field(t('hn_event'), eventSelect),
      field(t('hn_matcher'), matcher, t(noMatcher ? 'hn_noMatcher' : 'hn_matcherHint')),
      field(t('hn_type'), select(model.HOOK_TYPES.map((x) => [x, x]), f.type, (v) => { set('type', v); paint(); node.isConnected || el.querySelector('select')?.focus(); })),
      typeFields(),
      more,
      form.error ? h('p', { class: 'form-error', role: 'alert', text: form.error }) : null,
      h('div', { class: 'form-actions' }, button(t('cancel'), cancel), button(t(hook ? 'hn_confirmSave' : 'hn_add'), () => {}, { kind: 'primary', type: 'submit' })));
    node.addEventListener('submit', (e) => { e.preventDefault(); form.error = null; submit(); });
    const focused = el.contains(document.activeElement) ? [...el.querySelectorAll('select, input, textarea')].indexOf(document.activeElement) : -1;
    el.replaceChildren(head, h('div', { class: 'hn-body' }, node));
    if (focused >= 0) el.querySelectorAll('select, input, textarea')[focused]?.focus();
  }

  if (form.loading) load();
  paint();
  return { el, update: () => {}, cancel };
}
