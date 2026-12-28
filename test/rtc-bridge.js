'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const metacom = require('../metacom.js');
const { Metacom, MetacomPeer, MetacomProxy } = metacom;
const { MetacomRtcBridge, ClientRtcBridgeTransport } = metacom;
const { ClientEventTransport } = metacom;
const { until } = require('./helpers/until.js');
const { readText } = require('./helpers/server.js');
const { createKeys, identityOf } = require('./helpers/sealed.js');
const helpers = require('./helpers/rtc.js');
const { RtcTarget, RtcMockPeer, rtcSignals, rtcOptions } = helpers;
const { mockFingerprint } = helpers;

globalThis.RTCPeerConnection = RtcMockPeer;

const bridgeWorker = (t) => {
  const old = globalThis.self;
  const scope = new RtcTarget();
  const container = new RtcTarget();
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    'navigator',
  );
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { serviceWorker: container },
  });
  t.after(() =>
    Object.defineProperty(globalThis, 'navigator', navigatorDescriptor),
  );
  const source = {
    id: 'owner',
    url: 'https://example.test/owner',
    postMessage(data) {
      container.dispatch('message', { data });
    },
  };
  scope.location = {
    origin: 'https://example.test',
    host: 'example.test',
    protocol: 'https:',
  };
  scope.clients = { matchAll: async () => [source] };
  globalThis.self = scope;
  t.after(() => {
    globalThis.self = old;
  });
  const worker = {
    postMessage: (data, ports = []) => {
      scope.dispatch('message', {
        data,
        ports,
        source,
        origin: scope.location.origin,
      });
    },
  };
  container.controller = worker;
  return { scope, worker, source, container };
};

test('RTC bridge: a long text of the peer is refused', async (t) => {
  const { worker } = bridgeWorker(t);
  const signaling = rtcSignals();
  const host = new MetacomPeer({ rtc: rtcOptions(signaling, 'answerer') });
  host.register('test', { text: ({ size }) => 'x'.repeat(size) });
  const proxy = new MetacomProxy({
    url: 'host',
    transport: 'rtc-bridge',
    bridge: { peerId: 'host', authorize: () => true },
    maxInitialTextSize: 4000,
  });
  proxy.on('error', () => {});
  host.on('error', () => {});
  const opening = proxy.open();
  const accepting = host.open();
  const bridge = MetacomRtcBridge.attach(worker, rtcOptions(signaling));
  const transport = new ClientEventTransport('host');
  const tab = new Metacom('host', transport, { worker });
  tab.on('error', () => {});
  t.after(() => {
    tab.close();
    proxy.close();
    bridge.close();
    host.close();
  });
  await Promise.all([opening, accepting, bridge.ready]);
  await tab.open();
  const text = await tab.call('test', 'text', { size: 3000 });
  assert.equal(text.length, 3000);
  const refused = tab.call('test', 'text', { size: 5000 });
  await assert.rejects(refused, { code: 503 });
  await until(() => bridge.closed);
});

