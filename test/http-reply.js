'use strict';

const http2 = require('node:http2');
const net = require('node:net');
const { EventEmitter, once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { Server } = require('../lib/server.js');
const { ServerHttpTransport } = require('../lib/transport.js');
const { logger, noop, startServer } = require('./helpers/server.js');
const { until } = require('./helpers/until.js');

const MIB = 1024 * 1024;
// A client has to take a part of its reply in sixteen of these
const LIMITS = { messageTimeout: 25 };
const PERIOD_MS = 400;
// More than the system keeps for a connection nobody reads
const LONG_BYTES = 24 * MIB;

const requestOf = (method, fields = '') =>
  `GET /api/test/${method} HTTP/1.1\r\nHost: a.test\r\n${fields}\r\n`;

const startReplies = async (t) => {
  const { server, port } = await startServer(t, LIMITS);
  const closed = [];
  const watch = (name, client) => {
    client.on('close', () => void closed.push(name));
  };
  server.register('test', {
    long: (args, { client }) => {
      watch('long', client);
      return 'x'.repeat(LONG_BYTES);
    },
    short: (args, { client }) => {
      watch('short', client);
      return 'short';
    },
  });
  const accepted = [];
  server.httpServer.on('connection', (socket) => accepted.push(socket));
  const connect = async () => {
    const socket = net.connect(port, '127.0.0.1');
    t.after(() => socket.destroy());
    socket.on('error', () => {});
    await once(socket, 'connect');
    await until(() => accepted.length > 0);
    return { socket, accepted: accepted.shift() };
  };
  return { connect, closed };
};

test('HTTP reply: a client that does not read is closed', async (t) => {
  const { connect, closed } = await startReplies(t);
  const { socket, accepted } = await connect();
  const startedAt = Date.now();
  // The second reply waits behind the first one
  socket.write(requestOf('long') + requestOf('short'));
  await until(() => accepted.destroyed);
  assert.ok(Date.now() - startedAt >= PERIOD_MS - 50);
  await until(() => closed.length === 2);
});

test('HTTP reply: a period begins with the turn of a reply', async () => {
  const socket = new EventEmitter();
  let destroyedAt = 0;
  socket.destroy = () => {
    destroyedAt = Date.now();
    socket.emit('close');
  };
  const req = { socket, headers: {} };
  const res = new EventEmitter();
  // Node.js gives a reply the socket when its turn comes
  Object.assign(res, { socket: null, writeHead: noop, end: noop });
  new ServerHttpTransport(req, res, LIMITS).write('reply');
  await delay(PERIOD_MS * 0.75);
  assert.equal(destroyedAt, 0);
  res.socket = socket;
  const turnAt = Date.now();
  await until(() => destroyedAt > 0);
  assert.ok(destroyedAt - turnAt >= PERIOD_MS - 50);
  assert.ok(destroyedAt - turnAt < PERIOD_MS * 3);
});

test('HTTP reply: a slow client that reads gets all of it', async (t) => {
  const { connect, closed } = await startReplies(t);
  const { socket, accepted } = await connect();
  socket.write(requestOf('long', 'Connection: close\r\n'));
  let bytes = 0;
  const startedAt = Date.now();
  for await (const chunk of socket) {
    const before = Math.floor(bytes / (3 * MIB));
    bytes += chunk.length;
    if (Math.floor(bytes / (3 * MIB)) > before) await delay(PERIOD_MS / 4);
  }
  assert.ok(bytes > LONG_BYTES);
  assert.ok(Date.now() - startedAt > PERIOD_MS, 'longer than one period');
  assert.deepEqual(closed, ['long']);
  assert.equal(accepted.destroyed, true);
});

test('HTTP reply: a kept connection has no time to end', async (t) => {
  const { connect } = await startReplies(t);
  const { socket, accepted } = await connect();
  let text = '';
  socket.on('data', (chunk) => {
    text += chunk;
  });
  const replies = () => text.split('"result":"short"').length - 1;
  socket.write(requestOf('short'));
  await until(() => replies() === 1);
  await delay(PERIOD_MS * 1.5);
  assert.equal(accepted.destroyed, false);
  socket.write(requestOf('short'));
  await until(() => replies() === 2);
});

test('HTTP reply: a reply waits behind a slow call', async (t) => {
  const { server, port } = await startServer(t, LIMITS);
  const gate = Promise.withResolvers();
  const slow = () => gate.promise;
  server.register('test', { slow, short: () => 'short' });
  const socket = net.connect(port, '127.0.0.1');
  t.after(() => socket.destroy());
  let text = '';
  socket.on('data', (chunk) => {
    text += chunk;
  });
  socket.write(requestOf('slow') + requestOf('short'));
  await delay(PERIOD_MS * 2.5);
  assert.equal(text, '');
  gate.resolve('slow');
  await until(() => text.includes('"result":"short"'));
  assert.ok(text.includes('"result":"slow"'));
});

test('HTTP reply: a stream of HTTP/2 is closed alone', async (t) => {
  const server = new Server(
    { console: logger },
    { protocol: 'http', ...LIMITS },
  );
  server.register('test', {
    long: () => 'x'.repeat(LONG_BYTES),
    short: () => 'short',
  });
  const h2 = http2.createServer((req, res) => {
    server.httpServer.emit('request', req, res);
  });
  h2.listen(0, '127.0.0.1');
  await once(h2, 'listening');
  const session = http2.connect(`http://127.0.0.1:${h2.address().port}`);
  t.after(async () => {
    session.destroy();
    h2.close();
    await server.close();
  });
  const unread = session.request({ ':path': '/api/test/long' });
  unread.on('error', () => {});
  await once(unread, 'response');
  await until(() => unread.closed || unread.destroyed);
  const read = session.request({ ':path': '/api/test/short' });
  read.setEncoding('utf8');
  let text = '';
  for await (const chunk of read) text += chunk;
  assert.equal(JSON.parse(text).result, 'short');
});
