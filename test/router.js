'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: settle } = require('node:timers/promises');
const { MetacomRouter, Metacom, ClientTransport } = require('../metacom.js');
const { RtcTarget, localHops } = require('./helpers/rtc.js');
const { chunkEncode } = require('../lib/chunks-browser.js');
const { webrtcHop, createEndpoint } = require('../lib/protection.js');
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
  const call = (id, method, args, streams) =>
    send({ type: 'call', id, method, args, streams });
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
  call('c1', 'files/upload', { id: 's1' }, ['s1']);
  await until(() => invoked);
  chunk('s1', new Uint8Array([1, 2, 3]));
  send({ type: 'stream', id: 's1', status: 'end' });
  assert.equal((await reply('c1')).result, 3);
  // A remote call that does not list a held stream leaves it local, even
  // when its arguments have the same text
  send({ type: 'stream', id: 's2', name: 'f', size: 2 });
  call('c2', 'other/ping', { text: 's2' });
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

test('Router: a port that is not known has fewer bytes', async (t) => {
  const options = { localStreams: true, maxInitialUnclaimedBytes: 1000 };
  const router = new MetacomRouter(options);
  t.after(() => router.close());
  const upload = (port, id) => {
    const init = { type: 'stream', id, name: 'f', size: 2000 };
    router.receive(port, JSON.stringify(init));
    router.receive(port, chunkEncode(id, new Uint8Array(900)));
  };
  const attach = (id, fields) => {
    const port = Object.assign(new RouterPort(), fields);
    router.attach(port, { id });
    return port;
  };
  const hops = () => [webrtcHop('peer')];
  const keyed = (verified) => () => {
    const peer = { fingerprint: 'f', algorithm: 'Ed25519', verified };
    return createEndpoint({ state: 'established', peer });
  };
  const known = attach('known', { hops, endpoint: keyed(true) });
  upload(known, 's1');
  const tab = attach('tab', { hops: localHops });
  upload(tab, 's2');
  const anonymous = attach('anonymous', { hops, endpoint: keyed(false) });
  upload(anonymous, 's3');
  await until(() => anonymous.packets.length > 0);
  assert.deepEqual(known.packets.concat(tab.packets), []);
  const { id, error } = JSON.parse(anonymous.packets[0]);
  assert.deepEqual([id, error.code], ['s3', 400]);
  const invalid = () => new MetacomRouter({ maxInitialUnclaimedBytes: 0 });
  assert.throws(invalid, TypeError);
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
  call('c1', 'secret/put', { id: 's1' }, ['s1']);
  assert.equal((await reply('c1')).error.code, 503);
  assert.equal(replies.get('s1').error.code, 503);
  chunk('s1', new Uint8Array([1, 2, 3]));
  await until(() => replies.get('s1').error?.code === 400);
  send({ type: 'stream', id: 's2', name: 'f', size: 2 });
  chunk('s2', new Uint8Array([4, 5]));
  send({ type: 'stream', id: 's2', status: 'end' });
  call('c2', 'local/read', { id: 's2' });
  assert.equal((await reply('c2')).result, 2);
  assert.deepEqual(relayed(), []);
  send({ type: 'stream', id: 's3', name: 'f', size: 3 });
  call('c3', 'files/upload', { id: 's3' }, ['s3']);
  await until(() => invoked);
  chunk('s3', new Uint8Array([1, 2, 3]));
  send({ type: 'stream', id: 's3', status: 'end' });
  assert.equal((await reply('c3')).result, 3);
});

const initOf = (id, size = 1) => ({ type: 'stream', id, name: 'f', size });

test('Router: sealed stream refusals before and after init', async (t) => {
  const router = new MetacomRouter({
    localStreams: true,
    maxUnclaimedStreams: 1,
  });
  t.after(() => router.close());
  const port = new RouterPort();
  port.hops = () => [webrtcHop('remote')];
  const refusals = [];
  port.postSealed = (data) => {
    const { id, error } = JSON.parse(data);
    refusals.push([id, error.code]);
  };
  router.attach(port);
  const send = (packet) => {
    const data = JSON.stringify(packet);
    port.dispatch('message', { data, sealed: true });
  };
  send(initOf('bad', -1));
  router.receive(port, '{', true);
  send(initOf('first'));
  send(initOf('full'));
  router.receive(port, chunkEncode('missing', Uint8Array.of(1)), true);
  router.receive(port, chunkEncode('first', Uint8Array.of(1, 2)), true);
  await settle();
  send(initOf('short'));
  send({ type: 'stream', id: 'short', status: 'end' });
  await settle();
  assert.deepEqual(refusals, [
    ['bad', 400],
    ['', 400],
    ['full', 429],
    ['missing', 400],
    ['first', 400],
    ['short', 400],
  ]);
  assert.deepEqual(port.packets, []);
  router.receive(port, JSON.stringify(initOf('plain', -1)));
  assert.equal(JSON.parse(port.packets[0]).id, 'plain');
});

