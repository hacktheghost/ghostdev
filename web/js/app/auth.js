// The built-in sign-in (GHOSTDEV_AUTH=password on the server). With it off this module asks
// one question at start and is never heard of again. With it on: the sign-in screen until
// there is a session, the same screen again when the session ends, and signing out in the
// settings. Signing in, signing out and a session that ends all reload the page, so nothing
// of one session outlives it: the terminals of this page close with it.
import { $, h } from '../core/dom.js';
import { get, post, onUnauthorized } from '../core/api.js';
import { LANGS, lang, onLang, setLang, t } from '../i18n/index.js';
import { askDialog } from '../ui/dialog.js';
import { fail, toast } from '../ui/toast.js';
import { closeMenu, closePopovers } from '../ui/menu.js';
import { createRasterPicture } from '../fx/art.js';

const LANG_NAMES = { en: 'English', es: 'Español', pt: 'Português', fr: 'Français' };
const ENDED = 'ghost.dev.auth.ended'; // sessionStorage: when this tab's session ended under it
let status = { mode: 'off', authenticated: true };
let screen = null;
let leaving = false; // signing out: what the server refuses from now on is no news

const stored = (fn) => { try { return fn(sessionStorage); } catch (e) { return null; } };

const waitText = (seconds) => (seconds >= 90 ? t('auth_minutes', { n: Math.ceil(seconds / 60) }) : t('auth_seconds', { n: seconds }));

// What to say about a refused sign-in. Pure, for the tests: { key, vars } or { text }.
export function refusal(err) {
  const code = err?.data?.code;
  if (code === 'auth.invalid') return { key: 'auth_invalid' };
  if (code === 'auth.notConfigured') return { key: 'auth_notConfigured' };
  if (code === 'auth.throttled') return { key: 'auth_throttled', wait: Math.max(1, Number(err.data.retryAfter) || 1) };
  return { text: err?.error || err?.message || t('unknownError') };
}

// `notice`: an i18n key said above the form (the session ended, no password yet).
function showScreen(notice) {
  if (screen) { if (notice) screen.setNotice(notice); return; }
  $('boot-error')?.remove();
  closeMenu();
  closePopovers();
  let noticeKey = notice || '';
  let waitUntil = 0, ticker = null, busy = false, problem = null;

  const title = h('h1', { id: 'login-title' });
  const note = h('p', { class: 'login-notice', role: 'status' });
  const user = h('input', { id: 'login-user', name: 'username', type: 'text', autocomplete: 'username', autocapitalize: 'none', spellcheck: 'false', required: true, 'aria-describedby': 'login-error' });
  const password = h('input', { id: 'login-password', name: 'password', type: 'password', autocomplete: 'current-password', required: true, 'aria-describedby': 'login-error' });
  const userLabel = h('label', { for: 'login-user', class: 'field-label' });
  const passwordLabel = h('label', { for: 'login-password', class: 'field-label' });
  const reveal = h('button', { type: 'button', class: 'btn login-reveal', 'aria-pressed': 'false', 'aria-controls': 'login-password' });
  const error = h('p', { id: 'login-error', class: 'form-error', role: 'alert', hidden: true });
  const submit = h('button', { type: 'submit', class: 'btn primary wide' });
  const language = h('select', { id: 'login-lang' }, LANGS.map((code) => h('option', { value: code, lang: code, text: LANG_NAMES[code] })));
  const form = h('form', { class: 'login-form', novalidate: true },
    h('div', { class: 'field-block' }, userLabel, user),
    h('div', { class: 'field-block' }, passwordLabel, h('div', { class: 'login-password' }, password, reveal)),
    error, submit);
  const useHero = !navigator?.connection?.saveData && (document.documentElement.dataset.fx || 'full') === 'full';
  const mark = useHero
    ? (createRasterPicture('hero-signin', { className: 'login-hero', eager: true })
      || h('img', { class: 'login-mark', src: 'ghost-mark.png', alt: '', width: '56', height: '56' }))
    : h('img', { class: 'login-mark', src: 'ghost-mark.png', alt: '', width: '56', height: '56' });
  const dialog = h('dialog', { class: 'login', 'aria-labelledby': 'login-title' },
    h('main', { class: 'login-card' },
      mark,
      title, note, form,
      h('div', { class: 'login-foot' }, language)));

  const waiting = () => Math.max(0, Math.ceil((waitUntil - Date.now()) / 1000));
  function say() {
    const left = waiting();
    const text = left ? t('auth_throttled', { time: waitText(left) }) : !problem ? '' : problem.key && problem.key !== 'auth_throttled' ? t(problem.key) : problem.text || '';
    error.hidden = !text;
    if (error.textContent !== text) error.textContent = text;
    submit.disabled = busy || left > 0;
    submit.textContent = busy ? t('auth_signingIn') : t('auth_signIn');
    if (!left && ticker) { clearInterval(ticker); ticker = null; if (problem?.key === 'auth_throttled') problem = null; }
  }
  function relabel() {
    title.textContent = t('auth_title');
    note.textContent = noticeKey ? t(noticeKey) : '';
    note.hidden = !noticeKey;
    userLabel.textContent = t('auth_user');
    passwordLabel.textContent = t('auth_password');
    const shown = password.type === 'text';
    reveal.textContent = t(shown ? 'auth_hide' : 'auth_show');
    reveal.setAttribute('aria-label', t('auth_showPassword'));
    language.setAttribute('aria-label', t('language'));
    language.value = lang();
    say();
  }

  const invalid = (field, on) => { if (on) field.setAttribute('aria-invalid', 'true'); else field.removeAttribute('aria-invalid'); };
  for (const field of [user, password]) field.addEventListener('input', () => invalid(field, false));
  reveal.addEventListener('click', () => {
    const show = password.type === 'password';
    password.type = show ? 'text' : 'password';
    reveal.setAttribute('aria-pressed', String(show));
    relabel();
    password.focus();
  });
  language.addEventListener('change', () => setLang(language.value));
  const offLang = onLang(relabel);
  // Nothing behind this screen may be reached without signing in: Escape does not close it.
  dialog.addEventListener('cancel', (e) => e.preventDefault());
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (busy || waiting()) return;
    for (const field of [user, password]) invalid(field, !field.value);
    if (!user.value || !password.value) {
      problem = { key: 'auth_fillBoth' };
      say();
      (user.value ? password : user).focus();
      return;
    }
    busy = true;
    problem = null;
    say();
    try {
      await post('auth/login', { user: user.value, password: password.value }, { timeout: 20000 });
      stored((s) => s.removeItem(ENDED));
      offLang();
      location.reload();
      return;
    } catch (err) {
      problem = refusal(err);
      if (problem.wait) {
        waitUntil = Date.now() + problem.wait * 1000;
        if (!ticker) ticker = setInterval(say, 1000);
      }
      if (problem.key === 'auth_invalid') {
        password.value = '';
        invalid(password, true);
        password.focus();
      }
    }
    busy = false;
    say();
  });

  document.body.append(dialog);
  relabel();
  dialog.showModal();
  user.focus();
  screen = { setNotice(key) { noticeKey = key; relabel(); } };
}

