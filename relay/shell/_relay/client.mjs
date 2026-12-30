// The phone's end: the connection to the relay, the handshake with the computer, one session
// that goes on across reconnections, and on top of it requests, event streams and websockets.
// No DOM in here: server/test/relay-e2e.test.js runs this same file in Node.
import { initiator, concat } from './noise.mjs';
import * as mux from './mux.mjs';

const CONNECT = 0x01, PAIR = 0x02, ACCEPT = 0x03, TRANSPORT = 0x10, REFUSE = 0x7f;
const encoder = new TextEncoder(), decoder = new TextDecoder();
export const b64 = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export function unb64(text) {
  if (typeof text !== 'string' || !/^[\w-]*$/.test(text)) throw new Error('not base64url');
  return Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
}

/** What a pairing link says: { machine, hostKey, secret, relay } or null. `origin`: of the page. */
export function parseLink(text, origin) {
  const hash = String(text).includes('#') ? String(text).slice(String(text).indexOf('#') + 1) : String(text);
  const query = new URLSearchParams(hash);
  try {
    const bytes = unb64(query.get('pair') || '');
    if (bytes.length !== 81 || bytes[0] !== 1) return null;
    let base = origin;
    try { if (/^https?:/.test(String(text))) base = new URL(text).origin; } catch (e) { /* only the fragment was given */ }
    const relay = new URL(query.get('relay') || base);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(relay.hostname);
    if (relay.protocol !== 'https:' && !(relay.protocol === 'http:' && local)) return null;
    return { machine: b64(bytes.slice(1, 17)), hostKey: bytes.slice(17, 49), secret: bytes.slice(49, 81), relay: relay.origin };
  } catch (e) { return null; }
}

/**
 * createClient({ relay, machine, hostKey, keys, secret, name, drop, WebSocket, onState, onSession })
 * keys: { privateKey, pub } of this phone. secret: of the link, while pairing. drop: the session
 * of a page that was here before. onState(state, detail): 'connecting', 'online',
 * 'waiting' (detail: 'relay' | 'computer' | 'lost' | 'busy' | 'handshake'; it tries again) and
 * 'refused' (detail: 'unpaired' | 'code' | 'version'; it does not).
 */
