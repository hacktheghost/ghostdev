// The rules of Ghost, the assistant, without the DOM: which pose the mascot takes, how many
// things wait for the user, what of a reply is read aloud, how a press on the mascot is read
// and where the floating button may rest. Pure: runs under node (test/model.test.js).

/** Every pose of the mascot. The interface exposes the current one as data-state. */
export const STATES = [
  'idle', 'listening', 'thinking', 'speaking', 'needs-you', 'error', 'offline', 'asleep',
  'celebrating', 'working', 'sleeping', 'confused', 'waving',
];

/** How long a reply that just arrived keeps the mascot "speaking" when nothing is read aloud. */
export const SPEAK_MS = 2600;
/** A press shorter than this is a tap; a longer one is push-to-talk. */
export const HOLD_MS = 320;
/** After the push-to-talk button is released, how long the text can still be taken back. */
export const UNDO_MS = 3500;

/**
 * The pose. What the user is doing wins (talking, then being talked to), then what Ghost is
 * doing, then what waits for the user elsewhere.
 *   online        the server answers
 *   phase         from the server: disabled | unopened | starting | running | stopped
 *   failed        starting Ghost failed, or its agent ended with an error
 *   listening     the recognizer is on
 *   reading       a reply is being read aloud
 *   sessionState  of Ghost's own session: busy | input | perms | error | done | shell | unknown
 *   repliedAt     when the newest piece of a reply arrived
 *   waiting       how many things wait for the user (needsYouCount)
 */
export function mascotState({ online = true, phase = 'unopened', failed = false, listening = false, reading = false,
  sessionState = null, repliedAt = 0, waiting = 0, now = Date.now() } = {}) {
  if (!online) return 'offline';
  if (listening) return 'listening';
  if (failed || (phase === 'running' && sessionState === 'error')) return 'error';
  if (reading) return 'speaking';
  const fresh = repliedAt > 0 && now - repliedAt < SPEAK_MS;
  if (phase === 'running' && fresh) return 'speaking';
  if (phase === 'starting' || (phase === 'running' && sessionState === 'busy')) return 'thinking';
  if (waiting > 0) return 'needs-you';
  if (phase === 'disabled') return 'asleep';
  return 'idle';
}

/**
 * What waits for the user: every session with a dialog or a question open (Ghost's own
 * included: its cards are in the panel), plus what Ghost asked to be allowed to do.
 * -> { count, sessions: [session info], requests: n }
 */
export function needsYou(sessions = [], confirmations = []) {
  const waiting = sessions.filter((s) => s && s.attention === 'needs-you');
  const requests = (confirmations || []).filter((c) => c && c.state === 'pending').length;
  return { count: waiting.length + requests, sessions: waiting, requests };
}

/** "9+" past nine: the badge is small. */
export const badgeText = (count) => (count > 9 ? '9+' : count > 0 ? String(count) : '');

/**
 * A reply as it should be said: no code, no markdown marks, no addresses, no tables. Cut at a
 * sentence when it is long: a voice that reads for minutes is not an answer.
 */
