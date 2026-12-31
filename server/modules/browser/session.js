'use strict';
/*
 * The browser of one workspace: a Chromium process with a profile of its own, whose every
 * connection goes through this workspace's proxy (proxy.js), its tabs, and what they report.
 * What agents and users do in it is actions.js; who may is ../browser.js.
 */
const fsp = require('fs').promises;
const os = require('os');
const P = require('path');
const { launchBrowser } = require('../../lib/cdp');
const { createProxy } = require('./proxy');

const CALL_MS = 15 * 1000;       // one protocol call
const START_MS = 30 * 1000;
const LAST_WORDS_MS = 2000;      // for a browser that hung up to exit, and for what it said to arrive
const MAX_LOG = 300;             // console and network entries kept per tab
const MAX_NOTES = 30;
const KEEP_ENV = /^(PATH|LANG|LANGUAGE|LC_.*|TZ|TMPDIR|TEMP|TMP|LD_LIBRARY_PATH|FONTCONFIG_.*|SystemRoot|SystemDrive|windir|ComSpec|ProgramFiles.*|ProgramW6432|ProgramData|NUMBER_OF_PROCESSORS|PROCESSOR_.*)$/i;
// Everything a page could ask the user for is refused without asking.
const PERMISSIONS = ['geolocation', 'notifications', 'push', 'midi', 'camera', 'microphone', 'background-sync', 'persistent-storage', 'accelerometer', 'gyroscope',
  'magnetometer', 'ambient-light-sensor', 'clipboard-read', 'clipboard-write', 'payment-handler', 'idle-detection', 'periodic-background-sync', 'screen-wake-lock',
  'nfc', 'display-capture', 'window-management', 'local-fonts', 'storage-access', 'top-level-storage-access', 'captured-surface-control', 'speaker-selection', 'keyboard-lock', 'pointer-lock',
  'local-network-access'];

const SIZES = { desktop: { width: 1280, height: 800 }, tablet: { width: 820, height: 1180 }, phone: { width: 390, height: 844, mobile: true } };

const pause = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// The lines of a crash dump that say nothing to a person: signal, stack, registers.
const DUMP = /^(Received signal \d|#\d+ 0x|\[end of stack trace\]|[a-z0-9]{2,3}: [0-9a-f]{16}\b)/;
// The end of what a browser said, in one line. The reason it gave up itself (FATAL) comes first.
function lastWords(stderr) {
  const lines = stderr.split('\n').map((l) => l.trim()).filter((l) => l && !DUMP.test(l));
  const fatal = lines.find((l) => /:FATAL:/.test(l));
  return fatal ? fatal.replace(/^\[[^\]]*\] */, '') : lines.slice(-3).join(' | ');
}

function browserArgs(proxyPort) {
  return [
    `--proxy-server=http://127.0.0.1:${proxyPort}`, '--proxy-bypass-list=<-loopback>',   // loopback too
    '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1', '--dns-prefetch-disable', // only the proxy resolves names
    // Nothing over UDP. The switch was renamed; an unknown one is ignored, and then WebRTC goes past the proxy.
    '--disable-quic', '--webrtc-ip-handling-policy=disable_non_proxied_udp', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--deny-permission-prompts', '--no-pings', '--disable-breakpad', '--disable-domain-reliability', '--disable-default-apps',
    '--disable-client-side-phishing-detection', '--disable-dev-shm-usage', '--disable-features=MediaRouter,DialMediaRouteProvider,OptimizationHints,Translate,AutofillServerCommunication',
    `--window-size=${SIZES.desktop.width},${SIZES.desktop.height}`
  ];
}

const accountHome = () => { try { return os.userInfo().homedir; } catch (e) { return ''; } };

/*
 * ghostdev's own environment (its secrets) stays here; the browser's home is its own folder.
 * Not on Windows: there the browser keeps the home of the account. Chrome asks the system for the
 * user's AppData\Local, to compare the profile with its default one, and when there is no answer
 * it takes the profile for the default: it then runs on but never answers on the pipe
 * (IsRemoteDebuggingAllowed in chrome/browser/devtools/remote_debugging_server.cc). With
 * USERPROFILE elsewhere there seems to be no answer (docs/qa/windows-server-tests.md). The profile is where --user-data-dir says all the same.
 */
