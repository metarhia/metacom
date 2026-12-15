'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { MessageChannel } = require('node:worker_threads');

const { MetacomPeer } = require('../lib/peer.js');
const { Metacom } = require('../lib/metacom.js');
const { ClientRtcTransport } = require('../lib/client.js');
const { MetacomRouter } = require('../lib/router.js');
const { keyFingerprint } = require('../lib/policy.js');
const { until } = require('./helpers/until.js');
const helpers = require('./helpers/rtc.js');
const { RtcMockPeer, rtcSignals, rtcOptions, mockFingerprint } = helpers;

globalThis.RTCPeerConnection = RtcMockPeer;

const { subtle } = globalThis.crypto;

const createKeys = async () => {
  const keys = await subtle.generateKey({ name: 'Ed25519' }, true, [
    'sign',
    'verify',
  ]);
  const fingerprint = await keyFingerprint(keys.publicKey);
  return { keys, fingerprint };
};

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

const createClient = (t, signaling, protection) => {
  const client = Metacom.create('rtc-host', {
    transport: 'webrtc',
    rtc: rtcOptions(signaling),
    protection,
    reconnectTimeout: 50,
  });
  const errors = [];
  client.on('error', (error) => void errors.push(error));
  t.after(() => client.close());
  return { client, errors };
};

const expectCode = (code) => (error) => {
  assert.equal(error.code, code);
  return true;
};

test('RTC session: bound to both DTLS certificates', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const signaling = rtcSignals();
  const { host, events } = startHost(t, signaling, hostPolicy(keys));
  const policy = { session: 'required', trusted: [fingerprint] };
  const { client } = createClient(t, signaling, policy);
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

test('RTC session: a refused record stops later calls', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const signaling = rtcSignals();
  const { host } = startHost(t, signaling, hostPolicy(keys));
  const received = [];
  const size = ({ text }) => {
    received.push(text.length);
    return text.length;
  };
  host.register('plain', { size });
  host.register('secure', { size }, { protect: true });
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
  await Promise.all([
    assert.rejects(client.api.secure.size(over), expectCode('ECONNRESET')),
    assert.rejects(client.api.secure.size(fits), expectCode('ECONNRESET')),
  ]);
  assert.deepEqual(errors, ['ERECORD']);
  assert.equal(client.protection.endpoint.state, 'failed');
  assert.deepEqual(received, [1400, 1399]);
  await until(() => !host.active);
  await host.open();
  await client.open();
  assert.equal(await client.api.secure.size(fits), 1399);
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
  const { client, errors } = createClient(t, toAttacker, policy);
  const answering = front.open({ rtc: rtcOptions(toAttacker, 'answerer') });
  await assert.rejects(client.open(), expectCode('EHANDSHAKE'));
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
    const { client, errors } = createClient(t, signaling, policy);
    await host.open();
    await withPeerClass(OneFingerprintPeer, async () => {
      await assert.rejects(client.open(), expectCode('EHANDSHAKE'));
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
  const { client } = createClient(t, signaling, policy);
  await assert.rejects(client.open(), expectCode('EHANDSHAKE'));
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
  const { client, errors } = createClient(t, signaling, policy);
  await host.open();
  await assert.rejects(client.open(), expectCode('EUNTRUSTED'));
  assert.equal(errors[0].code, 'EUNTRUSTED', 'no key to present');
  await until(() => host.protection('caller').endpoint.state === 'failed');
  assert.equal(host.protection('caller').endpoint.code, 'EUNTRUSTED');
  assert.deepEqual(events.connect, []);
  const sent = signaling.messages.length;
  await delay(200);
  assert.equal(signaling.messages.length, sent, 'neither side reconnects');
  assert.equal(host.active, false, 'a halted host does not answer');
  await host.open();
  await assert.rejects(client.open(), expectCode('EUNTRUSTED'));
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
  const { client, errors } = createClient(t, signaling, policy);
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
  const { client } = createClient(t, signaling, policy);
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
