'use strict';

// Each tab has a stream quota on its worker's shared server connection.

const { test } = require('node:test');
const { randomUUID } = require('node:crypto');
const assert = require('node:assert/strict');

const { Metacom } = require('../lib/metacom.js');
const { ProtectedLink } = require('../lib/link.js');
const { ClientEventTransport } = require('../lib/client.js');
const { chunkEncode } = require('../lib/chunks-node.js');
const { MetacomProxy } = require('../lib/proxy.js');
const { until } = require('./helpers/until.js');
const sealed = require('./helpers/sealed.js');
const { createKeys, startServer, responder, initiator } = sealed;

const PORT_STREAMS = 1024;
const LONG_CALLS = { callTimeout: 60000 };
// Starts with the byte that marks a sealed chunk
const MARKED = new Uint8Array(64 * 1024).fill(1);

const startWorker = async (t, protect = ['secure']) => {
  const { keys, fingerprint } = await createKeys();
  const server = await startServer(t, responder(keys));
  const url = `ws://127.0.0.1:${server.port}/`;
  const previous = globalThis.self;
  const scope = new EventTarget();
  globalThis.self = scope;
  t.after(() => {
    globalThis.self = previous;
  });
  const worker = {
    postMessage(data, ports = []) {
      scope.dispatchEvent(new MessageEvent('message', { data, ports }));
    },
  };
  const proxy = new MetacomProxy({
    url,
    localStreams: true,
    protection: initiator(fingerprint, { protect }),
    ...LONG_CALLS,
  });
  t.after(() => proxy.close());
  await proxy.open();
  const upstream = proxy.server;
  const state = () => upstream.protection.endpoint.state;
  await until(() => state() === 'established');
  const connect = async () => {
    const transport = new ClientEventTransport(url);
    const tab = new Metacom(url, transport, { worker, ...LONG_CALLS });
    t.after(() => tab.close());
    await tab.open();
    await tab.load('secure', 'open');
    return tab;
  };
  const tab = await connect();
  return { server, upstream, tab, connect, state, worker, url };
};

// A first chunk forwards the stream to the server. Leave each upload open
// until the port reaches its share or the upstream refuses the upload.
const openMany = async (client, count, protect, expected, code) => {
  const refusals = [];
  for (let i = 0; i < count; i++) {
    const writable = client.createStream('e', 2, { protect });
    writable.on('error', (error) => refusals.push([i, error.code]));
    writable.write(MARKED.subarray(0, 1));
  }
  await until(() => refusals.length >= expected);
  assert.equal(refusals.length, expected);
  for (const [index, failure] of refusals) {
    assert.ok(index >= count - expected);
    assert.equal(failure, code);
  }
};

// The worker forwards an upload from its first chunk on, the call follows
const upload = async (client, protect) => {
  const count = 16;
  const writable = client.createStream('u', count * MARKED.length, {
    protect,
  });
  writable.write(MARKED);
  const unit = protect ? 'secure' : 'open';
  const counting = client.api[unit].count({ id: writable.id });
  for (let i = 1; i < count; i++) {
    if (!writable.write(MARKED)) await writable.drain();
  }
  writable.end();
  assert.equal(await counting, count * MARKED.length);
};

test('Ports: a full tab quota lets another tab finish uploading', async (t) => {
  const { upstream, tab, connect, state } = await startWorker(t);
  const other = await connect();
  const writable = tab.createStream('u', 2 * MARKED.length);
  writable.write(MARKED);
  const counting = tab.api.open.count({ id: writable.id });
  await openMany(other, PORT_STREAMS + 1, false, 1, 429);
  writable.write(MARKED);
  writable.end();
  assert.equal(await counting, 2 * MARKED.length);
  assert.equal(state(), 'established');
  assert.equal(upstream.active, true);
  await upload(tab, false);
});

test('Ports: protected streams have a quota per tab', async (t) => {
  const { upstream, tab, connect, state } = await startWorker(t);
  const other = await connect();
  await openMany(other, PORT_STREAMS + 1, true, 1, 429);
  assert.equal(other.active, true);
  await upload(tab, true);
  await upload(tab, false);
  assert.equal(state(), 'established');
  assert.equal(upstream.active, true);
  assert.equal((await tab.api.secure.echo({})).sealed, true);
});