function browserEnv(env, dir, platform = process.platform, home = accountHome()) {
  const out = {};
  for (const [name, value] of Object.entries(env)) if (KEEP_ENV.test(name)) out[name] = value;
  if (platform === 'win32') {
    const given = (name) => { const key = Object.keys(env).find((k) => k.toUpperCase() === name); return key && env[key]; };
    const user = home || given('USERPROFILE');
    if (!user) return out;
    return Object.assign(out, { USERPROFILE: user, LOCALAPPDATA: given('LOCALAPPDATA') || P.win32.join(user, 'AppData', 'Local'), APPDATA: given('APPDATA') || P.win32.join(user, 'AppData', 'Roaming') });
  }
  return Object.assign(out, { HOME: dir, XDG_CONFIG_HOME: P.join(dir, 'config'), XDG_CACHE_HOME: P.join(dir, 'cache'), XDG_DATA_HOME: P.join(dir, 'data') });
}

const cleanUrl = (url) => {
  try { const u = new URL(url); if (u.username || u.password) { u.username = ''; u.password = ''; } return u.href; } catch (e) { return String(url || ''); }
};

/*
 * createSession(options) -> the running browser. Options:
 *   binary, dir (this workspace's folder below the state directory), env, noSandbox
 *   check(host, port)       the policy
 *   limits                  { tabs, downloadBytes, downloads }
 *   saveDownload(file, name) -> where it was put, relative to the workspace
 *   userInControl()         is the user driving now
 *   changed(), frame(tab, params), ended(reason)
 */
