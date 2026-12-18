'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: settle } = require('node:timers/promises');
const { MetacomRouter, Metacom, ClientTransport } = require('../metacom.js');
const { RtcTarget } = require('./helpers/rtc.js');
const { chunkEncode } = require('../lib/chunks-browser.js');
const { portHop, webrtcHop } = require('../lib/protection.js');
const { startServer } = require('./helpers/server.js');
const { until } = require('./helpers/until.js');

class RouterTransport extends ClientTransport {
  static last;
  sent = [];
  constructor(url) {
    super(url);
    RouterTransport.last = this;
  }
  async open() {
    this.active = true;
    this.emit('open');
  }
  close() {
    this.active = false;
    this.emit('close');
  }
  write(data) {
    this.sent.push(data);
  }
}

const localHops = () => [portHop()];

class RouterPort extends RtcTarget {
  hops = localHops;
  packets = [];
  postMessage(data) {
    this.packets.push(data);
  }
  start() {
    this.started = true;
  }
  close() {
    this.closed = true;
  }
}

test('Router: only local ports can share an upstream', async (t) => {
  const upstream = new Metacom('local', new RouterTransport('local'));
  const worker = new MetacomRouter({ upstream });
  const host = new MetacomRouter();
  t.after(() => {
    worker.close();
    host.close();
  });
  await worker.open();
  const peer = new RouterPort();
  peer.hops = () => [webrtcHop('remote')];
  assert.throws(() => worker.attach(peer), /local ports/);
  host.attach(peer, { id: 'peer' });
  assert.throws(() => host.replaceUpstream(upstream), /local ports/);
  assert.equal(host.server, null);
  assert.equal(worker.server, upstream);
  const call = { type: 'call', id: '1', method: 'other/read' };
  host.receive(peer, JSON.stringify(call));
  assert.equal(JSON.parse(peer.packets[0]).error.code, 503);
  assert.deepEqual(RouterTransport.last.sent, []);
});

test('Router: one failed port does not stop a broadcast', (t) => {
  const router = new MetacomRouter();
  t.after(() => router.close());
  const broken = new RouterPort();
  const good = new RouterPort();
  const failure = new Error('Write failed');
  broken.postMessage = () => {
    throw failure;
  };
  const errors = [];
  router.on('error', (error) => void errors.push(error));
  router.attach(broken);
  router.attach(good);
  router.broadcast('test/tick', 42);
  assert.equal(JSON.parse(good.packets[0]).data, 42);
  assert.deepEqual(errors, [failure]);
});

test('Router: reports failed call and stream replies once', async (t) => {
  const router = new MetacomRouter({ localStreams: true });
  t.after(() => router.close());
  const port = new RouterPort();
  const failure = new Error('Write failed');
  const post = t.mock.method(port, 'postMessage', () => {
    throw failure;
  });
  const errors = [];
  router.on('error', (error) => void errors.push(error));
  router.attach(port);
  router.register('test', { run: () => 42 });
  const send = (packet) => router.receive(port, JSON.stringify(packet));
  send({ type: 'call', id: '1', method: 'test/run' });
  send({ type: 'stream', id: '2', name: 'file', size: 1 });
  send({ type: 'stream', id: '2', status: 'end' });
  await settle();
  assert.equal(post.mock.callCount(), 2);
  assert.deepEqual(errors, [failure, failure]);
});

test('Router: a failed upload write releases its route', async (t) => {
  const transport = new RouterTransport('local');
  const upstream = new Metacom('local', transport);
  const router = new MetacomRouter({ upstream });
  t.after(() => router.close());
  const errors = [];
  router.on('error', (error) => void errors.push(error));
  await router.open();
  const port = new RouterPort();
  router.attach(port);
  const init = JSON.stringify({
    type: 'stream',
    id: 'u',
    name: 'file',
    size: 1,
  });
  router.receive(port, init);
  const failure = new Error('Write failed');
  t.mock.method(
    transport,
    'write',
    () => {
      throw failure;
    },
    { times: 1 },
  );
  router.receive(port, chunkEncode('u', Uint8Array.of(1)));
  assert.deepEqual(errors, [failure]);
  assert.equal(JSON.parse(port.packets[0]).error.code, 503);
  router.receive(port, init);
  assert.equal(transport.sent.at(-1), init);
});

