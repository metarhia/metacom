'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { RecordLayer, RECORD_LIMIT, recordNonce } = require('../lib/records.js');
const { chunkKind, wirePlainChunk } = require('../lib/records.js');
const { hostPlainChunk, PLAIN_CHUNK } = require('../lib/records.js');
const { SEALED_CHUNK } = require('../lib/records.js');
const { chunkEncode, chunkDecode } = require('../lib/chunks-node.js');

const { subtle } = globalThis.crypto;

const createCipher = async (usage) => {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(32));
  const key = await subtle.importKey('raw', bytes, 'AES-GCM', false, [usage]);
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  return { key, iv, bytes };
};

// Both directions of one session: what one side seals the other opens
const createPair = async (limit, peerLimit = limit) => {
  const forward = await createCipher('encrypt');
  const backward = await createCipher('encrypt');
  const asDecrypt = async ({ bytes, iv }) => {
    const usages = ['decrypt'];
    const key = await subtle.importKey('raw', bytes, 'AES-GCM', false, usages);
    return { key, iv };
  };
  const send = { key: forward.key, iv: forward.iv };
  const receive = await asDecrypt(backward);
  const peerSend = { key: backward.key, iv: backward.iv };
  const peerReceive = await asDecrypt(forward);
  const local = new RecordLayer({ send, receive }, limit);
  const peer = { send: peerSend, receive: peerReceive };
  const remote = new RecordLayer(peer, peerLimit);
  return { local, remote };
};

const dataOf = (text) => JSON.parse(text).data;

test('Records: nonce is the IV XOR a 64-bit sequence', () => {
  const iv = new Uint8Array(12).fill(0xa5);
  assert.deepEqual(recordNonce(iv, 0), iv);
  const seen = new Set();
  for (let i = 0; i < 4096; i++) seen.add(recordNonce(iv, i).join());
  assert.equal(seen.size, 4096, 'a nonce never repeats within a direction');
  const high = recordNonce(new Uint8Array(12), 2 ** 32 + 1);
  assert.deepEqual(Array.from(high), [0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 1]);
  const last = recordNonce(new Uint8Array(12), RECORD_LIMIT - 1);
  assert.deepEqual(Array.from(last.slice(8)), [0, 255, 255, 255]);
  assert.deepEqual(iv, new Uint8Array(12).fill(0xa5), 'IV unchanged');
});

test('Records: text and chunks share one sequence', async () => {
  const { local, remote } = await createPair();
  const first = await local.sealText('{"type":"call","id":"1"}');
  const chunk = await local.sealChunk('s1', new Uint8Array([1, 2, 3]));
  const second = await local.sealText('{"type":"call","id":"1"}');
  assert.notEqual(dataOf(first), dataOf(second), 'same text, new nonce');
  assert.equal(JSON.parse(first).type, 'sealed');
  const decoded = chunkDecode(chunk);
  assert.equal(decoded.id, 's1', 'stream id stays in the clear');
  assert.equal(chunkKind(chunk), SEALED_CHUNK);
  assert.equal(decoded.payload.length, 1 + 3 + 16);
  assert.equal(
    await remote.openText(dataOf(first)),
    '{"type":"call","id":"1"}',
  );
  const opened = await remote.openChunk('s1', decoded.payload);
  assert.deepEqual(chunkDecode(opened).payload, new Uint8Array([1, 2, 3]));
  assert.equal(
    await remote.openText(dataOf(second)),
    '{"type":"call","id":"1"}',
  );
});

test('Records: out of order, replayed or moved records fail', async () => {
  const { local, remote } = await createPair();
  const first = await local.sealText('{"n":1}');
  const second = await local.sealText('{"n":2}');
  await assert.rejects(remote.openText(dataOf(second)), { code: 'ERECORD' });
  const fresh = await createPair();
  const a = await fresh.local.sealText('{"n":1}');
  await fresh.remote.openText(dataOf(a));
  await assert.rejects(fresh.remote.openText(dataOf(a)), { code: 'ERECORD' });
  const other = await createPair();
  await assert.rejects(other.remote.openText(dataOf(first)), {
    code: 'ERECORD',
  });
  const chunks = await createPair();
  const sealed = await chunks.local.sealChunk('a', new Uint8Array([7]));
  const { payload } = chunkDecode(sealed);
  await assert.rejects(chunks.remote.openChunk('b', payload), {
    code: 'ERECORD',
  });
  const reflected = await createPair();
  const own = await reflected.local.sealText('{"n":1}');
  await assert.rejects(reflected.local.openText(dataOf(own)), {
    code: 'ERECORD',
  });
});

test('Records: a key seals no more than its limit', async () => {
  const { local, remote } = await createPair(3);
  for (let i = 0; i < 3; i++) {
    assert.equal(local.exhausted, false);
    const record = await local.sealText(`{"n":${i}}`);
    await remote.openText(dataOf(record));
  }
  assert.equal(local.exhausted, true);
  await assert.rejects(local.sealText('{"n":3}'), { code: 'ELIMIT' });
  const strict = await createPair(10, 3);
  for (let i = 0; i < 3; i++) {
    const record = await strict.local.sealText('{}');
    await strict.remote.openText(dataOf(record));
  }
  const over = await strict.local.sealText('{}');
  await assert.rejects(strict.remote.openText(dataOf(over)), {
    code: 'ERECORD',
  });
});

test('Records: every chunk on the wire says its kind', () => {
  // A host's payload that starts like a record stays plain
  const host = chunkEncode('s', new Uint8Array([SEALED_CHUNK, 2, 3]));
  const wire = wirePlainChunk(host);
  assert.equal(chunkKind(wire), PLAIN_CHUNK);
  const { id, payload } = chunkDecode(wire);
  assert.equal(id, 's');
  assert.deepEqual([...payload], [PLAIN_CHUNK, SEALED_CHUNK, 2, 3]);
  const received = new Uint8Array(wire);
  assert.deepEqual(hostPlainChunk(wire), host);
  assert.deepEqual(wire, received, 'the received bytes stay as they came');
  const empty = chunkEncode('s', new Uint8Array(0));
  assert.equal(chunkKind(empty), -1, 'a chunk without a kind');
  assert.equal(chunkKind(wirePlainChunk(empty)), PLAIN_CHUNK);
  assert.equal(chunkKind(new Uint8Array(0)), -1);
});