test('RTC bridge: proxy RPC, events, streams and owner loss', async (t) => {
  const { worker, scope } = bridgeWorker(t);
  const signaling = rtcSignals();
  const host = new MetacomPeer({ rtc: rtcOptions(signaling, 'answerer') });
  host.register('test', {
    echo: (args) => args,
    event: (_args, context) => {
      context.emit('test/changed', 9);
    },
    upload: async ({ id }, context) => [
      ...new Uint8Array(
        await (await context.getStream(id).toBlob()).arrayBuffer(),
      ),
    ],
    download: ({ id }, context) => {
      const stream = context.createStream('file', 3, id);
      stream.write(new Uint8Array([7, 8, 9]));
      stream.end();
    },
  });
  const proxy = new MetacomProxy({
    url: 'host',
    transport: 'rtc-bridge',
    bridge: { peerId: 'host', authorize: (client) => client.id === 'owner' },
  });
  proxy.register('local', { sum: ({ a, b }) => a + b });
  const opening = proxy.open();
  const accepting = host.open();
  const bridge = MetacomRtcBridge.attach(worker, rtcOptions(signaling));
  const tabs = new Array(2).fill(null);
  t.after(() => {
    for (const tab of tabs) tab.close();
    proxy.close();
    bridge.close();
    host.close();
  });
  await Promise.all([opening, accepting, bridge.ready]);
  for (let index = 0; index < tabs.length; index++) {
    const transport = new ClientEventTransport('host');
    const tab = new Metacom('host', transport, { worker });
    tabs[index] = tab;
    await tab.open();
    await tab.load('test', 'local');
  }
  const replies = await Promise.all(
    tabs.map((tab, index) => tab.api.test.echo({ index })),
  );
  assert.deepEqual(replies, [{ index: 0 }, { index: 1 }]);
  assert.equal(await tabs[0].api.local.sum({ a: 2, b: 3 }), 5);
  const event = tabs[0].api.test.toPromise('changed');
  await tabs[0].api.test.event();
  assert.equal(await event, 9);
  const uploader = tabs[0].createBlobUploader(new Blob(['hello']));
  const upload = tabs[0].api.test.upload({ id: uploader.id });
  await uploader.upload();
  assert.deepEqual(await upload, [...new TextEncoder().encode('hello')]);
  const readable = tabs[1].createReadable();
  await tabs[1].api.test.download({ id: readable.id });
  assert.deepEqual(
    [...new Uint8Array(await (await readable.toBlob()).arrayBuffer())],
    [7, 8, 9],
  );
  bridge.close();
  await delay(10);
  assert.equal(proxy.active, false);
  assert.equal(bridge.closed, true);
  assert.ok(scope.listeners.get('message').length > 0);
});

test('RTC bridge: authorization, cancellation and timeout', async (t) => {
  const { worker } = bridgeWorker(t);
  const signaling = rtcSignals();
  const transport = new ClientRtcBridgeTransport('host');
  await assert.rejects(transport.open(), /authorization/);
  const pending = transport.open({
    bridge: {
      peerId: 'host',
      authorize: () => false,
      handshakeTimeout: 2000,
    },
  });
  const rejected = MetacomRtcBridge.attach(worker, rtcOptions(signaling));
  await assert.rejects(rejected.ready, /rejected/);
  transport.close();
  await assert.rejects(pending, /closed/);
  rejected.close();
  const timeout = transport.open({
    bridge: {
      peerId: 'host',
      authorize: () => true,
      handshakeTimeout: 5,
    },
  });
  await assert.rejects(timeout, /timeout/);
  transport.close();
});

test('RTC bridge: controller change, reattach and bounded drain', async (t) => {
  const { worker, container } = bridgeWorker(t);
  const signaling = rtcSignals();
  const host = new MetacomPeer({ rtc: rtcOptions(signaling, 'answerer') });
  const transport = new ClientRtcBridgeTransport('host');
  const options = { bridge: { peerId: 'host', authorize: () => true } };
  const owners = [];
  const attach = async () => {
    const opening = transport.open(options);
    const accepting = host.open();
    const owner = MetacomRtcBridge.attach(worker, rtcOptions(signaling));
    owners.push(owner);
    await Promise.all([opening, accepting, owner.ready]);
    return owner;
  };
  t.after(() => {
    transport.close();
    for (const owner of owners) owner.close();
    host.close();
  });
  const first = await attach();
  assert.throws(
    () => transport.write('x'.repeat(17 * 1024 * 1024)),
    /queue limit/,
  );
  transport.write(
    JSON.stringify({
      type: 'call',
      id: 'drain',
      method: 'system/introspect',
      args: [],
    }),
  );
  await transport.drain();
  container.controller = {};
  container.dispatch('controllerchange');
  await delay(10);
  assert.equal(first.closed, true);
  assert.equal(transport.active, false);
  transport.close();
  host.close();
  container.controller = worker;
  const second = await attach();
  assert.equal(second.closed, false);
  transport.write(
    JSON.stringify({
      type: 'call',
      id: 'closing',
      method: 'system/introspect',
      args: [],
    }),
  );
  const draining = transport.drain();
  transport.close();
  await draining;
  await delay(10);
  assert.equal(second.closed, true);
});

