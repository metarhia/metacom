'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { MessageChannel } = require('node:worker_threads');

const { MetacomRouter } = require('../lib/router.js');
const { webrtcHop, portHop } = require('../lib/protection.js');
const { chunkEncode } = require('../lib/chunks-node.js');
const { RtcTarget } = require('./helpers/rtc.js');
const { until } = require('./helpers/until.js');

class BarePort extends RtcTarget {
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

const call = { type: 'call', id: '1', method: 'probe/who', args: {} };

const createRouter = (t) => {
  const router = new MetacomRouter();
  t.after(() => router.close());
  router.register('probe', {
    who: (args, context) => context.client.protection,
  });
  return router;
};

const links = (protection) => protection.hops.map((hop) => hop.link);

test('Router protection: a port that is not known is unknown', async (t) => {
  const router = createRouter(t);
  const port = new BarePort();
  port.description = 'a name of the application';
  router.attach(port, { id: 'tab' });
  router.receive(port, JSON.stringify(call));
  await until(() => port.packets.length > 0);
  const { result } = JSON.parse(port.packets[0]);
  assert.deepEqual(links(result), ['unknown']);
  assert.equal(result.ordinary, 'none');
  assert.equal(result.selected, 'refused');
  assert.equal(result.intermediaries, 'unknown');
});

test('Router protection: a MessagePort is local', async (t) => {
  const router = createRouter(t);
  const { port1, port2 } = new MessageChannel();
  t.after(() => void port2.close());
  const answered = once(port2, 'message');
  router.attach(port1, { id: 'tab' });
  router.receive(port1, JSON.stringify(call));
  const [reply] = await answered;
  const { result } = JSON.parse(reply);
  assert.deepEqual(links(result), ['port']);
  assert.equal(result.ordinary, 'local');
  assert.equal(result.selected, 'local');
});

test('Router protection: a global MessagePort is local too', async (t) => {
  const router = createRouter(t);
  const { port1, port2 } = new globalThis.MessageChannel();
  t.after(() => void port2.close());
  const answered = once(port2, 'message');
  router.attach(port1, { id: 'tab' });
  router.receive(port1, JSON.stringify(call));
  const [reply] = await answered;
  assert.deepEqual(links(JSON.parse(reply).result), ['port']);
});

test('Router protection: a port that describes itself is read', async (t) => {
  const router = createRouter(t);
  const port = new BarePort();
  port.hops = () => [webrtcHop('peer')];
  router.attach(port, { id: 'peer' });
  router.receive(port, JSON.stringify(call));
  await until(() => port.packets.length > 0);
  const { result } = JSON.parse(port.packets[0]);
  assert.deepEqual(links(result), ['webrtc']);
});

// Port that marks what arrived sealed, its uploads stay in the worker
const attachSealed = (t) => {
  const router = new MetacomRouter({ localStreams: true });
  t.after(() => router.close());
  const read = async ({ id }, context) => {
    const blob = await context.getStream(id).toBlob();
    return blob.text();
  };
  router.register('files', { read });
  const port = new BarePort();
  port.hops = () => [webrtcHop('peer')];
  router.attach(port, { id: 'peer' });
  const send = (packet, sealed) =>
    router.receive(port, JSON.stringify(packet), sealed);
  const upload = (sealed, size = 3) =>
    send({ type: 'stream', id: 's', name: 'x', size }, sealed);
  const callRead = (id, sealed) =>
    send({ type: 'call', id, method: 'files/read', args: { id: 's' } }, sealed);
  const reply = async (id) => {
    const packets = () => port.packets.map((data) => JSON.parse(data));
    const isReply = (packet) => packet.id === id;
    const find = () => packets().find(isReply);
    await until(() => find() !== undefined);
    return find();
  };
  const chunk = (sealed) =>
    router.receive(port, chunkEncode('s', Buffer.from('abc')), sealed);
  const finish = (sealed = true) => {
    chunk(sealed);
    send({ type: 'stream', id: 's', status: 'end' }, sealed);
  };
  return { upload, read: callRead, reply, chunk, finish, port };
};

test('Router protection: an unsealed call for a sealed stream', async (t) => {
  const { upload, read, reply, finish } = attachSealed(t);
  upload(true);
  read('plain', false);
  assert.equal((await reply('plain')).error.code, 'EPROTECTION');
  read('sealed', true);
  finish();
  assert.equal((await reply('sealed')).result, 'abc');
});

test('Router protection: a sealed init replaces a plain one', async (t) => {
  const { upload, read, reply, finish } = attachSealed(t);
  upload(false);
  read('plain', false);
  upload(true);
  read('sealed', true);
  finish();
  assert.equal((await reply('sealed')).result, 'abc');
  assert.equal((await reply('plain')).error.code, 'EPROTECTION');
});

test('Router protection: an upload past its size is answered', async (t) => {
  const { upload, chunk, port } = attachSealed(t);
  const sealed = [];
  port.postSealed = (data) => sealed.push(JSON.parse(data));
  upload(true, 2);
  chunk(true);
  await until(() => sealed.length > 0);
  assert.equal(sealed[0].id, 's');
  assert.equal(sealed[0].error.message, 'Stream exceeded its declared size');
  assert.equal(sealed.length, 1);
  assert.deepEqual(port.packets, []);
});

test('Router protection: an ended plain upload is replaced', async (t) => {
  const { upload, read, reply, finish, port } = attachSealed(t);
  upload(false);
  finish(false);
  upload(true);
  read('sealed', true);
  finish();
  assert.equal((await reply('sealed')).result, 'abc');
  const ids = port.packets.map((data) => JSON.parse(data).id);
  assert.deepEqual(ids, ['sealed'], 'nothing under the id of the upload');
});

test('Router protection: a protected stream needs a local port', (t) => {
  const router = createRouter(t);
  const port = new BarePort();
  const hops = [webrtcHop('peer')];
  port.hops = () => hops;
  // No method of a port makes the router seal through it
  port.protect = (data) => port.packets.push(data);
  port.protects = () => true;
  router.attach(port, { id: 'peer' });
  const create = (id, protect) =>
    router.createStream(port, 'x', 3, id, { protect });
  assert.throws(() => create('s', true), { code: 'EPROTECTION' });
  assert.deepEqual(port.packets, []);
  create('s', false).write(Buffer.from('abc'));
  assert.equal(port.packets.length, 2);
  hops[0] = portHop();
  create('local', true).write(Buffer.from('abc'));
  assert.equal(port.packets.length, 4);
});

const openPeer = (router, id) => {
  const port = new BarePort();
  port.hops = () => [webrtcHop(id)];
  router.attach(port, { id });
  const send = (packet) => router.receive(port, JSON.stringify(packet));
  const replies = () => port.packets.map((data) => JSON.parse(data));
  return { port, send, replies };
};

test('Router protection: calls of a peer are limited', async (t) => {
  const router = new MetacomRouter({ maxCalls: 2 });
  t.after(() => router.close());
  const waiting = [];
  const wait = () => new Promise((resolve) => void waiting.push(resolve));
  router.register('probe', { wait });
  const call = (id) => ({ type: 'call', id, method: 'probe/wait' });
  const first = openPeer(router, 'first');
  const second = openPeer(router, 'second');
  for (const id of ['1', '2', '3']) first.send(call(id));
  second.send(call('4'));
  assert.equal(waiting.length, 3, 'each peer has its own limit');
  const [refused] = first.replies();
  assert.deepEqual([refused.id, refused.error.code], ['3', 429]);
  assert.deepEqual(second.replies(), []);
  // A canceled handler counts until it returns
  first.send({ type: 'cancel', id: '1' });
  first.send(call('5'));
  assert.equal(waiting.length, 3);
  waiting[0]();
  await new Promise(setImmediate);
  first.send(call('6'));
  assert.equal(waiting.length, 4);
  // A tab is a part of the same application
  const { port1, port2 } = new MessageChannel();
  t.after(() => void port2.close());
  router.attach(port1, { id: 'tab' });
  for (const id of ['7', '8', '9']) {
    router.receive(port1, JSON.stringify(call(id)));
  }
  assert.equal(waiting.length, 7);
});

test('Router protection: a stream does not answer a call', async (t) => {
  const router = new MetacomRouter({ localStreams: true });
  t.after(() => router.close());
  let finish = null;
  const slow = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  const readOne = async ({ id }, context) => {
    const stream = context.getStream(id);
    await stream.read();
    await stream.terminate();
  };
  router.register('probe', { slow, readOne });
  const { port, send, replies } = openPeer(router, 'peer');
  const init = { type: 'stream', id: 's', name: 'x', size: 6 };
  const chunk = () =>
    router.receive(port, chunkEncode('s', Buffer.from('abc')));
  send(init);
  chunk();
  chunk();
  send({ type: 'stream', id: 's', status: 'end' });
  send({ type: 'call', id: 's', method: 'probe/slow' });
  // The end fails while the call runs, then come a chunk and an end without
  // a stream and a wrong init
  send({ type: 'call', id: '1', method: 'probe/readOne', args: { id: 's' } });
  await until(() => replies().some(({ id }) => id === '1'));
  chunk();
  send({ type: 'stream', id: 's', status: 'end' });
  send({ ...init, size: -1 });
  const sealed = [];
  port.postSealed = (data) => sealed.push(JSON.parse(data));
  router.receive(port, JSON.stringify({ ...init, size: -1 }), true);
  assert.equal(sealed[0].id, '');
  assert.equal(sealed[0].error.code, 400);
  await new Promise(setImmediate);
  const errors = replies().filter(({ error }) => error);
  assert.deepEqual(
    errors.map(({ id }) => id),
    ['', '', ''],
  );
  finish('done');
  await until(() => replies().some(({ result }) => result === 'done'));
});