/**
 * Asked once, before the app wires itself. Resolves at once when the sign-in is off, the
 * browser is signed in, or the server cannot be asked (the app then says so in its own way).
 * Otherwise the sign-in screen stays until the page reloads with a session.
 */
export async function gate() {
  try { status = await get('auth/status', null, { timeout: 6000 }); } catch (e) { return; }
  if (status.mode !== 'password' || status.authenticated) return;
  showScreen(status.configured === false ? 'auth_notConfigured' : stored((s) => s.getItem(ENDED)) ? 'auth_expired' : '');
  await new Promise(() => {});
}

// The server says this page has no session any more (it expired, or was ended elsewhere).
// Reloading takes the page's terminals and streams down with it; the sign-in screen that
// follows says why. Should the reload change nothing, the screen is shown in place instead.
function ended() {
  if (leaving) return;
  const before = Number(stored((s) => s.getItem(ENDED))) || 0;
  if (screen || Date.now() - before < 10000) { showScreen('auth_expired'); return; }
  stored((s) => s.setItem(ENDED, String(Date.now())));
  location.reload();
}

async function signOut(everywhere) {
  if (everywhere && !await askDialog({ title: t('auth_signOutAllTitle'), body: t('auth_signOutAllBody'), okLabel: t('auth_signOutAll'), danger: true })) return;
  leaving = true;
  try {
    await post(everywhere ? 'auth/logout-all' : 'auth/logout');
    stored((s) => s.removeItem(ENDED));
    location.reload();
  } catch (err) {
    leaving = false;
    fail(err);
  }
}

// Behind nginx the terminal is ttyd's, and only nginx can make it wait for the sign-in. A
// request without the cookie must be refused there; if it is answered, the site was not
// rendered again after the sign-in was turned on.
async function checkTerminal() {
  if (!status.proxiedTerminal) return;
  let open = false;
  try { open = (await fetch('tty/', { credentials: 'omit', cache: 'no-store', redirect: 'manual' })).ok; } catch (e) { return; }
  if (!open) return;
  $('auth-warning').textContent = t('auth_ttyOpen');
  $('auth-warning').hidden = false;
  toast(t('auth_ttyOpen'), 'error');
}

function relabelBox() {
  $('auth-who').textContent = status.user ? t('auth_signedInAs', { user: status.user }) : '';
  if (!$('auth-warning').hidden) $('auth-warning').textContent = t('auth_ttyOpen');
}

// After the gate: the session can still end (expiry, signing out elsewhere, a new password).
export function init() {
  if (status.mode !== 'password') return;
  onUnauthorized(ended);
  $('auth-box').hidden = false;
  $('auth-off').hidden = true;
  $('auth-logout').addEventListener('click', () => signOut(false));
  $('auth-logout-all').addEventListener('click', () => signOut(true));
  relabelBox();
  onLang(relabelBox);
  checkTerminal();
}
