'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: settle } = require('node:timers/promises');
const { Emitter } = require('metautil');

const { Client } = require('../lib/server.js');
const { MetaReadable } = require('../lib/streams.js');
const { chunkEncode } = require('../lib/chunks-node.js');
const { logger, startServer } = require('./helpers/server.js');
const { openRaw } = require('./helpers/raw-ws.js');
const { until } = require('./helpers/until.js');

const init = (id, size, name = 'a') => ({ type: 'stream', id, name, size });

// Server with a method that claims a stream and reads it when asked
const startUploads = async (t, options) => {
  const { server, port } = await startServer(t, options);
  const sockets = [];
  server.httpServer.on('upgrade', (req, socket) => sockets.push(socket));
  const hooks = { beforeRead: async () => {} };
  server.register('up', {
    claim: ({ id }, context) => context.client.getStream(id).name,
    read: async ({ id }, context) => {
      const stream = context.client.getStream(id);
      await hooks.beforeRead();
      let bytes = 0;
      for await (const chunk of stream) bytes += chunk.length;
      return bytes;
    },
  });
  const client = openRaw(port);
  t.after(() => client.close());
  await client.opened();
  const call = (id, method, args) => {
    client.send({ type: 'call', id, method: `up/${method}`, args });
    return client.reply(id);
  };
  return { server, client, call, sockets, hooks };
};

test('Streams: past the count of unclaimed streams 429', async (t) => {
  const options = { maxUnclaimedStreams: 2 };
  const { client, call } = await startUploads(t, options);
  client.send(init('s1', 10));
  client.send(init('s2', 10));
  client.send(init('s3', 10));
  assert.equal((await client.reply('s3')).error.code, 429);
  assert.equal((await call('c1', 'claim', { id: 's1' })).result, 'a');
  client.send(init('s4', 10, 'b'));
  assert.equal((await call('c2', 'claim', { id: 's4' })).result, 'b');
  client.send(init('s5', 10));
  client.send(init('s6', 10));
  assert.equal((await client.reply('s6')).error.code, 429);
  const ids = client.messages.map(({ id }) => id);
  assert.deepEqual(ids, ['s3', 'c1', 'c2', 's6'], 's5 was taken');
});

test('Streams: past the bytes of unclaimed streams 429', async (t) => {
  const options = { maxUnclaimedBytes: 1500 };
  const { client, call } = await startUploads(t, options);
  client.send(init('s1', 2000));
  client.sendBinary(chunkEncode('s1', new Uint8Array(600)));
  // 259 for each stream and 256 for a chunk besides its bytes: the third
  // does not fit
  client.send(init('s2', 2000));
  client.send(init('s3', 2000));
  assert.equal((await client.reply('s3')).error.code, 429);
  client.sendBinary(chunkEncode('s2', new Uint8Array(200)));
  const overflow = await client.reply('s2');
  assert.deepEqual(overflow.error, {
    message: 'Stream overflow occurred',
    code: 400,
  });
  assert.equal((await call('c1', 'claim', { id: 's1' })).result, 'a');
  client.send(init('s4', 2000, 'b'));
  assert.equal((await call('c2', 'claim', { id: 's4' })).result, 'b');
});

test('Streams: a client has fewer bytes until it is known', async (t) => {
  const options = { maxInitialUnclaimedBytes: 1000 };
  const { server, client, call } = await startUploads(t, options);
  const enter = (args, context) => context.client.startSession('unclaimed');
  const leave = (args, context) => context.client.finalizeSession();
  server.register('up', { enter, leave });
  const upload = (id) => {
    client.send(init(id, 2000));
    client.sendBinary(chunkEncode(id, new Uint8Array(900)));
  };
  const overflow = { message: 'Stream overflow occurred', code: 400 };
  upload('s1');
  assert.deepEqual((await client.reply('s1')).error, overflow);
  await call('c1', 'enter');
  upload('s2');
  assert.equal((await call('c2', 'claim', { id: 's2' })).result, 'a');
  await call('c3', 'leave');
  upload('s3');
  assert.deepEqual((await client.reply('s3')).error, overflow);
  for (const maxInitialUnclaimedBytes of [0, '1', 1.5]) {
    const starting = startServer(t, { maxInitialUnclaimedBytes });
    await assert.rejects(starting, { name: 'TypeError' });
  }
});

