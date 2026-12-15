'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { MessageChannel } = require('node:worker_threads');
const { setTimeout: delay } = require('node:timers/promises');

const { Metacom } = require('../lib/metacom.js');
const { ClientEventTransport } = require('../lib/client.js');
const { chunkDecode } = require('../lib/chunks-node.js');
const { until } = require('./helpers/until.js');
const helpers = require('./helpers/sealed.js');
const { noop, createKeys, startServer, responder, initiator } = helpers;
const { connectRelay, isSealedText, textOf } = helpers;

const expectCode = (code) => (error) => {
  assert.equal(error.code, code);
  return true;
};

const plainOf = (relay, text) =>
  relay.sent.filter((data) => typeof data === 'string' && data.includes(text));

const setup = async (t, server = {}, client = {}, options = {}) => {
  const { keys, fingerprint } = await createKeys();
  const started = await startServer(t, responder(keys, server));
  const policy = initiator(fingerprint, client);
  const connected = connectRelay(started.port, policy, options);
  t.after(() => connected.client.close());
  return { ...started, ...connected, fingerprint };
};

test('Sealed: selected calls and replies travel sealed', async (t) => {
  const { client, relay, state } = await setup(t);
  await client.open();
  await client.load('secure', 'open');
  await until(() => client.protection.endpoint.state === 'established');
  const secret = 'sealed-argument-text';
  const sealed = await client.api.secure.echo({ secret });
  assert.deepEqual(sealed, { args: { secret }, sealed: true });
  const plain = await client.api.open.echo({ text: 'visible-text' });
  assert.deepEqual(plain, { args: { text: 'visible-text' }, sealed: false });
  assert.deepEqual(plainOf(relay, secret), [], 'never plain on the wire');
  const received = relay.received.map(textOf).join('\n');
  assert.equal(received.includes(secret), false, 'reply sealed too');
  assert.equal(plainOf(relay, 'visible-text').length, 1);
  assert.equal(state.contexts[0].sealed, true);
  assert.equal(state.contexts[1].sealed, false);
  const { endpoint } = state.contexts[0].protection;
  assert.equal(endpoint.state, 'established');
  assert.equal(client.protection.selected, 'endpoint');
});

test('Sealed: a protected method refuses an unsealed call', async (t) => {
  const { keys } = await createKeys();
  const { port, state, logger } = await startServer(t, responder(keys));
  const plain = Metacom.create(`ws://127.0.0.1:${port}/`);
  t.after(() => plain.close());
  await plain.open();
  await plain.load('secure', 'open');
  await assert.rejects(plain.api.secure.echo({}), expectCode('EPROTECTION'));
  assert.deepEqual(state.contexts, [], 'never invoked');
  assert.ok(logger.errors.some((line) => /EPROTECTION/.test(line)));
  assert.equal((await plain.api.open.echo({})).sealed, false);
  const http = Metacom.create(`http://127.0.0.1:${port}/api`);
  await http.open();
  await http.load('secure');
  await assert.rejects(http.api.secure.echo({}), expectCode('EPROTECTION'));
  assert.equal(state.contexts.length, 1);
});

test('Sealed: a local port carries protected calls as is', async (t) => {
  const { keys } = await createKeys();
  const { server, state } = await startServer(t, responder(keys));
  const { port1, port2 } = new MessageChannel();
  const port = {
    postMessage: (data) => port1.postMessage(data),
    on: (name, listener) => port1.on(name, listener),
    close: () => port1.close(),
  };
  server.emit('port', port);
  const worker = {
    state: 'activated',
    postMessage: (message, transfer) => {
      if (message.type !== 'metacom:connect') return;
      const tab = transfer[0];
      port2.on('message', (data) => tab.postMessage(data));
      tab.on('message', (data) => port2.postMessage(data));
      tab.postMessage({
        type: 'metacom:ready',
        instance: 'w',
        connected: true,
      });
    },
  };
  ClientEventTransport.instance = null;
  const tab = Metacom.create('/', { worker });
  t.after(() => {
    tab.close();
    port1.close();
    port2.close();
    ClientEventTransport.instance = null;
  });
  await tab.open();
  await tab.load('secure');
  const result = await tab.api.secure.echo({ local: true });
  assert.deepEqual(result, { args: { local: true }, sealed: false });
  assert.equal(state.contexts[0].protection.selected, 'local');
});