test('RTC bridge: protection reaches the worker and its tabs', async (t) => {
  const { worker } = bridgeWorker(t);
  const signaling = rtcSignals();
  const host = new MetacomPeer({ rtc: rtcOptions(signaling, 'answerer') });
  const proxy = new MetacomProxy({
    url: 'host',
    transport: 'rtc-bridge',
    bridge: { peerId: 'host', authorize: (client) => client.id === 'owner' },
  });
  const idle = proxy.server.protection;
  assert.deepEqual(
    idle.hops.map((hop) => hop.link),
    ['rtc-bridge', 'webrtc'],
  );
  assert.equal(idle.hops[1].fingerprints, null);
  assert.equal(idle.ordinary, 'hop');
  const opening = proxy.open();
  const accepting = host.open();
  const bridge = MetacomRtcBridge.attach(worker, rtcOptions(signaling));
  const transport = new ClientEventTransport('host');
  const tab = new Metacom('host', transport, { worker });
  t.after(() => {
    tab.close();
    proxy.close();
    bridge.close();
    host.close();
  });
  await Promise.all([opening, accepting, bridge.ready]);
  await tab.open();
  const peers = [...RtcMockPeer.peers.values()];
  const offer = peers.find((peer) => peer.localDescription.type === 'offer');
  const answer = peers.find((peer) => peer.localDescription.type === 'answer');
  const upstream = proxy.server.protection;
  const links = upstream.hops.map((hop) => hop.link);
  assert.deepEqual(links, ['rtc-bridge', 'webrtc']);
  assert.equal(upstream.hops[0].network, false);
  const webrtc = upstream.hops[1];
  assert.equal(webrtc.name, 'host');
  assert.equal(webrtc.authenticated, 'fingerprint');
  assert.equal(webrtc.fingerprints.local, mockFingerprint(offer.id));
  assert.equal(webrtc.fingerprints.remote, mockFingerprint(answer.id));
  const tabLinks = tab.protection.hops.map((hop) => hop.link);
  assert.deepEqual(tabLinks, ['service-worker', 'rtc-bridge', 'webrtc']);
  assert.equal(tab.protection.hops[2].name, 'host');
  assert.equal(tab.protection.ordinary, 'hop');
  assert.equal(tab.protection.intermediaries, 'unknown');

  const statuses = [];
  tab.on('status', (status) => void statuses.push(status));
  await until(() => tab.protection.hops[2].route === 'direct');
  assert.equal(proxy.server.protection.hops[1].route, 'direct');
  assert.equal(tab.protection.hops[2].route, 'direct');
  offer.candidateTypes = ['relay', 'host'];
  offer.sctp.transport.iceTransport.dispatch('selectedcandidatepairchange');
  await until(() => tab.protection.hops[2].route === 'relay');
  assert.equal(proxy.server.protection.hops[1].route, 'relay');
  assert.equal(tab.protection.hops[2].route, 'relay');
  assert.equal(statuses.at(-1).protection, tab.protection);
});

