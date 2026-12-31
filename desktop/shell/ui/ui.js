// The pages the shell shows by itself: the start, a start that failed and the Quit question.
// No framework, no innerHTML; texts through the table below.

const TEXTS = {
  en: {
    stepHost: 'Preparing your terminals',
    stepServer: 'Starting ghostdev on this computer',
    stepOpen: 'Opening the window',
    stepInstall: 'Updating ghostdev',
    installWait: 'It opens again by itself. Leave the computer on meanwhile.',
    longer: 'The first start after installing or updating takes longer: Windows checks the new files.',
    failed: 'ghostdev could not start',
    causeMissing: 'A file of the program is missing.',
    remedyMissing: 'Install ghostdev again: your data stays. If it happens again, look in the quarantine of your antivirus.',
    causeDenied: 'This computer did not let ghostdev use one of its own files.',
    remedyDenied: 'Another copy may still be closing, or a security program is holding the file. Wait a moment and try again.',
    causeFull: 'The disk is full.',
    remedyFull: 'Free some space and try again.',
    causeFiles: 'ghostdev could not read or write one of its own files.',
    remedyFiles: 'Try again. If it stays the same, the reason below names the file.',
    causeHost: 'The part that keeps your terminals running did not start.',
    remedyHost: 'Try again. If it stays the same, a security program may be blocking ghostdev-host.',
    causeServer: 'The part that serves the window did not start.',
    remedyServer: 'Try again. If it stays the same, a security program may be blocking the Node that comes with ghostdev.',
    causeStopped: 'ghostdev stopped several times in a row.',
    remedyStopped: 'Try again: sessions that are still running are picked up where they are.',
    retry: 'Try again',
    copy: 'Copy details',
    copied: 'Copied. Read it before you send it to anyone: it has the end of the logs.',
    copyFailed: 'It could not be copied. Select the text below instead.',
    openLogs: 'Open log folder',
    logsFailed: 'The folder could not be opened. Its address is below.',
    reason: 'The reason, as the program gives it',
    logsAt: 'The logs are in',
    safe: 'Your projects and settings have not been touched.',
    quitTitle: 'Quit ghostdev?',
    quitOne: '1 session is still running.',
    quitMany: '{n} sessions are still running.',
    quitWhat: 'Kept running, they are there when you open ghostdev again. Stopped, what they were doing ends now.',
    quitKeep: 'Keep them running',
    quitStop: 'Stop everything',
    cancel: 'Cancel'
  },
  es: {
    stepHost: 'Preparando tus terminales',
    stepServer: 'Iniciando ghostdev en este equipo',
    stepOpen: 'Abriendo la ventana',
    stepInstall: 'Actualizando ghostdev',
    installWait: 'Se vuelve a abrir solo. No apagues el equipo mientras tanto.',
    longer: 'El primer inicio después de instalar o actualizar tarda más: Windows revisa los archivos nuevos.',
    failed: 'ghostdev no pudo iniciarse',
    causeMissing: 'Falta un archivo del programa.',
    remedyMissing: 'Vuelve a instalar ghostdev: tus datos se quedan. Si se repite, mira en la cuarentena de tu antivirus.',
    causeDenied: 'Este equipo no dejó a ghostdev usar uno de sus propios archivos.',
    remedyDenied: 'Puede que otra copia aún se esté cerrando o que un programa de seguridad retenga el archivo. Espera un momento y reinténtalo.',
    causeFull: 'El disco está lleno.',
    remedyFull: 'Libera espacio y reinténtalo.',
    causeFiles: 'ghostdev no pudo leer o escribir uno de sus propios archivos.',
    remedyFiles: 'Reinténtalo. Si sigue igual, el motivo de abajo dice qué archivo es.',
    causeHost: 'No arrancó la parte que mantiene tus terminales en marcha.',
    remedyHost: 'Reinténtalo. Si sigue igual, puede que un programa de seguridad esté bloqueando ghostdev-host.',
    causeServer: 'No arrancó la parte que da servicio a la ventana.',
    remedyServer: 'Reinténtalo. Si sigue igual, puede que un programa de seguridad esté bloqueando el Node que viene con ghostdev.',
    causeStopped: 'ghostdev se detuvo varias veces seguidas.',
    remedyStopped: 'Reinténtalo: las sesiones que sigan en marcha se recuperan donde están.',
    retry: 'Reintentar',
    copy: 'Copiar detalles',
    copied: 'Copiado. Léelo antes de enviárselo a nadie: incluye el final de los registros.',
    copyFailed: 'No se pudo copiar. Selecciona el texto de abajo.',
    openLogs: 'Abrir carpeta de registros',
    logsFailed: 'No se pudo abrir la carpeta. Su dirección está abajo.',
    reason: 'El motivo, tal como lo da el programa',
    logsAt: 'Los registros están en',
    safe: 'Tus proyectos y ajustes no se han tocado.',
    quitTitle: '¿Salir de ghostdev?',
    quitOne: 'Hay 1 sesión en marcha.',
    quitMany: 'Hay {n} sesiones en marcha.',
    quitWhat: 'Si las dejas en marcha, estarán ahí cuando vuelvas a abrir ghostdev. Si las detienes, lo que estaban haciendo termina ahora.',
    quitKeep: 'Dejarlas en marcha',
    quitStop: 'Detener todo',
    cancel: 'Cancelar'
  },
  pt: {
    stepHost: 'Preparando os seus terminais',
    stepServer: 'Iniciando o ghostdev neste computador',
    stepOpen: 'Abrindo a janela',
    stepInstall: 'Atualizando o ghostdev',
    installWait: 'Ele abre de novo sozinho. Não desligue o computador enquanto isso.',
    longer: 'O primeiro início depois de instalar ou atualizar demora mais: o Windows verifica os arquivos novos.',
    failed: 'Não foi possível iniciar o ghostdev',
    causeMissing: 'Falta um arquivo do programa.',
    remedyMissing: 'Instale o ghostdev de novo: os seus dados ficam. Se acontecer outra vez, veja a quarentena do seu antivírus.',
    causeDenied: 'Este computador não deixou o ghostdev usar um dos seus próprios arquivos.',
    remedyDenied: 'Outra cópia pode ainda estar fechando, ou um programa de segurança está segurando o arquivo. Espere um pouco e tente de novo.',
    causeFull: 'O disco está cheio.',
    remedyFull: 'Libere espaço e tente de novo.',
    causeFiles: 'O ghostdev não conseguiu ler ou gravar um dos seus próprios arquivos.',
    remedyFiles: 'Tente de novo. Se continuar igual, o motivo abaixo diz qual é o arquivo.',
    causeHost: 'A parte que mantém os seus terminais em execução não iniciou.',
    remedyHost: 'Tente de novo. Se continuar igual, um programa de segurança pode estar bloqueando o ghostdev-host.',
    causeServer: 'A parte que atende a janela não iniciou.',
    remedyServer: 'Tente de novo. Se continuar igual, um programa de segurança pode estar bloqueando o Node que vem com o ghostdev.',
    causeStopped: 'O ghostdev parou várias vezes seguidas.',
    remedyStopped: 'Tente de novo: as sessões que ainda estiverem em execução são retomadas onde estão.',
    retry: 'Tentar de novo',
    copy: 'Copiar detalhes',
    copied: 'Copiado. Leia antes de enviar a alguém: inclui o final dos registros.',
    copyFailed: 'Não foi possível copiar. Selecione o texto abaixo.',
    openLogs: 'Abrir pasta de registros',
    logsFailed: 'Não foi possível abrir a pasta. O endereço dela está abaixo.',
    reason: 'O motivo, como o programa o informa',
    logsAt: 'Os registros estão em',
    safe: 'Os seus projetos e configurações não foram tocados.',
    quitTitle: 'Sair do ghostdev?',
    quitOne: 'Há 1 sessão em execução.',
    quitMany: 'Há {n} sessões em execução.',
    quitWhat: 'Se você as mantiver, elas estarão lá quando abrir o ghostdev de novo. Se as parar, o que estavam fazendo termina agora.',
    quitKeep: 'Mantê-las em execução',
    quitStop: 'Parar tudo',
    cancel: 'Cancelar'
  },
  fr: {
    stepHost: 'Préparation de vos terminaux',
    stepServer: 'Démarrage de ghostdev sur cet ordinateur',
    stepOpen: 'Ouverture de la fenêtre',
    stepInstall: 'Mise à jour de ghostdev',
    installWait: 'Il se rouvre tout seul. N’éteignez pas l’ordinateur pendant ce temps.',
    longer: 'Le premier démarrage après une installation ou une mise à jour est plus long : Windows vérifie les nouveaux fichiers.',
    failed: 'ghostdev n’a pas pu démarrer',
    causeMissing: 'Il manque un fichier du programme.',
    remedyMissing: 'Réinstallez ghostdev : vos données restent. Si cela se reproduit, regardez dans la quarantaine de votre antivirus.',
    causeDenied: 'Cet ordinateur n’a pas laissé ghostdev utiliser l’un de ses propres fichiers.',
    remedyDenied: 'Une autre copie est peut-être en train de se fermer, ou un logiciel de sécurité retient le fichier. Attendez un instant et réessayez.',
    causeFull: 'Le disque est plein.',
    remedyFull: 'Libérez de l’espace et réessayez.',
    causeFiles: 'ghostdev n’a pas pu lire ou écrire l’un de ses propres fichiers.',
    remedyFiles: 'Réessayez. Si rien ne change, la raison ci-dessous indique le fichier.',
    causeHost: 'La partie qui fait tourner vos terminaux n’a pas démarré.',
    remedyHost: 'Réessayez. Si rien ne change, un logiciel de sécurité bloque peut-être ghostdev-host.',
    causeServer: 'La partie qui alimente la fenêtre n’a pas démarré.',
    remedyServer: 'Réessayez. Si rien ne change, un logiciel de sécurité bloque peut-être le Node fourni avec ghostdev.',
    causeStopped: 'ghostdev s’est arrêté plusieurs fois de suite.',
    remedyStopped: 'Réessayez : les sessions encore en cours sont reprises là où elles en sont.',
    retry: 'Réessayer',
    copy: 'Copier les détails',
    copied: 'Copié. Lisez-le avant de l’envoyer à quelqu’un : il contient la fin des journaux.',
    copyFailed: 'La copie a échoué. Sélectionnez le texte ci-dessous.',
    openLogs: 'Ouvrir le dossier des journaux',
    logsFailed: 'Le dossier n’a pas pu être ouvert. Son adresse est ci-dessous.',
    reason: 'La raison, telle que le programme la donne',
    logsAt: 'Les journaux sont dans',
    safe: 'Vos projets et vos réglages n’ont pas été touchés.',
    quitTitle: 'Quitter ghostdev ?',
    quitOne: '1 session est encore en cours.',
    quitMany: '{n} sessions sont encore en cours.',
    quitWhat: 'Si vous les laissez tourner, vous les retrouverez en rouvrant ghostdev. Si vous les arrêtez, ce qu’elles faisaient prend fin maintenant.',
    quitKeep: 'Les laisser tourner',
    quitStop: 'Tout arrêter',
    cancel: 'Annuler'
  }
};

