'use strict';
/*
 * The terminal page of the gateway: one xterm.js attached to a session of the terminal host.
 * It keeps the contract the interface has with ttyd's page (web/js/terminal/frames.js):
 * the URL tty/?arg=<session>&fontSize=<n> (term/?machine=<id>&arg= for one of another machine,
 * which this server passes on: docs/machines.md; term/?shared=1&arg= for somebody the server is
 * shared with: docs/sharing.md); `window.term` is the xterm instance, with fit();
 * the socket is made with `window.WebSocket`, looked up at each connect, on a URL carrying
 * `arg`; a binary message whose first byte is "2" carries preferences.
 *
 * Messages (the subset of ttyd's): the server sends "0" output, "1" window title, "2"
 * preferences as JSON; the page sends its size as JSON first, then "0" input and "1" a new
 * size as JSON. When the ticket says `echo`, a message that is only "?" comes back as it is
 * (server/modules/machines/shared.js). Design: docs/adr/0001-desktop-app.md, sections 5.4 and 6.
 */
(function () {
  var OUTPUT = 0x30, TITLE = 0x31, PREFERENCES = 0x32, ECHO = 0x3f;
  var ENDED = 4000, NOT_RUNNING = 4004;
  var RETRY_MIN = 1000, RETRY_MAX = 15000, ENDED_WAIT = 5000;
  var AWAY = 10000, UNANSWERED = 3000, ANSWER = 5000;

  var query = new URLSearchParams(location.search);
  var session = query.get('arg') || '';
  var fontSize = parseInt(query.get('fontSize'), 10);
  var shell = query.get('shell') || '';
  var machine = query.get('machine') || '';
  var shared = !machine && query.get('shared') === '1';
  var relayed = !!machine || shared; // the socket is this server's own, which passes it on
  var encoder = new TextEncoder(), decoder = new TextDecoder();

  var options = { cursorBlink: true, allowProposedApi: true, scrollback: 10000,
    fontFamily: 'ui-monospace, "Cascadia Mono", Consolas, Menlo, "DejaVu Sans Mono", monospace',
    theme: { background: '#0b0c0f' } };
  if (fontSize >= 6 && fontSize <= 72) options.fontSize = fontSize;
  var term = new window.Terminal(options);
  var fitAddon = new window.FitAddon.FitAddon();
  term.loadAddon(fitAddon);
  term.open(document.getElementById('terminal'));
  term.fit = function () { try { fitAddon.fit(); } catch (e) { /* not laid out yet */ } };
  term.fit();
  // Before anything is connected: the interface waits for this to appear.
  window.term = term;

  var socket = null, wait = RETRY_MIN, timer = null, connected = false, seen = false, told = false;

  // A socket can say it is open and be dead, for many minutes: a phone suspended the page, or
  // its network changed. Asked when there is a reason to doubt; no answer in time, and it is
  // given up as if it had closed. Not on a socket of this same computer (no `echo`).
  var echoes = false, hiddenAt = 0, unanswered = null, verdict = null;
  function heard() {
    clearTimeout(unanswered);
    clearTimeout(verdict);
    unanswered = verdict = null;
  }
  function ask() {
    if (!echoes || !connected || verdict || document.hidden || !socket || socket.readyState !== 1) return;
    clearTimeout(unanswered);
    unanswered = null;
    var asked = socket, due = Date.now() + ANSWER;
    send(ECHO, '');
    verdict = setTimeout(function () {
      verdict = null;
      if (socket !== asked || document.hidden) return;
      // The device slept through the wait: what arrived has not been read yet.
      if (Date.now() - due > 2000) return ask();
      asked.close();
      closed({ code: 1006 }, asked);
      wait = RETRY_MIN;
      later(0);
    }, ANSWER);
  }
  function typed() {
    if (!echoes || unanswered || verdict) return;
    unanswered = setTimeout(function () { unanswered = null; ask(); }, UNANSWERED);
  }
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) { hiddenAt = Date.now(); heard(); return; }
    if (hiddenAt && Date.now() - hiddenAt > AWAY) ask();
    hiddenAt = 0;
  });
  window.addEventListener('online', function () { ask(); });
  if (navigator.connection && navigator.connection.addEventListener) navigator.connection.addEventListener('change', function () { ask(); });

  function send(type, text) {
    if (!socket || socket.readyState !== 1) return;
    var body = encoder.encode(text);
    var message = new Uint8Array(body.length + 1);
    message[0] = type;
    message.set(body, 1);
    socket.send(message);
  }
  var size = function () { return JSON.stringify({ columns: term.cols, rows: term.rows }); };
  // Where the page stands, for whoever looks at it from outside: connecting, attached, ended,
  // not-running, no-host, denied, no-session.
  var state = function (name) { document.documentElement.dataset.state = name; };
  var say = function (text, name) {
    if (name) state(name);
    term.write('\r\n\x1b[2m[' + text + ']\x1b[0m\r\n');
  };

  term.onData(function (data) { send(OUTPUT, data); typed(); });
  term.onBinary(function (data) {
    if (!socket || socket.readyState !== 1) return;
    var message = new Uint8Array(data.length + 1);
    message[0] = OUTPUT;
    for (var i = 0; i < data.length; i++) message[i + 1] = data.charCodeAt(i) & 255;
    socket.send(message);
  });
  term.onResize(function () { send(TITLE, size()); }); // "1" from the page is a resize
  new ResizeObserver(function () { term.fit(); }).observe(document.getElementById('terminal'));

  function preferences(text) {
    var prefs;
    try { prefs = JSON.parse(text); } catch (e) { return; }
    if (!prefs || typeof prefs !== 'object') return;
    Object.keys(prefs).forEach(function (key) {
      if (key === 'fontSize' && options.fontSize) return; // the URL wins
      try { term.options[key] = prefs[key]; } catch (e) { /* not an option of this xterm */ }
    });
    term.fit();
  }

  function receive(event) {
    if (this !== socket) return;
    heard();
    var data = event.data;
    var bytes = typeof data === 'string' ? encoder.encode(data) : new Uint8Array(data);
    if (!bytes.length || bytes[0] === ECHO) return;
    if (!connected) attached();
    var rest = bytes.subarray(1);
    if (bytes[0] === OUTPUT) term.write(rest);
    else if (bytes[0] === TITLE) document.title = decoder.decode(rest);
    else if (bytes[0] === PREFERENCES) preferences(decoder.decode(rest));
  }

  function later(ms) {
    clearTimeout(timer);
    timer = setTimeout(connect, ms);
  }
  function retry() {
    later(wait);
    wait = Math.min(wait * 2, RETRY_MAX);
  }

  function closed(event, from) {
    if ((from || this) !== socket) return undefined; // given up before it said so
    heard();
    socket = null;
    if (event.code === NOT_RUNNING) return say('workspace session is not running', 'not-running');
    if (event.code === ENDED) {
      say('session ended', 'ended');
      // A workspace session is started by the server, never by attaching to its name.
      if (session.indexOf('gw-') !== 0) later(ENDED_WAIT);
      return undefined;
    }
    if (connected) say('disconnected', 'connecting');
    else if (machine && !told) say('that machine is not connected; trying again', 'connecting');
    told = true;
    connected = false;
    return retry();
  }

  function attached() {
    // The host redraws the screen after an attach. A reset written like output, so that it
    // comes after what is still waiting to be written.
    if (seen || told) term.write('\x1bc');
    seen = true;
    connected = true;
    told = false;
    state('attached');
    wait = RETRY_MIN;
  }

  function attach(url, ticket) {
    // Another machine's socket is on this page's own origin, and comes as a relative address.
    if (relayed) url = new URL(url, location.href).href.replace(/^http/, 'ws');
    var address = url + (url.indexOf('?') < 0 ? '?' : '&') + 'arg=' + encodeURIComponent(session) + '&t=' + encodeURIComponent(ticket) +
      (shell ? '&shell=' + encodeURIComponent(shell) : '');
    // The interface replaces the constructor to follow renamed sessions: look it up each time.
    var ws = new window.WebSocket(address);
    ws.binaryType = 'arraybuffer';
    socket = ws;
    ws.addEventListener('open', function () {
      // Another machine is only there once something of it arrives: this server opens first.
      if (!relayed) attached();
      ws.send(size());
      // In the app the keyboard is for the app to give (frames.js, "ready"): taking it at every
      // connection closed whatever menu was open and interrupted who was typing elsewhere.
      if (window.parent === window) term.focus();
    });
    ws.addEventListener('message', receive);
    ws.addEventListener('close', closed);
  }

  function connect() {
    fetch(machine ? '../api/machines/ticket' : shared ? '../api/shared/ticket' : '../api/tty/ticket', { method: 'POST', headers: { 'X-Ghostdev': '1' }, credentials: 'same-origin',
      body: machine ? JSON.stringify({ machine: machine }) : shared ? JSON.stringify({ s: session }) : undefined }).then(function (response) {
      if (response.status === 501) return say(machine ? 'terminals of other machines do not open through the relay yet' : shared ? 'terminals of this server open for its owner only' : 'this server has no terminal host', 'no-host');
      if (response.status === 404 && machine) return say('that machine was removed', 'denied');
      if (response.status === 401 || response.status === 403) return say(shared ? 'this terminal is not shared with you' : 'not allowed: open ghostdev from its own window', 'denied');
      if (!response.ok) return retry();
      return response.json().then(function (body) {
        // Said here so that keys are not offered; the server drops them whatever this page does.
        if (shared) { term.options.disableStdin = !!body.readOnly; document.documentElement.dataset.readonly = String(!!body.readOnly); }
        echoes = !!body.echo;
        attach(body.url, body.ticket);
      });
    }).catch(retry);
  }

  state('connecting');
  if (session) connect();
  else say('no session given', 'no-session');
})();
