/*
 * What travels inside the encrypted channel: many streams (requests, event streams,
 * websockets) over one connection, with credit per stream, and a session that outlives the
 * connection. Knows nothing about sockets or keys. Protocol: docs/adr/0002-remote-access-relay.md.
 *
 * relay/shell/_relay/mux.mjs and server/modules/relay/mux.mjs are the same file; both ends run
 * it. server/test/relay-units.test.js fails when they differ.
 */
export const VERSION = 1;

// Not counted: about this connection only.
export const HELLO = 0x01, WELCOME = 0x02, ACK = 0x03, PING = 0x04, PONG = 0x05, BYE = 0x06;
// Counted: they belong to the session and are sent again after a reconnection.
export const OPEN = 0x10, HEAD = 0x11, DATA = 0x12, END = 0x13, RESET = 0x14, WINDOW = 0x15;

export const MESSAGE_END = 1, TEXT = 2; // flags of DATA in a websocket stream

export const LIMITS = {
  chunk: 32 * 1024,         // bytes of one DATA frame
  window: 256 * 1024,       // bytes of a stream sent and not yet consumed
  bulk: 256 * 1024,         // bytes of a session not acknowledged before responses wait
  interactive: 1024 * 1024, // the same for terminals and event streams, which go first
  frames: 4096,             // frames of a session not acknowledged
  streams: 256,             // open at once
  head: 48 * 1024,          // JSON of OPEN and HEAD
  ackBytes: 32 * 1024, ackFrames: 16, ackMs: 100
};

const encoder = new TextEncoder(), decoder = new TextDecoder();
export class ProtocolError extends Error {}