const lang = (navigator.language || 'en').slice(0, 2).toLowerCase();
const table = TEXTS[lang] || TEXTS.en;
const t = (key, n) => String(table[key] || TEXTS.en[key] || key).replace('{n}', String(n));
const $ = (id) => document.getElementById(id);

document.documentElement.lang = TEXTS[lang] ? lang : 'en';
for (const el of document.querySelectorAll('[data-t]')) el.textContent = t(el.dataset.t);

// What the shell put in the page before it loaded (an initialization script).
const boot = window.__GHOSTDEV_SHELL__ || {};
const invoke = (command) => window.__TAURI__.core.invoke(command);

// ---- the start: which part is being waited for, asked of the shell until it opens the interface
const STEPS = ['host', 'server', 'open'];

function showStep(step) {
  // A new version is being put in place: the steps of a start come after it, in the new one.
  const installing = step === 'install';
  $('steps').hidden = installing;
  $('installing').hidden = !installing;
  if (installing) { $('longer').hidden = true; $('said').textContent = t('stepInstall'); }
  const at = STEPS.indexOf(step);
  for (const li of document.querySelectorAll('#steps li')) {
    const i = STEPS.indexOf(li.dataset.step);
    li.className = i < at ? 'done' : i === at ? 'now' : '';
  }
  if (at >= 0) $('said').textContent = t(`step${step[0].toUpperCase()}${step.slice(1)}`);
}

