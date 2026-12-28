'use strict';
window.GD = window.GD || {};

(() => {
  const LANGS = ['en', 'es', 'pt', 'fr'];
  const LS_LANG = 'ghost.dev.lang';

  // key: [en, es, pt, fr]
  const S = {
    newTab: ['New tab', 'Nueva pestaña', 'Nova aba', 'Nouvel onglet'],
    tabs: ['Terminal tabs', 'Pestañas de terminal', 'Abas do terminal', 'Onglets du terminal'],
    closeTab: ['Close tab (session keeps running)', 'Cerrar pestaña (la sesión sigue activa)', 'Fechar aba (a sessão continua ativa)', 'Fermer l’onglet (la session continue)'],
    tabMenu: ['Tab options', 'Opciones de pestaña', 'Opções da aba', 'Options de l’onglet'],
    rename: ['Rename', 'Renombrar', 'Renomear', 'Renommer'],
    peek: ['Peek', 'Vistazo', 'Espiar', 'Aperçu'],
    moveLeft: ['Move left', 'Mover a la izquierda', 'Mover para a esquerda', 'Déplacer à gauche'],
    moveRight: ['Move right', 'Mover a la derecha', 'Mover para a direita', 'Déplacer à droite'],
    killSession: ['Kill session', 'Terminar sesión', 'Encerrar sessão', 'Tuer la session'],
    killTitle: ['Kill session “{name}”?', '¿Terminar la sesión “{name}”?', 'Encerrar a sessão “{name}”?', 'Tuer la session « {name} » ?'],
    killBody: ['Everything running inside it stops. This cannot be undone.', 'Se detendrá todo lo que se esté ejecutando dentro. No se puede deshacer.', 'Tudo o que estiver rodando nela será interrompido. Não é possível desfazer.', 'Tout ce qui s’y exécute sera arrêté. Action irréversible.'],
    sessionName: ['Session name', 'Nombre de la sesión', 'Nome da sessão', 'Nom de la session'],
    badName: ['Use at least one letter or number.', 'Usa al menos una letra o un número.', 'Use pelo menos uma letra ou número.', 'Utilisez au moins une lettre ou un chiffre.'],
    noTabs: ['No open tabs', 'No hay pestañas abiertas', 'Nenhuma aba aberta', 'Aucun onglet ouvert'],
    noTabsHint: ['Open a new tab, or pick a running session.', 'Abre una pestaña nueva o elige una sesión activa.', 'Abra uma nova aba ou escolha uma sessão ativa.', 'Ouvrez un onglet ou choisissez une session active.'],

    st_busy: ['Claude is working', 'Claude está trabajando', 'Claude está trabalhando', 'Claude travaille'],
    st_input: ['Claude is waiting for your reply', 'Claude espera tu respuesta', 'Claude aguarda sua resposta', 'Claude attend votre réponse'],
    st_perms: ['Claude is asking for permission', 'Claude pide permiso', 'Claude pede permissão', 'Claude demande une autorisation'],
    st_shell: ['Shell (Claude is not running)', 'Terminal (Claude no está en ejecución)', 'Shell (Claude não está em execução)', 'Shell (Claude n’est pas lancé)'],
    st_unknown: ['State unknown', 'Estado desconocido', 'Estado desconhecido', 'État inconnu'],
    legend: ['Status dots', 'Indicadores de estado', 'Indicadores de estado', 'Indicateurs d’état'],
    forTime: ['for {time}', 'desde hace {time}', 'há {time}', 'depuis {time}'],

    sessions: ['Sessions', 'Sesiones', 'Sessões', 'Sessions'],
    filterSessions: ['Filter sessions', 'Filtrar sesiones', 'Filtrar sessões', 'Filtrer les sessions'],
    noSessions: ['No sessions are running.', 'No hay sesiones activas.', 'Nenhuma sessão ativa.', 'Aucune session active.'],
    noMatches: ['No matches.', 'Sin coincidencias.', 'Sem resultados.', 'Aucun résultat.'],
    open: ['Open', 'Abrir', 'Abrir', 'Ouvrir'],
    openTab: ['open', 'abierta', 'aberta', 'ouverte'],
    attached: ['attached', 'conectada', 'conectada', 'attachée'],
    activeAgo: ['active {time}', 'actividad {time}', 'atividade {time}', 'activité {time}'],
    needsAttention: ['{n} waiting for you', '{n} esperando', '{n} aguardando', '{n} en attente'],
    nothingWaiting: ['No session is waiting for you.', 'Ninguna sesión está esperando.', 'Nenhuma sessão está aguardando.', 'Aucune session n’attend.'],

    openInTab: ['Open in tab', 'Abrir en pestaña', 'Abrir em aba', 'Ouvrir dans un onglet'],
    sendKeys: ['Send keys to the session', 'Enviar teclas a la sesión', 'Enviar teclas à sessão', 'Envoyer des touches à la session'],
    typeLine: ['Type a line and press Enter', 'Escribe una línea y pulsa Enter', 'Digite uma linha e pressione Enter', 'Saisissez une ligne puis Entrée'],
    send: ['Send', 'Enviar', 'Enviar', 'Envoyer'],
    peekGone: ['This session is no longer available.', 'Esta sesión ya no está disponible.', 'Esta sessão não está mais disponível.', 'Cette session n’est plus disponible.'],

    close: ['Close', 'Cerrar', 'Fechar', 'Fermer'],
    cancel: ['Cancel', 'Cancelar', 'Cancelar', 'Annuler'],
    ok: ['OK', 'Aceptar', 'OK', 'OK'],
    save: ['Save', 'Guardar', 'Salvar', 'Enregistrer'],
    dismiss: ['Dismiss', 'Descartar', 'Dispensar', 'Ignorer'],
    discard: ['Discard changes', 'Descartar cambios', 'Descartar alterações', 'Abandonner les modifications'],
    discardTitle: ['Discard unsaved changes?', '¿Descartar los cambios sin guardar?', 'Descartar alterações não salvas?', 'Abandonner les modifications ?'],

    nodeStatus: ['Node status', 'Estado del nodo', 'Status do nó', 'État du nœud'],
    thisNode: ['This node', 'Este nodo', 'Este nó', 'Ce nœud'],
    host: ['Host', 'Anfitrión', 'Host', 'Hôte'],
    hostUnavailable: ['Host stats unavailable', 'Datos del anfitrión no disponibles', 'Dados do host indisponíveis', 'Statistiques de l’hôte indisponibles'],
    cpu: ['cpu', 'cpu', 'cpu', 'cpu'],
    mem: ['mem', 'mem', 'mem', 'mém'],
    disk: ['disk', 'disco', 'disco', 'disque'],
    load: ['Load', 'Carga', 'Carga', 'Charge'],
    uptime: ['Uptime', 'Activo desde hace', 'Tempo ativo', 'Disponibilité'],
    nodeIp: ['Node IP', 'IP del nodo', 'IP do nó', 'IP du nœud'],
    hostIp: ['Host IP', 'IP del anfitrión', 'IP do host', 'IP de l’hôte'],
    publicIp: ['Public IP', 'IP pública', 'IP pública', 'IP publique'],
    claudeVersion: ['Claude Code', 'Claude Code', 'Claude Code', 'Claude Code'],
    appVersion: ['ghostdev', 'ghostdev', 'ghostdev', 'ghostdev'],
    offline: ['Backend unreachable', 'Sin conexión con el servidor', 'Servidor inacessível', 'Serveur injoignable'],
    offlineHint: ['Status and stats may be out of date. Click to retry.', 'El estado y las métricas pueden estar desactualizados. Clic para reintentar.', 'Estado e métricas podem estar desatualizados. Clique para tentar de novo.', 'L’état et les métriques peuvent être périmés. Cliquez pour réessayer.'],

    settings: ['Settings', 'Ajustes', 'Configurações', 'Réglages'],
    language: ['Language', 'Idioma', 'Idioma', 'Langue'],
    fontSize: ['Terminal font size', 'Tamaño de letra del terminal', 'Tamanho da fonte do terminal', 'Taille de police du terminal'],
    notifications: ['Browser notifications', 'Notificaciones del navegador', 'Notificações do navegador', 'Notifications du navigateur'],
    notifDenied: ['Notifications are blocked for this site in the browser.', 'El navegador tiene bloqueadas las notificaciones de este sitio.', 'O navegador está bloqueando notificações deste site.', 'Le navigateur bloque les notifications de ce site.'],
    notifUnsupported: ['This browser cannot show notifications here (HTTPS is required).', 'Este navegador no puede mostrar notificaciones aquí (requiere HTTPS).', 'Este navegador não pode mostrar notificações aqui (requer HTTPS).', 'Ce navigateur ne peut pas afficher de notifications ici (HTTPS requis).'],
    sound: ['Sound when Claude needs you', 'Sonido cuando Claude te necesita', 'Som quando o Claude precisar de você', 'Son quand Claude a besoin de vous'],
    keybar: ['On-screen key bar', 'Barra de teclas en pantalla', 'Barra de teclas na tela', 'Barre de touches à l’écran'],
    showHidden: ['Show hidden files', 'Mostrar archivos ocultos', 'Mostrar arquivos ocultos', 'Afficher les fichiers cachés'],
    shortcuts: ['Keyboard shortcuts', 'Atajos de teclado', 'Atalhos de teclado', 'Raccourcis clavier'],
    sc_tab: ['Switch to tab 1–9', 'Ir a la pestaña 1–9', 'Ir para a aba 1–9', 'Aller à l’onglet 1–9'],
    sc_cycle: ['Previous / next tab', 'Pestaña anterior / siguiente', 'Aba anterior / próxima', 'Onglet précédent / suivant'],
    sc_new: ['New tab', 'Nueva pestaña', 'Nova aba', 'Nouvel onglet'],
    sc_close: ['Close tab', 'Cerrar pestaña', 'Fechar aba', 'Fermer l’onglet'],
    sc_switch: ['Find a session', 'Buscar una sesión', 'Buscar uma sessão', 'Chercher une session'],
    sc_files: ['Show or hide files', 'Mostrar u ocultar archivos', 'Mostrar ou ocultar arquivos', 'Afficher ou masquer les fichiers'],
    sc_attention: ['Peek the next waiting session', 'Vistazo a la siguiente sesión en espera', 'Espiar a próxima sessão em espera', 'Aperçu de la session suivante en attente'],
    notifInput: ['Waiting for your reply', 'Esperando tu respuesta', 'Aguardando sua resposta', 'Attend votre réponse'],
    notifPerms: ['Asking for permission', 'Pide permiso', 'Pedindo permissão', 'Demande une autorisation'],

    files: ['Files', 'Archivos', 'Arquivos', 'Fichiers'],
    resizeFiles: ['Resize file panel', 'Cambiar el ancho del panel', 'Redimensionar painel', 'Redimensionner le panneau'],
    up: ['Parent folder', 'Carpeta superior', 'Pasta acima', 'Dossier parent'],
    refresh: ['Refresh', 'Recargar', 'Atualizar', 'Actualiser'],
    home: ['Root folder', 'Carpeta raíz', 'Pasta raiz', 'Dossier racine'],
    newFile: ['New file', 'Nuevo archivo', 'Novo arquivo', 'Nouveau fichier'],
    newFolder: ['New folder', 'Nueva carpeta', 'Nova pasta', 'Nouveau dossier'],
    fileName: ['File name', 'Nombre del archivo', 'Nome do arquivo', 'Nom du fichier'],
    folderName: ['Folder name', 'Nombre de la carpeta', 'Nome da pasta', 'Nom du dossier'],
    upload: ['Upload', 'Subir', 'Enviar', 'Importer'],
    fromUrl: ['From URL', 'Desde URL', 'De uma URL', 'Depuis une URL'],
    urlPlaceholder: ['https://… address to download', 'https://… dirección a descargar', 'https://… endereço para baixar', 'https://… adresse à télécharger'],
    fetch: ['Download here', 'Descargar aquí', 'Baixar aqui', 'Télécharger ici'],
    fetching: ['Downloading to this folder…', 'Descargando en esta carpeta…', 'Baixando nesta pasta…', 'Téléchargement dans ce dossier…'],
    fetched: ['Downloaded {name}', 'Descargado: {name}', 'Baixado: {name}', 'Téléchargé : {name}'],
    filterFiles: ['Filter', 'Filtrar', 'Filtrar', 'Filtrer'],
    sortBy: ['Sort by', 'Ordenar por', 'Ordenar por', 'Trier par'],
    sortName: ['Name', 'Nombre', 'Nome', 'Nom'],
    sortSize: ['Size', 'Tamaño', 'Tamanho', 'Taille'],
    sortTime: ['Modified', 'Modificado', 'Modificado', 'Modifié'],
    hidden: ['Hidden', 'Ocultos', 'Ocultos', 'Cachés'],
    emptyFolder: ['This folder is empty.', 'Esta carpeta está vacía.', 'Esta pasta está vazia.', 'Ce dossier est vide.'],
    loading: ['Loading…', 'Cargando…', 'Carregando…', 'Chargement…'],
    readOnly: ['Read-only', 'Solo lectura', 'Somente leitura', 'Lecture seule'],
    fileOptions: ['Options for {name}', 'Opciones de {name}', 'Opções de {name}', 'Options pour {name}'],
    edit: ['Edit', 'Editar', 'Editar', 'Modifier'],
    view: ['View', 'Ver', 'Ver', 'Voir'],
    download: ['Download', 'Descargar', 'Baixar', 'Télécharger'],
    del: ['Delete', 'Borrar', 'Excluir', 'Supprimer'],
    delTitle: ['Delete “{name}”?', '¿Borrar “{name}”?', 'Excluir “{name}”?', 'Supprimer « {name} » ?'],
    delFile: ['This cannot be undone.', 'No se puede deshacer.', 'Não é possível desfazer.', 'Action irréversible.'],
    delDir: ['The folder and everything in it will be deleted. This cannot be undone.', 'Se borrará la carpeta con todo su contenido. No se puede deshacer.', 'A pasta e todo o conteúdo serão excluídos. Não é possível desfazer.', 'Le dossier et tout son contenu seront supprimés. Action irréversible.'],
    copyPath: ['Copy path', 'Copiar ruta', 'Copiar caminho', 'Copier le chemin'],
    copied: ['Path copied', 'Ruta copiada', 'Caminho copiado', 'Chemin copié'],
    copyFailed: ['Could not copy. Path: {path}', 'No se pudo copiar. Ruta: {path}', 'Não foi possível copiar. Caminho: {path}', 'Copie impossible. Chemin : {path}'],
    insertPath: ['Insert path into terminal', 'Insertar ruta en el terminal', 'Inserir caminho no terminal', 'Insérer le chemin dans le terminal'],
    cdHere: ['cd here in terminal', 'Ir aquí en el terminal (cd)', 'cd para cá no terminal', 'cd ici dans le terminal'],
    cdClaude: ['Claude is running in this tab. Switch to a shell tab to use cd.', 'Claude está en ejecución en esta pestaña. Usa una pestaña sin Claude para hacer cd.', 'O Claude está rodando nesta aba. Use uma aba de shell para o cd.', 'Claude tourne dans cet onglet. Utilisez un onglet shell pour cd.'],
    noActiveTab: ['Open a terminal tab first.', 'Abre primero una pestaña de terminal.', 'Abra primeiro uma aba de terminal.', 'Ouvrez d’abord un onglet.'],
    badPath: ['This name has control characters and cannot be typed into the terminal.', 'El nombre tiene caracteres de control y no se puede escribir en el terminal.', 'O nome tem caracteres de controle e não pode ser digitado no terminal.', 'Ce nom contient des caractères de contrôle et ne peut pas être saisi.'],
    moved: ['Moved {name}', 'Movido: {name}', 'Movido: {name}', 'Déplacé : {name}'],
    dropToUpload: ['Drop to upload here', 'Suelta para subir aquí', 'Solte para enviar aqui', 'Déposez pour importer ici'],
    uploaded: ['Uploaded', 'Subido', 'Enviado', 'Importé'],
    queued: ['Waiting', 'En cola', 'Na fila', 'En attente'],
    uploadCancel: ['Cancel upload', 'Cancelar subida', 'Cancelar envio', 'Annuler l’import'],
    saved: ['Saved {name}', 'Guardado: {name}', 'Salvo: {name}', 'Enregistré : {name}'],
    unsaved: ['Unsaved changes', 'Cambios sin guardar', 'Alterações não salvas', 'Modifications non enregistrées'],
    tooBig: ['“{name}” is larger than 2 MB and cannot be edited here.', '“{name}” supera los 2 MB y no se puede editar aquí.', '“{name}” tem mais de 2 MB e não pode ser editado aqui.', '« {name} » dépasse 2 Mo et ne peut pas être modifié ici.'],
    notText: ['“{name}” is not a text file.', '“{name}” no es un archivo de texto.', '“{name}” não é um arquivo de texto.', '« {name} » n’est pas un fichier texte.'],
    linkOutside: ['“{name}” is a link that points outside the file root and cannot be opened.', '“{name}” es un enlace que apunta fuera de la carpeta raíz y no se puede abrir.', '“{name}” é um link que aponta para fora da pasta raiz e não pode ser aberto.', '« {name} » est un lien qui pointe hors du dossier racine et ne peut pas être ouvert.'],
    clipboardBlocked: ['The browser blocked copying to the clipboard. Hold Shift while selecting to copy instead.', 'El navegador bloqueó la copia al portapapeles. Mantén Shift al seleccionar para copiar.', 'O navegador bloqueou a cópia para a área de transferência. Segure Shift ao selecionar para copiar.', 'Le navigateur a bloqué la copie dans le presse-papiers. Maintenez Maj en sélectionnant pour copier.'],
    networkError: ['Cannot reach the server.', 'No se puede contactar con el servidor.', 'Não foi possível contatar o servidor.', 'Impossible de joindre le serveur.'],

    keys: ['Terminal keys', 'Teclas del terminal', 'Teclas do terminal', 'Touches du terminal'],
  };

  function initialLang() {
    try {
      const saved = localStorage.getItem(LS_LANG);
      if (LANGS.includes(saved)) return saved;
    } catch (e) { /* storage blocked */ }
    const nav = (navigator.language || 'en').slice(0, 2).toLowerCase();
    return LANGS.includes(nav) ? nav : 'en';
  }

  let lang = initialLang();

  GD.LANGS = LANGS;
  GD.lang = () => lang;
  GD.setLang = (next) => {
    if (!LANGS.includes(next)) return;
    lang = next;
    try { localStorage.setItem(LS_LANG, next); } catch (e) { /* storage blocked */ }
  };
  GD.t = (key, vars = {}) => {
    const row = S[key];
    const text = row ? row[LANGS.indexOf(lang)] : key;
    return text.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m));
  };
  GD.applyI18n = (root = document) => {
    document.documentElement.lang = lang;
    for (const el of root.querySelectorAll('[data-i18n]')) el.textContent = GD.t(el.dataset.i18n);
    for (const el of root.querySelectorAll('[data-i18n-label]')) {
      el.setAttribute('aria-label', GD.t(el.dataset.i18nLabel));
      el.title = GD.t(el.dataset.i18nLabel);
    }
    for (const el of root.querySelectorAll('[data-i18n-placeholder]')) {
      el.placeholder = GD.t(el.dataset.i18nPlaceholder);
      el.setAttribute('aria-label', el.placeholder);
    }
  };
})();