test('Sealed: cancel and signals of a sealed call', async (t) => {
  const { client, relay, state } = await setup(t);
  await client.open();
  await client.load('secure');
  const controller = new AbortController();
  const { signal } = controller;
  const waiting = client.api.secure.wait({}, { signal, timeout: 0 });
  await until(() => state.contexts.length === 1);
  assert.equal(state.contexts[0].sealed, true);
  const count = relay.sent.length;
  controller.abort(new Error('stop'));
  await assert.rejects(waiting, /stop/);
  await until(() => state.aborted.length === 1);
  assert.deepEqual(state.aborted, ['ECANCELED']);
  const cancel = relay.sent.slice(count);
  assert.equal(cancel.length, 1);
  assert.ok(isSealedText(cancel[0]), 'the cancel is sealed with its call');
  const timed = client.api.secure.wait({}, { timeout: 50 });
  await assert.rejects(timed, expectCode('ETIMEOUT'));
  await until(() => state.aborted.length === 2);
  assert.deepEqual(state.aborted, ['ECANCELED', 'ECANCELED']);
});

test('Sealed: events of the selection go sealed or not at all', async (t) => {
  const { client, relay } = await setup(t);
  await client.open();
  await client.load('secure', 'open');
  const seen = [];
  client.api.secure.on('changed', (data) => void seen.push(['secure', data]));
  client.api.open.on('changed', (data) => void seen.push(['open', data]));
  await client.api.secure.notify({ name: 'secure/changed', marker: 'hid' });
  await client.api.secure.notify({ name: 'open/changed', marker: 'shown' });
  await until(() => seen.length === 2);
  assert.deepEqual(seen, [
    ['secure', 'hid'],
    ['open', 'shown'],
  ]);
  const received = relay.received.map(textOf);
  assert.equal(received.filter((data) => data.includes('hid')).length, 0);
  assert.equal(received.filter((data) => data.includes('shown')).length, 1);
  const { keys } = await createKeys();
  const other = await startServer(t, responder(keys));
  const plain = Metacom.create(`ws://127.0.0.1:${other.port}/`);
  t.after(() => plain.close());
  await plain.open();
  await plain.load('open');
  await plain.api.open.attach({});
  const [serverClient] = other.state.clients;
  assert.throws(
    () => serverClient.emit('secure/changed', 'x'),
    expectCode('EPROTECTION'),
  );
  serverClient.emit('open/changed', 'y');
});

test('Sealed: server streams pass backpressure', async (t) => {
  const { client } = await setup(t);
  await client.open();
  await client.load('secure', 'open');
  await until(() => client.protection.endpoint.state === 'established');
  const size = 2 * 1024 * 1024;
  const cases = [
    ['open', false, false],
    ['open', true, false],
    ['secure', false, true],
  ];
  for (const [unit, own, protect] of cases) {
    const readable = client.createReadable({ protect });
    const reading = readable.toBlob();
    await client.api[unit].bulk({ id: readable.id, size, own });
    assert.equal((await reading).size, size, `${unit} own=${own}`);
  }
});

