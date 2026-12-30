// What the app finds in place of the browser's own EventSource and WebSocket: the same
// interface over the tunnel. A service worker sees neither of the two, so they are replaced
// here, in the page and (frame.js) in the terminals' frames.
import { MESSAGE_END, TEXT } from './mux.mjs';

function handlers(proto, names) {
  for (const name of names) {
    const slot = Symbol(name);
    Object.defineProperty(proto, 'on' + name, {
      configurable: true, enumerable: true,
      get() { return this[slot] || null; },
      set(fn) {
        if (this[slot]) this.removeEventListener(name, this[slot]);
        this[slot] = typeof fn === 'function' ? fn : null;
        if (this[slot]) this.addEventListener(name, this[slot]);
      }
    });
  }
}

export function createShims(client, origin) {
  // Address of the app itself: its path. Anything else as it is: the computer decides.
  const target = (url, base) => {
    const to = new URL(url, base);
    return to.host === new URL(origin).host ? to.pathname + to.search : to.href;
  };

  class TunnelEventSource extends EventTarget {
    constructor(url) {
      super();
      this.url = new URL(url, document.baseURI).href;
      this.withCredentials = false;
      this.readyState = 0;
      this.retry = 3000;
      this.lastId = '';
      this.connect();
    }
    connect() {
      const headers = [['accept', 'text/event-stream'], ['cache-control', 'no-store']];
      if (this.lastId) headers.push(['last-event-id', this.lastId]);
      let asked;
      try { asked = client.request({ path: target(this.url), headers, live: true }); } catch (e) { this.again(); return; }
      this.asked = asked;
      asked.answer.then((answer) => {
        if (this.asked !== asked) return;
        const type = (answer.headers.find(([name]) => name === 'content-type') || [])[1] || '';
        if (answer.status !== 200 || !type.startsWith('text/event-stream')) { this.close(); this.dispatchEvent(new Event('error')); return; }
        this.readyState = 1;
        this.dispatchEvent(new Event('open'));
        this.follow(answer, asked);
      }, () => { if (this.asked === asked) this.again(); });
    }
    follow(answer, asked) {
      const decoder = new TextDecoder();
      let buffer = '', data = [], type = '';
      const line = (text) => {
        if (!text) {
          if (data.length) this.dispatchEvent(new MessageEvent(type || 'message', { data: data.join('\n'), lastEventId: this.lastId, origin }));
          data = []; type = '';
          return;
        }
        const at = text.indexOf(':');
        if (at === 0) return;
        const field = at < 0 ? text : text.slice(0, at), value = at < 0 ? '' : text.slice(at + 1).replace(/^ /, '');
        if (field === 'data') data.push(value);
        else if (field === 'event') type = value;
        else if (field === 'id') this.lastId = value;
        else if (field === 'retry' && /^\d+$/.test(value)) this.retry = Number(value);
      };
      const over = () => { if (this.asked === asked && this.readyState !== 2) this.again(); };
      answer.read({
        data: (bytes) => {
          answer.consumed(bytes.length);
          if (this.asked !== asked || this.readyState === 2) return;
          buffer += decoder.decode(bytes, { stream: true });
          const lines = buffer.split(/\r\n|\n|\r(?!$)/);
          buffer = lines.pop();
          for (const text of lines) line(text);
        },
        end: over, reset: over
      });
    }
    again() {
      this.readyState = 0;
      this.dispatchEvent(new Event('error'));
      if (this.readyState === 0) this.timer = setTimeout(() => this.connect(), this.retry);
    }
    close() {
      this.readyState = 2;
      clearTimeout(this.timer);
      this.asked?.cancel();
    }
  }
  Object.assign(TunnelEventSource, { CONNECTING: 0, OPEN: 1, CLOSED: 2 });
  handlers(TunnelEventSource.prototype, ['open', 'message', 'error']);

  const socketFor = (win) => {
    class TunnelWebSocket extends EventTarget {
      constructor(url, protocols = []) {
        super();
        this.url = new URL(url, win.location.href).href.replace(/^http/, 'ws');
        this.protocol = '';
        this.extensions = '';
        this.binaryType = 'blob';
        this.readyState = 0;
        let parts = [];
        const done = (code, reason, clean) => {
          if (this.readyState === 3) return;
          this.readyState = 3;
          if (!clean) this.dispatchEvent(new Event('error'));
          this.dispatchEvent(new CloseEvent('close', { code, reason, wasClean: clean }));
        };
        let stream;
        try { stream = client.socket(target(url, win.location.href), [].concat(protocols)); } catch (e) { setTimeout(() => done(1006, '', false)); return; }
        this.stream = stream;
        stream.onhead = (head) => {
          if (this.readyState !== 0) return;
          this.protocol = head.pr || '';
          this.readyState = 1;
          this.dispatchEvent(new Event('open'));
        };
        stream.ondata = (bytes, flags) => {
          parts.push(bytes.slice());
          stream.consumed(bytes.length);
          if (!(flags & MESSAGE_END)) return;
          const whole = new Blob(parts);
          const joined = parts.length === 1 ? parts[0] : parts.reduce((out, p) => { out.set(p, out.at); out.at += p.length; return out; }, Object.assign(new Uint8Array(whole.size), { at: 0 }));
          parts = [];
          if (this.readyState !== 1) return;
          const data = flags & TEXT ? new TextDecoder().decode(joined) : this.binaryType === 'arraybuffer' ? joined.buffer : whole;
          this.dispatchEvent(new MessageEvent('message', { data, origin: this.url }));
        };
        stream.onend = (info) => { stream.end(); done(Number(info.code) || 1005, String(info.reason || ''), true); };
        stream.onreset = () => done(1006, '', false);
      }
      get bufferedAmount() { return this.stream ? this.stream.queued : 0; }
      send(data) {
        if (this.readyState === 0) throw new DOMException('The connection is still opening', 'InvalidStateError');
        if (this.readyState !== 1) return;
        if (typeof data === 'string') this.stream.write(new TextEncoder().encode(data), MESSAGE_END | TEXT);
        else if (ArrayBuffer.isView(data)) this.stream.write(new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice(), MESSAGE_END);
        else if (typeof data.arrayBuffer === 'function') data.arrayBuffer().then((b) => this.stream.write(new Uint8Array(b), MESSAGE_END));
        else this.stream.write(new Uint8Array(data).slice(), MESSAGE_END);
      }
      close(code = 1000, reason = '') {
        if (this.readyState >= 2) return;
        this.readyState = 2;
        this.stream?.end({ code, reason });
      }
    }
    for (const [name, value] of Object.entries({ CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 })) {
      Object.defineProperty(TunnelWebSocket, name, { value });
      Object.defineProperty(TunnelWebSocket.prototype, name, { value });
    }
    handlers(TunnelWebSocket.prototype, ['open', 'message', 'error', 'close']);
    return TunnelWebSocket;
  };

  return { EventSource: TunnelEventSource, socketFor };
}

/** Answers the service worker, which asks for everything else the app loads (sw.js). */
export function serve(client, { port, request: { method, path, headers, body } }) {
  port.postMessage({ t: 'ack' });
  let asked;
  try { asked = client.request({ method, path, headers }, body); } catch (e) { port.postMessage({ t: 'error' }); return; }
  let answer = null;
  port.onmessage = ({ data }) => {
    if (data.t === 'took') answer?.consumed(data.n);
    else if (data.t === 'cancel') asked.cancel();
  };
  asked.answer.then((a) => {
    answer = a;
    port.postMessage({ t: 'head', status: a.status, headers: a.headers });
    a.read({
      data(bytes) { const own = bytes.slice(); port.postMessage({ t: 'data', bytes: own }, [own.buffer]); },
      end() { port.postMessage({ t: 'end' }); },
      reset() { port.postMessage({ t: 'error' }); }
    });
  }, () => port.postMessage({ t: 'error' }));
}
