'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const browser = require('../lib/chunks-browser.js');
const node = require('../lib/chunks-node.js');
const { SAMPLES, testCodec } = require('./helpers/chunks.js');

testCodec(browser);

test('Chunk / browser: both codecs write the same bytes', () => {
  for (const { id, payload } of SAMPLES) {
    const bytes = Uint8Array.from(payload);
    const chunk = browser.chunkEncode(id, bytes);
    assert.deepEqual(chunk, node.chunkEncode(id, bytes));
  }
});

test('Chunk / browser: each codec reads what the other wrote', () => {
  for (const { id, payload } of SAMPLES) {
    const bytes = Uint8Array.from(payload);
    const expected = { id, payload: bytes };
    const nodeChunk = node.chunkEncode(id, bytes);
    const browserChunk = browser.chunkEncode(id, bytes);
    assert.deepEqual(browser.chunkDecode(nodeChunk), expected);
    assert.deepEqual(node.chunkDecode(browserChunk), expected);
  }
});