test('Router: colliding call IDs cannot steal callbacks', async (t) => {
  Metacom.transport.routertest = RouterTransport;
  const router = new MetacomRouter({ url: 'peer', transport: 'routertest' });
  t.after(() => {
    router.close();
    delete Metacom.transport.routertest;
  });
  await router.open();
  const a = new RouterPort();
  const b = new RouterPort();
  router.attach(a, { id: 'a' });
  router.attach(b, { id: 'b' });
  const packet = JSON.stringify({
    type: 'call',
    id: 'same',
    method: 'test/echo',
  });
  router.receive(a, packet);
  router.receive(b, packet);
  assert.equal(JSON.parse(b.packets.at(-1)).error.code, 409);
  const callback = { type: 'callback', id: 'same', result: 'first' };
  RouterTransport.last.emit('message', JSON.stringify(callback));
  assert.deepEqual(JSON.parse(a.packets.at(-1)), callback);
  router.detach('a');
  assert.equal(router.port('a'), undefined);
});

test('Router: reject foreign chunks and announcements', async (t) => {
  Metacom.transport.routertest = RouterTransport;
  const router = new MetacomRouter({ url: 'peer', transport: 'routertest' });
  t.after(() => {
    router.close();
    delete Metacom.transport.routertest;
  });
  await router.open();
  const a = new RouterPort();
  const b = new RouterPort();
  router.attach(a, { id: 'a' });
  router.attach(b, { id: 'b' });
  router.receive(
    a,
    JSON.stringify({ type: 'stream', id: 's', name: 'data', size: 1 }),
  );
  const announce = { type: 'metacom:stream', id: 's' };
  router.receive(b, JSON.stringify(announce));
  const chunk = chunkEncode('s', new Uint8Array([7]));
  const count = RouterTransport.last.sent.length;
  router.receive(b, chunk);
  assert.equal(RouterTransport.last.sent.length, count);
  router.receive(a, chunk);
  assert.equal(RouterTransport.last.sent.length, count + 1);
  RouterTransport.last.emit(
    'message',
    JSON.stringify({ type: 'stream', id: 's', status: 'terminate' }),
  );
  assert.equal(JSON.parse(a.packets.at(-1)).status, 'terminate');
  router.detach('a');
  router.detach('b');
});

test('Router: announcement sent as text routes the download', async (t) => {
  Metacom.transport.routertest = RouterTransport;
  const router = new MetacomRouter({ url: 'peer', transport: 'routertest' });
  t.after(() => {
    router.close();
    delete Metacom.transport.routertest;
  });
  await router.open();
  const port = new RouterPort();
  router.attach(port, { id: 'tab' });
  const announce = { type: 'metacom:stream', id: 'download' };
  router.receive(port, JSON.stringify(announce));
  const init = { type: 'stream', id: 'download', name: 'file', size: 1 };
  RouterTransport.last.emit('message', JSON.stringify(init));
  assert.deepEqual(JSON.parse(port.packets.at(-1)), init);
});

test('Router: handlers get a client of the calling port', async (t) => {
  const router = new MetacomRouter();
  t.after(() => router.close());
  let client = null;
  let closed = 0;
  router.register('chat', {
    subscribe: (args, context) => {
      client = context.client;
      client.on('close', () => closed++);
      return client.id;
    },
  });
  const port = new RouterPort();
  router.attach(port, { id: 'tab' });
  const call = { type: 'call', id: 'c1', method: 'chat/subscribe', args: {} };
  router.receive(port, JSON.stringify(call));
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
  assert.equal(JSON.parse(port.packets.at(-1)).result, 'tab');
  client.emit('chat/log', { position: 1 });
  const event = { type: 'event', name: 'chat/log', data: { position: 1 } };
  assert.deepEqual(JSON.parse(port.packets.at(-1)), event);
  router.detach('tab');
  assert.equal(closed, 1);
  const count = port.packets.length;
  client.emit('chat/log', { position: 2 });
  assert.equal(port.packets.length, count);
});