test('Router: a failed sealed refusal never falls back to a plain one', (t) => {
  const router = new MetacomRouter({ localStreams: true });
  t.after(() => router.close());
  const port = new RouterPort();
  port.hops = () => [webrtcHop('remote')];
  router.attach(port);
  const data = JSON.stringify(initOf('bad', -1));
  router.receive(port, data, true);
  const failure = new Error('Session closed');
  const errors = [];
  router.on('error', (error) => errors.push(error));
  port.postSealed = () => {
    throw failure;
  };
  router.receive(port, data, true);
  assert.deepEqual(port.packets, []);
  assert.deepEqual(errors, [failure]);
  const tab = new RouterPort();
  router.attach(tab);
  router.receive(tab, data, true);
  assert.equal(JSON.parse(tab.packets[0]).error.code, 400);
});

test('Router: a call goes with all uploads it lists or not', async (t) => {
  const forwards = (unit) => unit === 'files';
  const tab = await startWorkerTab(t, { forwards });
  const { server, router, replies, send, call, chunk, reply } = tab;
  const seen = [];
  server.register('files', {
    save: async ({ ids }, { client }) => {
      seen.push(ids);
      const streams = ids.map((id) => client.getStream(id));
      const blobs = await Promise.all(streams.map((item) => item.toBlob()));
      return blobs.map(({ size }) => size);
    },
  });
  const other = new RouterPort();
  router.attach(other, { id: 'other' });
  router.receive(other, JSON.stringify(initOf('foreign')));
  const relayed = relayedTo(t, router.server);
  send(initOf('kept'));
  for (const missing of ['unknown', 'foreign']) {
    send(initOf('s1'));
    call(missing, 'files/save', { ids: [] }, ['s1', missing]);
    assert.equal((await reply(missing)).error.code, 503);
    assert.equal(replies.get('s1').error.code, 503);
    replies.delete('s1');
  }
  // Chunks held here would not follow the init
  send(initOf('started', 2));
  chunk('started', new Uint8Array([1]));
  call('late', 'files/save', { ids: [] }, ['started']);
  assert.equal((await reply('late')).error.code, 503);
  assert.deepEqual(relayed(), [], 'nothing left the worker');
  call('bad', 'files/save', { ids: [] }, 'kept');
  assert.equal((await reply('bad')).error.code, 400);
  assert.equal(replies.has('kept'), false);
  send(initOf('s2'));
  const ids = ['kept', 's2'];
  call('both', 'files/save', { ids }, ids);
  for (const id of ids) {
    chunk(id, new Uint8Array([1]));
    send({ type: 'stream', id, status: 'end' });
  }
  assert.deepEqual((await reply('both')).result, [1, 1]);
  assert.deepEqual(seen, [ids]);
  assert.deepEqual(other.packets, []);
});

test('Router: an upload prepared for a failed call is ended', async (t) => {
  const transport = new RouterTransport('local');
  const upstream = new Metacom('local', transport);
  const router = new MetacomRouter({ upstream, localStreams: true });
  t.after(() => router.close());
  await router.open();
  const port = new RouterPort();
  router.attach(port, { id: 'tab' });
  const send = (packet) => router.receive(port, JSON.stringify(packet));
  send(initOf('kept'));
  send(initOf('a'));
  send(initOf('b'));
  t.mock.method(transport, 'write', (data) => {
    if (data.includes('"id":"b"')) throw new Error('Write failed');
    transport.sent.push(data);
  });
  const streams = ['a', 'b'];
  send({ type: 'call', id: 'c', method: 'files/save', streams });
  const errors = port.packets.map((data) => JSON.parse(data));
  assert.deepEqual(
    errors.map(({ id, error }) => [id, error.code]),
    [
      ['a', 503],
      ['b', 503],
      ['c', 503],
    ],
  );
  const sent = transport.sent.map((data) => JSON.parse(data));
  assert.deepEqual(sent, [
    initOf('a'),
    { type: 'stream', id: 'a', status: 'terminate' },
  ]);
});

test('Router: an upload refused offline takes its call along', async (t) => {
  const { server, port } = await startServer(t);
  let calls = 0;
  server.register('files', { save: () => void calls++ });
  const url = `ws://127.0.0.1:${port}/`;
  const upstream = await Metacom.connect(url, { queueSize: 4 });
  const forwards = (unit) => unit === 'files';
  const router = new MetacomRouter({ upstream, localStreams: true, forwards });
  t.after(() => router.close());
  const tab = new RouterPort();
  router.attach(tab, { id: 'tab' });
  const closed = upstream.toPromise('close');
  upstream.close();
  await closed;
  const send = (packet) => router.receive(tab, JSON.stringify(packet));
  send(initOf('s'));
  const call = { type: 'call', method: 'files/save', args: {} };
  send({ ...call, id: 'c', streams: ['s'] });
  send({ ...call, id: 'next' });
  const codes = () =>
    tab.packets.map((data) => {
      const { id, error } = JSON.parse(data);
      return [id, error?.code];
    });
  const refused = [
    ['s', 503],
    ['c', 503],
  ];
  assert.deepEqual(codes(), refused);
  await upstream.open();
  await until(() => tab.packets.length === 3);
  assert.deepEqual(codes(), [...refused, ['next', undefined]]);
  assert.equal(calls, 1);
});

