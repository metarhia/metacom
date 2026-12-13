'use strict';

// Downgrades and stream table cases found in review

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');

const { Metacom } = require('../lib/metacom.js');
const { ClientRtcTransport } = require('../lib/client.js');
const { chunkEncode } = require('../lib/chunks-node.js');
const { wirePlainChunk } = require('../lib/records.js');
const { MetacomPeer } = require('../lib/peer.js');
const { until } = require('./helpers/until.js');
const sealed = require('./helpers/sealed.js');
const rtc = require('./helpers/rtc.js');

const { createKeys, startServer, responder, initiator, identityOf } = sealed;
const { RtcMockPeer, rtcSignals, rtcOptions } = rtc;

globalThis.RTCPeerConnection = RtcMockPeer;

const expectCode = (code) => (error) => {
  assert.equal(error.code, code);
  return true;
};

// RTC host whose calls of other units go to a server, sealed by the
// selection of its upstream
const startRelayHost = async (t, upstreamPolicy = {}) => {
  const { keys, fingerprint } = await createKeys();
  const server = await startServer(t, responder(keys));
  const url = `ws://127.0.0.1:${server.port}/`;
  const upstream = Metacom.create(url, {
    protection: initiator(fingerprint, upstreamPolicy),
  });
  t.after(() => upstream.close());
  await upstream.open();
  const established = () => upstream.protection.endpoint.state;
  await until(() => established() === 'established');
  const hostKeys = await createKeys();
  const signaling = rtcSignals();
  const options = rtcOptions(signaling, 'answerer');
  const protection = { session: 'auto', identity: identityOf(hostKeys.keys) };
  const host = new MetacomPeer({ rtc: options, protection, upstream });
  t.after(() => host.close());
  await host.open();
  return { server, host, signaling, hostKeys };
};

const createRtcClient = (t, signaling, protection) => {
  const client = Metacom.create('rtc-host', {
    transport: 'webrtc',
    rtc: rtcOptions(signaling),
    protection,
    reconnectTimeout: 50,
  });
  t.after(() => client.close());
  return client;
};

test('Review U1: a plain RTC call is never sealed upstream', async (t) => {
  const { server, signaling } = await startRelayHost(t);
  const client = createRtcClient(t, signaling, { session: 'off' });
  await client.open();
  await client.load('secure', 'open');
  await assert.rejects(client.api.secure.echo({}), expectCode('EPROTECTION'));
  assert.deepEqual(server.state.contexts, [], 'never reached the server');
  assert.equal((await client.api.open.echo({})).sealed, false);
});

test('Review U1: a sealed RTC call goes on sealed', async (t) => {
  const { server, signaling, hostKeys } = await startRelayHost(t);
  const policy = initiator(hostKeys.fingerprint, { protect: ['secure'] });
  const client = createRtcClient(t, signaling, policy);
  await client.open();
  await client.load('secure');
  assert.equal((await client.api.secure.echo({})).sealed, true);
  assert.equal(server.state.contexts.length, 1);
});

test('Review U1: plain RTC traffic is never sealed under all', async (t) => {
  const { server, signaling } = await startRelayHost(t, { protect: '*' });
  const raw = new ClientRtcTransport('host');
  t.after(() => raw.close());
  const received = [];
  raw.on('message', (data) => void received.push(JSON.parse(data)));
  await raw.open({ rtc: rtcOptions(signaling) });
  const init = { type: 'stream', id: 's1', name: 'u', size: 5 };
  raw.write(JSON.stringify(init));
  raw.write(chunkEncode('s1', Buffer.from('plain')));
  raw.write(JSON.stringify({ type: 'stream', id: 's1', status: 'end' }));
  const call = { type: 'call', id: 'c1', method: 'open/upload', args: {} };
  call.args.id = 's1';
  raw.write(JSON.stringify(call));
  await until(() => received.some((packet) => packet.id === 'c1'));
  const reply = received.find((packet) => packet.id === 'c1');
  assert.equal(reply.error.code, 'EPROTECTION');
  const refused = received.find((packet) => packet.id === 's1');
  assert.equal(refused?.error?.code, 'EPROTECTION', 'the stream too');
  assert.deepEqual(server.state.contexts, []);
});

const readText = async (stream) => {
  const chunks = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString();
};

