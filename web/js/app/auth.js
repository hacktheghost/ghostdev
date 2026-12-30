// The built-in sign-in (GHOSTDEV_AUTH=password on the server). With it off this module asks
// one question at start and is never heard of again. With it on: the sign-in screen until
// there is a session, the same screen again when the session ends, and signing out in the
// settings. Signing in, signing out and a session that ends all reload the page, so nothing
// of one session outlives it: the terminals of this page close with it.
// With GHOSTDEV_AUTH=proxy the proxy in front signs people in, and there is no form here: only a
// screen that says why somebody is not let in, and a question every few minutes that notices
// when the proxy has signed them out.
import { $, h } from '../core/dom.js';
import { get, post, onUnauthorized } from '../core/api.js';
import { LANGS, lang, onLang, setLang, t } from '../i18n/index.js';
import { askDialog } from '../ui/dialog.js';
import { fail, toast } from '../ui/toast.js';
import { closeMenu, closePopovers } from '../ui/menu.js';
import { createRasterPicture } from '../fx/art.js';
import { myRole, setRole } from '../core/role.js';
import { bus } from '../core/live.js';

const roleName = (role) => t('pp_' + role);

const LANG_NAMES = { en: 'English', es: 'Español', pt: 'Português', fr: 'Français' };
const ENDED = 'ghost.dev.auth.ended'; // sessionStorage: when this tab's session ended under it
let status = { mode: 'off', authenticated: true };
let screen = null;
const ASK_MS = 4 * 60 * 1000;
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
  const token = /^#invite=([\w-]+)$/.exec(location.hash)?.[1];
  if (token && status.mode === 'password') {
    // Out of the address bar and the history before anything else.
    history.replaceState(null, '', location.pathname + location.search);
    await showInvitation(token);
  }
  setRole(status);
  document.documentElement.dataset.role = myRole();
  if (status.mode === 'off' || status.authenticated) return;
  if (status.mode === 'proxy') { showNoEntry(); await new Promise(() => {}); }
  showScreen(status.configured === false ? 'auth_notConfigured' : stored((s) => s.getItem(ENDED)) ? 'auth_expired' : '');
  await new Promise(() => {});
}

// The proxy let them through and the server does not, or the page was not opened through it.
function showNoEntry() {
  if (screen) return;
  $('boot-error')?.remove();
  closeMenu();
  closePopovers();
  const known = { 'auth.notAdded': 'auth_notAdded', 'auth.proxyName': 'auth_proxyName' }[status.problem] || 'auth_proxyRequired';
  const title = h('h1', { id: 'noentry-title' }), text = h('p', { class: 'login-notice', role: 'status', id: 'noentry-why' });
  const again = h('button', { type: 'button', class: 'btn primary wide', id: 'noentry-again', onclick: () => location.reload() });
  const other = status.signOutUrl ? h('button', { type: 'button', class: 'btn wide', id: 'noentry-out', onclick: () => location.assign(status.signOutUrl) }) : null;
  const relabel = () => {
    title.textContent = t('auth_noEntry');
    text.textContent = t(known, status.params || {});
    again.textContent = t('auth_tryAgain');
    if (other) other.textContent = t('auth_otherAccount');
  };
  const dialog = h('dialog', { class: 'login', 'aria-labelledby': 'noentry-title', 'aria-describedby': 'noentry-why' }, h('main', { class: 'login-card' },
    h('img', { class: 'login-mark', src: 'ghost-mark.png', alt: '', width: '56', height: '56' }), title, text, again, other));
  dialog.addEventListener('cancel', (e) => e.preventDefault());
  onLang(relabel);
  document.body.append(dialog);
  relabel();
  dialog.showModal();
  again.focus();
  screen = { setNotice() {} };
}

// Signed out at the proxy: it answers with its own page or sends elsewhere, which only a reload
// of the page can follow.
async function askProxy() {
  if (leaving || document.hidden) return;
  let answer;
  try { answer = await fetch('api/auth/status', { cache: 'no-store', redirect: 'manual', signal: AbortSignal.timeout(15000) }); } catch (e) { return; }
  if (answer.type === 'opaqueredirect' || [401, 403].includes(answer.status)) { ended(); return; }
  if (!answer.ok) return; // the server is away: the app says so
  const now = await answer.json().catch(() => null);
  if (now && (!now.authenticated || now.user !== status.user || now.role !== status.role)) ended(now);
}

