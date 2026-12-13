'use strict';

// The last packets of protected streams, written by real hosts after they
// let the stream go

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');

const { Metacom } = require('../lib/metacom.js');
const { MetacomPeer } = require('../lib/peer.js');
const { until } = require('./helpers/until.js');
const sealed = require('./helpers/sealed.js');
const rtc = require('./helpers/rtc.js');

const { createKeys, startServer, responder, initiator, identityOf } = sealed;
const { connectRelay } = sealed;
const { RtcMockPeer, rtcSignals, rtcOptions } = rtc;

globalThis.RTCPeerConnection = RtcMockPeer;

const MiB = 1024 * 1024;
const CHUNK = new Uint8Array(64 * 1024).fill(5);

// Writes until size or until the stream fails, in the background
const flood = (stream, size, report) => {
  const run = async () => {
    try {
      while (report.written < size) {
        if (!stream.write(CHUNK)) await stream.drain();
        report.written += CHUNK.length;
      }
      stream.end();
    } catch {
      report.aborted = true;
    }
  };
  run();
};

// First chunk, then the reader stops as a loop that breaks does
const readFirst = async (readable) => {
  const iterator = readable[Symbol.asyncIterator]();
  const { value } = await iterator.next();
  await iterator.return();
  return value;
};

const closingMethods = (state) => ({
  flood: ({ id, size }, context) => {
    const stream = context.createStream('f', size, id);
    flood(stream, size, state.flood);
    return id;
  },
  first: async ({ id }, context) => {
    const chunk = await readFirst(context.getStream(id));
    return chunk.length;
  },
  read: async ({ id }, context) => {
    try {
      const readable = context.getStream(id);
      state.reading.add(id);
      const blob = await readable.toBlob();
      return `read ${blob.size}`;
    } catch (error) {
      return `failed ${error.message}`;
    }
  },
  cut: ({ id }, context) => {
    const stream = context.createStream('c', 10, id);
    stream.write(new Uint8Array(3));
    stream.terminate();
    return id;
  },
  streams: (args, context) => context.client.streams.size,
});

const setup = async (t) => {
  const { keys, fingerprint } = await createKeys();
  const started = await startServer(t, responder(keys));
  const flood = { written: 0, aborted: false };
  const state = { flood, reading: new Set() };
  started.server.register('close', closingMethods(state), { protect: true });
  const protect = ['secure', 'close', 'win'];
  const policy = initiator(fingerprint, { protect });
  const connected = connectRelay(started.port, policy);
  const { client } = connected;
  t.after(() => client.close());
  await client.open();
  await client.load('close', 'secure');
  await until(() => client.protection.endpoint.state === 'established');
  return { ...started, ...connected, state };
};

const unsealedDrops = (lines) =>
  lines.filter((line) => /Unsealed packet dropped/.test(line));

test('Closing C1: a reader cancels a protected download', async (t) => {
  const { client, state, logger, errors } = await setup(t);
  const size = 32 * MiB;
  const readable = client.createReadable({ protect: true });
  await client.api.close.flood({ id: readable.id, size });
  assert.ok((await readFirst(readable)).length > 0);
  await until(() => state.flood.aborted, 'the server stops writing');
  assert.ok(state.flood.written < size);
  assert.deepEqual(unsealedDrops(logger.errors), []);
  assert.deepEqual(errors, []);
  assert.equal(await client.api.close.streams(), 0, 'no writer left');
});

test('Closing C2: a server stops a protected upload early', async (t) => {
  const { client, errors } = await setup(t);
  const size = 16 * MiB;
  const writable = client.createStream('u', size, { protect: true });
  const first = client.api.close.first({ id: writable.id });
  let written = 0;
  let isAborted = false;
  try {
    while (written < size) {
      if (!writable.write(CHUNK)) await writable.drain();
      written += CHUNK.length;
      await delay(0);
    }
  } catch {
    isAborted = true;
  }
  assert.equal(await first, CHUNK.length);
  assert.ok(isAborted, 'the upload is stopped');
  assert.ok(written < size);
  assert.deepEqual(errors, []);
});

test('Closing C3: an oversized protected chunk is refused', async (t) => {
  const { client, state, logger, errors } = await setup(t);
  const writable = client.createStream('u', 1, { protect: true });
  const failures = [];
  writable.on('error', (error) => void failures.push(error.message));
  const reading = client.api.close.read({ id: writable.id });
  // The chunk that exceeds the size reaches a stream the reader holds
  await until(() => state.reading.has(writable.id));
  writable.write(new Uint8Array(5));
  assert.match(await reading, /^failed Stream exceeded/);
  await until(() => failures.length > 0, 'the writer learns of it');
  assert.deepEqual(unsealedDrops(logger.errors), []);
  assert.deepEqual(errors, []);
});

