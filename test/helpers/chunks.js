'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const ALL_BYTES = Uint8Array.from({ length: 256 }, (_, i) => i);

// Id, bytes of the id in UTF-8 and payload
const SAMPLES = [
  { id: 'a', idBytes: 1, payload: [42] },
  { id: 'test-id', idBytes: 7, payload: [1, 2, 3, 4, 5] },
  { id: 'empty', idBytes: 5, payload: [] },
  { id: 'special!@#$%', idBytes: 12, payload: [255, 0, 128, 64, 32] },
  { id: 'binary', idBytes: 6, payload: ALL_BYTES },
  { id: 'тест', idBytes: 8, payload: [1, 2, 3] },
  { id: '测试', idBytes: 6, payload: [10, 20, 30] },
  { id: 'emoji-🚀', idBytes: 10, payload: Array(100).fill(42) },
  { id: 'x'.repeat(255), idBytes: 255, payload: [99] },
  { id: `${'é'.repeat(127)}a`, idBytes: 255, payload: [99] },
  { id: '€'.repeat(85), idBytes: 255, payload: [99] },
];

// Ids past the limit, the last two only in bytes
const LONG_IDS = ['a'.repeat(256), 'é'.repeat(128), '🚀'.repeat(64)];

// Cases that both codecs, for Node.js and for browsers, have to pass
const testCodec = ({ chunkEncode, chunkDecode }) => {
  for (const { id, idBytes, payload } of SAMPLES) {
    const label = id.length > 20 ? `${id.slice(0, 3)}... x${id.length}` : id;
    test(`Chunk: ${label} is encoded and decoded`, () => {
      const bytes = Uint8Array.from(payload);
      const chunk = chunkEncode(id, bytes);
      assert.ok(chunk instanceof Uint8Array);
      assert.equal(chunk[0], idBytes);
      assert.equal(chunk.length, 1 + idBytes + bytes.length);
      const decoded = chunkDecode(chunk);
      assert.equal(decoded.id, id);
      assert.deepEqual(decoded.payload, bytes);
    });
  }

  test('Chunk: an id over 255 bytes is refused', () => {
    const payload = Uint8Array.of(1);
    const expected = /ID length 256 exceeds maximum of 255 bytes/;
    for (const id of LONG_IDS) {
      assert.throws(() => chunkEncode(id, payload), expected);
    }
  });
};

module.exports = { SAMPLES, testCodec };
