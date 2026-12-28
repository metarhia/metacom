'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { MessageChannel } = require('node:worker_threads');

const { MetacomPeer } = require('../lib/peer.js');
const { Metacom } = require('../lib/metacom.js');
const { ClientRtcTransport } = require('../lib/client.js');
const { ProtectedLink } = require('../lib/link.js');
const { MetacomRouter } = require('../lib/router.js');
const { createKeys, createRtcClient } = require('./helpers/sealed.js');
const { isSealedText } = require('./helpers/sealed.js');
const { watcher } = require('./helpers/watcher.js');
const { until } = require('./helpers/until.js');
const helpers = require('./helpers/rtc.js');
const { RtcMockPeer, rtcSignals, rtcOptions, mockFingerprint } = helpers;

globalThis.RTCPeerConnection = RtcMockPeer;

const hostPolicy = ({ publicKey, privateKey }) => ({
  session: 'required',
  identity: { publicKey, privateKey, credential: 'host' },
  timeout: 1000,
});

const startHost = (t, signaling, protection) => {
  const rtc = rtcOptions(signaling, 'answerer');
  const host = new MetacomPeer({ rtc, protection, reconnectTimeout: 50 });
  host.register('test', {
    who: (args, context) => context.protection,
  });
  const events = { connect: [], errors: [], protection: [] };
  host.on('connect', (id) => void events.connect.push(id));
  host.on('error', (error) => void events.errors.push(error));
  host.on('protection', (event) => void events.protection.push(event));
  t.after(() => host.close());
  return { host, events };
};

test('RTC session: bound to both DTLS certificates', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const signaling = rtcSignals();
  const { host, events } = startHost(t, signaling, hostPolicy(keys));
  const policy = { session: 'required', trusted: [fingerprint] };
  const { client } = createRtcClient(t, signaling, policy);
  await host.open();
  await client.open();
  assert.equal(client.active, true);
  const peers = [...RtcMockPeer.peers.values()];
  const offer = peers.find((peer) => peer.localDescription.type === 'offer');
  const answer = peers.find((peer) => peer.localDescription.type === 'answer');
  const { endpoint, hops } = client.protection;
  assert.equal(endpoint.state, 'established');
  assert.equal(endpoint.binding, 'dtls');
  assert.equal(endpoint.audience, 'rtc:host');
  assert.equal(endpoint.peer.verified, true);
  assert.equal(endpoint.peer.credential, 'host');
  assert.equal(hops[0].authenticated, 'verified');
  assert.equal(client.protection.ordinary, 'endpoint');
  assert.equal(client.protection.selected, 'endpoint');
  assert.equal(hops[0].fingerprints.local, mockFingerprint(offer.id));
  assert.equal(hops[0].fingerprints.remote, mockFingerprint(answer.id));

  await until(() => events.connect.length === 1);
  const seen = host.protection('caller');
  assert.equal(seen.endpoint.state, 'established');
  assert.equal(seen.endpoint.role, 'responder');
  assert.equal(seen.endpoint.binding, 'dtls');
  assert.equal(seen.endpoint.peer, null);
  assert.equal(seen.endpoint.id, endpoint.id);
  assert.equal(seen.hops[0].authenticated, 'fingerprint', 'no key to verify');
  const states = events.protection.map((event) => {
    const { state } = event.protection.endpoint;
    return state;
  });
  assert.ok(states.includes('pending'));
  assert.equal(states.at(-1), 'established');

  await client.load('test');
  const context = await client.api.test.who();
  assert.equal(context.endpoint.state, 'established');
  assert.equal(Object.hasOwn(context.endpoint, 'exporter'), false);
});

