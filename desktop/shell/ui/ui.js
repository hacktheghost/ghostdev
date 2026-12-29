// The pages the shell shows by itself: "starting", the start-up error and the Quit
// question. No framework, no innerHTML; texts through the table below.

const TEXTS = {
  en: {
    starting: 'Starting ghostdev…',
    failed: 'ghostdev could not start.',
    quitTitle: 'Quit ghostdev?',
    quitOne: '1 session is still running.',
    quitMany: '{n} sessions are still running.',
    quitKeep: 'Keep them running',
    quitStop: 'Stop everything',
    cancel: 'Cancel'
  },
  es: {
    starting: 'Iniciando ghostdev…',
    failed: 'ghostdev no pudo iniciarse.',
    quitTitle: '¿Salir de ghostdev?',
    quitOne: 'Hay 1 sesión en ejecución.',
    quitMany: 'Hay {n} sesiones en ejecución.',
    quitKeep: 'Dejarlas en ejecución',
    quitStop: 'Detener todo',
    cancel: 'Cancelar'
  },
  pt: {
    starting: 'Iniciando o ghostdev…',
    failed: 'Não foi possível iniciar o ghostdev.',
    quitTitle: 'Sair do ghostdev?',
    quitOne: 'Há 1 sessão em execução.',
    quitMany: 'Há {n} sessões em execução.',
    quitKeep: 'Mantê-las em execução',
    quitStop: 'Parar tudo',
    cancel: 'Cancelar'
  },
  fr: {
    starting: 'Démarrage de ghostdev…',
    failed: 'ghostdev n’a pas pu démarrer.',
    quitTitle: 'Quitter ghostdev ?',
    quitOne: '1 session est encore en cours.',
    quitMany: '{n} sessions sont encore en cours.',
    quitKeep: 'Les laisser tourner',
    quitStop: 'Tout arrêter',
    cancel: 'Annuler'
  }
};

const lang = (navigator.language || 'en').slice(0, 2).toLowerCase();
const table = TEXTS[lang] || TEXTS.en;
const t = (key, n) => String(table[key] || TEXTS.en[key] || key).replace('{n}', String(n));

document.documentElement.lang = TEXTS[lang] ? lang : 'en';
for (const el of document.querySelectorAll('[data-t]')) el.textContent = t(el.dataset.t);

// What the shell put in the page before it loaded (an initialization script).
const boot = window.__GHOSTDEV_SHELL__ || {};
const invoke = (command) => window.__TAURI__.core.invoke(command);
const status = document.getElementById('status');

function showError(message) {
  status.textContent = t('failed');
  const detail = document.getElementById('detail');
  detail.textContent = String(message);
  detail.hidden = false;
}

// The same page is the error page: the shell opens it with the reason in `boot.error`.
if (document.body.dataset.page === 'start' && boot.error) showError(boot.error);

if (document.body.dataset.page === 'quit') {
  const n = Number(boot.sessions) || 0;
  status.textContent = n === 1 ? t('quitOne') : t('quitMany', n);
  document.getElementById('keep').addEventListener('click', () => invoke('quit_keep'));
  document.getElementById('stop').addEventListener('click', () => invoke('quit_stop'));
  document.getElementById('cancel').addEventListener('click', () => invoke('quit_cancel'));
  document.getElementById('cancel').focus();
}