test('Router: upstream events reach ports that loaded the unit', async (t) => {
  Metacom.transport.routertest = RouterTransport;
  const router = new MetacomRouter({ url: 'peer', transport: 'routertest' });
  t.after(() => {
    router.close();
    delete Metacom.transport.routertest;
  });
  await router.open();
  const chat = new RouterPort();
  const cache = new RouterPort();
  router.attach(chat, { id: 'chat' });
  router.attach(cache, { id: 'cache' });
  const load = (port, unit) => {
    const method = 'system/introspect';
    const call = { type: 'call', id: `load-${unit}`, method, args: [unit] };
    router.receive(port, JSON.stringify(call));
  };
  load(chat, 'chat');
  load(cache, 'cache');
  const count = cache.packets.length;
  const event = JSON.stringify({ type: 'event', name: 'chat/log', data: {} });
  RouterTransport.last.emit('message', event);
  assert.equal(chat.packets.at(-1), event);
  assert.equal(cache.packets.length, count);
});

test('Router: local introspection does not wait for the node', async (t) => {
  Metacom.transport.routertest = RouterTransport;
  const router = new MetacomRouter({
    url: 'peer',
    transport: 'routertest',
    localIntrospection: true,
  });
  t.after(() => {
    router.close();
    delete Metacom.transport.routertest;
  });
  await router.open();
  router.register('cache', { current: async () => 'ready' });
  const port = new RouterPort();
  router.attach(port, { id: 'tab' });
  const load = (unit) => {
    const packet = {
      type: 'call',
      id: unit,
      method: 'system/introspect',
      args: [unit],
    };
    router.receive(port, JSON.stringify(packet));
  };
  load('cache');
  assert.deepEqual(JSON.parse(port.packets.at(-1)), {
    id: 'cache',
    type: 'callback',
    result: { cache: { current: {} } },
  });
  assert.equal(RouterTransport.last.sent.length, 0);
  load('presence');
  assert.equal(RouterTransport.last.sent.length, 1);
  assert.equal(JSON.parse(RouterTransport.last.sent[0]).id, 'presence');
});

test('Router: replacing the upstream retires forwarded work', async (t) => {
  Metacom.transport.routertest = RouterTransport;
  const options = { transport: 'routertest' };
  const router = new MetacomRouter({ ...options, url: 'old' });
  t.after(() => {
    router.close();
    delete Metacom.transport.routertest;
  });
  await router.open();
  const previous = RouterTransport.last;
  const port = new RouterPort();
  router.attach(port, { id: 'tab' });
  const receive = (packet) => router.receive(port, JSON.stringify(packet));
  receive({ type: 'metacom:stream', id: 'forwarded' });
  receive({ type: 'call', id: 'call', method: 'remote/read' });
  const init = { type: 'stream', id: 'forwarded', name: 'file', size: 1 };
  previous.emit('message', JSON.stringify(init));
  const local = router.createStream(port, 'file', 1);
  const next = Metacom.create('new', options);
  await next.open();
  const current = RouterTransport.last;
  router.replaceUpstream(next);
  assert.equal(router.server, next);
  assert.equal(previous.active, false);
  assert.deepEqual(JSON.parse(port.packets.at(-1)), {
    type: 'stream',
    id: 'forwarded',
    status: 'terminate',
  });
  const error = JSON.parse(port.packets.at(-2));
  assert.equal(error.id, 'call');
  assert.equal(error.error.code, 503);
  const count = port.packets.length;
  previous.emit('message', JSON.stringify(init));
  assert.equal(port.packets.length, count);
  assert.equal(local.write(Uint8Array.of(7)), true);
  local.end();
  receive({ type: 'call', id: 'call', method: 'remote/read' });
  const reply = { type: 'callback', id: 'call', result: 'new' };
  current.emit('message', JSON.stringify(reply));
  assert.deepEqual(JSON.parse(port.packets.at(-1)), reply);
});