test('RTC session: the host attaches a peer only after it', async (t) => {
  const { keys } = await createKeys();
  const signaling = rtcSignals();
  const { host, events } = startHost(t, signaling, hostPolicy(keys));
  await host.open();
  const raw = new ClientRtcTransport('host');
  t.after(() => raw.close());
  const received = [];
  raw.on('message', (data) => void received.push(JSON.parse(data)));
  await raw.open({ rtc: rtcOptions(signaling) });
  await assert.rejects(host.call('test', 'who'), { code: 'EPROTECTION' });
  assert.throws(() => host.createReadable(), { code: 'EPROTECTION' });
  raw.write(JSON.stringify({ type: 'call', id: 'c1', method: 'test/who' }));
  await until(() => received.length === 1);
  assert.deepEqual(received[0], {
    type: 'callback',
    id: 'c1',
    error: { message: 'Endpoint session required', code: 'EPROTECTION' },
  });
  assert.deepEqual(events.connect, []);
  await until(() => !raw.active, 'host closes after its timeout');
  assert.equal(host.protection('caller').endpoint.state, 'unavailable');
});

test('RTC session: a closed channel admits no sealed call', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const signaling = rtcSignals();
  const { host } = startHost(t, signaling, hostPolicy(keys));
  const policy = {
    session: 'required',
    trusted: [fingerprint],
    protect: ['test'],
  };
  const { client } = createRtcClient(t, signaling, policy);
  const { seen, run } = watcher();
  host.register('test', { run });
  const created = t.mock.method(RtcMockPeer.prototype, 'createDataChannel');
  const opened = t.mock.method(ProtectedLink.prototype, 'open');
  await host.open();
  await client.open();
  const channel = created.mock.calls[0].result.other;
  channel.addEventListener('message', () => channel.close());
  const links = opened.mock.calls.map((entry) => entry.this);
  const link = links.find((item) => item.endpoint.role === 'responder');
  const close = link.close.bind(link);
  let calls;
  t.mock.method(link, 'close', () => {
    calls = link.tracked.calls;
    close();
  });
  const disconnected = host.toPromise('disconnect');
  client.send({ type: 'call', id: 'sealed', method: 'test/run' });
  await disconnected;
  assert.equal(calls, 0);
  assert.equal(seen.contexts.length, 0);
});

test('RTC session: a refused stream leaves the tables', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const signaling = rtcSignals();
  const { host, events } = startHost(t, signaling, hostPolicy(keys));
  const policy = { trusted: [fingerprint], protect: '*' };
  const { client } = createRtcClient(t, signaling, policy);
  const opened = t.mock.method(ProtectedLink.prototype, 'open');
  await host.open();
  await client.open();
  await client.load('test');
  const links = opened.mock.calls.map((entry) => entry.this);
  const link = links.find((item) => item.endpoint.role === 'responder');
  client.send({ type: 'stream', id: 'c:bad', name: 'bad', size: -1 });
  await until(() => events.errors.length > 0);
  assert.equal(events.errors[0].message, 'Invalid stream metadata');
  assert.equal(link.tracked.streams, 0);
});

test('RTC session: a handler reads one kept description', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const signaling = rtcSignals();
  const { host } = startHost(t, signaling, hostPolicy(keys));
  const policy = { session: 'required', trusted: [fingerprint], protect: '*' };
  const { client } = createRtcClient(t, signaling, policy);
  const { seen, run } = watcher();
  host.register('test', { run });
  const created = t.mock.method(RtcMockPeer.prototype, 'createDataChannel');
  const opened = t.mock.method(ProtectedLink.prototype, 'open');
  await host.open();
  await client.open();
  client.send({ type: 'call', id: 'first', method: 'test/run' });
  await until(() => seen.contexts.length === 1);
  const [context] = seen.contexts;
  const { protection } = context;
  assert.equal(protection.endpoint.state, 'established');
  assert.equal(protection.hops[0].authenticated, 'fingerprint');
  assert.equal(context.protection, protection);
  assert.equal(host.protection('caller'), protection);
  // The channel closes before its last record is opened: until then the
  // facts are those of the connection the record came from
  const links = opened.mock.calls.map((entry) => entry.this);
  const link = links.find((item) => item.endpoint.role === 'responder');
  const close = link.close.bind(link);
  let last = null;
  t.mock.method(link, 'close', () => {
    last = context.protection;
    close();
  });
  const channel = created.mock.calls[0].result.other;
  channel.addEventListener('message', () => channel.close());
  const disconnected = host.toPromise('disconnect');
  client.send({ type: 'event', name: 'test/last' });
  await disconnected;
  assert.equal(last, protection);
  assert.equal(context.protection, protection);
  assert.equal(host.protection('caller')?.endpoint.state ?? 'off', 'off');
});

