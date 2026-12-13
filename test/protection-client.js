'use strict';

const timers = require('node:timers/promises');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { Server } = require('../lib/server.js');
const { Metacom } = require('../lib/metacom.js');
const { MetacomProxy } = require('../lib/proxy.js');
const { ClientEventTransport, ClientTransport } = require('../lib/client.js');
const { ClientRtcTransport } = require('../lib/client.js');
const { describeProtection } = require('../lib/protection.js');
const { until } = require('./helpers/until.js');
const helpers = require('./helpers/rtc.js');
const { RtcMockPeer, rtcSignals, rtcOptions, mockFingerprint } = helpers;

globalThis.RTCPeerConnection = RtcMockPeer;

const noop = () => {};
const logger = { log: noop, info: noop, warn: noop, error: noop, debug: noop };

const start = async (t) => {
  const options = {
    host: '127.0.0.1',
    port: 0,
    protocol: 'http',
    timeouts: { bind: 100 },
    generateId: randomUUID,
  };
  const server = new Server({ console: logger }, options);
  server.register('test', { hello: ({ name }) => `Hello, ${name}` });
  await server.listen();
  t.after(() => server.close());
  const { port } = server.httpServer.address();
  return { server, port };
};

const collect = (emitter, name) => {
  const events = [];
  emitter.on(name, (value) => void events.push(value));
  return events;
};

test('Client protection: WebSocket and HTTP hops', async (t) => {
  const { port } = await start(t);
  const ws = Metacom.create(`ws://127.0.0.1:${port}/`);
  const http = Metacom.create(`http://localhost:${port}/api`);
  t.after(() => {
    ws.close();
    http.close();
  });
  const wsEvents = collect(ws, 'protection');
  const before = ws.protection;
  assert.equal(before.hops[0].link, 'websocket');
  assert.equal(before.hops[0].name, `127.0.0.1:${port}`);
  assert.equal(before.hops[0].encryption, 'none');
  assert.equal(before.hops[0].loopback, true);
  assert.equal(before.ordinary, 'none');
  assert.equal(before.selected, 'refused');
  assert.equal(before.intermediaries, 'unknown');
  assert.equal(before.endpoint.state, 'off');
  assert.ok(Object.isFrozen(before));
  assert.deepEqual(wsEvents, []);
  await ws.open();
  assert.equal(wsEvents.length, 1);
  assert.equal(wsEvents[0], ws.protection);
  assert.deepEqual(ws.protection, before);
  ws.close();
  await until(() => wsEvents.length === 2);
  await http.open();
  assert.equal(http.protection.hops[0].link, 'http');
  assert.equal(http.protection.hops[0].name, `localhost:${port}`);
  assert.equal(http.protection.hops[0].loopback, true);
});

test('Client protection: a transport without links is unknown', () => {
  class Bare extends ClientTransport {}
  const bare = new Metacom('bare://host', new Bare('bare://host'));
  const { protection } = bare;
  assert.deepEqual(
    protection.hops.map((hop) => hop.link),
    ['unknown'],
  );
  assert.equal(protection.ordinary, 'none');
  assert.equal(protection.selected, 'refused');
  assert.equal(protection.intermediaries, 'unknown');
});

test('Client protection: secure URL, certificate unknown', () => {
  const wss = Metacom.create('wss://example.com/');
  const https = Metacom.create('https://example.com/api');
  const hop = wss.protection.hops[0];
  assert.equal(hop.encryption, 'tls');
  assert.equal(hop.name, 'example.com');
  assert.equal(hop.authenticated, 'none');
  assert.equal(hop.loopback, false);
  assert.equal(wss.protection.ordinary, 'hop');
  assert.equal(wss.protection.selected, 'refused');
  assert.equal(https.protection.hops[0].link, 'http');
  assert.equal(https.protection.hops[0].encryption, 'tls');
});

const peersByType = () => {
  const found = {};
  for (const peer of RtcMockPeer.peers.values()) {
    found[peer.localDescription?.type] = peer;
  }
  return found;
};

