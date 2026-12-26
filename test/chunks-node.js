'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const codec = require('../lib/chunks-node.js');
const { testCodec } = require('./helpers/chunks.js');

const { chunkEncode, chunkDecode } = codec;

testCodec(codec);

test('Chunk / Node.js: decodes Buffer input', () => {
  const chunk = Buffer.from(chunkEncode('buf-id', new Uint8Array([1, 2])));
  const { id, payload } = chunkDecode(chunk);
  assert.equal(id, 'buf-id');
  assert.deepEqual([...payload], [1, 2]);
});

test('Chunk / Node.js: decodes a view with an offset', () => {
  const encoded = chunkEncode('off', new Uint8Array([5, 6, 7]));
  const backing = new Uint8Array(encoded.length + 4);
  backing.set(encoded, 4);
  const { id, payload } = chunkDecode(backing.subarray(4));
  assert.equal(id, 'off');
  assert.deepEqual([...payload], [5, 6, 7]);
});