test('Sealed: protected upload and download streams', async (t) => {
  const { client, relay } = await setup(t);
  await client.open();
  await client.load('secure', 'open');
  await until(() => client.protection.endpoint.state === 'established');
  const text = 'protected stream payload';
  const bytes = Buffer.from(text);
  const writable = client.createStream('up', bytes.length, { protect: true });
  const uploading = client.api.secure.upload({ id: writable.id });
  writable.write(bytes.subarray(0, 5));
  writable.write(bytes.subarray(5));
  writable.end();
  assert.equal(await uploading, text);
  const binary = relay.sent.filter((data) => typeof data !== 'string');
  assert.equal(binary.length, 2);
  for (const chunk of binary) {
    const { id, payload } = chunkDecode(new Uint8Array(chunk));
    assert.equal(id, writable.id, 'stream id in the clear');
    assert.equal(
      Buffer.from(payload).includes(Buffer.from('protected')),
      false,
    );
  }
  const readable = client.createReadable({ protect: true });
  const secret = 'download that stays sealed';
  await client.api.secure.download({ id: readable.id, text: secret });
  const blob = await readable.toBlob();
  assert.equal(Buffer.from(await blob.arrayBuffer()).toString(), secret);
  const inbound = relay.received.map(textOf).join('');
  assert.equal(inbound.includes('stays sealed'), false);
  const plainStream = client.createStream('p', 5);
  const reading = client.api.secure.upload({ id: plainStream.id });
  plainStream.write(Buffer.from('plain'));
  plainStream.end();
  await assert.rejects(reading, expectCode('EPROTECTION'));
});

test('Sealed: a protected stream needs a session', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const noIdentity = { protect: ['secure'] };
  const { port } = await startServer(t, noIdentity);
  const { client, relay } = connectRelay(port, initiator(fingerprint));
  t.after(() => client.close());
  await client.open();
  await until(() => client.protection.endpoint.state === 'unavailable');
  assert.throws(
    () => client.createStream('s', 1, { protect: true }),
    expectCode('EPROTECTION'),
  );
  assert.throws(
    () => client.createReadable({ protect: true }),
    expectCode('EPROTECTION'),
  );
  assert.throws(() => client.createStream('s', 1, { protect: 1 }), TypeError);
  await client.load('secure');
  const count = relay.sent.length;
  await assert.rejects(client.api.secure.echo({}), expectCode('EPROTECTION'));
  assert.equal(relay.sent.length, count, 'nothing written');
  assert.equal(client.protection.selected, 'refused');
  assert.ok(keys);
});

test('Sealed: protected calls wait for the session to come', async (t) => {
  const { client, relay } = await setup(t);
  await client.open();
  assert.equal(client.protection.endpoint.state, 'pending');
  const early = client.api;
  assert.deepEqual(early, {});
  await client.load('secure');
  const result = await client.api.secure.echo({ early: true });
  assert.equal(result.sealed, true);
  assert.ok(relay.sent.some(isSealedText));
});

test('Sealed: abort and timeout withdraw calls waiting for keys', async (t) => {
  const gate = Promise.withResolvers();
  let paused = false;
  const verify = () => (paused ? gate.promise : true);
  const { client, state } = await setup(t, {}, { verify, timeout: 10000 });
  await client.open();
  await client.load('secure');
  await until(() => client.protection.endpoint.state === 'established');
  client.close();
  paused = true;
  await client.open();
  const controller = new AbortController();
  const { echo } = client.api.secure;
  const aborted = echo({}, { signal: controller.signal });
  controller.abort();
  await assert.rejects(aborted, { name: 'AbortError' });
  await assert.rejects(echo({}, { timeout: 20 }), { code: 'ETIMEOUT' });
  assert.equal(client.protection.endpoint.state, 'pending');
  gate.resolve(true);
  const result = await echo({ kept: true });
  assert.deepEqual(result, { args: { kept: true }, sealed: true });
  assert.equal(state.contexts.length, 1);
});

test('Sealed: queued calls are sealed at flush', async (t) => {
  const { client, relay, state } = await setup(t, {}, {}, { queueSize: 10 });
  await client.open();
  await client.load('secure', 'open');
  relay.close();
  await until(() => !client.active);
  const sealed = client.api.secure.echo({ queued: 'q-secret' });
  const plain = client.api.open.echo({ queued: 'q-plain' });
  await until(() => client.active, 'reconnected');
  assert.equal((await sealed).sealed, true);
  assert.equal((await plain).sealed, false);
  assert.deepEqual(plainOf(relay, 'q-secret'), []);
  assert.equal(plainOf(relay, 'q-plain').length, 1);
  assert.equal(state.connections, 2);
});

