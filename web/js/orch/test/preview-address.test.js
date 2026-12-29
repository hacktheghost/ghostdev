// The address bar and history of the preview browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WIDTHS, addressText, commandLabel, createHistory, parseAddress } from '../preview-address.js';

test('the address bar takes a path or a local address, and nothing of another machine', () => {
  const at = (text, port = 5173) => parseAddress(text, port);
  assert.deepEqual(at(''), { port: 5173, path: '/', hash: '' });
  assert.deepEqual(at('/docs/a b?x=1#top'), { port: 5173, path: '/docs/a%20b?x=1', hash: '#top' });
  assert.deepEqual(at('docs'), { port: 5173, path: '/docs', hash: '' });
  assert.deepEqual(at('?q=1'), { port: 5173, path: '/?q=1', hash: '' });
  assert.deepEqual(at('#/route'), { port: 5173, path: '/', hash: '#/route' });
  for (const text of ['localhost:3000/x', 'http://localhost:3000/x', 'https://127.0.0.1:3000/x', ':3000/x', '0.0.0.0:3000/x', '[::1]:3000/x', 'LOCALHOST:3000/x']) {
    assert.deepEqual(at(text), { port: 3000, path: '/x', hash: '' }, text);
  }
  assert.deepEqual(at('localhost:3000'), { port: 3000, path: '/', hash: '' });
  assert.deepEqual(at('localhost/x'), { port: 5173, path: '/x', hash: '' }, 'a host without a port keeps the port');
  assert.deepEqual(at('http://localhost:3000?a=1'), { port: 3000, path: '/?a=1', hash: '' });

  // Dot segments are resolved here; they cannot climb out of the port's prefix.
  assert.equal(at('/a/../../b').path, '/b');
  assert.equal(at('/a/%2e%2e/b').path, '/b');
  // Never another host, whatever the spelling.
  for (const text of ['http://example.com/', 'https://example.com:5173/x', '//example.com/x', 'ftp://localhost:3000/', 'file:///etc/passwd']) {
    assert.equal(at(text), null, text);
  }
  assert.deepEqual(at('\\\\example.com\\x'), { port: 5173, path: '/example.com/x', hash: '' }, 'a path of the port, not a host');
  assert.equal(at('localhostile.example/x').path, '/localhostile.example/x');
  // Ports nobody may preview, and no port at all.
  for (const text of [':80/x', 'localhost:1023', ':70000', ':0']) assert.equal(at(text), null, text);
  assert.equal(parseAddress('/x', undefined), null);
  assert.equal(parseAddress('/x', 80), null);
  assert.equal(addressText({ path: '/a?b', hash: '#c' }), '/a?b#c');
  assert.equal(addressText(null), '');
});

test('history: back and forward over the addresses opened from the bar', () => {
  const history = createHistory();
  assert.equal(history.current(), null);
  assert.deepEqual([history.canBack(), history.canForward(), history.step(-1)], [false, false, null]);
  const a = { port: 3000, path: '/', hash: '' }, b = { port: 3000, path: '/b', hash: '' }, c = { port: 4000, path: '/', hash: '' };
  history.push(a);
  history.push(a); // a reload adds nothing
  assert.equal(history.size(), 1);
  history.push(b);
  history.push(c);
  assert.deepEqual([history.canBack(), history.canForward()], [true, false]);
  assert.deepEqual(history.step(-1), b);
  assert.deepEqual(history.step(-1), a);
  assert.equal(history.step(-1), null);
  assert.deepEqual(history.current(), a);
  assert.deepEqual(history.step(1), b);
  // A new address from the middle drops what forward led to.
  history.push({ port: 3000, path: '/d' });
  assert.deepEqual([history.size(), history.canForward(), history.current().hash], [3, false, '']);
  assert.deepEqual(history.step(-1), b);
  for (let i = 0; i < 80; i++) history.push({ port: 3000, path: '/' + i, hash: '' });
  assert.equal(history.size(), 50);
  assert.equal(history.current().path, '/79');
});

test('widths and port labels', () => {
  assert.deepEqual(WIDTHS.map((w) => [w.id, w.px]), [['phone', 390], ['tablet', 768], ['desktop', 0]]);
  assert.equal(commandLabel('/usr/bin/node /srv/app/server.js --port 3000'), 'node server.js');
  assert.equal(commandLabel('python3'), 'python3');
  assert.equal(commandLabel(''), '');
  assert.equal(commandLabel('a-very-long-program-name-indeed and-more').length, 22);
});
