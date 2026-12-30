'use strict';
// Files an agent asks for with `ghostdev files request`, in Telegram: the chats are told once,
// and a photo or document sent as a reply to that message is given to the agent, through the
// API the web app uses (/drops/*), so with its checks and limits.
const ALBUM_MS = 1500;               // the photos of an album come as messages of their own
const KEEP_MS = 24 * 3600 * 1000;    // a late answer still hears that the request is closed
const KEEP = 200;

// api, sendHtml, sendText: Telegram. server(method, path, body): the ghostdev server.
// download(file): the bytes of a Telegram file. state.asks is kept by the bot.
function createFileRequests({ cfg, S, state, save, server, download, sendHtml, sendText, escapeHtml, log, tooBig, maxBytes, albumMs = ALBUM_MS, enqueue }) {
  const asks = () => (state.asks ||= {});
  const link = (session) => (cfg.appUrl ? `${cfg.appUrl}/#open=${encodeURIComponent('s:' + session)}` : '');
  const inApp = (ask) => S.inApp(link(ask.session));
  const albums = new Map();          // "<chat>:<media group>" -> { ask, items, timer }

  function prune(now = Date.now()) {
    const all = Object.entries(asks());
    const old = all.filter(([, a]) => now - a.expires > KEEP_MS).map(([id]) => id);
    old.push(...all.slice(0, Math.max(0, all.length - KEEP)).map(([id]) => id));
    for (const id of old) delete asks()[id];
  }

  function textOf(ask) {
    const kinds = [ask.accept.length ? S.askAccept(ask.accept.join(', ')) : '', ask.max ? S.askMax(ask.max) : ''].filter(Boolean).join('\n');
    const plain = [S.askTitle(ask.session), ask.what, kinds, S.askHow, inApp(ask)].filter(Boolean).join('\n\n');
    const html = [`<b>${escapeHtml(S.askTitle(ask.session))}</b>`, escapeHtml(ask.what), escapeHtml(kinds), escapeHtml(S.askHow), escapeHtml(inApp(ask))].filter(Boolean).join('\n\n');
    return { plain, html };
  }

  /** Tells the chats about the requests they have not heard of. */
  async function announce(requests) {
    for (const r of requests) {
      if (!r || !/^[a-f0-9]{4,40}$/.test(r.id) || asks()[r.id]) continue;
      const ask = { session: String(r.session), what: String(r.what || ''), accept: Array.isArray(r.accept) ? r.accept.map(String) : [], max: r.max || null, expires: Number(r.expires) || Date.now(), messages: {} };
      const { plain, html } = textOf(ask);
      for (const chatId of cfg.chatIds) {
        try { ask.messages[chatId] = (await sendHtml(chatId, html, plain)).message_id; } catch (e) { log('file request not sent: ' + e.message); }
      }
      // Nobody heard (no connection): tried again at the next look.
      if (!Object.keys(ask.messages).length) continue;
      asks()[r.id] = ask;
      prune();
      save();
    }
  }

  const askOf = (chatId, msg) => {
    const to = msg.reply_to_message && msg.reply_to_message.message_id;
    if (!to) return null;
    const found = Object.entries(asks()).find(([, a]) => a.messages[chatId] === to);
    return found ? Object.assign({ id: found[0] }, found[1]) : null;
  };

  function refusal(ask, e) {
    switch (e.code) {
      case 'drops.noRequest': case 'drops.decided': return S.askClosed;
      case 'drops.notAccepted': return `${S.askWrong(ask.accept.join(', '))} ${inApp(ask)}`;
      case 'drops.moreThanAsked': return `${S.askMax(ask.max)} ${inApp(ask)}`;
      default: return `${S.askFailed(e.message)} ${inApp(ask)}`;
    }
  }

  async function give(chatId, ask, items) {
    if (items.some((i) => i.file.file_size > maxBytes)) return sendText(chatId, `${S.tooBig} ${inApp(ask)}`);
    let drop = null;
    try {
      const files = [];
      for (const { file, name } of items) files.push({ name, data: await download(file) });
      drop = (await server('POST', '/drops/begin', { request: ask.id, items: files.map((f) => ({ path: f.name, size: f.data.length })) })).id;
      for (const [n, f] of files.entries()) if (f.data.length) await server('PUT', `/drops/chunk?id=${drop}&n=${n}&at=0`, f.data);
      const done = await server('POST', '/drops/finish', { id: drop, note: items.map((i) => i.caption).filter(Boolean).join('\n') });
      log(`file request ${ask.id} answered chat=${chatId} files=${files.length}`);
      return await sendText(chatId, S.askGiven(ask.session, done.files.map((f) => f.name).join(', ')));
    } catch (e) {
      log(`file request ${ask.id} failed: ${e.message}`);
      if (drop) await server('POST', '/drops/cancel', { id: drop }).catch(() => {}); // else it is given up by itself
      // Telegram names no size for some files and refuses them only when asked for.
      if (tooBig(e)) return sendText(chatId, `${S.tooBig} ${inApp(ask)}`);
      return sendText(chatId, refusal(ask, e));
    }
  }

  /** Whether this message answers a request; if so it is dealt with here. */
  async function answer(chatId, msg, file, name) {
    const key = msg.media_group_id ? `${chatId}:${msg.media_group_id}` : null;
    const album = key && albums.get(key);
    const ask = album ? album.ask : askOf(chatId, msg);
    if (!ask) return false;
    if (!file) { await sendText(chatId, S.askHow); return true; }
    const item = { file, name, caption: (msg.caption || '').trim() };
    if (!key) { await give(chatId, ask, [item]); return true; }
    const group = album || { ask, items: [], timer: null };
    albums.set(key, group);
    group.items.push(item);
    clearTimeout(group.timer);
    group.timer = setTimeout(() => { albums.delete(key); enqueue(() => give(chatId, ask, group.items)); }, albumMs);
    return true;
  }

  return { announce, answer, stop: () => { for (const g of albums.values()) clearTimeout(g.timer); } };
}

module.exports = { createFileRequests, ALBUM_MS };
