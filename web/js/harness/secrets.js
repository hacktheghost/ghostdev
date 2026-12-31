// The server replaces secret values with "__ghostdev_secret_<hex>__". People see a short marker
// instead, numbered per file, and the placeholder goes back in before anything is sent.
const PLACEHOLDER = /__ghostdev_secret_[0-9a-f]{12}__/g;
const MARKER = /⟨secret-(\d+)⟩/g;

export const hasSecret = (text) => typeof text === 'string' && text.search(PLACEHOLDER) >= 0;

export function createMarkers() {
  const marker = new Map();
  const secret = new Map();
  const show = (text) => String(text ?? '').replace(PLACEHOLDER, (placeholder) => {
    let name = marker.get(placeholder);
    if (!name) {
      name = `⟨secret-${marker.size + 1}⟩`;
      marker.set(placeholder, name);
      secret.set(name, placeholder);
    }
    return name;
  });
  // A marker nobody was given stays as typed.
  const hide = (text) => String(text ?? '').replace(MARKER, (name) => secret.get(name) ?? name);
  const deep = (fn, value) => (typeof value === 'string' ? fn(value)
    : Array.isArray(value) ? value.map((item) => deep(fn, item))
      : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, deep(fn, v)]))
        : value);
  return {
    show,
    hide,
    showAll: (value) => deep(show, value),
    hideAll: (value) => deep(hide, value),
  };
}
