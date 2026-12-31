'use strict';
// A model provider on loopback, for the tests and scripts/ui-stack.sh: the Anthropic-compatible
// /anthropic/v1/messages, the OpenAI-compatible /chat/completions, DeepSeek's /user/balance and
// the errors that matter. Nothing here is real and nothing goes out.
//
//   createFakeProvider({ key }) -> { start() -> url, stop(), requests, set({ mode, balanceMode, usage, balance, text, delay }) }
//   node fake-provider.js PORT [key]     prints its address and stays; POST /standin takes a set() as JSON
//
// mode: 'ok' | 'badKey' | 'noBalance' | 'rateLimit' | 'badModel' | 'broken' | 'html' | 'redirect'
//       or a list of them, one per request
// balanceMode: 'ok' | 'forbidden' | 'broken' | 'odd'
const http = require('http');

const ERRORS = {
  badKey: [401, { error: { message: 'Authentication Fails, Your api key: ****cdef is invalid', type: 'authentication_error' } }],
  noBalance: [402, { error: { message: 'Insufficient Balance', type: 'unknown_error', code: 'invalid_request_error' } }],
  rateLimit: [429, { error: { message: 'Rate limit reached', type: 'rate_limit_error' } }],
  badModel: [400, { error: { message: 'Model Not Exist', type: 'invalid_request_error' } }],
  broken: [500, { error: { message: 'Server error' } }],
  forbidden: [403, { error: { message: 'This key may not read the balance' } }],
  odd: [200, { something: 'else' }]
};

function createFakeProvider({ key = 'sk-standin-0123456789abcdef' } = {}) {
  const state = {
    mode: 'ok', balanceMode: 'ok', delay: 0, text: 'OK',
    usage: { input_tokens: 1000, cache_read_input_tokens: 4000, cache_creation_input_tokens: 0, output_tokens: 200 },
    balance: { is_available: true, balance_infos: [{ currency: 'USD', total_balance: '12.34', granted_balance: '2.00', topped_up_balance: '10.34' }] }
  };
  const requests = []; // { method, path, auth, headers, body }
  let serial = 0;

  const json = (res, status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };

  function anthropic(res, body) {
    const id = `msg_standin_${process.pid}_${++serial}`;
    const { output_tokens: out, ...input } = state.usage;
    const message = { id, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { ...input, output_tokens: 1 } };
    if (!body.stream) return json(res, 200, Object.assign(message, { content: [{ type: 'text', text: state.text }], stop_reason: 'end_turn', usage: state.usage }));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    send('message_start', { message });
    send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: state.text } });
    send('content_block_stop', { index: 0 });
    send('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: out } });
    send('message_stop', {});
    return res.end();
  }

  function openai(res, body) {
    const id = `chatcmpl-standin-${process.pid}-${++serial}`;
    const u = state.usage;
    const prompt = u.input_tokens + u.cache_read_input_tokens;
    const usage = { prompt_tokens: prompt, completion_tokens: u.output_tokens, total_tokens: prompt + u.output_tokens, prompt_tokens_details: { cached_tokens: u.cache_read_input_tokens }, prompt_cache_hit_tokens: u.cache_read_input_tokens, prompt_cache_miss_tokens: u.input_tokens };
    const base = { id, created: Math.floor(Date.now() / 1000), model: body.model };
    if (!body.stream) return json(res, 200, { ...base, object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: state.text }, finish_reason: 'stop' }], usage });
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (data) => res.write(`data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', ...data })}\n\n`);
    send({ choices: [{ index: 0, delta: { role: 'assistant', content: state.text }, finish_reason: null }] });
    send({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
    send({ choices: [], usage });
    res.write('data: [DONE]\n\n');
    return res.end();
  }

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const path = req.url.split('?')[0];
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch (e) { /* not JSON */ }
      if (path === '/standin') { Object.assign(state, body); return json(res, 200, { requests: requests.length }); }
      const auth = String(req.headers.authorization || '').replace(/^Bearer /, '') || req.headers['x-api-key'] || '';
      requests.push({ method: req.method, path, auth, headers: req.headers, body });
      return setTimeout(() => {
        // A list is one mode per request, the last one staying. The balance asks for none of it.
        const mode = Array.isArray(state.mode) ? (state.mode.length > 1 && path !== '/user/balance' ? state.mode.shift() : state.mode[0]) : state.mode;
        if (mode === 'html') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end('<!doctype html><p>not an API</p>'); }
        if (mode === 'redirect') { res.writeHead(302, { Location: 'http://127.0.0.1:1/elsewhere' }); return res.end(); }
        if (auth !== key) return json(res, ...ERRORS.badKey);
        if (path === '/user/balance') return state.balanceMode === 'ok' ? json(res, 200, state.balance) : json(res, ...ERRORS[state.balanceMode]);
        if (ERRORS[mode]) return json(res, ...ERRORS[mode]);
        if (req.method === 'POST' && path.endsWith('/v1/messages/count_tokens')) return json(res, 200, { input_tokens: 100 });
        if (req.method === 'POST' && path.endsWith('/v1/messages')) return anthropic(res, body);
        if (req.method === 'POST' && path.endsWith('/chat/completions')) return openai(res, body);
        return json(res, 404, { error: { message: 'not found' } });
      }, state.delay);
    });
  });

  return {
    key, requests,
    set: (change) => Object.assign(state, change),
    start: (port = 0) => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
    }),
    stop: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); })
  };
}

// With a port only: `node --test` without files runs this one too, and it would never end.
if (require.main === module && process.argv[2] !== undefined) {
  const fake = createFakeProvider(process.argv[3] ? { key: process.argv[3] } : {});
  fake.start(Number(process.argv[2]) || 0).then((url) => console.log(url));
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(0));
}

module.exports = { createFakeProvider };
