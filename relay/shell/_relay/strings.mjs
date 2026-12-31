// What the page of the relay says, before the app is there: key -> [en, es, pt, fr].
const LANGS = ['en', 'es', 'pt', 'fr'];
export const strings = {
  pairTitle: ['Pair this phone with your computer', 'Vincula este teléfono con tu ordenador', 'Vincule este telefone ao seu computador', 'Associer ce téléphone à votre ordinateur'],
  pairBody: ['It will be able to use everything in your ghostdev, terminals included, through {relay}.', 'Podrá usar todo tu ghostdev, terminales incluidas, a través de {relay}.', 'Ele poderá usar todo o seu ghostdev, incluindo os terminais, através de {relay}.', 'Il pourra utiliser tout votre ghostdev, terminaux compris, via {relay}.'],
  pairReplaces: ['This phone is paired with another computer. Pairing it here replaces that one.', 'Este teléfono está vinculado a otro ordenador. Al vincularlo aquí se reemplaza.', 'Este telefone está vinculado a outro computador. Vincular aqui substitui aquele.', 'Ce téléphone est associé à un autre ordinateur. L’associer ici le remplace.'],
  name: ['Name of this phone', 'Nombre de este teléfono', 'Nome deste telefone', 'Nom de ce téléphone'],
  pair: ['Pair', 'Vincular', 'Vincular', 'Associer'],
  cancel: ['Cancel', 'Cancelar', 'Cancelar', 'Annuler'],
  iosHint: ['To use ghostdev as an app, first add this page to the Home Screen, open it from there and paste the link: the app and Safari do not share the pairing.', 'Para usar ghostdev como app, añade primero esta página a la pantalla de inicio, ábrela desde ahí y pega el enlace: la app y Safari no comparten la vinculación.', 'Para usar o ghostdev como app, primeiro adicione esta página à Tela de Início, abra-a de lá e cole o link: o app e o Safari não compartilham o vínculo.', 'Pour utiliser ghostdev comme une app, ajoutez d’abord cette page à l’écran d’accueil, ouvrez-la de là et collez le lien : l’app et Safari ne partagent pas l’association.'],
  copyLink: ['Copy the link', 'Copiar el enlace', 'Copiar o link', 'Copier le lien'],
  copied: ['Copied', 'Copiado', 'Copiado', 'Copié'],
  startTitle: ['This phone is not paired yet', 'Este teléfono aún no está vinculado', 'Este telefone ainda não está vinculado', 'Ce téléphone n’est pas encore associé'],
  startBody: ['On your computer open ghostdev, Settings, Remote access, and scan the code with the camera of this phone. Or paste the link here.', 'En tu ordenador abre ghostdev, Ajustes, Acceso remoto, y escanea el código con la cámara de este teléfono. O pega aquí el enlace.', 'No computador, abra o ghostdev, Configurações, Acesso remoto, e leia o código com a câmera deste telefone. Ou cole o link aqui.', 'Sur votre ordinateur, ouvrez ghostdev, Paramètres, Accès à distance, et scannez le code avec l’appareil photo de ce téléphone. Ou collez le lien ici.'],
  link: ['Pairing link', 'Enlace de vinculación', 'Link de vínculo', 'Lien d’association'],
  next: ['Continue', 'Continuar', 'Continuar', 'Continuer'],
  badLink: ['That is not a pairing link.', 'Eso no es un enlace de vinculación.', 'Isso não é um link de vínculo.', 'Ce n’est pas un lien d’association.'],
  connecting: ['Connecting to {computer}', 'Conectando con {computer}', 'Conectando a {computer}', 'Connexion à {computer}'],
  yourComputer: ['your computer', 'tu ordenador', 'seu computador', 'votre ordinateur'],
  loading: ['Loading ghostdev', 'Cargando ghostdev', 'Carregando o ghostdev', 'Chargement de ghostdev'],
  w_relay: ['The relay cannot be reached. Trying again.', 'No se puede contactar con el relay. Reintentando.', 'Não foi possível alcançar o relay. Tentando de novo.', 'Le relais est injoignable. Nouvel essai en cours.'],
  w_computer: ['The computer is not connected to the relay: is it on, and is ghostdev running? Trying again.', 'El ordenador no está conectado al relay: ¿está encendido y con ghostdev en marcha? Reintentando.', 'O computador não está conectado ao relay: está ligado e com o ghostdev em execução? Tentando de novo.', 'L’ordinateur n’est pas connecté au relais : est-il allumé, avec ghostdev en marche ? Nouvel essai en cours.'],
  w_lost: ['The connection was lost. Trying again.', 'Se perdió la conexión. Reintentando.', 'A conexão caiu. Tentando de novo.', 'La connexion a été perdue. Nouvel essai en cours.'],
  w_busy: ['The computer is getting too many requests. Trying again.', 'El ordenador recibe demasiadas peticiones. Reintentando.', 'O computador está recebendo pedidos demais. Tentando de novo.', 'L’ordinateur reçoit trop de demandes. Nouvel essai en cours.'],
  w_handshake: ['The computer did not recognise this phone. Trying again.', 'El ordenador no reconoció este teléfono. Reintentando.', 'O computador não reconheceu este telefone. Tentando de novo.', 'L’ordinateur n’a pas reconnu ce téléphone. Nouvel essai en cours.'],
  w_server: ['ghostdev is not answering on the computer. Trying again.', 'ghostdev no responde en el ordenador. Reintentando.', 'O ghostdev não responde no computador. Tentando de novo.', 'ghostdev ne répond pas sur l’ordinateur. Nouvel essai en cours.'],
  r_unpaired: ['This phone was unpaired. Pair it again to go on.', 'Este teléfono se desvinculó. Vincúlalo de nuevo para continuar.', 'Este telefone foi desvinculado. Vincule-o de novo para continuar.', 'Ce téléphone a été dissocié. Associez-le de nouveau pour continuer.'],
  r_code: ['That code ran out or was used already. Make a new one on the computer.', 'Ese código caducó o ya se usó. Crea uno nuevo en el ordenador.', 'Esse código expirou ou já foi usado. Crie um novo no computador.', 'Ce code a expiré ou a déjà servi. Créez-en un nouveau sur l’ordinateur.'],
  r_version: ['The computer and the relay run versions that do not understand each other. Update both.', 'El ordenador y el relay usan versiones que no se entienden. Actualiza ambos.', 'O computador e o relay usam versões incompatíveis. Atualize os dois.', 'L’ordinateur et le relais ont des versions incompatibles. Mettez les deux à jour.'],
  r_handshake: ['The computer does not recognise this phone: its keys changed, or something on the way is interfering. Pair again if you changed them.', 'El ordenador no reconoce este teléfono: cambiaron sus claves, o algo interfiere en el camino. Vincúlalo de nuevo si las cambiaste tú.', 'O computador não reconhece este telefone: as chaves mudaram, ou algo interfere no caminho. Vincule de novo se foi você quem as mudou.', 'L’ordinateur ne reconnaît pas ce téléphone : ses clés ont changé, ou quelque chose interfère. Associez-le de nouveau si vous les avez changées.'],
  forget: ['Forget this computer', 'Olvidar este ordenador', 'Esquecer este computador', 'Oublier cet ordinateur'],
  forgetSure: ['Forget it? You will have to pair again.', '¿Olvidarlo? Tendrás que vincular de nuevo.', 'Esquecer? Será preciso vincular de novo.', 'L’oublier ? Il faudra l’associer de nouveau.'],
  reconnecting: ['Reconnecting', 'Reconectando', 'Reconectando', 'Reconnexion'],
  unsupported: ['This browser is too old for remote access, or is in private mode. It needs iOS 17, Chrome 133 or Firefox 130, or newer.', 'Este navegador es demasiado antiguo para el acceso remoto, o está en modo privado. Hace falta iOS 17, Chrome 133 o Firefox 130, o posterior.', 'Este navegador é antigo demais para o acesso remoto, ou está em modo privado. É preciso iOS 17, Chrome 133 ou Firefox 130, ou mais novo.', 'Ce navigateur est trop ancien pour l’accès à distance, ou en navigation privée. Il faut iOS 17, Chrome 133 ou Firefox 130, ou plus récent.'],
  insecure: ['This page needs https.', 'Esta página necesita https.', 'Esta página precisa de https.', 'Cette page nécessite https.']
};

export function language() {
  let saved = '';
  try { saved = localStorage.getItem('ghost.dev.lang') || ''; } catch (e) { /* storage blocked */ }
  const lang = saved || (navigator.language || 'en').slice(0, 2).toLowerCase();
  return LANGS.includes(lang) ? lang : 'en';
}
export function t(key, vars = {}) {
  return strings[key][LANGS.indexOf(language())].replace(/\{(\w+)\}/g, (m, name) => (name in vars ? vars[name] : m));
}