test('RTC session: a late handler keeps its own connection', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const signaling = rtcSignals();
  const { host } = startHost(t, signaling, hostPolicy(keys));
  const { seen, run } = watcher();
  host.register('test', { run });
  await host.open();
  const connectAs = async ({ publicKey, privateKey }) => {
    const identity = { publicKey, privateKey };
    const policy = { session: 'required', trusted: [fingerprint], identity };
    const { client } = createRtcClient(t, signaling, policy);
    await client.open();
    return client;
  };
  const first = await createKeys();
  const second = await createKeys();
  const client = await connectAs(first.keys);
  client.send({ type: 'call', id: 'first', method: 'test/run' });
  await until(() => seen.contexts.length === 1);
  const [context] = seen.contexts;
  const disconnected = host.toPromise('disconnect');
  client.close();
  await disconnected;
  await until(() => signaling.listeners.size > 0, 'host listens again');
  await connectAs(second.keys);
  const peerOf = ({ endpoint }) => endpoint.peer?.fingerprint;
  await until(() => {
    const current = host.protection('caller');
    return current !== null && peerOf(current) === second.fingerprint;
  });
  assert.equal(peerOf(context.protection), first.fingerprint);
});

test('RTC session: a refusal under a call id stays sealed', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const signaling = rtcSignals();
  const { host } = startHost(t, signaling, hostPolicy(keys));
  const ids = ['same'];
  const client = Metacom.create('rtc-host', {
    transport: 'webrtc',
    rtc: rtcOptions(signaling),
    protection: {
      session: 'required',
      trusted: [fingerprint],
      protect: ['test'],
    },
    generateId: () => ids.shift(),
  });
  t.after(() => client.close());
  const { seen, run } = watcher();
  host.register('test', { run });
  await host.open();
  await client.open();
  const write = t.mock.method(ClientRtcTransport.prototype, 'write');
  const refusals = [];
  client.on('error', (error) => void refusals.push(error.message));
  client.send({ type: 'call', id: 'c:same', method: 'test/run' });
  await until(() => seen.contexts.length === 1);
  const stream = client.createStream('f', 1, { protect: true });
  assert.equal(stream.id, 'c:same');
  stream.write(new Uint8Array(2));
  await until(() => refusals.length > 0);
  assert.deepEqual(refusals, ['Packet structure error']);
  const data = write.mock.calls.map((entry) => entry.arguments[0]);
  const texts = data.filter((item) => typeof item === 'string');
  assert.equal(texts.length, 3, 'the call, the stream and its refusal');
  for (const text of texts) assert.ok(isSealedText(text), text);
});

test('RTC session: a closing peer takes no calls or broadcasts', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const signaling = rtcSignals();
  const peers = ['one', 'two'];
  const host = new MetacomPeer({
    rtc: peers.map((peerId) => ({
      ...rtcOptions(signaling, 'answerer'),
      peerId,
    })),
    protection: hostPolicy(keys),
    maxUnclaimedStreams: 1,
  });
  const run = t.mock.fn();
  host.register('test', { run });
  const errors = [];
  host.on('error', (error) => void errors.push(error));
  const [one, two] = peers.map((localId) =>
    Metacom.create('host', {
      transport: 'webrtc',
      rtc: { ...rtcOptions(signaling), localId },
      protection: {
        session: 'required',
        trusted: [fingerprint],
        protect: ['secure'],
      },
    }),
  );
  t.after(() => {
    one.close();
    two.close();
    host.close();
  });
  const created = t.mock.method(RtcMockPeer.prototype, 'createDataChannel');
  await host.open();
  await one.open();
  await two.open();
  await two.load('test');
  const ticks = [];
  two.api.test.on('tick', (value) => void ticks.push(value));
  const channel = created.mock.calls[0].result.other;
  const disconnected = host.toPromise('disconnect');
  let messages = 0;
  channel.addEventListener('message', () => {
    if (++messages === 4) channel.close();
  });
  // The plain call and both stream inits wait for the first record to open.
  one.send({ type: 'event', name: 'secure/tick' });
  one.send({ type: 'call', id: 'late', method: 'test/run' });
  one.createStream('a', 1);
  one.createStream('b', 1);
  await one.toPromise('close');
  host.broadcast('test/tick', 1);
  assert.equal(await disconnected, 'one');
  await two.call('test', 'run');
  assert.equal(run.mock.callCount(), 1);
  assert.deepEqual(ticks, [1]);
  assert.deepEqual(errors, []);
});

