'use strict';

// RTC peers of one host share its upstream but not a trust domain: one
// peer's streams never take the upstream away from the others

const { test } = require('node:test');
const { randomUUID } = require('node:crypto');
const assert = require('node:assert/strict');

const { Metacom } = require('../lib/metacom.js');
const { ClientRtcTransport } = require('../lib/client.js');
const { chunkEncode, chunkDecode } = require('../lib/chunks-node.js');
const { MetacomPeer } = require('../lib/peer.js');
const { until } = require('./helpers/until.js');
const sealed = require('./helpers/sealed.js');
const rtc = require('./helpers/rtc.js');

const { createKeys, startServer, responder, initiator, identityOf } = sealed;
const { RtcMockPeer, rtcSignals } = rtc;

globalThis.RTCPeerConnection = RtcMockPeer;

const PORT_STREAMS = 1024;
const LONG_CALLS = { callTimeout: 60000 };
// Starts with the byte that marks a sealed chunk
const MARKED = new Uint8Array(64 * 1024).fill(1);

const target = (signaling, localId, peerId, role) => ({
  localId,
  peerId,
  role,
  signaling,
  handshakeTimeout: 2000,
});

// RTC host with peers honest and evil, its other units on a server
const startHost = async (t, protect = ['secure'], others = []) => {
  const { keys, fingerprint } = await createKeys();
  const server = await startServer(t, responder(keys));
  const url = `ws://127.0.0.1:${server.port}/`;
  const upstream = Metacom.create(url, {
    protection: initiator(fingerprint, { protect }),
    ...LONG_CALLS,
  });
  t.after(() => upstream.close());
  await upstream.open();
  const state = () => upstream.protection.endpoint.state;
  await until(() => state() === 'established');
  const hostKeys = await createKeys();
  const signaling = rtcSignals();
  const peers = ['honest', 'evil', ...others];
  const host = new MetacomPeer({
    rtc: peers.map((id) => target(signaling, 'host', id, 'answerer')),
    protection: { session: 'auto', identity: identityOf(hostKeys.keys) },
    upstream,
  });
  t.after(() => host.close());
  await host.open();
  const connect = async (id) => {
    const policy = initiator(hostKeys.fingerprint, { protect: ['secure'] });
    const client = Metacom.create(`rtc-${id}`, {
      transport: 'webrtc',
      rtc: target(signaling, id, 'host', 'offerer'),
      protection: policy,
      ...LONG_CALLS,
    });
    t.after(() => client.close());
    await client.open();
    await client.load('secure', 'open');
    await until(() => client.protection.endpoint.state === 'established');
    return client;
  };
  const honest = await connect('honest');
  const evil = await connect('evil');
  return { server, upstream, honest, evil, state, signaling };
};

// Thousands of streams take long on a loaded machine
const REFUSALS_MS = 120000;

// Streams of a peer with a first chunk, so the host forwards them, never
// ended, the refusals they got, and a wait for a number of refusals
const openMany = (client, count, protect) => {
  const refusals = [];
  const waiters = new Set();
  const onError = (error) => {
    refusals.push(error.code);
    for (const waiter of waiters) if (waiter()) waiters.delete(waiter);
  };
  for (let i = 0; i < count; i++) {
    const writable = client.createStream('e', 2, { protect });
    writable.on('error', onError);
    writable.write(MARKED.subarray(0, 1));
  }
  const refused = (expected) =>
    new Promise((resolve, reject) => {
      const check = () => {
        if (refusals.length < expected) return false;
        resolve();
        return true;
      };
      if (check()) return;
      waiters.add(check);
      const fail = () => reject(new Error(`${refusals.length} refused`));
      setTimeout(fail, REFUSALS_MS).unref();
    });
  return { refusals, refused };
};

// The host forwards an upload from its first chunk on, the call follows
const upload = async (client, protect) => {
  const count = 16;
  const writable = client.createStream('u', count * MARKED.length, {
    protect,
  });
  writable.write(MARKED);
  const unit = protect ? 'secure' : 'open';
  const counting = client.api[unit].count({ id: writable.id });
  for (let i = 1; i < count; i++) {
    if (!writable.write(MARKED)) await writable.drain();
  }
  writable.end();
  assert.equal(await counting, count * MARKED.length);
};