// Somebody opened an invitation: they choose a password and are signed in. Resolves only to go on
// to the ordinary start, when the invitation is no good.
async function showInvitation(token) {
  $('boot-error')?.remove();
  let invite = null, problem = '';
  const explain = (err) => {
    const code = err?.data?.code;
    if (code === 'people.badInvite') return t('pp_e_badInvite');
    if (code === 'people.password') return t('pp_e_password', err.data.params);
    const said = refusal(err);
    return said.wait ? t('auth_throttled', { time: waitText(said.wait) }) : said.key ? t(said.key) : said.text;
  };
  try { invite = await post('auth/invite', { token }, { timeout: 8000 }); } catch (err) { problem = explain(err); }
  await new Promise((goOn) => {
    const error = h('p', { id: 'invite-error', class: 'form-error', role: 'alert', text: problem, hidden: !problem });
    const field = (id, name) => h('input', { id, name, type: 'password', autocomplete: 'new-password', required: true, 'aria-describedby': 'invite-error' });
    const password = field('invite-password', 'new-password'), again = field('invite-again', 'new-password-again');
    const submit = h('button', { type: 'submit', class: 'btn primary wide', text: t('pp_enter') });
    const leave = () => { dialog.close(); dialog.remove(); goOn(); };
    const form = invite && h('form', { class: 'login-form', novalidate: true },
      // For the password manager: which user this password is of.
      h('input', { type: 'text', name: 'username', autocomplete: 'username', value: invite.user, readonly: true, hidden: true }),
      h('div', { class: 'field-block' }, h('label', { for: 'invite-password', class: 'field-label', text: t('auth_password') }), password),
      h('div', { class: 'field-block' }, h('label', { for: 'invite-again', class: 'field-label', text: t('pp_again') }), again),
      error, submit);
    const dialog = h('dialog', { class: 'login', 'aria-labelledby': 'invite-title' }, h('main', { class: 'login-card' },
      h('img', { class: 'login-mark', src: 'ghost-mark.png', alt: '', width: '56', height: '56' }),
      h('h1', { id: 'invite-title', text: invite ? t('pp_welcome', { user: invite.user }) : t('pp_link') }),
      invite ? h('p', { class: 'login-notice', text: t(invite.reset ? 'pp_acceptReset' : invite.role === 'editor' ? 'pp_acceptEditor' : 'pp_acceptViewer') }) : null,
      form || [error, h('button', { type: 'button', class: 'btn primary wide', id: 'invite-leave', text: t('pp_toSignIn'), onclick: leave })]));
    dialog.addEventListener('cancel', (e) => e.preventDefault());
    form?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const wrong = password.value.length < (invite.minPassword || 8) ? t('pp_e_password', { min: invite.minPassword || 8 }) : password.value !== again.value ? t('pp_differ') : '';
      error.textContent = wrong;
      error.hidden = !wrong;
      if (wrong) { (password.value === again.value ? password : again).focus(); return; }
      submit.disabled = true;
      try {
        await post('auth/accept', { token, password: password.value }, { timeout: 20000 });
        location.reload();
      } catch (err) {
        error.textContent = explain(err);
        error.hidden = false;
        submit.disabled = false;
      }
    });
    document.body.append(dialog);
    dialog.showModal();
    (form ? password : dialog.querySelector('#invite-leave')).focus();
  });
}

// The server says this page has no session any more (it expired, or was ended elsewhere).
// Reloading takes the page's terminals and streams down with it; the sign-in screen that
// follows says why. Should the reload change nothing, the screen is shown in place instead.
function ended(now) {
  if (leaving) return;
  // Still let in, as somebody else or in another role: only another page is needed.
  if (now?.authenticated) { location.reload(); return; }
  const before = Number(stored((s) => s.getItem(ENDED))) || 0;
  if (screen || Date.now() - before < 10000) { if (status.mode === 'proxy') showNoEntry(); else showScreen('auth_expired'); return; }
  stored((s) => s.setItem(ENDED, String(Date.now())));
  location.reload();
}

async function signOut(everywhere) {
  if (everywhere && !await askDialog({ title: t('auth_signOutAllTitle'), body: t('auth_signOutAllBody'), okLabel: t('auth_signOutAll'), danger: true })) return;
  leaving = true;
  if (status.mode === 'proxy') {
    // A browser may keep the page it leaves for a while, open terminals and all.
    for (const frame of document.querySelectorAll('iframe')) frame.remove();
    location.assign(status.signOutUrl);
    return;
  }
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
  $('auth-who').textContent = status.user ? `${t('auth_signedInAs', { user: status.user })} (${roleName(myRole())})` : '';
  const badge = $('role-badge');
  badge.hidden = myRole() === 'owner';
  badge.textContent = roleName(myRole());
  badge.title = t(myRole() === 'editor' ? 'pp_badgeEditor' : 'pp_badgeViewer');
  badge.setAttribute('aria-label', `${roleName(myRole())}. ${badge.title}`);
  if (!$('auth-warning').hidden) $('auth-warning').textContent = t('auth_ttyOpen');
}

// After the gate: the session can still end (expiry, signing out elsewhere, a new password).
export function init() {
  if (status.mode === 'off') return;
  onUnauthorized(ended);
  $('auth-box').hidden = false;
  $('auth-off').hidden = true;
  $('auth-logout').addEventListener('click', () => signOut(false));
  $('auth-logout-all').addEventListener('click', () => signOut(true));
  $('role-badge').addEventListener('click', () => import('../settings/surface.js').then((surface) => surface.openSettings('security')));
  relabelBox();
  onLang(relabelBox);
  if (status.mode === 'password') { checkTerminal(); return; }
  // Signing out is the proxy's: here is only the way there.
  $('auth-logout').hidden = !status.signOutUrl;
  $('auth-logout-all').hidden = true;
  setInterval(askProxy, ASK_MS);
  document.addEventListener('visibilitychange', askProxy);
  // Another role or other projects cut the event stream; it comes back as who they are now.
  bus.on('stream-open', askProxy);
}