test('RTC session: oversized messages leave the sequence intact', async (t) => {
  const opened = t.mock.method(ProtectedLink.prototype, 'open');
  const { keys, fingerprint } = await createKeys();
  const signaling = rtcSignals();
  const rtc = { ...rtcOptions(signaling, 'answerer'), maxMessageBytes: 2049 };
  const host = new MetacomPeer({ rtc, protection: hostPolicy(keys) });
  t.after(() => host.close());
  const received = [];
  const size = ({ text }) => {
    received.push(text.length);
    return text.length;
  };
  host.register('plain', { size });
  const big = () => 'é'.repeat(1024);
  host.register('secure', { size, big }, { protect: true });
  const client = Metacom.create('rtc-host', {
    transport: 'webrtc',
    rtc: { ...rtcOptions(signaling), maxMessageBytes: 2049 },
    protection: {
      session: 'required',
      trusted: [fingerprint],
      protect: ['secure'],
    },
  });
  t.after(() => client.close());
  const errors = [];
  client.on('error', (error) => void errors.push(error.code));
  await host.open();
  await client.open();
  await client.load('plain', 'secure');
  // With a UUID call id these seal to 2,049 and 2,050 bytes respectively.
  const fits = { text: 'x'.repeat(1399) };
  const over = { text: 'x'.repeat(1400) };
  assert.equal(await client.api.plain.size(over), 1400);
  assert.equal(await client.api.secure.size(fits), 1399);
  const { id } = client.protection.endpoint;
  const next = client.api.secure.size(fits);
  await assert.rejects(client.api.secure.size(over), RangeError);
  assert.equal(await next, 1399);
  await assert.rejects(client.api.secure.size({ text: big() }), RangeError);
  await assert.rejects(client.api.secure.big(), { code: 413 });
  const stream = client.createStream('f', 2049, { protect: true });
  stream.on('error', () => {});
  assert.throws(() => stream.write(new Uint8Array(2049)), RangeError);
  assert.equal(await client.api.secure.size(fits), 1399);
  assert.deepEqual(received, [1400, 1399, 1399, 1399]);
  const links = opened.mock.calls.map((entry) => entry.this);
  assert.equal(links.length, 2);
  for (const link of links) assert.equal(link.tracked.streams, 0);
  assert.deepEqual(errors, []);
  assert.equal(client.protection.endpoint.id, id);
  assert.equal(client.protection.endpoint.state, 'established');
});