test('Ports: cancelled downloads reserve no upstream records', async (t) => {
  const { tab, connect, upstream } = await startWorker(t);
  const other = await connect();
  const expect = t.mock.method(ProtectedLink.prototype, 'expect');
  for (let i = 0; i < 50; i++) {
    const readable = tab.createReadable({ protect: true });
    await readable.terminate();
  }
  await tab.api.secure.echo({});
  tab.close();
  assert.equal(expect.mock.callCount(), 0);
  const readable = other.createReadable({ protect: true });
  const id = readable.id;
  await other.api.secure.download({ id, text: 'still connected' });
  assert.equal(await (await readable.toBlob()).text(), 'still connected');
  assert.equal(upstream.active, true);
});

test('Ports: a protected reservation refuses a plain download', async (t) => {
  const { tab } = await startWorker(t);
  const readable = tab.createReadable({ protect: true });
  const refused = assert.rejects(readable.toBlob(), { code: 'EPROTECTION' });
  await tab.api.open.download({ id: readable.id, text: 'plain' });
  await refused;
});

test('Ports: closing one tab cancels only its calls', async (t) => {
  const { server, tab, connect } = await startWorker(t);
  const other = await connect();
  const { state } = server;
  const pending = tab.api.secure.wait();
  await until(() => state.contexts.length === 1);
  const controller = new AbortController();
  const waiting = other.api.secure.wait({}, { signal: controller.signal });
  await until(() => state.contexts.length === 2);
  tab.close();
  await assert.rejects(pending, { code: 'ECONNRESET' });
  await until(() => state.aborted.length > 0);
  assert.deepEqual(state.aborted, ['ECANCELED']);
  assert.equal(state.contexts[0].signal.aborted, true);
  assert.equal(state.contexts[1].signal.aborted, false);
  controller.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  await until(() => state.aborted.length === 2);
  assert.equal((await other.api.secure.echo({})).sealed, true);
  assert.equal(state.connections, 1);
});

test('Ports: uploads during an upstream outage leave no share', async (t) => {
  const { upstream, tab, state } = await startWorker(t);
  upstream.close();
  await until(() => !upstream.active);
  await openMany(tab, PORT_STREAMS, false, PORT_STREAMS, 503);
  await upstream.open();
  await until(() => state() === 'established');
  await upload(tab, false);
  await upload(tab, true);
});

test('Ports: finished uploads leave the share at once', async (t) => {
  const { tab } = await startWorker(t);
  const chunk = MARKED.subarray(0, 1024);
  for (let i = 0; i < PORT_STREAMS + 76; i++) {
    const writable = tab.createStream('u', chunk.length, { protect: false });
    writable.write(chunk);
    const counting = tab.api.open.count({ id: writable.id });
    writable.end();
    assert.equal(await counting, chunk.length);
  }
});

// Downloads to ids no port announced, which the worker terminates upstream
const sprayMethods = {
  run: ({ count }, context) => {
    for (let i = 0; i < count; i++) {
      context.createStream('d', 1, randomUUID());
    }
    return count;
  },
};

test('Ports: downloads no port announced leave the upstream', async (t) => {
  const started = await startWorker(t, ['secure', 'spray']);
  const { server, upstream, tab, state } = started;
  server.server.register('spray', sprayMethods, { protect: true });
  await upstream.load('spray');
  assert.equal(await upstream.api.spray.run({ count: 4100 }), 4100);
  const readable = tab.createReadable({ protect: true });
  const text = 'after the spray';
  await tab.api.secure.download({ id: readable.id, text });
  const blob = await readable.toBlob();
  assert.equal(Buffer.from(await blob.arrayBuffer()).toString(), text);
  assert.equal(state(), 'established');
  assert.equal(upstream.active, true);
});

test('Ports: the worker refuses a chunk after an upload ends', async (t) => {
  const { server, state, worker, url } = await startWorker(t);
  const raw = new ClientEventTransport(url);
  t.after(() => raw.close());
  const replies = new Map();
  raw.on('message', (data) => {
    const packet = JSON.parse(data);
    replies.set(packet.id, packet);
  });
  await raw.open({ worker });
  const id = randomUUID();
  const init = { type: 'stream', id, name: 'u', size: 5 };
  raw.write(JSON.stringify(init));
  raw.write(chunkEncode(id, Buffer.from('whole')));
  raw.write(JSON.stringify({ type: 'stream', id, status: 'end' }));
  raw.write(chunkEncode(id, MARKED.subarray(0, 32)));
  const call = {
    type: 'call',
    id: 'read',
    method: 'open/upload',
    args: { id },
  };
  raw.write(JSON.stringify(call));
  await until(() => replies.has(id) && replies.has('read'));
  assert.equal(replies.get(id).error.code, 400);
  assert.equal(replies.get('read').result, 'whole');
  assert.deepEqual(server.logger.errors, []);
  assert.equal(state(), 'established');
});