test('Router: a held upload follows the timeout of its port', (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  const options = { localStreams: true, callTimeout: 80, sweepInterval: 10 };
  const router = new MetacomRouter(options);
  t.after(() => router.close());
  const short = new RouterPort();
  const long = new RouterPort();
  router.attach(short, { id: 'short', callTimeout: 20 });
  router.attach(long, { id: 'long', callTimeout: 200 });
  router.receive(short, JSON.stringify(initOf('a')));
  router.receive(long, JSON.stringify(initOf('b')));
  t.mock.timers.tick(40);
  assert.throws(() => router.getStream(short, 'a'), /not available/);
  t.mock.timers.tick(80);
  assert.equal(router.getStream(long, 'b').streaming, true);
});

test('Router: a claimed upload outlives the unclaimed deadline', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  const options = { localStreams: true, callTimeout: 80, sweepInterval: 10 };
  const router = new MetacomRouter(options);
  t.after(() => router.close());
  const port = new RouterPort();
  router.attach(port, { id: 'tab' });
  const taken = [];
  const take = ({ id }, context) => void taken.push(context.getStream(id));
  router.register('files', { take });
  const send = (packet) => router.receive(port, JSON.stringify(packet));
  const call = (id) =>
    send({ type: 'call', id: `c-${id}`, method: 'files/take', args: { id } });
  send(initOf('claimed'));
  send(initOf('unclaimed'));
  call('claimed');
  t.mock.timers.tick(200);
  const [stream] = taken;
  assert.equal(stream.streaming, true);
  call('unclaimed');
  assert.equal(taken.length, 1, 'expired');
  router.receive(port, chunkEncode('claimed', Uint8Array.of(7)));
  send({ type: 'stream', id: 'claimed', status: 'end' });
  assert.equal((await stream.toBlob()).size, 1);
});

test('Router: a refused sealed call leaves the stream as it was', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'Date'] });
  const router = new MetacomRouter({
    localStreams: true,
    callTimeout: 80,
    sweepInterval: 10,
    maxUnclaimedStreams: 1,
  });
  t.after(() => router.close());
  const port = new RouterPort();
  router.attach(port, { id: 'tab' });
  const seen = [];
  const take = ({ id }, context) => {
    try {
      seen.push(context.getStream(id).claimed);
    } catch (error) {
      seen.push(error.code ?? error.message);
    }
  };
  router.register('files', { take });
  const send = (packet, sealed) =>
    router.receive(port, JSON.stringify(packet), sealed);
  const call = (id, streamId, sealed) => {
    const args = { id: streamId };
    send({ type: 'call', id, method: 'files/take', args }, sealed);
  };
  send(initOf('plain'), false);
  call('c1', 'plain', true);
  assert.deepEqual(seen, ['EPROTECTION']);
  // It still fills the quota, belongs to nobody and expires
  send(initOf('next'), false);
  assert.equal(JSON.parse(port.packets.at(-1)).error.code, 429);
  t.mock.timers.tick(70);
  call('c2', 'plain', false);
  assert.deepEqual(seen, ['EPROTECTION', true]);
  send(initOf('again'), false);
  call('c3', 'again', true);
  t.mock.timers.tick(100);
  call('c4', 'again', false);
  assert.equal(seen.at(-2), 'EPROTECTION');
  assert.equal(seen.at(-1), 'Local stream is not available');
});

test('Router: local and server methods of a unit coexist', async (t) => {
  const tab = await startWorkerTab(t, {
    localIntrospection: true,
    forwards: (unit) => unit === 'notes',
  });
  const { server, router, call, reply } = tab;
  const remove = server.register('notes', { read: () => 'server' });
  server.register('notes', { list: () => [] });
  const unregister = router.register('notes', { read: () => 'local' });
  router.register('private', { open: () => true });
  const relayed = relayedTo(t, router.server);
  const load = async (id, ...units) => {
    call(id, 'system/introspect', units);
    return (await reply(id)).result;
  };
  assert.deepEqual(await load('i1', 'private'), { private: { open: {} } });
  assert.equal(relayed().length, 0, 'the server does not learn of it');
  const both = { notes: { read: {}, list: {} } };
  assert.deepEqual(await load('i2', 'notes'), both);
  assert.deepEqual(await load('i3', 'notes'), both);
  assert.equal(relayed().length, 1, 'asked once for a connection');
  call('c1', 'notes/read', {});
  assert.equal((await reply('c1')).result, 'local');
  unregister();
  call('c2', 'notes/read', {});
  assert.equal((await reply('c2')).result, 'server');
  remove();
  assert.deepEqual(await load('i4', 'notes'), { notes: { list: {} } });
});