// Attacker answers the client and calls the host with certificates of
// its own, relaying every packet between both data channels
test('Stripping (e): WebRTC relay with its own certificates', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const toHost = rtcSignals();
  const toAttacker = rtcSignals();
  const { host, events } = startHost(t, toHost, hostPolicy(keys));
  await host.open();
  const front = new ClientRtcTransport('caller');
  const back = new ClientRtcTransport('host');
  t.after(() => {
    front.close();
    back.close();
  });
  front.on('message', (data) => back.write(data));
  back.on('message', (data) => front.write(data));
  await back.open({ rtc: rtcOptions(toHost) });
  const verify = async () => {
    throw new Error('verify must not run for a broken binding');
  };
  const policy = { session: 'required', trusted: [fingerprint], verify };
  const { client, errors } = createRtcClient(t, toAttacker, policy);
  const answering = front.open({ rtc: rtcOptions(toAttacker, 'answerer') });
  await assert.rejects(client.open(), { code: 'EHANDSHAKE' });
  await answering;
  assert.equal(client.protection.endpoint.state, 'failed');
  assert.equal(errors[0].code, 'EHANDSHAKE');
  await until(() => !back.active, 'the relay loses the host');
  const seen = host.protection('caller').endpoint;
  assert.notEqual(seen.state, 'established');
  assert.deepEqual(events.connect, [], 'host never attached the relay');
  const offers = toAttacker.messages.length;
  await delay(200);
  assert.equal(toAttacker.messages.length, offers, 'client does not retry');
  assert.equal(client.active, false);
});

const withoutFingerprints = (sdp) => {
  const lines = sdp.split('\n');
  const kept = lines.filter((line) => !line.startsWith('a=fingerprint:'));
  return kept.join('\n');
};

// Offer the host receives has no certificate, as if signaling stripped it
class StrippedOfferPeer extends RtcMockPeer {
  async setRemoteDescription(value) {
    if (value.type !== 'offer') return super.setRemoteDescription(value);
    const sdp = withoutFingerprints(value.sdp);
    return super.setRemoteDescription({ type: value.type, sdp });
  }
}

class OneFingerprintPeer extends RtcMockPeer {
  static mode = 'none';

  async setLocalDescription(value) {
    await super.setLocalDescription(value);
    const { sdp } = this.localDescription;
    const lines = sdp.split('\n');
    const kept = lines.filter((line) => !line.startsWith('a=fingerprint:'));
    if (OneFingerprintPeer.mode === 'two') {
      kept.push('a=fingerprint:sha-256 01:AA', 'a=fingerprint:sha-256 02:BB');
    }
    const description = { type: value.type, sdp: kept.join('\n') };
    this.localDescription = { ...description, toJSON: () => description };
  }
}

const withPeerClass = async (Peer, run) => {
  globalThis.RTCPeerConnection = Peer;
  try {
    await run();
  } finally {
    globalThis.RTCPeerConnection = RtcMockPeer;
  }
};

test('RTC session: no binding without exactly one fingerprint', async (t) => {
  const { keys, fingerprint } = await createKeys();
  for (const mode of ['none', 'two']) {
    OneFingerprintPeer.mode = mode;
    const signaling = rtcSignals();
    const { host } = startHost(t, signaling, hostPolicy(keys));
    let verified = 0;
    const verify = async () => {
      verified++;
      return true;
    };
    const policy = { session: 'required', trusted: [fingerprint], verify };
    const { client, errors } = createRtcClient(t, signaling, policy);
    await host.open();
    await withPeerClass(OneFingerprintPeer, async () => {
      await assert.rejects(client.open(), { code: 'EHANDSHAKE' });
    });
    assert.equal(verified, 0, 'verify never sees an empty binding');
    assert.equal(errors[0].code, 'EHANDSHAKE');
    const { endpoint, hops } = client.protection;
    assert.equal(endpoint.state, 'failed');
    assert.equal(hops[0].authenticated, 'none');
    assert.equal(hops[0].fingerprints, null);
    client.close();
    host.close();
  }
});

test('RTC session: a host without a fingerprint fails it', async (t) => {
  const { keys, fingerprint } = await createKeys();
  globalThis.RTCPeerConnection = StrippedOfferPeer;
  t.after(() => {
    globalThis.RTCPeerConnection = RtcMockPeer;
  });
  const signaling = rtcSignals();
  const { host, events } = startHost(t, signaling, hostPolicy(keys));
  await host.open();
  const policy = { session: 'required', trusted: [fingerprint] };
  const { client } = createRtcClient(t, signaling, policy);
  await assert.rejects(client.open(), { code: 'EHANDSHAKE' });
  const seen = host.protection('caller');
  assert.equal(seen.endpoint.state, 'failed');
  assert.equal(seen.hops[0].fingerprints, null);
  assert.ok(events.errors.some((error) => error.code === 'EHANDSHAKE'));
  assert.deepEqual(events.connect, []);
});

