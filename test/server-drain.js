'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Server } = require('../lib/server.js');
const { Metacom } = require('../lib/metacom.js');
const { Listener } = require('../lib/listener.js');
const { until } = require('./helpers/until.js');
const helpers = require('./helpers/sealed.js');
const { createKeys, createLogger, initiator, responder } = helpers;

const setup = async (t, protection) => {
  const host = '127.0.0.1';
  const options = { host, protocol: 'http', protection };
  const server = new Server({ console: createLogger() }, options);
  const handlers = { 'http/1.1': server };
  const protocols = ['http/1.1'];
  const listener = new Listener({ host, ports: [0], protocols, handlers });
  await listener.listen();
  t.after(() => listener.close());
  t.after(() => server.close());
  const [{ port }] = listener.ports;
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const run = (args, context) => {
    started.resolve(context);
    return release.promise;
  };
  server.register('secure', { run });
  return { server, listener, address: `${host}:${port}`, started, release };
};

const pendingReply = async (t) => {
  const { keys, fingerprint } = await createKeys();
  const app = await setup(t, responder(keys));
  const { address, server, listener, started, release } = app;
  const protection = initiator(fingerprint);
  const client = await Metacom.connect(`ws://${address}/api`, { protection });
  t.after(() => client.close());
  await client.load('secure');
  const response = client.api.secure.run({});
  const context = await started.promise;
  assert.equal(context.sealed, true);
  // Keep the last reply in WebCrypto across the transport close.
  const { subtle } = globalThis.crypto;
  const decrypt = subtle.decrypt.bind(subtle);
  const resume = Promise.withResolvers();
  const opening = t.mock.method(subtle, 'decrypt', async (...args) => {
    await resume.promise;
    return decrypt(...args);
  });
  const result = response.catch((error) => error);
  release.resolve({ aborted: 503 });
  assert.equal(await server.drain(2000), true);
  await listener.close();
  await until(() => !client.active);
  assert.ok(opening.mock.callCount() > 0);
  return { client, result, resume };
};

test('a sealed reply survives remote close during decryption', async (t) => {
  const { result, resume } = await pendingReply(t);
  resume.resolve();
  assert.deepEqual(await result, { aborted: 503 });
});

test('explicit close still cancels a reply being decrypted', async (t) => {
  const { client, result, resume } = await pendingReply(t);
  client.close();
  assert.equal((await result).code, 'ECONNRESET');
  resume.resolve();
});

test('drain waits for small buffered WebSocket writes', async (t) => {
  const { address, server, started, release } = await setup(t);
  const request = Promise.withResolvers();
  server.wsServer.once('connection', (_, req) => request.resolve(req));
  const client = await Metacom.connect(`ws://${address}/api`);
  t.after(() => client.close());
  await client.load('secure');
  const { socket } = await request.promise;
  const response = client.api.secure.run({});
  await started.promise;
  socket.cork();
  release.resolve('buffered');
  const waiting = server.drain(1000);
  assert.equal(await server.drain(0), false);
  assert.ok(socket.writableLength > 0);
  assert.equal(socket.writableNeedDrain, false);
  socket.uncork();
  assert.equal(await waiting, true);
  assert.equal(await response, 'buffered');
});

test('drain flushes an HTTP reply after a handler deadline', async (t) => {
  const { server, listener, address, started, release } = await setup(t);
  const url = `http://${address}/api/secure/run`;
  const response = fetch(url, { method: 'POST' });
  const context = await started.promise;
  const deadline = new AbortController();
  context.signal = AbortSignal.any([context.signal, deadline.signal]);
  const error = Object.assign(new Error('Deadline'), { code: 'ETIMEOUT' });
  deadline.abort(error);
  release.reject(error);
  assert.equal(await server.drain(), true);
  await listener.close();
  const reply = await response;
  assert.equal(reply.status, 408);
  assert.equal((await reply.json()).error.code, 408);
});

test('timeout leaves RPCs running and disconnect releases drain', async (t) => {
  const { server, address, started, release } = await setup(t);
  await assert.rejects(server.drain(-1), TypeError);
  assert.equal(await server.drain(0), true);
  const client = await Metacom.connect(`ws://${address}/api`);
  t.after(() => client.close());
  await client.load('secure');
  const failed = assert.rejects(client.api.secure.run({}), {
    code: 'ECONNRESET',
  });
  const { signal } = await started.promise;
  assert.equal(await server.drain(0), false);
  assert.equal(signal.aborted, false);
  const drained = server.drain(1000);
  client.close();
  assert.equal(await drained, true);
  assert.equal(signal.reason.code, 'ECONNRESET');
  release.resolve('late');
  await failed;
});