test('RTC bridge: attachment of the first version is rejected', async (t) => {
  const { worker } = bridgeWorker(t);
  const transport = new ClientRtcBridgeTransport('host');
  const options = { bridge: { peerId: 'host', authorize: () => true } };
  const pending = transport.open(options);
  pending.catch(() => {});
  t.after(() => transport.close());
  const { port1, port2 } = new MessageChannel();
  const reply = new Promise((resolve) => {
    port1.addEventListener('message', ({ data }) => resolve(data));
  });
  port1.start();
  const attach = {
    protocol: 'metacom:rtc-bridge',
    version: 1,
    generation: 'old',
    kind: 'attach',
    peerId: 'host',
  };
  worker.postMessage(attach, [port2]);
  const answer = await reply;
  assert.equal(answer.kind, 'error');
  assert.match(answer.message, /rejected/);
  port1.close();
  const failure = new Error('Port closed');
  const port = {
    postMessage() {
      throw failure;
    },
    close: t.mock.fn(),
  };
  const errors = [];
  transport.on('error', (error) => void errors.push(error));
  worker.postMessage(attach, [port]);
  await until(() => port.close.mock.callCount() === 1);
  assert.deepEqual(errors, [failure]);
});

// Owner that takes the port and answers what the worker accepted
const acceptBridge = async (t, message) => {
  const { worker } = bridgeWorker(t);
  const transport = new ClientRtcBridgeTransport('host');
  const bridge = { peerId: 'host', authorize: () => true };
  const pending = transport.open({ bridge });
  t.after(() => transport.close());
  const { port1, port2 } = new MessageChannel();
  t.after(() => port1.close());
  const protocol = 'metacom:rtc-bridge';
  const head = { protocol, version: 2, generation: 'g' };
  port1.addEventListener('message', ({ data }) => {
    if (data.kind !== 'accepted') return;
    const { instance } = data;
    const ready = { ...head, kind: 'ready', instance, peerId: 'host' };
    port1.postMessage({ ...ready, ...message });
  });
  port1.start();
  worker.postMessage({ ...head, kind: 'attach', peerId: 'host' }, [port2]);
  return { pending, transport };
};

test('RTC bridge: the ready message is checked', async (t) => {
  const { pending, transport } = await acceptBridge(t, {});
  await pending;
  assert.equal(transport.active, true);
  const other = await acceptBridge(t, { peerId: 'other' });
  await assert.rejects(other.pending, /^Error: Invalid RTC bridge ready/);
  const invalid = await acceptBridge(t, { maxMessageBytes: -1 });
  await assert.rejects(invalid.pending, /^Error: Invalid RTC bridge ready/);
  const old = await acceptBridge(t, { version: 1 });
  await assert.rejects(old.pending, /^Error: RTC bridge version mismatch$/);
});

test('RTC bridge: a required endpoint session reaches the tabs', async (t) => {
  const { worker } = bridgeWorker(t);
  const signaling = rtcSignals();
  const { keys, fingerprint } = await createKeys();
  const identity = identityOf(keys);
  const host = new MetacomPeer({
    rtc: rtcOptions(signaling, 'answerer'),
    protection: { session: 'required', identity },
  });
  host.register('test', { echo: ({ value }) => value });
  const proxy = new MetacomProxy({
    url: 'host',
    transport: 'rtc-bridge',
    bridge: { peerId: 'host', authorize: (client) => client.id === 'owner' },
    protection: { session: 'required', trusted: [fingerprint] },
  });
  const opening = proxy.open();
  const accepting = host.open();
  const bridge = MetacomRtcBridge.attach(worker, rtcOptions(signaling));
  const transport = new ClientEventTransport('host');
  const tab = new Metacom('host', transport, { worker });
  t.after(() => {
    tab.close();
    proxy.close();
    bridge.close();
    host.close();
  });
  await Promise.all([opening, accepting, bridge.ready]);
  await tab.open();
  const upstream = proxy.server.protection;
  assert.equal(upstream.endpoint.state, 'established');
  assert.equal(upstream.endpoint.binding, 'dtls');
  assert.equal(upstream.endpoint.audience, 'rtc:host');
  assert.equal(upstream.hops[1].authenticated, 'verified');
  await until(() => tab.protection.endpoint.state === 'established');
  const { endpoint, hops } = tab.protection;
  assert.equal(tab.protection.ordinary, 'endpoint');
  assert.equal(tab.protection.selected, 'endpoint');
  assert.equal(tab.protection.intermediaries, 'none');
  assert.equal(endpoint.id, upstream.endpoint.id);
  assert.equal(endpoint.peer.verified, true);
  assert.equal(hops[2].authenticated, 'verified');
  await tab.load('test');
  assert.equal(await tab.api.test.echo({ value: 7 }), 7);
  const seen = host.protection('caller');
  assert.equal(seen.endpoint.state, 'established');
  assert.equal(seen.endpoint.id, upstream.endpoint.id);
});