export function speakable(markdown, max = 900) {
  let text = String(markdown == null ? '' : markdown);
  text = text.replace(/```[\s\S]*?(```|$)/g, ' ').replace(/~~~[\s\S]*?(~~~|$)/g, ' ');   // fenced code
  text = text.split('\n').filter((line) => !/^\s*\|.*\|\s*$/.test(line) && !/^\s*(?: {4}|\t)\S/.test(line)).join('\n'); // tables, indented code
  text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')            // images
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')                    // links keep their words
    .replace(/<https?:\/\/[^>]+>/g, ' ').replace(/https?:\/\/\S+/g, ' ')
    .replace(/`([^`\n]*)`/g, '$1')                              // inline code keeps its word
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')                         // headings
    .replace(/^\s{0,3}>\s?/gm, '')                              // quotes
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, '')                  // list marks
    .replace(/^\s*(?:[-*_]\s*){3,}$/gm, ' ')                    // rules
    .replace(/(\*\*|__)(.*?)\1/g, '$2').replace(/(^|[\s(])[*_]([^*_\n]+)[*_](?=[\s).,;:!?]|$)/g, '$1$2')
    .replace(/~~(.*?)~~/g, '$1')
    .replace(/<[^>\n]{1,80}>/g, ' ');                           // stray tags
  text = text.trim().replace(/\s*\n\s*/g, '. ').replace(/([.!?:;,])\.(\s|$)/g, '$1$2').replace(/\s+/g, ' ').trim().replace(/^[.\s]+/, '');
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
  return (end > max * 0.5 ? cut.slice(0, end + 1) : cut.slice(0, cut.lastIndexOf(' ') > 0 ? cut.lastIndexOf(' ') : max) + '…').trim();
}

/**
 * The final answer of the latest turn: the last thing the agent said after its last tool
 * call, once the turn is over. null while it still works, or when it said nothing.
 * -> { id, text } | null
 */
export function finalAnswer(steps = [], { working = false } = {}) {
  if (working || !steps.length) return null;
  const turn = steps[steps.length - 1].turn;
  let found = null;
  for (let i = steps.length - 1; i >= 0 && steps[i].turn === turn; i--) {
    const s = steps[i];
    if (s.type === 'tool' || s.type === 'question') break;
    if (s.type === 'assistant' && !s.sidechain && (s.text || '').trim()) { found = s; break; }
  }
  return found ? { id: found.id, text: found.text } : null;
}

/** When the newest piece of a reply arrived: the latest assistant step not seen before. */
export function newestReply(steps = [], seen = new Set()) {
  let last = null;
  for (const s of steps) if (s.type === 'assistant' && !s.sidechain && !seen.has(s.id + ':' + (s.rev ?? 0))) last = s;
  return last;
}

/** tap or hold, from how long the pointer was down and how far it moved. */
export function pressKind({ ms, moved = 0 }) {
  if (moved > 8) return 'drag';
  return ms >= HOLD_MS ? 'hold' : 'tap';
}

/**
 * Where the floating button rests. It sits against the left or right edge, at a height the
 * user chose by dragging; the area it may use ends above whatever is at the bottom (the key
 * bar, the safe area). `rest` is { side: 'left' | 'right', y: 0..1 } (y: share of the free
 * height, from the top). -> { left, top } in pixels of the app box.
 */
export function placeFab(rest, { width, height, size, margin = 12, top = 0, bottom = 0 }) {
  const side = rest && rest.side === 'left' ? 'left' : 'right';
  const y = rest && Number.isFinite(rest.y) ? Math.min(1, Math.max(0, rest.y)) : 1;
  const minTop = top + margin;
  const maxTop = Math.max(minTop, height - bottom - size - margin);
  return { left: side === 'left' ? margin : Math.max(margin, width - size - margin), top: Math.round(minTop + (maxTop - minTop) * y) };
}

/**
 * The place nearest to `want` ({ left, top }) where a button of `size` px lies on none of `rects`,
 * in one of the columns that start at `lefts`, between `minTop` and `maxTop`; null when every
 * column is full. `gap` is what stays free around it.
 */
export function freeSpot(want, rects, { lefts, size, minTop, maxTop, gap = 6 }) {
  let best = null;
  for (const left of lefts) {
    // The tops that would put it on a control, as open intervals.
    const taken = rects.filter((r) => r.left < left + size + gap && r.right > left - gap)
      .map((r) => [r.top - size - gap, r.bottom + gap]);
    const free = (top) => top >= minTop && top <= maxTop && !taken.some(([from, to]) => top > from && top < to);
    for (const top of [Math.min(maxTop, Math.max(minTop, want.top)), minTop, maxTop, ...taken.flat()]) {
      if (!free(top)) continue;
      const far = Math.hypot(left - want.left, top - want.top);
      if (!best || far < best.far) best = { left, top, far };
    }
  }
  return best && { left: best.left, top: best.top };
}

/** The rest position a drag ends in: the nearer edge, and the height it was dropped at. */
export function restFromDrop({ x, y }, { width, height, size, margin = 12, top = 0, bottom = 0 }) {
  const minTop = top + margin;
  const maxTop = Math.max(minTop, height - bottom - size - margin);
  const share = maxTop === minTop ? 1 : (Math.min(maxTop, Math.max(minTop, y)) - minTop) / (maxTop - minTop);
  return { side: x + size / 2 < width / 2 ? 'left' : 'right', y: Math.round(share * 1000) / 1000 };
}

/** Where the button starts on a screen nobody has arranged: bottom right; higher on a touch screen, clear of a message box and a commit button, and near the top of a short one. */
export const defaultRest = (touch, short = false) => ({ side: 'right', y: short ? 0.12 : touch ? 0.72 : 1 });

/** The quick actions under the conversation: an id and the key of the prompt it sends. `compose`: it is put in the box to be finished. */
export const QUICK_ACTIONS = [
  { id: 'needs', label: 'ghost_qaNeeds', prompt: 'ghost_qaNeedsPrompt' },
  { id: 'status', label: 'ghost_qaStatus', prompt: 'ghost_qaStatusPrompt' },
  { id: 'start', label: 'ghost_qaStart', prompt: 'ghost_qaStartPrompt', compose: true },
];

/** What the voice controls can do in this browser. */
export function voiceSupport(scope = globalThis) {
  const recognition = !!(scope && (typeof scope.SpeechRecognition === 'function' || typeof scope.webkitSpeechRecognition === 'function'));
  const synthesis = !!(scope && scope.speechSynthesis && typeof scope.SpeechSynthesisUtterance === 'function');
  return { recognition, synthesis };
}

/**
 * A microphone level (0..1) from the samples of an AnalyserNode (bytes around 128), smoothed
 * against the previous one so that the ripple does not flicker.
 */
export function micLevel(samples, previous = 0) {
  if (!samples || !samples.length) return previous * 0.85;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) { const v = (samples[i] - 128) / 128; sum += v * v; }
  const rms = Math.sqrt(sum / samples.length);
  const level = Math.min(1, rms * 4.5);
  return level > previous ? previous + (level - previous) * 0.6 : previous + (level - previous) * 0.18;
}

/** The line under Ghost's name: what it is doing, in a key and its values. */
export function statusLine(state, { waiting = 0, phase = 'unopened' } = {}) {
  if (state === 'offline') return { key: 'ghost_stOffline' };
  if (state === 'error') return { key: 'ghost_stError' };
  if (state === 'listening') return { key: 'ghost_stListening' };
  if (state === 'speaking') return { key: 'ghost_stSpeaking' };
  if (state === 'thinking') return { key: phase === 'starting' ? 'ghost_stStarting' : 'ghost_stThinking' };
  if (state === 'needs-you') return { key: waiting === 1 ? 'ghost_stNeeds1' : 'ghost_stNeeds', vars: { n: waiting } };
  if (state === 'asleep') return { key: 'ghost_stOff' };
  return { key: phase === 'running' ? 'ghost_stReady' : 'ghost_stResting' };
}
