// Whether a text has every word somebody typed, or a word that begins with it, whatever the
// accents and the case: "tamano" finds "Tamaño", "not" finds "Notifications" and not "cannot".
const words = (s) => String(s).normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

export function matcher(query) {
  const wanted = words(query).split(' ').filter(Boolean);
  return (text) => { const hay = ' ' + words(text); return wanted.every((w) => hay.includes(' ' + w)); };
}