test('Client protection: WebRTC fingerprints and route', async (t) => {
  const signaling = rtcSignals();
  const host = new ClientRtcTransport('host');
  const client = Metacom.create('logical-host', {
    transport: 'webrtc',
    rtc: rtcOptions(signaling),
  });
  t.after(() => {
    client.close();
    host.close();
  });
  const events = collect(client, 'protection');
  const idle = client.protection.hops[0];
  assert.equal(idle.link, 'webrtc');
  assert.equal(idle.encryption, 'dtls');
  assert.equal(idle.authenticated, 'none');
  assert.equal(idle.fingerprints, null);
  assert.equal(idle.route, 'unknown');
  await Promise.all([
    host.open({ rtc: rtcOptions(signaling, 'answerer') }),
    client.open(),
  ]);
  const peers = peersByType();
  const offer = peers.offer;
  const answer = peers.answer;
  const hop = client.protection.hops[0];
  assert.equal(hop.name, 'host');
  assert.equal(hop.authenticated, 'fingerprint');
  assert.equal(hop.fingerprints.local, mockFingerprint(offer.id));
  assert.equal(hop.fingerprints.remote, mockFingerprint(answer.id));
  assert.equal(client.protection.ordinary, 'hop');
  assert.equal(client.protection.selected, 'refused');
  assert.equal(client.protection.intermediaries, 'unknown');
  await until(() => client.protection.hops[0].route === 'direct');
  const first = events.length;
  assert.ok(first >= 2);
  const hostHop = host.hops()[0];
  assert.equal(hostHop.fingerprints.local, hop.fingerprints.remote);
  assert.equal(hostHop.fingerprints.remote, hop.fingerprints.local);
  assert.equal(hostHop.name, 'caller');
  const iceTransport = offer.sctp.transport.iceTransport;
  iceTransport.dispatch('selectedcandidatepairchange');
  await timers.setTimeout(10);
  assert.equal(events.length, first, 'same route is not announced');
  offer.candidateTypes = ['host', 'relay'];
  iceTransport.dispatch('selectedcandidatepairchange');
  await until(() => client.protection.hops[0].route === 'relay');
  assert.equal(events.length, first + 1);
  assert.equal(events.at(-1), client.protection);
  client.close();
  await until(() => client.protection.hops[0].fingerprints === null);
  const closed = client.protection.hops[0];
  assert.equal(closed.fingerprints, null);
  assert.equal(closed.route, 'unknown');
  assert.equal(closed.authenticated, 'none');
  assert.equal(closed.name, 'host');
});

const createEnvironment = (port) => {
  const listeners = [];
  return {
    location: { protocol: 'http:', host: `127.0.0.1:${port}` },
    addEventListener(type, listener) {
      listeners.push({ type, listener });
    },
    dispatch(event) {
      for (const { type, listener } of listeners) {
        if (type === 'message') listener(event);
      }
    },
  };
};

const connectTab = async (t, environment, id, url) => {
  const postMessage = (data, ports = []) => {
    environment.dispatch({ data, ports, source: { id } });
  };
  const worker = { postMessage };
  const tab = new Metacom(url, new ClientEventTransport(url), { worker });
  t.after(() => tab.close());
  await tab.open();
  return tab;
};

