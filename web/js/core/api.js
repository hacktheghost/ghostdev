// Same-origin API client. Paths are relative to api/ ("workspaces/create"); a leading
// "/" or "api/" is accepted too.
import { t } from '../i18n/index.js';
import { mayAsk } from './role.js';

export class ApiError extends Error {
  constructor(message, status, data) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.error = message;
    this.data = data || null;
    // Endpoint specific fields (dirty, unmerged, hookOutput) stay readable on the error.
    if (data && typeof data === 'object') {
      for (const [key, value] of Object.entries(data)) if (!(key in this)) this[key] = value;
    }
  }
}

// Told of every request, by machines/index.js: { path, query, body, run(send) } for one that is
// about another machine, null for the rest.
let routeOf = () => null;
export const setRoute = (fn) => { routeOf = fn; };

export function apiUrl(path, query) {
  const other = routeOf(path, query);
  if (other) ({ path, query } = other);
  let url = 'api/' + String(path).replace(/^\/+/, '').replace(/^api\//, '');
  if (query) {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null) continue;
      if (Array.isArray(value)) value.forEach((v) => params.append(key, v));
      else params.set(key, value === true ? '1' : value === false ? '0' : String(value));
    }
    const text = params.toString();
    if (text) url += (url.includes('?') ? '&' : '?') + text;
  }
  return url;
}

// The built-in sign-in: told when the server says there is no session (any request, any time).
let unauthorized = null;
export const onUnauthorized = (fn) => { unauthorized = fn; };

const isRaw = (body) => typeof body === 'string' || body instanceof Blob || body instanceof ArrayBuffer || ArrayBuffer.isView(body);

// The server had no room for it (machine/index.js): (error) -> true when the user wants it all
// the same. Only for this machine; another one answers for itself.
let refused = null;
export const setRefused = (fn) => { refused = fn; };

export async function request(path, options = {}) {
  const other = routeOf(path, options.query, options.body);
  if (other) return other.run(() => send(other.path, { ...options, query: other.query, body: other.body }));
  try { return await send(path, options); } catch (e) {
    if (e.status !== 409 || !(await refused?.(e))) throw e;
    return send(path, { ...options, anyway: true });
  }
}

// expect: 'json' (default) rejects anything else, such as a login page served with 200.
async function send(path, { method, body, query, timeout, signal, expect = 'json', anyway } = {}) {
  const verb = method || (body !== undefined ? 'POST' : 'GET');
  // The server would refuse it: said here at once, without asking.
  if (!mayAsk(verb, path)) throw new ApiError('not allowed for your role', 403, { code: 'auth.role', params: {} });
  const headers = {};
  if (verb !== 'GET' && verb !== 'HEAD') headers['X-Ghostdev'] = '1';
  if (anyway) headers['X-Ghostdev-Start-Anyway'] = '1';
  let payload;
  if (body !== undefined) {
    if (isRaw(body)) {
      payload = body;
      headers['Content-Type'] = 'application/octet-stream';
    } else {
      payload = JSON.stringify(body);
      headers['Content-Type'] = 'application/json';
    }
  }
  let res;
  try {
    res = await fetch(apiUrl(path, query), {
      method: verb, headers, body: payload, cache: 'no-store',
      signal: signal || (timeout ? AbortSignal.timeout(timeout) : undefined),
    });
  } catch (e) {
    if (signal?.aborted) throw e;
    throw new ApiError(t('networkError'), 0);
  }
  const type = res.headers.get('content-type') || '';
  const json = type.includes('json');
  const data = json ? await res.json().catch(() => null) : await res.text().catch(() => '');
  if (!res.ok) {
    if (res.status === 403 && json && data?.code === 'auth.notAdded') unauthorized?.(); // removed while the page was open
    if (res.status === 401 && json && ['auth.required', 'auth.proxyRequired'].includes(data?.code)) unauthorized?.();
    // A gateway status without the server's own JSON means the proxy could not reach it.
    const gateway = !json && [502, 503, 504].includes(res.status);
    const message = json && data && typeof data.error === 'string' ? data.error : gateway ? t('networkError') : 'HTTP ' + res.status;
    throw new ApiError(message, res.status, json ? data : null);
  }
  if (json && data !== null) return data;
  if (expect === 'json' || type.includes('text/html')) throw new ApiError(t('badResponse'), res.status);
  return data;
}

export const get = (path, query, opts) => request(path, { ...opts, method: 'GET', query });
export const post = (path, body = {}, opts) => request(path, { ...opts, method: 'POST', body });
export const put = (path, body, query, opts) => request(path, { ...opts, method: 'PUT', body, query });
