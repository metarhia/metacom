'use strict';

// Downgrades and stream table cases found in review

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');

const { Metacom } = require('../lib/metacom.js');
const { chunkEncode } = require('../lib/chunks-node.js');
const { wirePlainChunk } = require('../lib/records.js');
const { MetacomPeer } = require('../lib/peer.js');
const { until } = require('./helpers/until.js');
const sealed = require('./helpers/sealed.js');
const rtc = require('./helpers/rtc.js');

const { createKeys, startServer, responder, initiator, identityOf } = sealed;
const { RtcMockPeer, rtcSignals, rtcOptions } = rtc;

globalThis.RTCPeerConnection = RtcMockPeer;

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
  const client = Metacom.create('rtc-host', {
    transport: 'webrtc',
    rtc: rtcOptions(signaling),
    protection: initiator(fingerprint),
  });
  t.after(() => client.close());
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