test('Tab protection: worker hop, upstream hops, updates', async (t) => {
  const first = await start(t);
  const second = await start(t);
  const url = `ws://127.0.0.1:${first.port}`;
  const environment = createEnvironment(first.port);
  globalThis.self = environment;
  const proxy = new MetacomProxy({ url });
  t.after(() => {
    proxy.close();
    delete globalThis.self;
  });
  await proxy.open();
  const tab = await connectTab(t, environment, 'tab', url);
  const events = collect(tab, 'protection');
  const statuses = collect(tab, 'status');
  const hops = tab.protection.hops;
  assert.equal(hops.length, 2);
  assert.equal(hops[0].link, 'service-worker');
  assert.equal(hops[0].network, false);
  assert.equal(hops[1].link, 'websocket');
  assert.equal(hops[1].name, `127.0.0.1:${first.port}`);
  assert.equal(tab.protection.ordinary, 'none');
  assert.equal(tab.protection.endpoint.state, 'off');

  await t.test('handlers see the local port of the tab', async () => {
    proxy.register('local', {
      who: (args, context) => ({
        client: context.client.protection,
        context: context.protection,
      }),
    });
    await tab.load('local');
    const { client, context } = await tab.api.local.who();
    assert.deepEqual(context, client);
    assert.deepEqual(
      context.hops.map((hop) => hop.link),
      ['port'],
    );
    assert.equal(context.ordinary, 'local');
    assert.equal(context.selected, 'local');
    assert.equal(context.intermediaries, 'none');
    assert.equal(context.endpoint.state, 'off');
  });

  await t.test('upstream loss and reconnect are re-announced', async () => {
    const upstream = proxy.server;
    upstream.close();
    await until(() => statuses.at(-1)?.connected === false);
    const lost = statuses.at(-1);
    assert.equal(lost.connected, false);
    assert.equal(lost.protection.hops[1].name, `127.0.0.1:${first.port}`);
    assert.equal(lost.protection, tab.protection);
    await proxy.open();
    await until(() => statuses.at(-1).connected === true);
    const found = statuses.at(-1);
    assert.equal(found.connected, true);
    assert.equal(found.protection, tab.protection);
    assert.ok(statuses.length >= 2);
  });

  await t.test('upstream replacement is re-announced', async () => {
    const next = Metacom.create(`ws://127.0.0.1:${second.port}/`);
    await next.open();
    const count = statuses.length;
    proxy.replaceUpstream(next);
    await until(() => statuses.length > count);
    const hop = tab.protection.hops[1];
    assert.equal(hop.name, `127.0.0.1:${second.port}`);
    assert.equal(statuses.at(-1).protection, tab.protection);
    assert.equal(events.at(-1).hops[1].name, hop.name);
  });

  await t.test('tab without worker answer is not local', () => {
    const transport = new ClientEventTransport(url);
    assert.deepEqual(
      transport.hops().map((hop) => hop.link),
      ['service-worker', 'unknown'],
    );
    const lonely = new Metacom(url, transport, {});
    assert.equal(lonely.protection.ordinary, 'none');
    assert.equal(lonely.protection.selected, 'refused');
    assert.equal(lonely.protection.intermediaries, 'unknown');
  });

  await t.test('tab whose worker port drops is not local', async () => {
    tab.close();
    await until(() => !tab.active);
    assert.deepEqual(
      tab.protection.hops.map((hop) => hop.link),
      ['service-worker', 'unknown'],
    );
    assert.equal(tab.protection.selected, 'refused');
  });
});

const answerWith = (protection) => ({
  postMessage(data, ports = []) {
    if (data.type !== 'metacom:connect') return;
    const [channel] = ports;
    const ready = { type: 'metacom:ready', instance: 'x', connected: true };
    channel.postMessage({ ...ready, protection });
  },
});

const unusable = {
  'a worker without upstream': null,
  'a missing description': undefined,
  'a malformed description': { version: 1, hops: [{ link: 'tunnel' }] },
  'a description without hops': { ...describeProtection([]), hops: [] },
};

for (const name of Object.keys(unusable)) {
  test(`Tab protection: ${name} is not local`, async (t) => {
    const { port } = await start(t);
    const url = `ws://127.0.0.1:${port}`;
    const worker = answerWith(unusable[name]);
    const tab = new Metacom(url, new ClientEventTransport(url), { worker });
    t.after(() => tab.close());
    await tab.open();
    assert.deepEqual(
      tab.protection.hops.map((hop) => hop.link),
      ['service-worker', 'unknown'],
    );
    assert.equal(tab.protection.ordinary, 'none');
    assert.equal(tab.protection.selected, 'refused');
    assert.equal(tab.protection.intermediaries, 'unknown');
  });
}
