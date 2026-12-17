'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  setTimeout: delay,
  setImmediate: settle,
} = require('node:timers/promises');
const { Metacom, MetacomPeer } = require('../metacom.js');
const { watcher } = require('./helpers/watcher.js');
const { RtcMockPeer, rtcSignals, rtcOptions } = require('./helpers/rtc.js');

globalThis.RTCPeerConnection = RtcMockPeer;

test('Peer: absent peers do not interrupt an established caller', async (t) => {
  const signaling = rtcSignals();
  const host = new MetacomPeer({
    reconnectTimeout: 5,
    rtc: [
      rtcOptions(signaling, 'answerer'),
      {
        ...rtcOptions(signaling, 'answerer'),
        peerId: 'absent',
        handshakeTimeout: 5,
      },
    ],
  });
  host.on('error', () => {});
  host.register('test', { echo: (args) => args });
  const client = Metacom.create('host', {
    transport: 'webrtc',
    rtc: rtcOptions(signaling),
  });
  t.after(() => {
    host.close();
    client.close();
  });
  await host.open();
  await client.open();
  await client.load('test');
  await delay(20);
  assert.equal(await client.api.test.echo(7), 7);
});

test('Peer: local RPC, errors, events and bidirectional streams', async (t) => {
  const signaling = rtcSignals();
  const host = new MetacomPeer({ rtc: rtcOptions(signaling, 'answerer') });
  host.register('test', {
    echo: (args) => args,
    fail: () => {
      throw new Error('local failure');
    },
    event: (_args, context) => {
      context.emit('test/changed', 7);
    },
    upload: async ({ id }, context) => {
      const blob = await context.getStream(id).toBlob();
      return [...new Uint8Array(await blob.arrayBuffer())];
    },
    download: ({ id }, context) => {
      const stream = context.createStream('download', 3, id);
      stream.write(new Uint8Array([4, 5, 6]));
      stream.end();
      return id;
    },
  });
  const client = Metacom.create('host', {
    transport: 'webrtc',
    rtc: rtcOptions(signaling),
  });
  t.after(() => {
    client.close();
    host.close();
  });
  await Promise.all([host.open(), client.open()]);
  await client.load('test');
  assert.deepEqual(await client.api.test.echo({ a: 1 }), { a: 1 });
  await assert.rejects(client.api.test.fail(), /local failure/);
  const event = client.api.test.toPromise('changed');
  await client.api.test.event();
  assert.equal(await event, 7);
  const uploader = client.createBlobUploader(
    new Blob([new Uint8Array([1, 2, 3])]),
  );
  const uploaded = client.api.test.upload({ id: uploader.id });
  await uploader.upload();
  assert.deepEqual(await uploaded, [1, 2, 3]);
  const readable = client.createReadable();
  await client.api.test.download({ id: readable.id });
  assert.deepEqual(
    [...new Uint8Array(await (await readable.toBlob()).arrayBuffer())],
    [4, 5, 6],
  );
});

test('Peer: an RTC host rejects an upstream connection or URL', (t) => {
  const rtc = rtcOptions(rtcSignals(), 'answerer');
  const url = 'ws://127.0.0.1:1/';
  const upstream = Metacom.create(url);
  t.after(() => upstream.close());
  const error = { name: 'TypeError', message: /upstream/ };
  assert.throws(() => new MetacomPeer({ rtc, upstream }), error);
  assert.throws(() => new MetacomPeer({ rtc, url }), error);
});

test('Peer: isolated clients share only local handlers', async (t) => {
  const signaling = rtcSignals();
  const host = new MetacomPeer({
    rtc: ['one', 'two'].map((peerId) => ({
      ...rtcOptions(signaling, 'answerer'),
      peerId,
    })),
  });
  host.register('local', {
    who: (_args, { peerId, server }) => ({ peerId, server }),
  });
  const clients = ['one', 'two'].map((localId) =>
    Metacom.create('host', {
      transport: 'webrtc',
      rtc: { ...rtcOptions(signaling), localId },
    }),
  );
  t.after(() => {
    for (const client of clients) client.close();
    host.close();
  });
  await Promise.all([host.open(), ...clients.map((client) => client.open())]);
  for (let index = 0; index < clients.length; index++) {
    const client = clients[index];
    await client.load('remote', 'local');
    assert.equal(client.api.remote, undefined);
    const peerId = index === 0 ? 'one' : 'two';
    assert.deepEqual(await client.api.local.who(), { peerId, server: null });
  }
  clients[0].close();
  assert.equal((await clients[1].api.local.who()).peerId, 'two');
});

test('Peer: RTC caller cancel aborts the host handler', async (t) => {
  const signaling = rtcSignals();
  const host = new MetacomPeer({ rtc: rtcOptions(signaling, 'answerer') });
  const { seen, run } = watcher();
  host.register('test', { run });
  const client = Metacom.create('host', {
    transport: 'webrtc',
    rtc: rtcOptions(signaling),
  });
  t.after(() => {
    client.close();
    host.close();
  });
  await Promise.all([host.open(), client.open()]);
  await client.load('test');
  const controller = new AbortController();
  const call = client.api.test.run({}, { signal: controller.signal });
  call.catch(() => {});
  await delay(30);
  assert.equal(seen.contexts[0].signal.aborted, false);
  controller.abort();
  await assert.rejects(call, { name: 'AbortError' });
  await delay(30);
  assert.equal(seen.reasons[0].code, 'ECANCELED');
});