test('RTC bridge: a tab calls and streams sealed to the host', async (t) => {
  const { worker } = bridgeWorker(t);
  const signaling = rtcSignals();
  const { keys, fingerprint } = await createKeys();
  const identity = identityOf(keys);
  const host = new MetacomPeer({
    rtc: rtcOptions(signaling, 'answerer'),
    protection: { session: 'auto', identity },
  });
  const methods = {
    echo: (args, context) => context.sealed,
    upload: ({ id }, context) => readText(context.getStream(id)),
    download: ({ id }, context) => {
      const stream = context.createStream('d', 4, id);
      queueMicrotask(() => {
        stream.write(Buffer.from('down'));
        stream.end();
      });
      return id;
    },
  };
  host.register('secure', methods, { protect: true });
  const proxy = new MetacomProxy({
    url: 'host',
    transport: 'rtc-bridge',
    bridge: { peerId: 'host', authorize: (client) => client.id === 'owner' },
    protection: { trusted: [fingerprint], protect: ['secure'] },
  });
  const opening = proxy.open();
  const accepting = host.open();
  const rtc = { ...rtcOptions(signaling), maxMessageBytes: 4096 };
  const bridge = MetacomRtcBridge.attach(worker, rtc);
  const transport = new ClientEventTransport('host');
  const tab = new Metacom('host', transport, { worker });
  t.after(() => {
    tab.close();
    proxy.close();
    bridge.close();
    host.close();
  });
  await Promise.all([opening, accepting, bridge.ready]);
  await tab.open();
  await tab.load('secure');
  const args = { text: 'x'.repeat(3500) };
  const oversized = proxy.server.call('secure', 'echo', args);
  await assert.rejects(oversized, /RTC message limit exceeded/);
  assert.equal(await tab.api.secure.echo({}), true);
  const writable = tab.createStream('u', 2, { protect: true });
  const uploading = tab.api.secure.upload({ id: writable.id });
  writable.write(Buffer.from('up'));
  writable.end();
  assert.equal(await uploading, 'up');
  const readable = tab.createReadable({ protect: true });
  await tab.api.secure.download({ id: readable.id });
  const blob = await readable.toBlob();
  assert.equal(Buffer.from(await blob.arrayBuffer()).toString(), 'down');
  const { endpoint } = proxy.server.protection;
  assert.equal(endpoint.state, 'established');
  assert.equal(endpoint.binding, 'dtls');
});

test('RTC bridge: owner facts never make WebRTC local', async (t) => {
  const { worker } = bridgeWorker(t);
  const { ClientRtcTransport } = metacom;
  const { hops } = ClientRtcTransport.prototype;
  ClientRtcTransport.prototype.hops = function localHops() {
    return hops.call(this).map((hop) => ({ ...hop, network: false }));
  };
  t.after(() => {
    ClientRtcTransport.prototype.hops = hops;
  });
  const signaling = rtcSignals();
  const host = new MetacomPeer({ rtc: rtcOptions(signaling, 'answerer') });
  const proxy = new MetacomProxy({
    url: 'host',
    transport: 'rtc-bridge',
    bridge: { peerId: 'host', authorize: (client) => client.id === 'owner' },
  });
  const opening = proxy.open();
  const accepting = host.open();
  const bridge = MetacomRtcBridge.attach(worker, rtcOptions(signaling));
  t.after(() => {
    proxy.close();
    bridge.close();
    host.close();
  });
  await Promise.all([opening, accepting, bridge.ready]);
  const upstream = proxy.server.protection;
  assert.equal(upstream.hops[1].link, 'webrtc');
  assert.equal(upstream.hops[1].network, true);
  assert.notEqual(upstream.ordinary, 'local');
  assert.notEqual(upstream.selected, 'local');
});