test('Sealed: queued calls fail without the next session', async (t) => {
  const { client, relay } = await setup(t, {}, {}, { queueSize: 10 });
  await client.open();
  await client.load('secure', 'open');
  relay.inbound = (data) => {
    if (!data.includes('metacom:accept')) return data;
    return JSON.stringify({ type: 'metacom:alert', code: 'unsupported' });
  };
  relay.close();
  await until(() => !client.active);
  const sealed = client.api.secure.echo({ queued: 'q-secret' });
  const plain = client.api.open.echo({ queued: 'q-plain' });
  await assert.rejects(sealed, expectCode('EPROTECTION'));
  assert.equal((await plain).sealed, false);
  assert.deepEqual(plainOf(relay, 'q-secret'), []);
});

test('Sealed: sealing all leaves nothing plain', async (t) => {
  const { client, relay, state } = await setup(t, {}, { protect: '*' });
  await client.open();
  await client.load('open', 'secure');
  const result = await client.api.open.echo({ any: 'all-sealed-text' });
  assert.equal(result.sealed, true);
  await client.api.open.notify({ name: 'open/changed', marker: 'evt' });
  const handshake = ['metacom:hello', 'metacom:confirm'];
  const isHandshake = (data) => handshake.some((type) => data.includes(type));
  const plain = relay.sent.filter((data) => !isSealedText(data));
  assert.ok(plain.every(isHandshake), 'only the handshake is plain');
  const inbound = relay.received.map(textOf);
  const accept = (data) => data.includes('metacom:accept');
  assert.ok(inbound.every((data) => isSealedText(data) || accept(data)));
  assert.equal(client.protection.endpoint.sealing, 'all');
  assert.equal(client.protection.ordinary, 'endpoint');
  assert.equal(state.contexts[0].protection.endpoint.sealing, 'all');
});

test('Sealed: sealing all refuses errors to a plain client', async (t) => {
  const { keys } = await createKeys();
  const { port } = await startServer(t, responder(keys, { protect: '*' }));
  const { client, relay } = connectRelay(port, {});
  t.after(() => client.close());
  await client.open();
  const packets = [
    { type: 'call', id: 'method', method: 'unknown/run', args: {} },
    { type: 'stream', id: 'stream', status: 'end' },
  ];
  for (const packet of packets) relay.forge(JSON.stringify(packet));
  const isRefused = (id) => (data) =>
    data.includes(`"id":"${id}"`) && data.includes('EPROTECTION');
  await until(() => relay.received.some(isRefused('method')));
  await until(() => relay.received.some(isRefused('stream')));
});

test('Sealed: a sealed call reads only sealed streams', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const { port, server } = await startServer(t, responder(keys));
  const reads = [];
  server.register('check', {
    read: ({ id }, context) => {
      try {
        context.getStream(id);
        reads.push('ok');
      } catch (error) {
        reads.push(error.code);
      }
      return true;
    },
  });
  const policy = initiator(fingerprint, { protect: ['check'] });
  const { client } = connectRelay(port, policy);
  t.after(() => client.close());
  await client.open();
  await client.load('check');
  const plain = client.createStream('p', 1);
  await client.api.check.read({ id: plain.id });
  const sealed = client.createStream('s', 1, { protect: true });
  await client.api.check.read({ id: sealed.id });
  assert.deepEqual(reads, ['EPROTECTION', 'ok']);
  plain.terminate();
  sealed.terminate();
  await delay(10);
});

test('Sealed: register validates protect', async (t) => {
  const { server } = await startServer(t, {});
  assert.throws(() => server.register('x', { a: noop }, { protect: 1 }));
  const remove = server.register('x', { a: noop }, { protect: false });
  remove();
});

test('Sealed: a sealed call reads an upload that already ended', async (t) => {
  const { client, state } = await setup(t);
  await client.open();
  await client.load('secure');
  const writable = client.createStream('u', 5, { protect: true });
  writable.write(Buffer.from('ended'));
  writable.end();
  await until(() => state.connections === 1);
  await delay(20);
  assert.equal(await client.api.secure.upload({ id: writable.id }), 'ended');
});