async function createSession({ binary, dir, env, noSandbox, check, limits, saveDownload, userInControl, changed, frame, ended, launch = launchBrowser, startMs = START_MS }) {
  const profile = P.join(dir, 'profile');
  const staging = P.join(dir, 'downloads');
  await fsp.mkdir(profile, { recursive: true, mode: 0o700 });
  await fsp.rm(staging, { recursive: true, force: true });
  await fsp.mkdir(staging, { recursive: true, mode: 0o700 });
  // Left by a browser that did not end well. Nobody else uses this profile.
  for (const name of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) await fsp.rm(P.join(profile, name), { force: true });

  const blocked = [];
  const proxy = createProxy({ check, onBlocked: (entry) => { blocked.push(entry); if (blocked.length > 100) blocked.shift(); } });
  const proxyPort = await proxy.listen();
  const browser = launch({ binary, profile, args: browserArgs(proxyPort), env: browserEnv(env, dir), noSandbox });
  const { cdp } = browser;

  const tabs = new Map();        // 't1' -> tab
  const bySession = new Map();   // protocol session -> { tab, parent, frameId }
  const downloads = new Map();   // guid -> { name, url }
  const notes = [];              // what happened by itself, for the next answer to the agent
  let nextTab = 1, nextRef = 1, active = null, stopped = null, viewport = Object.assign({}, SIZES.desktop), kept = 0;
  let firstTab;
  const ready = new Promise((resolve) => { firstTab = resolve; });

  const send = (method, params, sessionId) => cdp.send(method, params, sessionId, { timeout: CALL_MS });
  const quiet = (promise) => promise.catch(() => {});
  const note = (text) => { notes.push(text); if (notes.length > MAX_NOTES) notes.shift(); };
  const push = (log, entry) => { entry.seq = ++log.seq; entry.private = userInControl(); log.entries.push(entry); if (log.entries.length > MAX_LOG) log.entries.shift(); };

  // ---- tabs ------------------------------------------------------------------

  function newTab(sessionId, info) {
    const tab = {
      id: `t${nextTab++}`, targetId: info.targetId, sessionId, frameId: info.targetId, url: cleanUrl(info.url), title: info.title || '', loading: false, loads: 0,
      refs: new Map(), byRef: new Map(), console: { entries: [], seq: 0, read: 0 }, network: { entries: [], seq: 0, read: 0 }, requests: new Map(), sockets: new Map(),
      dialog: null, answerNext: null, document: null, asked: null
    };
    tabs.set(tab.id, tab);
    bySession.set(sessionId, { tab, parent: null, frameId: info.targetId });
    return tab;
  }

  // Sent before the page runs: it was held at its start (waitForDebuggerOnStart).
  function prepare(sessionId, child) {
    const calls = [send('Page.enable', {}, sessionId), send('Runtime.enable', {}, sessionId), send('Network.enable', { maxTotalBufferSize: 1e6, maxResourceBufferSize: 5e5 }, sessionId), send('Log.enable', {}, sessionId),
      send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId)];
    if (!child) calls.push(...applyViewport(sessionId), send('Page.setInterceptFileChooserDialog', { enabled: true }, sessionId), send('Emulation.setFocusEmulationEnabled', { enabled: true }, sessionId));
    calls.push(send('Runtime.runIfWaitingForDebugger', {}, sessionId));
    return Promise.all(calls.map(quiet));
  }

  const applyViewport = (sessionId) => [
    send('Emulation.setDeviceMetricsOverride', { width: viewport.width, height: viewport.height, deviceScaleFactor: 1, mobile: !!viewport.mobile }, sessionId),
    send('Emulation.setTouchEmulationEnabled', { enabled: !!viewport.mobile }, sessionId)
  ];

  async function attached({ sessionId, targetInfo }, parentSession) {
    const parent = parentSession && bySession.get(parentSession);
    if (targetInfo.type === 'iframe' && parent) {
      bySession.set(sessionId, { tab: parent.tab, parent: parentSession, frameId: targetInfo.targetId });
      await prepare(sessionId, true);
      return;
    }
    if (targetInfo.type !== 'page' || parent) { quiet(send('Runtime.runIfWaitingForDebugger', {}, sessionId)); return; }
    if (tabs.size >= limits.tabs) {
      note(`a page wanted a new tab; there is a limit of ${limits.tabs}, so it was not opened`);
      quiet(send('Target.closeTarget', { targetId: targetInfo.targetId }));
      return;
    }
    const tab = newTab(sessionId, targetInfo);
    await prepare(sessionId, false);
    if (targetInfo.openerId) note(`a page opened a new tab: ${tab.id}`);
    activate(tab.id);
    firstTab();
  }

  function detached(sessionId) {
    const entry = bySession.get(sessionId);
    bySession.delete(sessionId);
    if (!entry || entry.parent) return;
    for (const [key, other] of bySession) if (other.tab === entry.tab) bySession.delete(key);
    tabs.delete(entry.tab.id);
    entry.tab.closed = true;
    if (active === entry.tab.id) { active = null; const last = [...tabs.keys()].pop(); if (last) activate(last); }
    changed();
  }

  function activate(id) {
    const tab = tabs.get(id);
    if (!tab) return null;
    active = id;
    quiet(send('Page.bringToFront', {}, tab.sessionId));
    changed('tab');
    return tab;
  }

  // ---- what pages report -------------------------------------------------------

  // The refusal behind a failed request, if it was one of ours.
  const refusalFor = (url, since = 0) => {
    let to;
    try { to = new URL(url); } catch (e) { return null; }
    const port = Number(to.port) || (/^(https|wss):$/.test(to.protocol) ? 443 : 80);
    const host = to.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
    return [...blocked].reverse().find((b) => b.at >= since && b.host === host && b.port === port) || null;
  };
  const headerOf = (headers, name) => { const key = Object.keys(headers || {}).find((k) => k.toLowerCase() === name); return key ? headers[key] : undefined; };

  const said = (arg) => {
    if (arg.type === 'string') return arg.value;
    if (arg.value !== undefined) return typeof arg.value === 'object' ? JSON.stringify(arg.value) : String(arg.value);
    if (arg.preview && arg.preview.properties) {
      const inner = arg.preview.properties.map((p) => (arg.subtype === 'array' ? p.value : `${p.name}: ${p.value}`)).join(', ');
      return arg.subtype === 'array' ? `[${inner}]` : arg.subtype === 'error' ? arg.description : `{${inner}}`;
    }
    return arg.description || arg.unserializableValue || arg.type;
  };
  const place = (trace, url, line) => {
    const f = trace && trace.callFrames && trace.callFrames[0];
    const at = f ? f.url : url;
    return at ? `${cleanUrl(at)}:${(f ? f.lineNumber : line || 0) + 1}` : '';
  };

  const HANDLERS = {
    'Runtime.consoleAPICalled': (tab, p) => push(tab.console, { level: p.type === 'warning' ? 'warning' : p.type === 'assert' ? 'error' : p.type, text: p.args.map(said).join(' '), where: place(p.stackTrace) }),
    'Runtime.exceptionThrown': (tab, { exceptionDetails: d }) => push(tab.console, { level: 'exception', text: (d.exception && (d.exception.description || String(d.exception.value))) || d.text, where: place(d.stackTrace, d.url, d.lineNumber) }),
    'Log.entryAdded': (tab, { entry }) => {
      if (entry.source === 'network' || entry.level === 'verbose') return; // those are the network's, below
      push(tab.console, { level: entry.level, text: entry.text, where: entry.url ? cleanUrl(entry.url) : '' });
    },
    'Network.requestWillBeSent': (tab, p, entry) => {
      if (p.type === 'Document' && p.frameId === tab.frameId && !entry.parent) tab.asked = cleanUrl(p.request.url); // again for each redirect
      tab.requests.set(p.requestId, { method: p.request.method, url: cleanUrl(p.request.url), type: p.type, quiet: p.type === 'EventSource' });
      if (tab.requests.size > 2000) tab.requests.delete(tab.requests.keys().next().value);
    },
    'Network.responseReceived': (tab, p, entry) => {
      const request = tab.requests.get(p.requestId) || { method: 'GET', url: cleanUrl(p.response.url) };
      const refused = headerOf(p.response.headers, 'x-ghostdev-blocked') === proxy.nonce;
      const silent = String(headerOf(p.response.headers, 'x-ghostdev-unreachable') || '').startsWith(proxy.nonce);
      if (p.type === 'Document' && p.frameId === tab.frameId && !entry.parent) tab.document = { status: refused || silent ? 0 : p.response.status, url: request.url, refused: refused ? refusalFor(p.response.url) : null, silent };
      if (p.response.status < 400) return;
      const refusal = refused ? refusalFor(p.response.url) : null;
      push(tab.network, { method: request.method, url: request.url, type: p.type, status: refused || silent ? 0 : p.response.status, error: refusal ? `blocked: ${refusal.message}` : refused ? 'blocked' : silent ? 'the server did not answer' : '' });
    },
    'Network.loadingFinished': (tab, p) => { tab.requests.delete(p.requestId); },
    'Network.loadingFailed': (tab, p) => {
      const request = tab.requests.get(p.requestId);
      tab.requests.delete(p.requestId);
      if (p.canceled || p.errorText === 'net::ERR_ABORTED' || !request) return;
      const refusal = refusalFor(request.url, Date.now() - 60000);
      push(tab.network, { method: request.method, url: request.url, type: p.type, status: 0, error: refusal ? `blocked: ${refusal.message}` : p.blockedReason ? `blocked by the browser (${p.blockedReason})` : p.errorText });
    },
    'Network.webSocketCreated': (tab, p) => { tab.sockets.set(p.requestId, cleanUrl(p.url)); },
    'Network.webSocketFrameError': (tab, p) => {
      const url = tab.sockets.get(p.requestId) || '';
      const refusal = refusalFor(url, Date.now() - 60000);
      push(tab.network, { method: 'GET', url, type: 'WebSocket', status: 0, error: refusal ? `blocked: ${refusal.message}` : p.errorMessage });
    },
    'Network.webSocketClosed': (tab, p) => { tab.sockets.delete(p.requestId); },
    'Page.frameNavigated': (tab, p, entry) => {
      if (entry.parent || p.frame.parentId) return;
      tab.frameId = p.frame.id;
      tab.url = cleanUrl(p.frame.unreachableUrl || p.frame.url + (p.frame.urlFragment || ''));
      tab.title = '';
      tab.requests.clear();
      tab.refs.clear(); // the elements are gone; their references are never given to others
      tab.byRef.clear();
      // Chromium refuses these to pages already; no way in is worth relying on that alone.
      if (!/^(https?|about|blob|chrome-error):/.test(p.frame.url)) { note(`${tab.id} tried to open ${p.frame.url.split(':')[0]}: and was stopped`); quiet(send('Page.navigate', { url: 'about:blank' }, tab.sessionId)); }
      changed();
    },
    'Page.navigatedWithinDocument': (tab, p, entry) => { if (!entry.parent && p.frameId === tab.frameId) { tab.url = cleanUrl(p.url); changed(); } },
    'Page.frameStartedLoading': (tab, p, entry) => { if (!entry.parent && p.frameId === tab.frameId) { tab.loading = true; tab.loads++; changed(); } },
    'Page.frameStoppedLoading': (tab, p, entry) => { if (!entry.parent && p.frameId === tab.frameId) { tab.loading = false; readTitle(tab); changed(); } },
    'Page.domContentEventFired': (tab, p, entry) => { if (!entry.parent) { tab.domReady = Date.now(); readTitle(tab); } },
    'Page.javascriptDialogOpening': (tab, p, entry, sessionId) => {
      const answer = (accept, promptText) => { tab.dialog = null; quiet(send('Page.handleJavaScriptDialog', Object.assign({ accept }, typeof promptText === 'string' ? { promptText } : {}), sessionId)); changed(); };
      if (userInControl() && p.type !== 'beforeunload') {
        tab.dialog = { type: p.type, message: String(p.message).slice(0, 2000), value: p.defaultPrompt || '', answer };
        changed();
        return;
      }
      const accept = p.type === 'alert' || p.type === 'beforeunload' || !!tab.answerNext;
      const text = tab.answerNext ? tab.answerNext.text : undefined;
      if (p.type !== 'beforeunload') note(`the page showed ${p.type === 'alert' ? 'an alert' : `a ${p.type}`} ${JSON.stringify(String(p.message).slice(0, 300))}: ${accept ? 'accepted' : 'dismissed (add --accept to the command to accept it)'}`);
      answer(accept, text);
    },
    'Page.javascriptDialogClosed': (tab) => { if (tab.dialog) { tab.dialog = null; changed(); } glance(); },
    'Page.fileChooserOpened': () => note('the page asked for a file; choosing files is not supported'),
    'Page.screencastFrame': (tab, p) => { frame(tab, p); glance(); },
    'Inspector.targetCrashed': (tab) => { note(`${tab.id} crashed and was closed`); quiet(send('Target.closeTarget', { targetId: tab.targetId })); }
  };

  // A page that changes its own title says so to nobody: looked at soon after input or a repaint.
  let glancing = null;
  function glance() {
    if (glancing || stopped) return;
    glancing = setTimeout(() => { glancing = null; const tab = tabs.get(active); if (tab && !tab.dialog && !stopped) readTitle(tab); }, 300);
    glancing.unref();
  }
  function readTitle(tab) {
    return quiet(send('Runtime.evaluate', { expression: 'document.title', returnByValue: true }, tab.sessionId).then(({ result }) => {
      const title = String((result && result.value) || '').replace(/\s+/g, ' ').trim().slice(0, 200);
      if (title !== tab.title) { tab.title = title; changed(); }
    }));
  }

  // ---- downloads -----------------------------------------------------------------

  const size = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} kB` : `${(n / 1048576).toFixed(1)} MB`);
  function downloadStarted({ guid, url, suggestedFilename }) {
    const name = String(suggestedFilename || 'download');
    if (kept + downloads.size >= limits.downloads) { note(`the download ${JSON.stringify(name)} was refused: ${limits.downloads} files is the limit until the browser is closed`); quiet(send('Browser.cancelDownload', { guid })); return; }
    downloads.set(guid, { name, url });
  }
  async function downloadProgress({ guid, receivedBytes, totalBytes, state }) {
    const entry = downloads.get(guid);
    if (!entry) { if (state === 'completed') await fsp.rm(P.join(staging, P.basename(guid)), { force: true }); return; }
    const over = Math.max(receivedBytes || 0, totalBytes || 0) > limits.downloadBytes;
    if (state === 'inProgress' && !over) return;
    downloads.delete(guid);
    const file = P.join(staging, P.basename(guid));
    if (over) { note(`the download ${JSON.stringify(entry.name)} was stopped: larger than ${size(limits.downloadBytes)}`); if (state === 'inProgress') await quiet(send('Browser.cancelDownload', { guid })); }
    else if (state === 'completed') {
      try {
        const { size: bytes } = await fsp.stat(file);
        if (bytes > limits.downloadBytes) throw new Error(`larger than ${size(limits.downloadBytes)}`);
        kept++;
        note(`downloaded ${await saveDownload(file, entry.name)} (${size(bytes)})`);
      } catch (e) { note(`the download ${JSON.stringify(entry.name)} could not be kept: ${e.message}`); }
    } else note(`the download ${JSON.stringify(entry.name)} did not finish`);
    await fsp.rm(file, { force: true }).catch(() => {});
    changed();
  }

  cdp.on((message) => {
    const { method, params, sessionId } = message;
    if (method === 'Target.attachedToTarget') { quiet(attached(params, sessionId)); return; }
    if (method === 'Target.detachedFromTarget') { detached(params.sessionId); return; }
    if (method === 'Browser.downloadWillBegin') { downloadStarted(params); return; }
    if (method === 'Browser.downloadProgress') { quiet(downloadProgress(params)); return; }
    const entry = bySession.get(sessionId);
    if (entry && HANDLERS[method]) HANDLERS[method](entry.tab, params, entry, sessionId);
  });

  // ---- life ------------------------------------------------------------------------

  let finish;
  const over = new Promise((resolve) => { finish = resolve; });
  browser.exited.then(async () => {
    proxy.close();
    if (!stopped) stopped = 'crashed';
    browser.kill(); // helpers that outlived it
    finish();
    ended(stopped);
  });

  async function stop(reason) {
    if (!stopped) {
      stopped = reason || 'stopped';
      // Asked nicely first, so that cookies reach the disk.
      quiet(send('Browser.close'));
      const hard = setTimeout(() => browser.kill(), 3000);
      over.then(() => clearTimeout(hard));
    }
    await over;
    await fsp.rm(staging, { recursive: true, force: true }).catch(() => {});
  }

  try {
    const failed = browser.exited.then(async () => {
      await Promise.race([browser.drained, pause(LAST_WORDS_MS)]);
      const said = browser.failure() ? browser.failure().message : lastWords(browser.stderr());
      throw new Error(said || 'it ended at once');
    });
    failed.catch(() => {});
    let timer;
    const late = new Promise((resolve, reject) => { timer = setTimeout(() => { const said = lastWords(browser.stderr()); reject(new Error(`it did not answer in ${startMs / 1000} seconds${said ? `: ${said}` : ''}`)); }, startMs); });
    const boot = async () => {
      // The first answer comes when the browser has started, so it has the time a start has.
      await cdp.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: staging, eventsEnabled: true });
      await Promise.all(PERMISSIONS.map((name) => quiet(send('Browser.setPermission', { permission: { name }, setting: 'denied' }))));
      await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
      await ready;
    };
    // A browser that ends hangs up first ("read ECONNRESET"): why it ended is what helps.
    const booting = boot().catch(async (e) => {
      if (cdp.closed()) await Promise.race([failed, pause(LAST_WORDS_MS)]);
      throw e;
    });
    booting.catch(() => {});
    try { await Promise.race([booting, failed, late]); } finally { clearTimeout(timer); }
  } catch (e) {
    stopped = stopped || 'failed';
    browser.kill();
    proxy.close();
    throw e;
  }

  return {
    pid: browser.pid,
    proxyPort,
    tabs, bySession, notes,
    send,
    note,
    readTitle,
    glance,
    refusalFor,
    hidden: new Set(),              // digests of what the user typed while driving (actions.js)
    resetConnections: () => proxy.reset(),
    stop,
    stopped: () => stopped,
    nextRef: () => `e${nextRef++}`,
    active: () => tabs.get(active) || null,
    activate,
    takeNotes: () => notes.splice(0),
    viewport: () => viewport,
    async resize(next) {
      viewport = Object.assign({ width: 0, height: 0 }, next);
      await Promise.all([...tabs.values()].flatMap((tab) => applyViewport(tab.sessionId)).map(quiet));
      changed('tab');
    },
    async addTab() {
      if (tabs.size >= limits.tabs) return null;
      const before = new Set(tabs.keys());
      const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
      for (let i = 0; i < 100; i++) {
        const tab = [...tabs.values()].find((t) => t.targetId === targetId && !before.has(t.id));
        if (tab) return tab;
        await new Promise((r) => setTimeout(r, 20));
      }
      return null;
    },
    closeTab: (tab) => send('Target.closeTarget', { targetId: tab.targetId })
  };
}

module.exports = { createSession, browserArgs, browserEnv, cleanUrl, SIZES, PERMISSIONS };
