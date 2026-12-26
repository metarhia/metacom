'use strict';

const timers = require('node:timers/promises');
const { Readable, PassThrough } = require('node:stream');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const assert = require('node:assert');

const metautil = require('metautil');

const { MetaReadable, MetaWritable } = require('../lib/streams.js');
const { chunkDecode } = require('../lib/chunks-node.js');

const UINT_8_MAX = 255;

const generatePacket = () => {
  const id = randomUUID();
  const name = metautil.random(UINT_8_MAX).toString();
  const size = metautil.random(UINT_8_MAX);
  return { id, name, size };
};

const generateDataView = () => {
  const encoder = new TextEncoder();
  const length = metautil.random(UINT_8_MAX);
  const codes = Array.from({ length }, () => metautil.random(UINT_8_MAX));
  const chars = codes.map((code) => String.fromCharCode(code));
  const randomString = chars.join('');
  return encoder.encode(randomString);
};

const createWritable = (id, name, size) => {
  const writeBuffer = [];
  const transport = {
    send: (packet) => writeBuffer.push(JSON.stringify(packet)),
    write: (data) => writeBuffer.push(data),
  };
  const writable = new MetaWritable(id, name, size, transport);
  return { writable, writeBuffer };
};

const populateStream = (stream) => {
  const fill = (buffer) => {
    const readable = Readable.from(buffer);
    readable.on('data', (chunk) => stream.push(chunk));
    readable.on('end', () => stream.close());
    return readable;
  };
  return { with: fill };
};

test('MetaWritable', async (t) => {
  await t.test('constructor', () => {
    const { id, name, size } = generatePacket();
    const { writeBuffer } = createWritable(id, name, size);
    assert.strictEqual(writeBuffer.length, 1);
    const packet = writeBuffer.pop();
    assert.strictEqual(typeof packet, 'string');
    const parsed = JSON.parse(packet);
    assert.strictEqual(parsed.type, 'stream');
    assert.strictEqual(parsed.id, id);
    assert.strictEqual(parsed.name, name);
    assert.strictEqual(parsed.size, size);
  });

  await t.test('end: should send packet with "end" status', () => {
    const { id, name, size } = generatePacket();
    const { writable, writeBuffer } = createWritable(id, name, size);
    assert.strictEqual(writeBuffer.length, 1);
    writable.end();
    assert.strictEqual(writeBuffer.length, 2);
    const packet = writeBuffer.pop();
    assert.strictEqual(typeof packet, 'string');
    const parsed = JSON.parse(packet);
    assert.strictEqual(parsed.type, 'stream');
    assert.strictEqual(parsed.id, id);
    assert.strictEqual(parsed.status, 'end');
  });

  await t.test('terminate: sends packet with "terminate" status', () => {
    const { id, name, size } = generatePacket();
    const { writable, writeBuffer } = createWritable(id, name, size);
    assert.strictEqual(writeBuffer.length, 1);
    writable.terminate();
    assert.strictEqual(writeBuffer.length, 2);
    const packet = writeBuffer.pop();
    assert.strictEqual(typeof packet, 'string');
    const parsed = JSON.parse(packet);
    assert.strictEqual(parsed.type, 'stream');
    assert.strictEqual(parsed.id, id);
    assert.strictEqual(parsed.status, 'terminate');
  });

  await t.test('write: should send encoded packet', () => {
    const { id, name, size } = generatePacket();
    const { writable, writeBuffer } = createWritable(id, name, size);
    const dataView = generateDataView();
    assert.strictEqual(writeBuffer.length, 1);
    const result = writable.write(dataView);
    assert.strictEqual(result, true);
    assert.strictEqual(writeBuffer.length, 2);
    const packet = writeBuffer.pop();
    assert.strictEqual(typeof packet, 'object');
    assert.strictEqual(packet.constructor.name, 'Uint8Array');
    const decoded = chunkDecode(packet);
    assert.strictEqual(decoded.id, id);
    assert.deepStrictEqual(decoded.payload, dataView);
  });

  await t.test('write: waits for transport drain when full', async () => {
    const written = [];
    let release = null;
    const transport = {
      send: () => {},
      write: (chunk) => written.push(chunk) > 1,
      drain: () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    };
    const writable = new MetaWritable('id', 'name', 6, transport);
    const chunks = [Buffer.from('abc'), Buffer.from('def')];
    Readable.from(chunks).pipe(writable);
    await timers.setTimeout(20);
    assert.strictEqual(written.length, 1);
    release();
    await timers.setTimeout(20);
    assert.strictEqual(written.length, 2);
  });
});

test('Stream termination reports a failed write locally', async () => {
  const failure = new Error('Connection lost');
  const fail = () => {
    throw failure;
  };
  const readable = new MetaReadable('r', 'file', 1, { cancel: fail });
  const { writable } = createWritable('w', 'file', 1);
  writable.transport.send = fail;
  const errors = [];
  for (const stream of [writable, readable]) {
    stream.on('error', (error) => void errors.push(error));
    await stream.terminate();
    await stream.terminate();
  }
  assert.deepStrictEqual(errors, [failure, failure]);
  assert.strictEqual(readable.status, 'terminated');
  assert.throws(() => writable.write(Buffer.alloc(1)), failure);
});

