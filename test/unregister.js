'use strict';

const { randomUUID } = require('node:crypto');
const timers = require('node:timers/promises');
const { MessageChannel } = require('node:worker_threads');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  Server,
  Metacom,
  MetacomRouter,
  MetacomPeer,
} = require('../metacom.js');
const { RtcTarget, RtcMockPeer } = require('./helpers/rtc.js');
const { rtcSignals, rtcOptions } = require('./helpers/rtc.js');

globalThis.RTCPeerConnection = RtcMockPeer;

const noop = () => {};
const logger = { log: noop, info: noop, warn: noop, error: noop, debug: noop };

const startServer = async (t) => {
  const options = {
    host: '127.0.0.1',
    port: 0,
    protocol: 'http',
    timeouts: { bind: 100 },
    generateId: randomUUID,
  };
  const server = new Server({ console: logger }, options);
  await server.listen();
  t.after(() => server.close());
  const { port } = server.httpServer.address();
  const client = await Metacom.connect(`ws://127.0.0.1:${port}/`);
  t.after(() => client.close());
  return { server, client };
};

const describeUnits = async (client, units) => {
  await client.load(...units);
  return Object.keys(client.api).toSorted();
};

test('Server.unregister: clears handler and introspection', async (t) => {
  const { server, client } = await startServer(t);
  const unregister = server.register('chat', { send: () => 1, edit: () => 2 });
  assert.equal(typeof unregister, 'function');
  await client.load('chat');
  assert.equal(await client.api.chat.send(), 1);
  unregister();
  await assert.rejects(client.api.chat.send(), { code: 404 });
  await assert.rejects(client.api.chat.edit(), { code: 404 });
  const fresh = await Metacom.connect(client.url);
  t.after(() => fresh.close());
  assert.deepEqual(await describeUnits(fresh, ['chat']), []);
});

test('Server.unregister: is idempotent', async (t) => {
  const { server, client } = await startServer(t);
  const unregister = server.register('chat', { send: () => 1 });
  unregister();
  unregister();
  const again = server.register('chat', { send: () => 2 });
  unregister();
  await client.load('chat');
  assert.equal(await client.api.chat.send(), 2);
  again();
});

test('Server.unregister: older removal keeps a newer handler', async (t) => {
  const { server, client } = await startServer(t);
  const handler = () => 'same';
  const first = server.register('chat', { send: handler, keep: () => 'k' });
  const second = server.register('chat', { send: handler });
  await client.load('chat');
  first();
  assert.equal(await client.api.chat.send(), 'same');
  await assert.rejects(client.api.chat.keep(), { code: 404 });
  second();
  await assert.rejects(client.api.chat.send(), { code: 404 });
});

test('Server.unregister: keeps session access of the rest', async (t) => {
  const { server, client } = await startServer(t);
  const drop = server.register(
    'admin',
    { stats: () => 1 },
    { access: 'session' },
  );
  server.register('admin', { other: () => 2 }, { access: 'session' });
  drop();
  await client.load('admin');
  await assert.rejects(client.api.admin.other(), { code: 403 });
});

const createPort = () => {
  const port = new RtcTarget();
  port.packets = [];
  port.postMessage = (data) => void port.packets.push(JSON.parse(data));
  port.start = noop;
  port.close = noop;
  return port;
};

const callRouter = async (router, port, method) => {
  const id = randomUUID();
  router.receive(port, JSON.stringify({ type: 'call', id, method }));
  await timers.setTimeout(5);
  return port.packets.find((packet) => packet.id === id);
};

const failedReplacement = (host) => {
  const methods = {
    read: () => 2,
    get write() {
      throw new Error('unavailable');
    },
  };
  assert.throws(() => host.register('svc', methods), /unavailable/);
  const invalid = { read: () => 3, write: null };
  assert.throws(() => host.register('svc', invalid), TypeError);
};

test('Server.register: a failed replacement preserves the unit', async (t) => {
  const { server, client } = await startServer(t);
  let reads = 0;
  const first = server.register('svc', {
    get read() {
      const value = ++reads;
      return () => value;
    },
  });
  failedReplacement(server);
  await client.load('svc');
  assert.equal(await client.api.svc.read(), 1);
  assert.equal(reads, 1);
  assert.equal(client.api.svc.write, undefined);
  first();
  await assert.rejects(client.api.svc.read(), { code: 404 });
});