export function jsonFrame(type, value) {
  const body = encoder.encode(JSON.stringify(value));
  const out = new Uint8Array(1 + body.length);
  out[0] = type;
  out.set(body, 1);
  return out;
}
export function readJson(bytes) {
  let value;
  try { value = JSON.parse(decoder.decode(bytes)); } catch (e) { throw new ProtocolError('bad JSON'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ProtocolError('bad JSON');
  return value;
}
const viewOf = (b) => new DataView(b.buffer, b.byteOffset, b.byteLength);

function streamFrame(type, id, body, flags = null) {
  const at = flags === null ? 5 : 6;
  const out = new Uint8Array(at + body.length);
  out[0] = type;
  viewOf(out).setUint32(1, id);
  if (flags !== null) out[5] = flags;
  out.set(body, at);
  return out;
}
const jsonStreamFrame = (type, id, value) => {
  const body = encoder.encode(JSON.stringify(value));
  if (body.length > LIMITS.head) throw new ProtocolError('head too large');
  return streamFrame(type, id, body);
};

/*
 * One stream. Set by whoever uses it: onhead(head), ondata(bytes, flags), onend(info),
 * onreset(code), ondrain(). Call consumed(n) once received bytes are dealt with: that is what
 * lets the other side send more.
 */
export class Stream {
  constructor(session, id, interactive) {
    this.session = session;
    this.id = id;
    this.interactive = interactive;
    this.credit = LIMITS.window;    // what may still be sent
    this.allowance = LIMITS.window; // what may still arrive
    this.used = 0;                  // consumed and not yet given back
    this.queue = [];
    this.queued = 0;
    this.ending = null;
    this.sentEnd = this.gotEnd = this.dead = false;
    this.blocked = false;
  }
  head(value) { if (!this.dead) this.session.push(jsonStreamFrame(HEAD, this.id, value)); }
  // Returns false when the caller should wait for ondrain. Nothing is lost if it does not.
  write(bytes, flags = 0) {
    if (this.dead || this.ending) return false;
    this.queue.push({ bytes, at: 0, flags });
    this.queued += bytes.length;
    this.session.flush();
    if (this.queue.length) this.blocked = true;
    return !this.queue.length;
  }
  end(info = null) {
    if (this.dead || this.ending) return;
    this.ending = { info };
    this.session.flush();
  }
  reset(code = 'cancelled') {
    if (this.dead) return;
    this.session.push(jsonStreamFrame(RESET, this.id, { code }));
    this.session.forget(this);
  }
  consumed(n) {
    if (this.dead || this.gotEnd) return;
    this.used += n;
    if (this.used < LIMITS.window / 4) return;
    const grant = new Uint8Array(4);
    viewOf(grant).setUint32(0, this.used);
    this.allowance += this.used;
    this.used = 0;
    this.session.push(streamFrame(WINDOW, this.id, grant));
  }
}

/*
 * Session({ opener, onstream }). opener: this side opens the streams (the phone); the other
 * gets onstream(stream, head). attach(send, received) starts sending on a connection, where
 * `received` is how many counted frames the other side already has; detach() stops.
 */
export class Session {
  constructor({ opener, onstream = null, later = (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; } }) {
    this.opener = opener;
    this.onstream = onstream;
    this.later = later;
    this.streams = new Map();
    this.lastId = 0;
    this.sent = 0;       // counted frames sent since the session began
    this.received = 0;   // the same, received
    this.unacked = [];   // frames the other side has not confirmed, oldest first
    this.unackedBytes = 0;
    this.transmit = null;
    this.sinceAckBytes = this.sinceAckFrames = 0;
    this.ackTimer = null;
    this.flushing = false;
    this.closed = false;
  }

  open(head, { interactive = false } = {}) {
    if (this.closed) throw new Error('the session is closed');
    if (this.streams.size >= LIMITS.streams) throw new Error('too many streams');
    const id = this.lastId + 1;
    const frame = jsonStreamFrame(OPEN, id, head);
    this.lastId = id;
    const stream = new Stream(this, id, interactive);
    this.streams.set(id, stream);
    this.push(frame);
    return stream;
  }

  attach(transmit, received) {
    const base = this.sent - this.unacked.length;
    if (!Number.isSafeInteger(received) || received < base || received > this.sent) throw new ProtocolError('cannot resume from there');
    this.confirm(received);
    this.transmit = transmit;
    this.sinceAckBytes = this.sinceAckFrames = 0;
    for (const frame of this.unacked) transmit(frame);
    this.flush();
  }
  detach() {
    this.transmit = null;
    clearTimeout(this.ackTimer);
    this.ackTimer = null;
  }
  // The other side is gone for good: every stream ends here.
  close(code = 'closed') {
    if (this.closed) return;
    this.closed = true;
    this.detach();
    for (const stream of [...this.streams.values()]) { this.forget(stream); stream.onreset?.(code); }
    this.unacked = [];
    this.unackedBytes = 0;
  }

  push(frame) {
    if (this.closed) return;
    this.sent++;
    this.unacked.push(frame);
    this.unackedBytes += frame.length;
    this.transmit?.(frame);
    // Answers and resets are not held back by credit: a side that never acknowledges ends here.
    if (this.unacked.length > LIMITS.frames * 2) this.close('overflow');
  }
  confirm(received) {
    const base = this.sent - this.unacked.length;
    if (received < base) return; // an older one
    if (received > this.sent) throw new ProtocolError('acknowledges what was never sent');
    for (const frame of this.unacked.splice(0, received - base)) this.unackedBytes -= frame.length;
  }
  forget(stream) {
    stream.dead = true;
    stream.queue = [];
    stream.queued = 0;
    this.streams.delete(stream.id);
  }

  // One chunk per stream and round, terminals and event streams first.
  flush() {
    if (this.flushing || this.closed) return;
    this.flushing = true;
    const drained = [];
    try {
      for (const interactive of [true, false]) {
        for (let moved = true; moved;) {
          moved = false;
          for (const s of this.streams.values()) {
            if (s.interactive !== interactive || s.dead) continue;
            const part = s.queue[0];
            if (part) {
              const room = this.unackedBytes < LIMITS[interactive ? 'interactive' : 'bulk'] && this.unacked.length < LIMITS.frames;
              if (!room || (s.credit <= 0 && part.bytes.length)) continue;
              const size = Math.min(part.bytes.length - part.at, LIMITS.chunk, s.credit);
              const last = part.at + size === part.bytes.length;
              const flags = last ? part.flags : part.flags & ~MESSAGE_END;
              this.push(streamFrame(DATA, s.id, part.bytes.subarray(part.at, part.at + size), flags));
              s.credit -= size;
              s.queued -= size;
              part.at += size;
              if (last) s.queue.shift();
              moved = true;
            }
            if (!s.queue.length) {
              if (s.ending && !s.sentEnd) {
                s.sentEnd = true;
                this.push(jsonStreamFrame(END, s.id, s.ending.info || {}));
                if (s.gotEnd) this.forget(s);
              } else if (s.blocked) { s.blocked = false; drained.push(s); }
            }
          }
        }
      }
    } finally { this.flushing = false; }
    for (const s of drained) if (!s.dead) s.ondrain?.();
  }

  ackNow() {
    clearTimeout(this.ackTimer);
    this.ackTimer = null;
    this.sinceAckBytes = this.sinceAckFrames = 0;
    if (!this.transmit) return;
    const out = new Uint8Array(9);
    out[0] = ACK;
    viewOf(out).setFloat64(1, this.received);
    this.transmit(out);
  }

  // A decrypted frame of the types this layer owns. Throws ProtocolError: drop the session.
  receive(frame) {
    if (this.closed) return;
    const type = frame[0];
    if (type === ACK) {
      if (frame.length !== 9) throw new ProtocolError('bad ACK');
      const n = viewOf(frame).getFloat64(1);
      if (!Number.isSafeInteger(n) || n < 0) throw new ProtocolError('bad ACK');
      this.confirm(n);
      this.flush();
      return;
    }
    if (type < OPEN || type > WINDOW || frame.length < 5) throw new ProtocolError('bad frame');
    this.received++;
    this.sinceAckFrames++;
    this.sinceAckBytes += frame.length;
    this.stream(type, viewOf(frame).getUint32(1), frame);
    if (this.closed) return;
    if (this.sinceAckBytes >= LIMITS.ackBytes || this.sinceAckFrames >= LIMITS.ackFrames) this.ackNow();
    else if (!this.ackTimer) this.ackTimer = this.later(() => this.ackNow(), LIMITS.ackMs);
  }

  stream(type, id, frame) {
    if (type === OPEN) {
      if (this.opener || id !== this.lastId + 1) throw new ProtocolError('bad stream');
      this.lastId = id;
      const head = readJson(frame.subarray(5));
      const stream = new Stream(this, id, head.k === 'ws' || head.live === true);
      this.streams.set(id, stream);
      if (this.streams.size > LIMITS.streams) { stream.reset('too-many'); return; }
      this.onstream(stream, head);
      return;
    }
    if (id === 0 || id > this.lastId) throw new ProtocolError('unknown stream');
    const s = this.streams.get(id);
    if (!s) return; // was reset here while this was on its way
    if (type === DATA) {
      if (frame.length < 6 || s.gotEnd) throw new ProtocolError('bad DATA');
      const bytes = frame.subarray(6);
      s.allowance -= bytes.length;
      if (s.allowance < 0) throw new ProtocolError('more than was allowed');
      s.ondata?.(bytes, frame[5]);
    } else if (type === HEAD) s.onhead?.(readJson(frame.subarray(5)));
    else if (type === WINDOW) {
      if (frame.length !== 9) throw new ProtocolError('bad WINDOW');
      s.credit += viewOf(frame).getUint32(5);
      if (s.credit > LIMITS.window) throw new ProtocolError('too much credit');
      this.flush();
    } else if (type === END) {
      if (s.gotEnd) throw new ProtocolError('ended twice');
      s.gotEnd = true;
      if (s.sentEnd) this.forget(s);
      s.onend?.(readJson(frame.subarray(5)));
    } else { // RESET
      const { code } = readJson(frame.subarray(5));
      this.forget(s);
      s.onreset?.(typeof code === 'string' ? code : 'reset');
    }
  }
}
