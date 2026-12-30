// What the check before an installation, and the card after it, say. No DOM: tested with node.

// 'npm-user' -> 'npm_user', as in the keys of setup-i18n.js.
export const methodKey = (prefix, method) => `as_${prefix}_${method.replace(/-/g, '_')}`;

// The sentence for a cause: { key, vars }. Some say more when the details are known.
export function causeText(cause, params = {}, has = () => true) {
  if (cause === 'permission' && params.path) return { key: 'as_c_permission_path', vars: params };
  if (cause === 'engine' && params.need && params.have) return { key: 'as_c_engine_have', vars: { ...params, need: atLeast(params.need) } };
  const key = 'as_c_' + cause;
  return has(key) ? { key, vars: params } : { key: 'as_c_unknown', vars: {} };
}

// ">=22.0.0" as people write it: "22 or newer" needs words, so "22+" it is.
export const atLeast = (range) => {
  const m = /^(?:>=\s*)?v?(\d+)((?:\.\d+)*)$/.exec(String(range || '').trim());
  return m ? m[1] + m[2].replace(/(\.0)+$/, '') + '+' : String(range || '');
};

export function findingText({ code, params }) {
  return { key: 'as_f_' + code, vars: params.need !== undefined && /^node/.test(code) ? { ...params, need: atLeast(params.need) } : params };
}

// The findings in the groups the dialog shows, in order; empty groups are left out.
export function groups(plan) {
  const of = (test) => plan.findings.filter(test);
  return [
    { id: 'blocked', findings: of((f) => f.level === 'block') },
    { id: 'solved', findings: of((f) => f.solved) },
    { id: 'notes', findings: of((f) => f.level !== 'block' && !f.solved) },
  ].filter((g) => g.findings.length);
}

// The buttons of a failure, the one to press first in front: ways that may work, then the same again.
export function remedies(run) {
  const retry = { method: run.method, again: true };
  const others = run.others.slice(0, 2).map((method) => ({ method, again: false }));
  // Another way does not help when nothing was wrong with this one.
  const same = ['network', 'checksum', 'busy', 'noSpace', 'cancelled', 'killed'].includes(run.cause);
  return same ? [retry, ...others] : [...others, retry];
}

const mb = (bytes) => (bytes < 1e7 ? (bytes / 1e6).toFixed(1) : String(Math.round(bytes / 1e6)));
export const progressOf = (runtime) => ({
  key: runtime.status === 'verifying' ? 'as_nodeVerifying' : runtime.status === 'unpacking' ? 'as_nodeUnpacking' : runtime.total ? 'as_nodeDownloading' : 'as_nodeStarting',
  vars: { done: mb(runtime.received), total: mb(runtime.total) },
  value: runtime.status === 'downloading' && runtime.total ? runtime.received / runtime.total : null,
});

export const downloading = (runtime) => ['downloading', 'verifying', 'unpacking'].includes(runtime?.status);