test('Streams: a claimed stream stops reading for a slow reader', async (t) => {
  const { client, call, sockets, hooks } = await startUploads(t);
  const chunk = new Uint8Array(16 * 1024);
  const count = 1200;
  const size = chunk.length * count;
  hooks.beforeRead = () => until(() => sockets[0].isPaused());
  client.send(init('s1', size));
  const reading = call('c1', 'read', { id: 's1' });
  for (let i = 0; i < count; i++) client.sendBinary(chunkEncode('s1', chunk));
  client.send({ type: 'stream', id: 's1', status: 'end' });
  assert.equal((await reading).result, size);
  assert.equal(sockets[0].isPaused(), false);
});

class Duplex extends Emitter {
  static capabilities = { duplex: true, streams: true, events: true };
  written = [];
  events = [];

  write(data) {
    this.written.push(data);
  }

  pause() {
    this.events.push('pause');
  }

  resume() {
    this.events.push('resume');
  }
}

// A claimed stream that already holds one chunk over its mark
const createStalled = async () => {
  const transport = new Duplex();
  const client = new Client(transport, { console: logger });
  const stream = new MetaReadable('s', 'f', 100, { highWaterMark: 1 });
  stream.claim();
  await client.push(stream, new Uint8Array(1));
  await client.push(stream, new Uint8Array(1));
  return { transport, client, stream };
};

test('Streams: a reader that takes nothing fails its chunk', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { transport, client, stream } = await createStalled();
  const pushing = client.push(stream, new Uint8Array(1));
  assert.equal(stream.waiting, 1);
  assert.deepEqual(transport.events, ['pause']);
  t.mock.timers.tick(30_000);
  await assert.rejects(pushing, { message: 'Stream reader timeout' });
  assert.deepEqual(transport.events, ['pause', 'resume']);
});

test('Streams: a steady reader keeps many waiting chunks', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { transport, client, stream } = await createStalled();
  const pushes = [];
  for (let i = 0; i < 5; i++) {
    pushes.push(client.push(stream, new Uint8Array(1)));
  }
  assert.equal(stream.waiting, 5);
  // One chunk every 20 s: the last one waits 100 s in all
  for (let i = 0; i < 5; i++) {
    t.mock.timers.tick(20_000);
    await stream.read();
    await settle();
  }
  const pushed = await Promise.allSettled(pushes);
  const states = pushed.map(({ status }) => status);
  assert.deepEqual(states, Array(5).fill('fulfilled'));
  assert.deepEqual(transport.events, ['pause', 'resume']);
});

test('Streams: a refused sealed call does not claim a stream', async () => {
  const { Context } = require('../lib/server.js');
  class Transport extends Emitter {
    static capabilities = { duplex: true, streams: true, events: true };
    source = 'test';
    sent = [];
    write(data) {
      this.sent.push(data);
    }
  }
  const client = new Client(new Transport(), { console: logger });
  const { quota } = client;
  const stream = new MetaReadable('s', 'f', 1, { quota });
  client.streams.set('s', stream);
  const { signal } = new AbortController();
  const sealed = new Context(client, signal, true);
  const before = { streams: quota.streams, bytes: quota.bytes };
  assert.throws(() => sealed.getStream('s'), { code: 'EPROTECTION' });
  assert.equal(stream.claimed, false);
  assert.deepEqual({ streams: quota.streams, bytes: quota.bytes }, before);
  assert.equal(new Context(client, signal).getStream('s'), stream);
  assert.equal(stream.claimed, true);
  assert.equal(quota.streams, 0);
});