// Host, owner tab and worker client of one bridge
const startBridge = async (t, methods) => {
  const { worker } = bridgeWorker(t);
  const signaling = rtcSignals();
  const host = new MetacomPeer({ rtc: rtcOptions(signaling, 'answerer') });
  host.on('error', () => {});
  host.register('test', methods);
  const client = Metacom.create('bridge:host', {
    transport: 'rtc-bridge',
    callTimeout: 5000,
    bridge: { peerId: 'host', authorize: () => true },
  });
  client.on('error', () => {});
  const opening = client.open();
  await host.open();
  const owner = MetacomRtcBridge.attach(worker, rtcOptions(signaling));
  t.after(() => {
    client.close();
    owner.close();
    host.close();
  });
  await owner.ready;
  await opening;
  await client.load('test');
  return { client, owner, worker };
};

test('RTC bridge: a failed heartbeat closes the owner', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const { owner, worker } = await startBridge(t, {});
  const failure = new Error('Worker gone');
  worker.postMessage = () => {
    throw failure;
  };
  const closing = t.mock.method(owner, 'close');
  t.mock.timers.tick(1000);
  assert.equal(owner.closed, true);
  assert.equal(closing.mock.calls[0].arguments[0], failure);
});

test('RTC bridge: a burst of events reaches the worker', async (t) => {
  const count = 2000;
  const { client } = await startBridge(t, {
    burst: (args, context) => {
      for (let i = 0; i < count; i++) context.emit('test/tick', i);
      return count;
    },
  });
  const ticks = [];
  client.api.test.on('tick', (i) => void ticks.push(i));
  assert.equal(await client.api.test.burst(), count);
  await until(() => ticks.length === count);
  assert.deepEqual(
    ticks,
    Array.from({ length: count }, (_, i) => i),
  );
});

test('RTC bridge: more than the owner can queue closes it', async (t) => {
  // Each event fits the initial text limit, together they exceed the queue.
  const big = 'x'.repeat(192 * 1024);
  const { client, owner } = await startBridge(t, {
    flood: (args, context) => {
      for (let i = 0; i < 200; i++) context.emit('test/big', big);
    },
  });
  const closing = t.mock.method(owner, 'close');
  const closed = client.toPromise('close');
  const flooding = client.api.test.flood();
  flooding.catch(() => {});
  await until(() => owner.closed && !client.active);
  const cause = await closed;
  assert.equal(cause.message, 'RTC bridge queue limit exceeded');
  await assert.rejects(flooding, { code: 'ECONNRESET', cause });
  const reason = closing.mock.calls[0].arguments[0];
  assert.equal(reason.message, 'RTC bridge queue limit exceeded');
});

test('RTC: open after close while connecting', async (t) => {
  const signaling = rtcSignals();
  const host = new MetacomPeer({ rtc: rtcOptions(signaling, 'answerer') });
  host.on('error', () => {});
  host.register('test', { echo: (args) => args });
  const client = Metacom.create('rtc:host', {
    transport: 'webrtc',
    rtc: rtcOptions(signaling),
  });
  client.on('error', () => {});
  t.after(() => {
    client.close();
    host.close();
  });
  const first = client.open();
  first.catch(() => {});
  client.close();
  const second = client.open();
  await host.open();
  await second;
  await client.load('test');
  assert.equal(await client.api.test.echo(5), 5);
  assert.equal(client.active, true);
});