// Host refuses an anonymous client, so the host side fails and halts
test('RTC session: open() restarts a failed peer', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const stranger = await createKeys();
  const signaling = rtcSignals();
  const strict = { requireKey: true, trusted: [stranger.fingerprint] };
  const protection = { ...hostPolicy(keys), ...strict };
  const { host, events } = startHost(t, signaling, protection);
  const policy = { session: 'required', trusted: [fingerprint] };
  const { client, errors } = createRtcClient(t, signaling, policy);
  await host.open();
  await assert.rejects(client.open(), { code: 'EUNTRUSTED' });
  assert.equal(errors[0].code, 'EUNTRUSTED', 'no key to present');
  await until(() => host.protection('caller').endpoint.state === 'failed');
  assert.equal(host.protection('caller').endpoint.code, 'EUNTRUSTED');
  assert.deepEqual(events.connect, []);
  const sent = signaling.messages.length;
  await delay(200);
  assert.equal(signaling.messages.length, sent, 'neither side reconnects');
  assert.equal(host.active, false, 'a halted host does not answer');
  await host.open();
  await assert.rejects(client.open(), { code: 'EUNTRUSTED' });
  await until(() => events.errors.length === 2);
  assert.equal(events.errors[1].code, 'EUNTRUSTED');
});

test('RTC session: policies that do not apply are refused', () => {
  const { port1 } = new MessageChannel();
  const protection = { session: 'off' };
  assert.throws(
    () => new MetacomPeer({ port: port1, protection }),
    /no endpoint session/,
  );
  const upstream = Metacom.create('ws://127.0.0.1:1/');
  assert.throws(
    () => new MetacomRouter({ upstream, protection }),
    /belongs to the upstream/,
  );
  port1.close();
});

// A host that answers sessions without requiring them attaches at open;
// a session established later must not attach the peer a second time
test('RTC session: an optional host keeps the peer it attached', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const signaling = rtcSignals();
  const protection = { ...hostPolicy(keys), session: 'auto' };
  const { host, events } = startHost(t, signaling, protection);
  const disconnects = [];
  host.on('disconnect', (id) => void disconnects.push(id));
  const policy = { session: 'required', trusted: [fingerprint] };
  const { client, errors } = createRtcClient(t, signaling, policy);
  const opens = [];
  client.on('open', () => void opens.push(client.protection.endpoint.state));
  await host.open();
  await client.open();
  await until(() => host.protection('caller').endpoint.state === 'established');
  await delay(50);
  assert.deepEqual(events.connect, ['caller']);
  assert.deepEqual(disconnects, []);
  assert.deepEqual(opens, ['established']);
  assert.equal(client.active, true);
  await client.load('test');
  const context = await client.api.test.who();
  assert.equal(context.endpoint.state, 'established');
  assert.deepEqual(errors, []);
});

// The host judges a key when the old connection is gone: its verdict must
// not establish the peer link that was reconnected meanwhile
test('RTC session: a late verdict stays with its connection', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const clientKeys = await createKeys();
  const signaling = rtcSignals();
  const releases = [];
  const verify = () => new Promise((resolve) => void releases.push(resolve));
  const protection = { ...hostPolicy(keys), verify, timeout: 3000 };
  const { host, events } = startHost(t, signaling, protection);
  const { publicKey, privateKey } = clientKeys.keys;
  const identity = { publicKey, privateKey };
  const policy = { session: 'required', trusted: [fingerprint], identity };
  const { client } = createRtcClient(t, signaling, policy);
  await host.open();
  client.open().catch(() => {});
  await until(() => releases.length === 1);
  const answer = [...RtcMockPeer.peers.values()].find(
    (peer) => peer.localDescription?.type === 'answer',
  );
  answer.close();
  await until(() => releases.length === 2, 'reconnected and judging again');
  releases[0](true);
  await delay(50);
  assert.equal(host.protection('caller').endpoint.state, 'pending');
  assert.deepEqual(events.connect, []);
  releases[1](true);
  await until(() => events.connect.length === 1, 'attached after its own');
  await until(() => client.protection.endpoint.state === 'established');
  const seen = host.protection('caller').endpoint;
  assert.equal(seen.state, 'established');
  assert.equal(seen.peer.fingerprint, clientKeys.fingerprint);
  assert.deepEqual(events.errors, []);
});