test('Closing C4: a client writer terminates', async (t) => {
  const { client, errors } = await setup(t);
  const writable = client.createStream('u', 10, { protect: true });
  const reading = client.api.close.read({ id: writable.id });
  writable.write(new Uint8Array(3));
  writable.terminate();
  assert.match(await reading, /^failed /);
  assert.deepEqual(errors, []);
});

test('Closing C5: a server writer terminates', async (t) => {
  const { client, errors } = await setup(t);
  const readable = client.createReadable({ protect: true });
  await client.api.close.cut({ id: readable.id });
  await assert.rejects(readable.toBlob());
  assert.deepEqual(errors, []);
});

test('Closing L1: cancelled downloads leave no writers', async (t) => {
  const { client, state } = await setup(t);
  for (let i = 0; i < 25; i++) {
    state.flood = { written: 0, aborted: false };
    const readable = client.createReadable({ protect: true });
    const size = 8 * MiB;
    await client.api.close.flood({ id: readable.id, size });
    assert.ok((await readFirst(readable)).length > 0);
    const report = state.flood;
    await until(() => report.aborted || report.written >= size);
  }
  assert.equal(await client.api.close.streams(), 0);
});

test('Closing: an RTC host stops a cancelled download', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const signaling = rtcSignals();
  const protection = { session: 'auto', identity: identityOf(keys) };
  const host = new MetacomPeer({
    rtc: rtcOptions(signaling, 'answerer'),
    protection,
  });
  const flood = { written: 0, aborted: false };
  const state = { flood, reading: new Set() };
  host.register('close', closingMethods(state), { protect: true });
  t.after(() => host.close());
  await host.open();
  const client = Metacom.create('rtc-host', {
    transport: 'webrtc',
    rtc: rtcOptions(signaling),
    protection: initiator(fingerprint, { protect: ['close'] }),
  });
  const errors = [];
  client.on('error', (error) => void errors.push(error));
  t.after(() => client.close());
  await client.open();
  await client.load('close');
  const size = 32 * MiB;
  const readable = client.createReadable({ protect: true });
  await client.api.close.flood({ id: readable.id, size });
  assert.ok((await readFirst(readable)).length > 0);
  await until(() => state.flood.aborted, 'the host stops writing');
  assert.ok(state.flood.written < size);
  const writable = client.createStream('u', 10, { protect: true });
  const reading = client.api.close.read({ id: writable.id });
  writable.write(new Uint8Array(3));
  writable.terminate();
  assert.match(await reading, /^failed /);
  assert.deepEqual(errors, []);
});

// A download cancelled while its writer still writes, then more streams
// than ended ids are kept: its late chunks still open as records
test('Closing WIN: late chunks of a forgotten stream', async (t) => {
  const { client, relay, server, errors } = await setup(t);
  server.register(
    'win',
    {
      run: ({ first, ids }, context) => {
        const late = context.createStream('w', 3, first);
        late.write(new Uint8Array([1]));
        setTimeout(() => {
          for (const id of ids) {
            const stream = context.createStream('d', 1, id);
            stream.write(new Uint8Array([2]));
            stream.end();
          }
          setTimeout(() => {
            try {
              late.write(new Uint8Array([3]));
              late.write(new Uint8Array([4]));
              late.end();
            } catch {
              // the terminate arrived first
            }
          }, 800);
        }, 100);
        return true;
      },
    },
    { protect: true },
  );
  const policy = client.protection;
  assert.equal(policy.endpoint.state, 'established');
  await client.load('win');
  const cancelled = client.createReadable({ protect: true });
  const readables = [];
  for (let i = 0; i < 1050; i++) {
    readables.push(client.createReadable({ protect: true }));
  }
  const ids = readables.map((readable) => readable.id);
  const iterator = cancelled[Symbol.asyncIterator]();
  await client.api.win.run({ first: cancelled.id, ids });
  await iterator.next();
  const held = [];
  relay.outbound = (data) => {
    held.push(data);
    return null;
  };
  await cancelled.terminate();
  for (const readable of readables) {
    const blob = await readable.toBlob();
    assert.equal(blob.size, 1);
  }
  await delay(1000);
  relay.outbound = sealed.passThrough;
  for (const data of held) relay.forge(data);
  // Its end reaches a host that let it go, as it does on a plain link
  const codes = errors.map((error) => error.code ?? error.message);
  assert.ok(
    codes.every((code) => /is not initialized$/.test(code)),
    codes,
  );
  assert.equal(relay.closes, 0);
  assert.equal((await client.api.secure.echo({})).sealed, true);
});