test('Ports: plain streams of one peer leave another its upload', async (t) => {
  const { upstream, honest, evil, state } = await startHost(t);
  const writable = honest.createStream('u', 2 * MARKED.length, {
    protect: false,
  });
  writable.write(MARKED);
  const counting = honest.api.open.count({ id: writable.id });
  const extra = 100;
  const { refusals, refused } = openMany(evil, PORT_STREAMS + extra, false);
  await refused(extra);
  assert.ok(refusals.every((code) => code === 429));
  writable.write(MARKED);
  writable.end();
  assert.equal(await counting, 2 * MARKED.length);
  assert.equal(state(), 'established');
  assert.equal(upstream.active, true);
  await upload(honest, false);
});

test('Ports: protected streams of one peer keep the upstream', async (t) => {
  const { upstream, honest, evil, state } = await startHost(t);
  const count = 4097;
  const { refusals, refused } = openMany(evil, count, true);
  await refused(count - PORT_STREAMS);
  assert.ok(refusals.every((code) => code === 429));
  // What the host refused it let go: the peer's own connection stays
  assert.equal(evil.active, true);
  await upload(honest, true);
  await upload(honest, false);
  assert.equal(state(), 'established');
  assert.equal(upstream.active, true);
  assert.equal((await honest.api.secure.echo({})).sealed, true);
});

test('Ports: uploads during an upstream outage leave no share', async (t) => {
  const { upstream, honest, state } = await startHost(t);
  upstream.close();
  await until(() => !upstream.active);
  const { refusals, refused } = openMany(honest, PORT_STREAMS, false);
  await refused(PORT_STREAMS);
  assert.ok(refusals.every((code) => code === 503));
  await upstream.open();
  await until(() => state() === 'established');
  await upload(honest, false);
  await upload(honest, true);
});

test('Ports: finished uploads leave the share at once', async (t) => {
  const { honest } = await startHost(t);
  const chunk = MARKED.subarray(0, 1024);
  for (let i = 0; i < PORT_STREAMS + 76; i++) {
    const writable = honest.createStream('u', chunk.length, { protect: false });
    writable.write(chunk);
    const counting = honest.api.open.count({ id: writable.id });
    writable.end();
    assert.equal(await counting, chunk.length);
  }
});

// Downloads to ids no port announced, which the host terminates upstream
const sprayMethods = {
  run: ({ count }, context) => {
    for (let i = 0; i < count; i++) {
      context.createStream('d', 1, randomUUID());
    }
    return count;
  },
};

test('Ports: downloads no port announced leave the upstream', async (t) => {
  const started = await startHost(t, ['secure', 'spray']);
  const { server, upstream, honest, state } = started;
  server.server.register('spray', sprayMethods, { protect: true });
  await upstream.load('spray');
  assert.equal(await upstream.api.spray.run({ count: 4100 }), 4100);
  const readable = honest.createReadable({ protect: true });
  const text = 'after the spray';
  await honest.api.secure.download({ id: readable.id, text });
  const blob = await readable.toBlob();
  assert.equal(Buffer.from(await blob.arrayBuffer()).toString(), text);
  assert.equal(state(), 'established');
  assert.equal(upstream.active, true);
});

test('Ports: a chunk after the end of an upload stays put', async (t) => {
  const started = await startHost(t, ['secure'], ['raw']);
  const { upstream, state, signaling } = started;
  const relayed = [];
  const relay = upstream.relay.bind(upstream);
  upstream.relay = (packet, data, protect) => {
    if (packet === null) relayed.push(chunkDecode(data).id);
    return relay(packet, data, protect);
  };
  const raw = new ClientRtcTransport('host');
  t.after(() => raw.close());
  const received = [];
  raw.on('message', (data) => void received.push(JSON.parse(data)));
  await raw.open({ rtc: target(signaling, 'raw', 'host', 'offerer') });
  const id = randomUUID();
  const init = { type: 'stream', id, name: 'u', size: 5 };
  raw.write(JSON.stringify(init));
  raw.write(chunkEncode(id, Buffer.from('whole')));
  raw.write(JSON.stringify({ type: 'stream', id, status: 'end' }));
  await until(() => relayed.length === 1);
  raw.write(chunkEncode(id, MARKED.subarray(0, 32)));
  await until(() => received.some((packet) => packet.error?.code === 400));
  assert.deepEqual(relayed, [id]);
  assert.equal(state(), 'established');
  assert.equal(upstream.active, true);
});