async function follow() {
  let shown = null;
  if (navigator.userAgent.includes('Windows')) setTimeout(() => { $('longer').hidden = shown === 'install'; }, 6000);
  for (;;) {
    // Refused once the window is on its way to the interface: then there is nothing to show.
    const step = await invoke('startup_step').catch(() => null);
    if (step === null) return;
    if (step !== shown) showStep(shown = step);
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

// ---- a start that failed: the same page, opened with the reason in `boot.error`
async function copy(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* the old way below */ }
  const area = document.createElement('textarea');
  area.value = text;
  document.body.append(area);
  area.select();
  const done = document.execCommand('copy');
  area.remove();
  return done;
}

function showFailure() {
  const cause = `cause${String(boot.cause || 'files').replace(/^./, (c) => c.toUpperCase())}`;
  const known = cause in TEXTS.en ? cause : 'causeFiles';
  $('splash').hidden = true;
  $('failure').hidden = false;
  $('cause').textContent = t(known);
  $('remedy').textContent = t(known.replace('cause', 'remedy'));
  $('detail').textContent = String(boot.error).trim();
  $('logs-path').textContent = boot.logs || '';
  $('logs-path').parentElement.hidden = !boot.logs;
  $('retry').addEventListener('click', async () => {
    $('retry').disabled = true;
    // On success this window is closed and the start page is back.
    await invoke('startup_retry').catch((e) => { $('answer').textContent = String(e); $('retry').disabled = false; });
  });
  $('copy').addEventListener('click', async () => {
    const text = await invoke('startup_details').catch(() => String(boot.error));
    const done = await copy(text);
    if (done) $('copy').focus();
    $('answer').textContent = t(done ? 'copied' : 'copyFailed');
  });
  $('logs').addEventListener('click', async () => {
    $('answer').textContent = await invoke('startup_logs').then(() => '', () => t('logsFailed'));
  });
  $('retry').focus();
}

if (document.body.dataset.page === 'start') {
  if (boot.error) showFailure(); else follow();
}

if (document.body.dataset.page === 'quit') {
  const n = Number(boot.sessions) || 0;
  $('status').textContent = n === 1 ? t('quitOne') : t('quitMany', n);
  $('keep').addEventListener('click', () => invoke('quit_keep'));
  $('stop').addEventListener('click', () => invoke('quit_stop'));
  $('cancel').addEventListener('click', () => invoke('quit_cancel'));
  $('cancel').focus();
}