test('RTC session: host calls, replies and streams are sealed', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const signaling = rtcSignals();
  const protection = { ...hostPolicy(keys), protect: ['files'] };
  const { host } = startHost(t, signaling, protection);
  const policy = { session: 'required', trusted: [fingerprint] };
  const { client } = createRtcClient(t, signaling, policy);
  const copy = async ({ input, output }, context) => {
    const source = context.getStream(input);
    const target = context.createStream('copy', source.size, output);
    for await (const chunk of source) target.write(chunk);
    target.end();
    return context.sealed;
  };
  const { seen, run } = watcher();
  client.register('files', { copy, run }, { protect: true });
  client.register('private', { read: () => true }, { protect: true });
  await host.open();
  await client.open();
  const write = t.mock.method(ClientRtcTransport.prototype, 'write');
  const options = { peerId: 'caller', protect: true };
  const upload = host.createStream('original', 3, options);
  const download = host.createReadable(options);
  const args = { input: upload.id, output: download.id };
  const call = host.call('files', 'copy', args, options);
  upload.write(Buffer.from('abc'));
  upload.end();
  assert.equal(await call, true);
  assert.equal(await (await download.toBlob()).text(), 'abc');
  const controller = new AbortController();
  const waiting = host.call('files', 'run', {}, { signal: controller.signal });
  await until(() => seen.contexts.length === 1);
  controller.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  await until(() => seen.reasons.length === 1);
  assert.equal(seen.reasons[0].code, 'ECANCELED');
  const data = write.mock.calls.map((entry) => entry.arguments[0]);
  const text = data.filter((item) => typeof item === 'string');
  assert.equal(text.length, 8);
  for (const item of text) assert.equal(JSON.parse(item).type, 'sealed');
  const plain = host.createStream('original', 1);
  const refused = host.call('files', 'copy', { input: plain.id });
  await assert.rejects(refused, { code: 'EPROTECTION' });
  plain.terminate();
  await assert.rejects(host.call('private', 'read'), { code: 'EPROTECTION' });
  const take = ({ id }, context) => context.getStream(id).name;
  client.register('open', { take });
  const { id } = host.createStream('sealed', 1, options);
  const taken = host.call('open', 'take', { id });
  await assert.rejects(taken, { code: 'EPROTECTION' });
});

test('RTC session: a refused sealed call leaves the stream', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const signaling = rtcSignals();
  const protection = { ...hostPolicy(keys), protect: ['files'] };
  const { host } = startHost(t, signaling, protection);
  const client = Metacom.create('rtc-host', {
    transport: 'webrtc',
    rtc: rtcOptions(signaling),
    protection: { session: 'required', trusted: [fingerprint] },
    maxUnclaimedStreams: 1,
  });
  t.after(() => client.close());
  const take = ({ id }, context) => context.getStream(id).claimed;
  client.register('files', { take }, { protect: true });
  client.register('open', { take });
  await host.open();
  await client.open();
  const plain = host.createStream('plain', 1);
  const { id } = plain;
  const refusal = { code: 'EPROTECTION' };
  await assert.rejects(host.call('files', 'take', { id }), refusal);
  // It still fills the quota, so the next stream is refused
  const next = host.createStream('next', 1);
  const refused = host.call('open', 'take', { id: next.id });
  await assert.rejects(refused);
  assert.equal(await host.call('open', 'take', { id }), true);
  const last = host.createStream('last', 1);
  assert.equal(await host.call('open', 'take', { id: last.id }), true);
});