test('MetaReadable', async (t) => {
  await t.test('iterates stream', async () => {
    const dataView = generateDataView();
    const { id, name } = generatePacket();
    const size = dataView.buffer.byteLength;
    const stream = new MetaReadable(id, name, size);
    const buffer = Buffer.from(dataView.buffer);
    populateStream(stream).with(buffer);
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    const received = Buffer.concat(chunks);
    assert.deepStrictEqual(received, buffer);
  });

  await t.test('toBlob', async () => {
    const dataView = generateDataView();
    const { id, name } = generatePacket();
    const size = dataView.buffer.byteLength;
    const stream = new MetaReadable(id, name, size);
    const buffer = Buffer.from(dataView.buffer);
    populateStream(stream).with(buffer);
    const blob = await stream.toBlob();
    const arrayBuffer = await blob.arrayBuffer();
    const received = new Uint8Array(arrayBuffer);
    assert.deepStrictEqual(received, dataView);
  });

  await t.test('push: keeps order of chunks over highWaterMark', async () => {
    const count = 60;
    const options = { highWaterMark: 2 };
    const stream = new MetaReadable('id', 'name', count, options);
    const pushes = new Array(count).fill(null);
    for (let i = 0; i < count; i++) {
      pushes[i] = stream.push(Buffer.from([i]));
    }
    const received = [];
    for await (const chunk of stream) {
      received.push(chunk[0]);
      if (received.length === count) break;
    }
    await Promise.all(pushes);
    const expected = Array.from({ length: count }, (_, i) => i);
    assert.deepStrictEqual(received, expected);
  });

  await t.test('push: rejects when too many chunks wait', async () => {
    const stream = new MetaReadable('id', 'name', 1003, { highWaterMark: 1 });
    const pushes = new Array(1002).fill(null);
    for (let i = 0; i < pushes.length; i++) {
      pushes[i] = stream.push(Buffer.from([i]));
    }
    const overflow = stream.push(Buffer.from([0]));
    await assert.rejects(overflow, /Stream overflow occurred/);
    await stream.terminate();
    await Promise.all(pushes);
  });

  await t.test('close: rejects a truncated stream', async () => {
    const short = new MetaReadable('id1', 'name', 10);
    await short.push(Buffer.alloc(4));
    await assert.rejects(short.close(), /Stream size mismatch: 4 of 10 bytes/);
    await assert.rejects(short.read(), /Stream size mismatch/);
    assert.strictEqual(short.status, 'terminated');
  });

  await t.test('push: rejects bytes beyond the declared size', async () => {
    const long = new MetaReadable('id2', 'name', 2);
    await assert.rejects(long.push(Buffer.alloc(4)), /exceeded its declared/);
    await assert.rejects(long.close(), /exceeded its declared/);
    assert.strictEqual(long.status, 'terminated');
  });

  await t.test('close: waits for queued chunks to be read', async () => {
    const stream = new MetaReadable('id', 'name', 4);
    await stream.push(Buffer.alloc(4));
    const closing = stream.close();
    await stream.read();
    await closing;
    assert.strictEqual(stream.status, 'closed');
  });

  await t.test('pipe: writes chunks to node:stream Writable', async () => {
    const data = Buffer.from('chunk-1/chunk-2');
    const stream = new MetaReadable('id', 'name', data.length);
    const writable = new PassThrough();
    const chunks = [];
    writable.on('data', (chunk) => chunks.push(chunk));
    const finished = stream.finalize(writable);
    await stream.push(data.subarray(0, 8));
    await stream.push(data.subarray(8));
    await stream.close();
    await finished;
    assert.deepStrictEqual(Buffer.concat(chunks), data);
  });
});

test('StreamQuota: a stream counts until claimed or finished', async () => {
  const { StreamQuota } = require('../lib/streams.js');
  const quota = new StreamQuota({ maxUnclaimedStreams: 2 });
  assert.strictEqual(quota.maxBytes, 64 * 1024 * 1024);
  const first = new MetaReadable('a', 'f', 10, { quota });
  const second = new MetaReadable('bb', 'f', 10, { quota });
  assert.strictEqual(quota.streams, 2);
  assert.strictEqual(quota.accepts('c', 'f'), false);
  // Id, name and 256 bytes for each, and 256 bytes besides those of a chunk
  assert.strictEqual(quota.bytes, 1 + 1 + 256 + 2 + 1 + 256);
  await first.push(new Uint8Array(4));
  assert.strictEqual(quota.bytes, 1 + 1 + 256 + 4 + 256 + 2 + 1 + 256);
  first.claim();
  assert.strictEqual(first.claimed, true);
  assert.strictEqual(quota.streams, 1);
  assert.strictEqual(quota.bytes, 2 + 1 + 256);
  await first.push(new Uint8Array(4));
  assert.strictEqual(quota.bytes, 2 + 1 + 256, 'claimed bytes not counted');
  second.abort();
  assert.deepStrictEqual([quota.streams, quota.bytes], [0, 0]);
  first.claim();
  assert.deepStrictEqual([quota.streams, quota.bytes], [0, 0]);
});