test('Router.register: a failed replacement preserves ownership', async (t) => {
  const router = new MetacomRouter();
  t.after(() => router.close());
  const port = createPort();
  router.attach(port, { id: 'tab' });
  const first = router.register('svc', { read: () => 1 });
  failedReplacement(router);
  assert.equal((await callRouter(router, port, 'svc/read')).result, 1);
  const second = router.register('svc', { read: () => 4 });
  second();
  first();
  assert.equal((await callRouter(router, port, 'svc/read')).error.code, 503);
});

test('Router.unregister: clears handler and introspection', async () => {
  const router = new MetacomRouter({ localIntrospection: true });
  const port = createPort();
  router.attach(port, { id: 'tab' });
  const unregister = router.register('chat', { send: () => 'sent' });
  const describe = async () => {
    const id = randomUUID();
    const packet = {
      type: 'call',
      id,
      method: 'system/introspect',
      args: ['chat'],
    };
    router.receive(port, JSON.stringify(packet));
    await timers.setTimeout(5);
    return port.packets.find((reply) => reply.id === id).result;
  };
  assert.deepEqual(await describe(), { chat: { send: {} } });
  assert.equal((await callRouter(router, port, 'chat/send')).result, 'sent');
  unregister();
  assert.deepEqual(await describe(), {});
  const reply = await callRouter(router, port, 'chat/send');
  assert.ok(reply.error);
  router.close();
});

test('Router.unregister: older removal keeps a newer handler', async () => {
  const router = new MetacomRouter();
  const port = createPort();
  router.attach(port, { id: 'tab' });
  const handler = () => 'same';
  const first = router.register('chat', { send: handler });
  const second = router.register('chat', { send: handler });
  first();
  first();
  assert.equal((await callRouter(router, port, 'chat/send')).result, 'same');
  second();
  assert.ok((await callRouter(router, port, 'chat/send')).error);
  router.close();
});

test('Router.register: access other than public is a TypeError', () => {
  const router = new MetacomRouter();
  const methods = { stats: () => 1 };
  assert.throws(() => router.register('a', methods, { access: 'session' }), {
    name: 'TypeError',
  });
  assert.throws(() => router.register('a', methods, { access: 'admin' }), {
    name: 'TypeError',
  });
  const remove = router.register('a', methods, { access: 'public' });
  remove();
  router.register('b', methods, {})();
  router.register('c', methods)();
  router.close();
});

test('Peer.unregister: port link removes and keeps newer', async () => {
  const { port1, port2 } = new MessageChannel();
  const left = new MetacomPeer({ port: port1 });
  const right = new MetacomPeer({ port: port2 });
  await left.open();
  await right.open();
  const remove = left.register('svc', { read: () => 1 });
  failedReplacement(left);
  assert.equal(await right.call('svc', 'read'), 1);
  remove();
  await assert.rejects(right.call('svc', 'read'), { code: 404 });
  const handler = () => 'same';
  const first = left.register('a', { run: handler });
  const second = left.register('a', { run: handler });
  assert.equal(await right.call('a', 'run'), 'same');
  first();
  assert.equal(await right.call('a', 'run'), 'same');
  second();
  await assert.rejects(right.call('a', 'run'), { code: 404 });
  const methods = { run: handler };
  assert.throws(() => left.register('a', methods, { access: 'session' }), {
    name: 'TypeError',
  });
  left.close();
  right.close();
});

test('Peer.unregister: RTC host removes and rejects session', async (t) => {
  const signaling = rtcSignals();
  const host = new MetacomPeer({ rtc: rtcOptions(signaling, 'answerer') });
  t.after(() => host.close());
  const client = Metacom.create('host', {
    transport: 'webrtc',
    rtc: rtcOptions(signaling),
  });
  t.after(() => client.close());
  const handler = () => 'same';
  const first = host.register('a', { run: handler });
  const second = host.register('a', { run: handler });
  const methods = { run: handler };
  assert.throws(() => host.register('a', methods, { access: 'x' }), {
    name: 'TypeError',
  });
  await Promise.all([host.open(), client.open()]);
  const remove = host.register('svc', { read: () => 1 });
  failedReplacement(host);
  await client.load('svc');
  assert.equal(await client.api.svc.read(), 1);
  remove();
  await assert.rejects(client.api.svc.read(), { code: 503 });
  await client.load('a');
  first();
  assert.equal(await client.api.a.run(), 'same');
  second();
  // Host without an upstream answers an unknown method as unavailable
  await assert.rejects(client.api.a.run(), { code: 503 });
});