test('Router: a port keeps routes of its last finished uploads', async (t) => {
  Metacom.transport.routertest = RouterTransport;
  const router = new MetacomRouter({ url: 'peer', transport: 'routertest' });
  t.after(() => {
    router.close();
    delete Metacom.transport.routertest;
  });
  await router.open();
  const port = new RouterPort();
  router.attach(port, { id: 'tab' });
  const bound = 1024;
  const count = bound + 10;
  for (let i = 0; i < count; i++) {
    const id = `u${i}`;
    const init = { type: 'stream', id, name: 'file', size: 1 };
    router.receive(port, JSON.stringify(init));
    router.receive(port, chunkEncode(id, new Uint8Array([7])));
    const end = { type: 'stream', id, status: 'end' };
    router.receive(port, JSON.stringify(end));
  }
  const ends = RouterTransport.last.sent.filter(
    (data) => typeof data === 'string' && data.includes('"end"'),
  );
  assert.equal(ends.length, count, 'every upload ended upstream');
  const errorOf = (id) => {
    const error = { message: 'Stream failed', code: 400 };
    return JSON.stringify({ type: 'callback', id, error });
  };
  const before = port.packets.length;
  for (let i = 0; i < count; i++) {
    RouterTransport.last.emit('message', errorOf(`u${i}`));
  }
  const errors = port.packets.slice(before).map((data) => JSON.parse(data).id);
  const kept = Array.from({ length: bound }, (_, i) => `u${count - bound + i}`);
  assert.deepEqual(errors, kept);
});

// A worker router with a real server upstream and one tab port
const startWorkerTab = async (t, options = {}) => {
  const { server, port } = await startServer(t);
  const upstream = Metacom.create(`ws://127.0.0.1:${port}/`);
  upstream.on('error', () => {});
  await upstream.open();
  const router = new MetacomRouter({
    upstream,
    localStreams: true,
    ...options,
  });
  router.on('error', () => {});
  const { port1, port2 } = new MessageChannel();
  t.after(() => {
    port2.close();
    router.close();
    upstream.close();
  });
  router.attach(port1, { id: 'tab' });
  const replies = new Map();
  port2.on('message', (data) => {
    if (typeof data !== 'string') return;
    const packet = JSON.parse(data);
    replies.set(packet.id, packet);
  });
  port2.start();
  const send = (packet) => port2.postMessage(JSON.stringify(packet));
  const call = (id, method, args) => send({ type: 'call', id, method, args });
  const chunk = (id, bytes) => port2.postMessage(chunkEncode(id, bytes));
  const reply = async (id) => {
    await until(() => replies.has(id), `No reply to ${id}`);
    return replies.get(id);
  };
  return { server, router, replies, send, call, chunk, reply };
};

const readSize = async ({ id }, context) => {
  const blob = await context.getStream(id).toBlob();
  return blob.size;
};

test('Router: an upload with localStreams reaches the server', async (t) => {
  const tab = await startWorkerTab(t);
  const { server, router, send, call, chunk, reply } = tab;
  let invoked = false;
  server.register('files', {
    upload: async ({ id }, context) => {
      invoked = true;
      const blob = await context.client.getStream(id).toBlob();
      return blob.size;
    },
  });
  server.register('other', { ping: () => 'pong' });
  router.register('local', { read: readSize });
  // The README flow: create the stream, call, then send the chunks
  send({ type: 'stream', id: 's1', name: 'f', size: 3 });
  call('c1', 'files/upload', { id: 's1' });
  await until(() => invoked);
  chunk('s1', new Uint8Array([1, 2, 3]));
  send({ type: 'stream', id: 's1', status: 'end' });
  assert.equal((await reply('c1')).result, 3);
  // A remote call that does not name a held stream leaves it local
  send({ type: 'stream', id: 's2', name: 'f', size: 2 });
  call('c2', 'other/ping', {});
  assert.equal((await reply('c2')).result, 'pong');
  call('c3', 'local/read', { id: 's2' });
  chunk('s2', new Uint8Array([4, 5]));
  send({ type: 'stream', id: 's2', status: 'end' });
  assert.equal((await reply('c3')).result, 2);
});