test('StreamQuota: bytes of unclaimed streams have one bound', async () => {
  const { StreamQuota } = require('../lib/streams.js');
  const quota = new StreamQuota({ maxUnclaimedBytes: 2000 });
  const first = new MetaReadable('a', 'f', 2000, { quota });
  const second = new MetaReadable('b', 'f', 2000, { quota });
  await first.push(new Uint8Array(400));
  await assert.rejects(second.push(new Uint8Array(600)), {
    message: 'Stream overflow occurred',
  });
  await second.push(new Uint8Array(30));
  await first.push(new Uint8Array(30));
  assert.strictEqual(quota.bytes, 2 * 258 + 460 + 3 * 256);
  assert.strictEqual(quota.accepts('c', 'f'), false, 'it would not fit');
  first.claim();
  assert.strictEqual(quota.bytes, 258 + 30 + 256);
  assert.strictEqual(quota.accepts('c', 'x'.repeat(1199)), true);
  assert.strictEqual(quota.accepts('c', 'x'.repeat(1200)), false);
  assert.strictEqual(quota.accepts('c', '\u044f'.repeat(600)), false, 'UTF-8');
});

test('StreamQuota: empty chunks are bounded too', async () => {
  const { StreamQuota } = require('../lib/streams.js');
  const quota = new StreamQuota({ maxUnclaimedBytes: 258 + 2 * 256 });
  const stream = new MetaReadable('a', 'f', 1, { quota });
  await stream.push(new Uint8Array(0));
  await stream.push(new Uint8Array(0));
  await assert.rejects(stream.push(new Uint8Array(0)), {
    message: 'Stream overflow occurred',
  });
});

test('StreamQuota: a peer that is not known has fewer bytes', async () => {
  const { StreamQuota } = require('../lib/streams.js');
  const MIB = 1024 * 1024;
  let isKnown = false;
  const create = (options) => new StreamQuota(options, () => isKnown);
  const quota = create();
  assert.strictEqual(quota.maxBytes, 4 * MIB);
  const own = create({ maxInitialUnclaimedBytes: 1000 });
  const stream = new MetaReadable('a', 'f', 2000, { quota: own });
  const push = () => stream.push(new Uint8Array(800));
  await assert.rejects(push(), { message: 'Stream overflow occurred' });
  assert.strictEqual(own.accepts('b', 'x'.repeat(800)), false);
  // Never more than a known one
  const small = create({ maxUnclaimedBytes: 500 });
  assert.strictEqual(small.maxBytes, 500);
  isKnown = true;
  assert.strictEqual(quota.maxBytes, 64 * MIB);
  assert.strictEqual(own.accepts('b', 'x'.repeat(800)), true);
  await push();
  for (const maxInitialUnclaimedBytes of [0, -1, 1.5, '4096', null, NaN]) {
    const options = { maxInitialUnclaimedBytes };
    const error = { name: 'TypeError', message: /maxInitialUnclaimedBytes/ };
    assert.throws(() => create(options), error);
  }
});

test('StreamQuota: an unclaimed chunk holds only its bytes', async () => {
  const { StreamQuota } = require('../lib/streams.js');
  const quota = new StreamQuota();
  const stream = new MetaReadable('a', 'f', 2000, { quota });
  const segment = Buffer.alloc(1000, 1);
  await stream.push(segment.subarray(10, 20));
  await stream.push(segment.subarray(0, 900));
  const small = await stream.read();
  const large = await stream.read();
  assert.deepStrictEqual([...small], new Array(10).fill(1));
  assert.strictEqual(small.buffer.byteLength, 10);
  assert.strictEqual(large.buffer, segment.buffer, 'not copied');
});

test('MetaReadable: waiting counts chunks over highWaterMark', async () => {
  const stream = new MetaReadable('id', 'name', 10, { highWaterMark: 1 });
  await stream.push(new Uint8Array(1));
  await stream.push(new Uint8Array(1));
  const third = stream.push(new Uint8Array(1));
  assert.strictEqual(stream.waiting, 1);
  await stream.read();
  await third;
  assert.strictEqual(stream.waiting, 0);
  assert.strictEqual(stream.bytesRead, 1);
});

test('Streams: the mark of a sealed one is not a public property', () => {
  const { SEALED } = require('../lib/streams.js');
  const arrival = { sealed: false };
  const readable = new MetaReadable('a', 'name', 1, { arrival });
  assert.strictEqual(readable[SEALED], false);
  arrival.sealed = true;
  assert.strictEqual(readable[SEALED], true);
  assert.strictEqual(new MetaReadable('b', 'name', 1)[SEALED], false);
  const { writable } = createWritable('c', 'name', 1);
  assert.strictEqual(writable[SEALED], false);
  for (const stream of [readable, writable]) {
    assert.strictEqual('sealed' in stream, false);
    assert.throws(() => {
      stream[SEALED] = true;
    }, TypeError);
  }
});
