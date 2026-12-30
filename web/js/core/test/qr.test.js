// QR codes against published vectors, and read back by a small reader written for this test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { alignment, errorCorrection, formatBits, qr, qrPath, versionBits } from '../qr.js';

const hex = (text) => Uint8Array.from(text.split(' '), (b) => parseInt(b, 16));

test('error correction: the example of ISO/IEC 18004 (1-M, "01234567") and "HELLO WORLD" (1-M)', () => {
  assert.deepEqual(errorCorrection(hex('10 20 0c 56 61 80 ec 11 ec 11 ec 11 ec 11 ec 11'), 10), hex('a5 24 d4 c1 ed 36 c7 87 2c 55'));
  assert.deepEqual([...errorCorrection([32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17], 10)], [196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
});

test('format and version information, alignment patterns: the tables of the standard', () => {
  const table = ['101010000010010', '101000100100101', '101111001111100', '101101101001011', '100010111111001', '100000011001110', '100111110010111', '100101010100000'];
  table.forEach((bits, mask) => assert.equal(formatBits(mask).toString(2).padStart(15, '0'), bits));
  assert.equal(versionBits(7).toString(2).padStart(18, '0'), '000111110010010100');
  assert.equal(versionBits(20).toString(2).padStart(18, '0'), '010100100110100110');
  assert.deepEqual([1, 2, 7, 14, 20].map(alignment), [[], [6, 18], [6, 22, 38], [6, 26, 46, 66], [6, 34, 62, 90]]);
});

// Reads a symbol of one block (versions 1 to 3) or several, without correcting anything.
const EC = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26];
const BLOCKS = [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16];
const MASK = [(i, j) => (i + j) % 2, (i) => i % 2, (i, j) => j % 3, (i, j) => (i + j) % 3, (i, j) => (((i / 2) | 0) + ((j / 3) | 0)) % 2,
  (i, j) => (i * j) % 2 + (i * j) % 3, (i, j) => ((i * j) % 2 + (i * j) % 3) % 2, (i, j) => ((i + j) % 2 + (i * j) % 3) % 2];
function read(rows) {
  const n = rows.length, version = (n - 17) / 4;
  let format = '';
  for (const [r, c] of [[8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8], [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]]) format += rows[r][c] ? 1 : 0;
  let second = '';
  for (let i = 0; i < 7; i++) second += rows[n - 1 - i][8] ? 1 : 0;
  for (let i = 7; i >= 0; i--) second += rows[8][n - 1 - i] ? 1 : 0;
  assert.equal(second, format, 'both copies of the format');
  const plain = parseInt(format, 2) ^ 0x5412;
  assert.equal(plain >> 13, 0, 'level M');
  const flip = MASK[(plain >> 10) & 7];
  const at = alignment(version);
  const reserved = (r, c) => (r < 9 && c < 9) || (r < 9 && c >= n - 8) || (r >= n - 8 && c < 9) || r === 6 || c === 6 ||
    (version >= 7 && ((r < 6 && c >= n - 11) || (c < 6 && r >= n - 11))) ||
    at.some((y) => at.some((x) => !((y === 6 && x === 6) || (y === 6 && x === n - 7) || (y === n - 7 && x === 6)) && Math.abs(r - y) < 3 && Math.abs(c - x) < 3));
  const bits = [];
  let up = true;
  for (let c = n - 1; c > 0; c -= 2, up = !up) {
    if (c === 6) c--;
    for (let k = 0; k < n; k++) {
      const r = up ? n - 1 - k : k;
      for (const col of [c, c - 1]) if (!reserved(r, col)) bits.push((rows[r][col] ? 1 : 0) ^ (flip(r, col) === 0 ? 1 : 0));
    }
  }
  const all = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) all.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  const count = BLOCKS[version], ec = EC[version], total = all.length - count * ec;
  const blocks = Array.from({ length: count }, (_, i) => ({ size: Math.floor(total / count) + (i >= count - (total % count) ? 1 : 0), data: [], check: [] }));
  let next = 0;
  for (let i = 0; i <= Math.floor(total / count); i++) for (const b of blocks) if (i < b.size) b.data.push(all[next++]);
  for (let i = 0; i < ec; i++) for (const b of blocks) b.check.push(all[next++]);
  for (const b of blocks) assert.deepEqual([...errorCorrection(b.data, ec)], b.check);
  const text = blocks.flatMap((b) => b.data).map((b) => b.toString(2).padStart(8, '0')).join('');
  assert.equal(text.slice(0, 4), '0100', 'byte mode');
  const wide = version < 10 ? 8 : 16, length = parseInt(text.slice(4, 4 + wide), 2);
  return new TextDecoder().decode(Uint8Array.from({ length }, (_, i) => parseInt(text.slice(4 + wide + i * 8, 12 + wide + i * 8), 2)));
}

test('what goes in comes out, at every size and with every mask', () => {
  const sizes = new Set();
  for (let length = 1; length <= 666; length += 7) {
    const text = Array.from({ length }, (_, i) => String.fromCharCode(33 + ((i * 31 + length) % 90))).join('');
    const rows = qr(text);
    sizes.add(rows.length);
    assert.equal(read(rows), text);
  }
  assert.equal(sizes.size, 20);
  for (let mask = 0; mask < 8; mask++) assert.equal(read(qr('https://relay.example/#pair=ñ👻', { mask })), 'https://relay.example/#pair=ñ👻');
  assert.throws(() => qr('x'.repeat(667)), RangeError);
  assert.equal(qr('x'.repeat(14)).length, 21);
  assert.equal(qr('x'.repeat(15)).length, 25);
});

test('the path draws the dark modules, inside a quiet zone of four', () => {
  const rows = qr('ghost'), { size, path } = qrPath('ghost');
  assert.equal(size, rows.length + 8);
  const drawn = rows.map((r) => r.map(() => false));
  for (const [, x, y, w] of path.matchAll(/M(\d+) (\d+)h(\d+)v1H\d+z/g)) for (let i = 0; i < +w; i++) drawn[y - 4][+x - 4 + i] = true;
  assert.deepEqual(drawn, rows);
});