// RTC client whose plain packets are written as they are
test('Review A2: a plain stream marked protect is not sealed', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const signaling = rtcSignals();
  const options = rtcOptions(signaling, 'answerer');
  const protection = { session: 'auto', identity: identityOf(keys) };
  const host = new MetacomPeer({ rtc: options, protection });
  const reads = [];
  const upload = async ({ id }, context) => {
    try {
      reads.push(await readText(context.getStream(id)));
    } catch (error) {
      reads.push(error.code);
    }
    return context.sealed;
  };
  host.register('secure', { upload }, { protect: true });
  t.after(() => host.close());
  await host.open();
  const policy = initiator(fingerprint, { protect: ['secure'] });
  const client = createRtcClient(t, signaling, policy);
  await client.open();
  await client.load('secure');
  await until(() => client.protection.endpoint.state === 'established');
  const init = { type: 'stream', id: 'p1', name: 'u', size: 5, protect: true };
  client.write(JSON.stringify(init));
  client.write(chunkEncode('p1', Buffer.from('plain')));
  client.write(JSON.stringify({ type: 'stream', id: 'p1', status: 'end' }));
  assert.equal(await client.api.secure.upload({ id: 'p1' }), true);
  assert.deepEqual(reads, ['EPROTECTION']);
});

test('Review S1: a plain stream before the keys stays plain', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const reads = [];
  const server = await startServer(t, responder(keys, { protect: '*' }));
  server.server.register('check', {
    read: ({ id }, context) => {
      try {
        context.getStream(id);
        reads.push('read');
      } catch (error) {
        reads.push(error.code);
      }
      return context.sealed;
    },
  });
  const policy = initiator(fingerprint, { protect: ['secure'] });
  const { client, relay } = sealed.connectRelay(server.port, policy);
  t.after(() => client.close());
  relay.on('open', () => {
    const init = { type: 'stream', id: 's1', name: 'u', size: 5 };
    relay.forge(JSON.stringify(init));
    relay.forge(chunkEncode('s1', Buffer.from('plain')));
  });
  await client.open();
  await until(() => client.protection.endpoint.state === 'established');
  assert.equal(client.protection.endpoint.sealing, 'all');
  await client.load('check');
  assert.equal(await client.api.check.read({ id: 's1' }), true);
  assert.deepEqual(reads, ['EPROTECTION']);
});

// A protected stream that ended and still waits to be read, then data
// for it injected on the path
const setupEnded = async (t) => {
  const { keys, fingerprint } = await createKeys();
  const started = await startServer(t, responder(keys));
  const connected = sealed.connectRelay(started.port, initiator(fingerprint));
  t.after(() => connected.client.close());
  const { client } = connected;
  await client.open();
  await client.load('secure');
  await until(() => client.protection.endpoint.state === 'established');
  return { ...started, ...connected };
};

const endedUpload = async (client, relay) => {
  const writable = client.createStream('u', 5, { protect: true });
  const count = relay.sent.length;
  writable.write(Buffer.from('whole'));
  writable.end();
  await delay(30);
  const isBinary = (data) => typeof data !== 'string';
  const [chunk] = relay.sent.slice(count).filter(isBinary);
  return { id: writable.id, chunk };
};

const plainInjections = (id) => ({
  terminate: JSON.stringify({ type: 'stream', id, status: 'terminate' }),
  chunk: wirePlainChunk(chunkEncode(id, Buffer.from('EVIL!'))),
});

for (const name of ['terminate', 'chunk']) {
  test(`Review A1: a plain ${name} after a sealed upload ended`, async (t) => {
    const { client, relay, state } = await setupEnded(t);
    const { id } = await endedUpload(client, relay);
    relay.forge(plainInjections(id)[name]);
    await delay(20);
    assert.equal(await client.api.secure.upload({ id }), 'whole');
    assert.equal(state.closed, 0);
  });

  test(`Review A1: a plain ${name} after a download ended`, async (t) => {
    const { client, relay, errors } = await setupEnded(t);
    const readable = client.createReadable({ protect: true });
    await client.api.secure.download({ id: readable.id, text: 'whole' });
    await delay(30);
    relay.inject(plainInjections(readable.id)[name]);
    await delay(20);
    const blob = await readable.toBlob();
    assert.equal(Buffer.from(await blob.arrayBuffer()).toString(), 'whole');
    assert.ok(errors.some((error) => error.code === 'EPROTECTION'));
    assert.equal(relay.closes, 0);
  });
}

test('Review A1: a sealed chunk replayed after its upload ended', async (t) => {
  const { client, relay, state, logger } = await setupEnded(t);
  const { chunk } = await endedUpload(client, relay);
  relay.forge(chunk);
  await until(() => state.closed === 1);
  assert.ok(logger.errors.some((line) => /ERECORD/.test(line)));
});

test('Review A1: a sealed chunk replayed after a download ended', async (t) => {
  const { client, relay, errors } = await setupEnded(t);
  const readable = client.createReadable({ protect: true });
  await client.api.secure.download({ id: readable.id, text: 'whole' });
  await delay(30);
  const chunk = relay.received.find((data) => typeof data !== 'string');
  relay.inject(chunk);
  await until(() => errors.some((error) => error.code === 'ERECORD'));
});
