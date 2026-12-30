// The machine model without DOM or strings: this VM and the node under it, which metrics are
// in trouble, and the fullest resource. The bar and the panel both read it (topbar/status.js).

export const percent = (o) => (o && o.total ? Math.round((o.used / o.total) * 100) : 0);
// The same thresholds and colours as the usage limits: 65% mid, 85% high.
export const level = (pct) => (pct >= 85 ? 'high' : pct >= 65 ? 'mid' : '');
export const metrics = (n) => [['cpu', n.cpu ?? 0], ['mem', percent(n.mem)], ['disk', percent(n.disk)]];

// The unified model the server sends; the old ct/host fields still fill it on an older server.
export function machineOf(s) {
  if (!s) return null;
  if (s.machine) return s.machine;
  return { vm: Object.assign({ label: s.label }, s.ct), node: s.host && !s.host.error ? s.host : null, constraint: null, at: s.ts };
}

// The metrics in trouble (mid or high), of the VM and the node: what a phone shows in the bar.
export function troubleOf(m) {
  return [m.vm, m.node].filter(Boolean).flatMap((n) => metrics(n).filter(([, pct]) => level(pct)));
}
// The worst of them, and whose it is: { key, pct, scope: 'vm' | 'node' }, or null while all is
// calm. `only` 'node' leaves this VM out: its own meters are in the bar.
export function worstTrouble(m, only) {
  const of = (scope, n) => (n && (!only || only === scope) ? metrics(n).map(([key, pct]) => ({ key, pct, scope })) : []);
  return [...of('vm', m.vm), ...of('node', m.node)].filter((x) => level(x.pct)).reduce((a, b) => (!a || b.pct > a.pct ? b : a), null);
}

export const worstOf = (m) => Math.max(0, ...[m.vm, m.node].filter(Boolean).flatMap((n) => metrics(n).map(([, pct]) => pct || 0)));