export function createClient({ relay, machine, hostKey, keys, secret = null, name = '', drop = null, WebSocket = globalThis.WebSocket,
  onState = () => {}, onWelcome = () => {}, pingMs = 20000, pongMs = 8000, openMs = 15000, retryMs = 500, retryMaxMs = 15000 }) {
  const address = relay.replace(/^http/, 'ws') + '/v1/phone';
  const session = { sid: null, mux: null };
  let current = null, state = 'connecting', detail = '', wait = retryMs, timer = null, stopped = false;
  let refusals = 0;

  const say = (next, why = '') => { if (state === next && detail === why) return; state = next; detail = why; onState(next, why); };
  const fresh = () => { session.mux = new mux.Session({ opener: true }); session.sid = null; };
  fresh();

  function connect() {
    clearTimeout(timer);
    if (stopped || current) return;
    if (state !== 'connecting') say('connecting', detail);
    const kind = secret ? PAIR : CONNECT;
    const ws = new WebSocket(address);
    ws.binaryType = 'arraybuffer';
    const link = { ws, up: false, keys: null, noise: null, ping: null, timer: null, over: false };
    current = link;
    // Everything that arrives and everything that leaves goes through one queue each: WebCrypto
    // is asynchronous and the counters of the cipher are not.
    let incoming = Promise.resolve(), outgoing = Promise.resolve();
    const send = (plain) => {
      const bytes = plain.slice(); // it may be a view of something that changes
      outgoing = outgoing.then(async () => {
        const sealed = await link.keys.send.encrypt(bytes);
        if (!link.over && ws.readyState === 1) ws.send(concat([TRANSPORT], sealed));
      }).catch(() => lose('lost'));
    };
    link.send = send;

    // This connection is finished. why: null when the computer said BYE and that was dealt with.
    function lose(why, final = false) {
      if (link.over) return;
      link.over = true;
      clearTimeout(link.timer);
      clearInterval(link.ping);
      if (current === link) current = null;
      session.mux.detach();
      try { ws.close(); } catch (e) { /* never opened */ }
      if (stopped) return;
      if (final) { stopped = true; session.mux.close(why); say('refused', why); return; }
      say('waiting', why);
      timer = setTimeout(connect, wait * (0.75 + Math.random() / 2));
      wait = Math.min(wait * 2, retryMaxMs);
    }
    link.lose = lose;
    link.timer = setTimeout(() => lose('relay'), openMs);

    async function arrived(data) {
      if (link.over) return;
      if (typeof data === 'string') {
        let m;
        try { m = JSON.parse(data); } catch (e) { return; }
        if (m.t !== 'open' || link.noise) return;
        const prologue = encoder.encode(`ghostdev-relay/1\n${kind === PAIR ? 'pair' : 'connect'}\n${machine}`);
        link.noise = await initiator({ prologue, psk: secret, s: keys, rs: hostKey });
        const first = await link.noise.write();
        if (!link.over) ws.send(concat([kind], first));
        return;
      }
      const bytes = new Uint8Array(data);
      const type = bytes[0], body = bytes.subarray(1);
      if (type === REFUSE && !link.keys) {
        // Not authenticated: the relay could say this too. Nothing is forgotten because of it.
        const code = decoder.decode(body);
        lose(code === 'busy' ? 'busy' : code, code === 'code' || code === 'version' || (code === 'handshake' && ++refusals >= 3));
      } else if (type === ACCEPT && link.noise && !link.keys) {
        // Only the holder of the key in the QR code can have written this.
        link.keys = await link.noise.read(body);
        send(mux.jsonFrame(mux.HELLO, { v: mux.VERSION, name, drop: drop || undefined, resume: session.sid ? { sid: session.sid, rx: session.mux.received } : undefined }));
      } else if (type === TRANSPORT && link.keys) receive(await link.keys.receive.decrypt(body));
      else throw new Error('unexpected frame');
    }

    function receive(plain) {
      const type = plain[0];
      if (type === mux.WELCOME && !link.up) {
        const m = mux.readJson(plain.subarray(1));
        link.up = true;
        clearTimeout(link.timer);
        link.timer = null;
        if (session.sid && !m.resumed) { session.mux.close('lost'); fresh(); }
        session.sid = m.sid;
        secret = null; // paired: from now on the key is enough
        drop = null;
        wait = retryMs;
        refusals = 0;
        // Before the streams go on: whoever listens learns first which session this is.
        onWelcome({ sid: m.sid, resumed: m.resumed === true, label: String(m.label || ''), version: String(m.version || ''), device: String(m.device || '') });
        session.mux.attach(send, m.rx);
        link.ping = setInterval(() => probe(pongMs), pingMs);
        link.ping.unref?.();
        say('online');
      } else if (type === mux.BYE) {
        const { code } = mux.readJson(plain.subarray(1));
        const final = code === 'unpaired' || code === 'version';
        if (!final) { session.mux.close(String(code)); fresh(); }
        lose(final ? code : 'lost', final);
      } else if (type === mux.PONG) { clearTimeout(link.timer); link.timer = null; }
      else if (type === mux.PING) send(new Uint8Array([mux.PONG]));
      else if (link.up) {
        try { session.mux.receive(plain); } catch (e) { session.mux.close('protocol'); fresh(); throw e; }
        if (session.mux.closed) { fresh(); throw new Error('overflow'); }
      } else throw new Error('unexpected frame');
    }

    // Is the other end still there? A phone that slept finds out here, not after minutes.
    function probe(ms) {
      if (link.over || !link.up || link.timer) return;
      link.timer = setTimeout(() => lose('lost'), ms);
      send(new Uint8Array([mux.PING]));
    }
    link.probe = probe;

    ws.onopen = () => ws.send(JSON.stringify({ v: 1, machine }));
    ws.onmessage = (event) => { incoming = incoming.then(() => arrived(event.data)).catch(() => lose('lost')); };
    ws.onerror = () => {};
    // What came before the close is dealt with first: a goodbye says more than a closed socket.
    ws.onclose = (event) => { incoming = incoming.then(() => lose(event.code === 4404 || event.code === 4410 ? 'computer' : event.code === 4426 ? 'version' : link.up ? 'lost' : 'relay', event.code === 4426)); };
  }

  // ---- what the app uses ----
  // While there is no connection what is asked waits for it, up to a point.
  function open(head, options) {
    if (session.mux.closed && !stopped) fresh();
    if (!(current && current.up) && session.mux.unacked.length > 512) throw new Error('offline');
    return session.mux.open(head, options);
  }

  /**
   * request({ method, path, headers, live }, body) -> { answer, cancel }. body: a Blob or null.
   * answer: { status, headers, read({ data, end, reset }), consumed(n) }; the body waits for read().
   */
  function request({ method = 'GET', path, headers = [], live = false }, body = null) {
    const size = body ? body.size : 0;
    const head = { k: 'http', m: method, p: path, h: size ? [...headers, ['content-length', String(size)]] : headers };
    if (live) head.live = true;
    const stream = open(head, { interactive: live });
    const early = [];
    let reader = null, wake = null;
    const tell = (what, value) => { if (reader) reader[what]?.(value); else early.push([what, value]); };
    stream.ondata = (bytes) => tell('data', bytes);
    stream.onend = () => tell('end');
    stream.ondrain = () => wake?.();
    const answer = new Promise((resolve, reject) => {
      stream.onreset = (code) => { wake?.(); reject(new Error(code)); tell('reset', code); };
      stream.onhead = (h) => resolve({
        status: h.s, headers: h.h || [], consumed: (n) => stream.consumed(n),
        read(next) { reader = next; for (const [what, value] of early.splice(0)) reader[what]?.(value); }
      });
    });
    answer.catch(() => {}); // whoever cancelled does not wait for it
    (async () => {
      for (let at = 0; at < size && !stream.dead; at += mux.LIMITS.chunk) {
        const bytes = new Uint8Array(await body.slice(at, at + mux.LIMITS.chunk).arrayBuffer());
        if (!stream.write(bytes) && !stream.dead) await new Promise((resolve) => { wake = resolve; });
        wake = null;
      }
      stream.end();
    })().catch(() => stream.reset('unreadable'));
    return { answer, cancel: () => { stream.reset('cancelled'); } };
  }
  const socket = (url, protocols = []) => open({ k: 'ws', u: url, pr: protocols }, { interactive: true });

  connect();
  return {
    request, socket,
    state: () => ({ state, detail }),
    sid: () => session.sid,
    // The page is visible again, or the network is back: do not wait for the next timer.
    wake() {
      if (stopped) return;
      if (current) { if (current.up) current.probe(4000); return; }
      wait = retryMs;
      connect();
    },
    // For tests: the connection breaks here and now.
    interrupt() { if (current) current.lose('lost'); },
    stop() { stopped = true; clearTimeout(timer); if (current) current.lose('stopped'); session.mux.close('stopped'); }
  };
}

/** Reads a whole body. For small ones: the page itself, a JSON answer. */
export function readAll(answer) {
  return new Promise((resolve, reject) => {
    const parts = [];
    answer.read({
      data(bytes) { parts.push(bytes.slice()); answer.consumed(bytes.length); },
      end: () => resolve(concat(...parts)),
      reset: (code) => reject(new Error(code))
    });
  });
}