test('Peer: RTC caller close aborts the host handler', async (t) => {
  const signaling = rtcSignals();
  const host = new MetacomPeer({ rtc: rtcOptions(signaling, 'answerer') });
  const { seen, run } = watcher();
  host.register('test', { run });
  const client = Metacom.create('host', {
    transport: 'webrtc',
    rtc: rtcOptions(signaling),
  });
  t.after(() => {
    client.close();
    host.close();
  });
  await Promise.all([host.open(), client.open()]);
  await client.load('test');
  const call = client.api.test.run();
  await delay(30);
  client.close();
  await assert.rejects(call, { code: 'ECONNRESET' });
  await delay(50);
  assert.equal(seen.reasons[0].code, 'ECONNRESET');
});

test('Peer: a broadcast passes a peer that broke its session', async (t) => {
  const { ClientRtcTransport } = require('../lib/client.js');
  const signaling = rtcSignals();
  const peers = ['broken', 'good'];
  const host = new MetacomPeer({
    rtc: peers.map((peerId) => ({
      ...rtcOptions(signaling, 'answerer'),
      peerId,
    })),
  });
  host.on('error', () => {});
  host.register('test', { echo: (args) => args });
  const created = t.mock.method(RtcMockPeer.prototype, 'createDataChannel');
  const broken = new ClientRtcTransport('host');
  const good = Metacom.create('host', {
    transport: 'webrtc',
    rtc: { ...rtcOptions(signaling), localId: 'good' },
  });
  good.on('error', () => {});
  t.after(() => {
    broken.close();
    good.close();
    host.close();
  });
  await host.open();
  await broken.open({ rtc: { ...rtcOptions(signaling), localId: 'broken' } });
  await good.open();
  await good.load('test');
  let ticks = 0;
  good.api.test.on('tick', () => void ticks++);
  // The host can not write to the broken peer any more
  const ownChannel = created.mock.calls[0].result;
  const hostChannel = ownChannel.other;
  Object.defineProperty(hostChannel, 'bufferedAmount', { value: 1e9 });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const junk = 'x'.repeat(200_000);
  broken.write(JSON.stringify({ type: 'metacom:hello', junk }));
  await settle();
  assert.equal(host.protection('broken').endpoint.state, 'failed');
  for (let i = 0; i < 3; i++) host.broadcast('test/tick', i);
  await settle();
  assert.equal(ticks, 3);
  assert.equal(hostChannel.readyState, 'open', 'the alert may still leave');
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(hostChannel.readyState, 'closed');
});

test('Peer: a returned Error fails the call in an RTC host', async (t) => {
  const signaling = rtcSignals();
  const host = new MetacomPeer({ rtc: rtcOptions(signaling, 'answerer') });
  const coded = (message, code) => Object.assign(new Error(message), { code });
  host.register('test', {
    refuse: () => coded('Not allowed', 403),
    plain: () => new Error('Returned'),
    slow: () => {
      throw coded('Too slow', 'ETIMEOUT');
    },
  });
  const client = Metacom.create('host', {
    transport: 'webrtc',
    rtc: rtcOptions(signaling),
  });
  t.after(() => {
    client.close();
    host.close();
  });
  await Promise.all([host.open(), client.open()]);
  await client.load('test');
  const { refuse, plain, slow } = client.api.test;
  await assert.rejects(refuse(), { message: 'Not allowed', code: 403 });
  await assert.rejects(plain(), { message: 'Returned', code: 500 });
  await assert.rejects(slow(), { message: 'Too slow', code: 408 });
});

// RTC host and one client with the given bounds of unclaimed streams
const startBounded = async (t, options) => {
  const signaling = rtcSignals();
  const rtc = rtcOptions(signaling, 'answerer');
  const host = new MetacomPeer({ rtc, ...options });
  host.on('error', () => {});
  host.register('test', {
    read: async ({ id }, context) => {
      const blob = await context.getStream(id).toBlob();
      return blob.size;
    },
  });
  const client = Metacom.create('host', {
    transport: 'webrtc',
    rtc: rtcOptions(signaling),
  });
  client.on('error', () => {});
  t.after(() => {
    client.close();
    host.close();
  });
  await Promise.all([host.open(), client.open()]);
  await client.load('test');
  const refusals = [];
  const open = (size) => {
    const writable = client.createStream('f', size);
    writable.on('error', (error) => refusals.push([writable.id, error.code]));
    return writable;
  };
  return { client, open, refusals };
};

test('Peer: an RTC host bounds the count of unclaimed streams', async (t) => {
  const { until } = require('./helpers/until.js');
  const bounds = { maxUnclaimedStreams: 2 };
  const { client, open, refusals } = await startBounded(t, bounds);
  const first = open(2);
  open(2);
  const third = open(2);
  await until(() => refusals.length === 1);
  assert.deepEqual(refusals, [[third.id, 429]]);
  const reading = client.api.test.read({ id: first.id });
  await first.write(new Uint8Array([1, 2]));
  await first.end();
  assert.equal(await reading, 2);
  open(2);
  const fifth = open(2);
  await until(() => refusals.length === 2);
  assert.deepEqual(refusals[1], [fifth.id, 429]);
});

test('Peer: an RTC host bounds the bytes of unclaimed streams', async (t) => {
  const { until } = require('./helpers/until.js');
  const bounds = { maxUnclaimedBytes: 1000 };
  const { open, refusals } = await startBounded(t, bounds);
  const first = open(2000);
  await first.write(new Uint8Array(600));
  // 293 for each stream besides its chunks: past the bound with the second
  open(2000);
  const third = open(2000);
  await until(() => refusals.length === 1);
  assert.deepEqual(refusals, [[third.id, 429]]);
});