test('Router: unclaimed streams of a port are bounded', async (t) => {
  const tab = await startWorkerTab(t, { maxUnclaimedStreams: 2 });
  const { router, replies, send, call, chunk, reply } = tab;
  router.register('local', { read: readSize });
  const init = (id) => send({ type: 'stream', id, name: 'f', size: 2 });
  init('s1');
  init('s2');
  init('s3');
  assert.equal((await reply('s3')).error.code, 429);
  call('c1', 'local/read', { id: 's1' });
  chunk('s1', new Uint8Array([1, 2]));
  send({ type: 'stream', id: 's1', status: 'end' });
  assert.equal((await reply('c1')).result, 2);
  init('s4');
  init('s5');
  assert.equal((await reply('s5')).error.code, 429);
  assert.equal(replies.has('s4'), false);
});

const relayedTo = (t, upstream) => {
  const relay = t.mock.method(upstream, 'relay');
  return () => relay.mock.calls.map((call) => call.arguments[1]);
};

test('Router: forwards decides which calls go upstream', async (t) => {
  const forwards = (unit, name) => unit === 'node' && name !== 'hidden';
  const tab = await startWorkerTab(t, { forwards });
  const { server, router, call, reply } = tab;
  const reached = [];
  const record = (name) => () => {
    reached.push(name);
    return 'node';
  };
  server.register('node', { ping: record('ping'), hidden: record('hidden') });
  server.register('secret', { send: record('send') });
  const relayed = relayedTo(t, router.server);
  call('c1', 'secret/send', { text: 'secret' });
  call('c2', 'node/hidden', {});
  call('c3', 'node/ping', {});
  assert.equal((await reply('c1')).error.code, 503);
  assert.equal((await reply('c2')).error.code, 503);
  assert.equal((await reply('c3')).result, 'node');
  assert.deepEqual(reached, ['ping']);
  assert.equal(relayed().length, 1);
  call('i1', 'system/introspect', ['node', 'secret']);
  assert.deepEqual((await reply('i1')).result, { node: { ping: {} } });
  router.register('secret', { send: () => 'local' });
  call('c4', 'secret/send', { text: 'secret' });
  assert.equal((await reply('c4')).result, 'local');
  call('i2', 'system/introspect', ['secret']);
  assert.deepEqual((await reply('i2')).result, { secret: { send: {} } });
});

test('Router: with forwards an upload goes only with its call', async (t) => {
  const forwards = (unit) => unit === 'files';
  const tab = await startWorkerTab(t, { forwards });
  const { server, router, replies, send, call, chunk, reply } = tab;
  let invoked = false;
  server.register('files', {
    upload: async ({ id }, context) => {
      invoked = true;
      const blob = await context.client.getStream(id).toBlob();
      return blob.size;
    },
  });
  router.register('local', { read: readSize });
  const relayed = relayedTo(t, router.server);
  send({ type: 'stream', id: 's1', name: 'f', size: 3 });
  call('c1', 'secret/put', { id: 's1' });
  assert.equal((await reply('c1')).error.code, 503);
  assert.equal(replies.get('s1').status, 'terminate');
  chunk('s1', new Uint8Array([1, 2, 3]));
  await until(() => replies.get('s1').error?.code === 400);
  send({ type: 'stream', id: 's2', name: 'f', size: 2 });
  chunk('s2', new Uint8Array([4, 5]));
  send({ type: 'stream', id: 's2', status: 'end' });
  call('c2', 'local/read', { id: 's2' });
  assert.equal((await reply('c2')).result, 2);
  assert.deepEqual(relayed(), []);
  send({ type: 'stream', id: 's3', name: 'f', size: 3 });
  call('c3', 'files/upload', { id: 's3' });
  await until(() => invoked);
  chunk('s3', new Uint8Array([1, 2, 3]));
  send({ type: 'stream', id: 's3', status: 'end' });
  assert.equal((await reply('c3')).result, 3);
});
