'use strict';

const { once } = require('node:events');
const http = require('node:http');
const timers = require('node:timers/promises');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const assert = require('node:assert');

const { Server, Session } = require('../lib/server.js');
const { logger, startServer } = require('./helpers/server.js');
const {
  ProtocolClient,
  parseStatusCode,
} = require('./websocket/protocolClient.js');

class ProcedureMock {
  constructor({ access, ...options }) {
    this.options = options;
    this.access = access;
  }

  // eslint-disable-next-line class-methods-use-this
  async enter() {}
  // eslint-disable-next-line class-methods-use-this
  leave() {}
  invoke(_context, args) {
    return this.options.handler(args);
  }
}

test('Server / calls', async (t) => {
  const api = {
    test: {
      hello: {
        access: 'public',
        handler: async ({ name }) => {
          await timers.setTimeout(10);
          return `Hello, ${name}`;
        },
      },
    },
  };
  const noop = () => {};
  const options = {
    host: 'localhost',
    port: 0,
    protocol: 'http',
    timeouts: { bind: 100 },
    queue: { concurrency: 100, size: 100, timeout: 5_000 },
    generateId: randomUUID,
  };
  const application = {
    console: { log: noop, info: noop, warn: noop, error: noop, debug: noop },
    static: { constructor: { name: 'Static' } },
    auth: { saveSession: async () => {} },
    getMethod: (unit, _version, method) => new ProcedureMock(api[unit][method]),
  };

  let server = null;

  t.beforeEach(async () => {
    // Own port for each test: fetch keeps connections of the closed server
    server = new Server(application, { ...options, port: 0 });
    await server.listen();
    options.port = server.httpServer.address().port;
  });

  t.afterEach(async () => {
    await server.close();
  });

  await t.test('handles HTTP RPC', async () => {
    const id = randomUUID();
    const args = { name: 'Max' };
    const packet = { type: 'call', id, method: 'test/hello', args };
    const res = await fetch(`http://${options.host}:${options.port}/api`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(packet),
    });
    const response = await res.json();

    assert.strictEqual(response.id, id);
    assert.strictEqual(response.type, 'callback');
    assert.strictEqual(response.result, `Hello, ${args.name}`);
  });

  await t.test('handles HTTP REST call from URL', async () => {
    const url = `http://${options.host}:${options.port}/api/test/hello`;
    const res = await fetch(`${url}?name=Max`);
    const response = await res.json();
    assert.strictEqual(response.type, 'callback');
    assert.strictEqual(response.result, 'Hello, Max');
  });

  await t.test('rejects HTTP RPC with GET method', async () => {
    const res = await fetch(`http://${options.host}:${options.port}/api`);
    assert.strictEqual(res.status, 403);
  });

  await t.test('WS RPC handles', async () => {
    const id = randomUUID();
    const args = { name: 'Max' };
    const packet = { type: 'call', id, method: 'test/hello', args };
    const socket = new ProtocolClient(`ws://${options.host}:${options.port}`);
    await new Promise((resolve) => {
      socket.once('open', resolve);
    });
    socket.send(JSON.stringify(packet));
    const responsePacket = await new Promise((resolve) => {
      socket.once('message', resolve);
    });
    const response = JSON.parse(responsePacket.toString());
    socket.close();
    assert.strictEqual(response.id, id);
    assert.strictEqual(response.type, 'callback');
    assert.strictEqual(response.result, `Hello, ${args.name}`);
  });

  await t.test('WS RPC handles on /api path', async () => {
    const id = randomUUID();
    const args = { name: 'Max' };
    const packet = { type: 'call', id, method: 'test/hello', args };
    const socket = new ProtocolClient(
      `ws://${options.host}:${options.port}/api`,
    );
    await new Promise((resolve) => {
      socket.once('open', resolve);
    });
    socket.send(JSON.stringify(packet));
    const responsePacket = await new Promise((resolve) => {
      socket.once('message', resolve);
    });
    const response = JSON.parse(responsePacket.toString());
    socket.close();
    assert.strictEqual(response.id, id);
    assert.strictEqual(response.type, 'callback');
    assert.strictEqual(response.result, `Hello, ${args.name}`);
  });

  await t.test('rejects call packet with non-string method', async () => {
    const packet = { type: 'call', id: randomUUID(), method: 1 };
    const socket = new ProtocolClient(`ws://${options.host}:${options.port}`);
    await new Promise((resolve) => {
      socket.once('open', resolve);
    });
    socket.send(JSON.stringify(packet));
    const responsePacket = await new Promise((resolve) => {
      socket.once('message', resolve);
    });
    const response = JSON.parse(responsePacket.toString());
    socket.close();
    assert.strictEqual(response.type, 'callback');
    assert.strictEqual(response.error.message, 'Packet structure error');
  });

  await t.test('rejects websocket upgrade on invalid path', async () => {
    const res = await ProtocolClient.attemptHandshake({
      host: options.host,
      port: options.port,
      path: '/invalid',
      headers: {
        Upgrade: 'websocket',
        Connection: 'Upgrade',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': Buffer.from('0123456789abcdef').toString('base64'),
      },
      timeoutMs: 600,
    });
    assert.strictEqual(parseStatusCode(res.statusLine), 403);
  });
});

test('Server / listen retries busy port without timeouts', async () => {
  const noop = () => {};
  const console = { log: noop, info: noop, warn: noop, error: noop };
  const application = { console, auth: {}, getMethod: () => null };
  const options = { host: 'localhost', port: 8005, protocol: 'http' };
  const blocker = http.createServer();
  await new Promise((resolve) => {
    blocker.listen(options.port, options.host, resolve);
  });
  const server = new Server(application, { ...options, retry: 2 });
  await assert.rejects(server.listen(), { code: 'EADDRINUSE' });
  server.httpServer.close();
  blocker.close();
});

test('Server / listen announces success once after retries', async (t) => {
  const blocker = http.createServer();
  await once(blocker.listen(0, '127.0.0.1'), 'listening');
  t.after(() => blocker.close());
  const { port } = blocker.address();
  const messages = [];
  let failures = 0;
  const info = (message) => messages.push(message);
  const warn = () => {
    failures++;
    if (failures === 2) blocker.close();
  };
  const application = { console: { ...logger, info, warn } };
  const timeouts = { bind: 20 };
  const options = { host: '127.0.0.1', port, protocol: 'http', timeouts };
  const server = new Server(application, { ...options, retry: 10 });
  const { httpServer } = server;
  const initial = httpServer.listenerCount('listening');
  await server.listen();
  t.after(() => server.close());
  assert.ok(failures >= 2);
  assert.deepStrictEqual(messages, [`Listen port ${port}`]);
  assert.strictEqual(httpServer.listenerCount('listening'), initial);
});

test('Server / listen leaves no handlers after the last retry', async (t) => {
  const blocker = http.createServer();
  await once(blocker.listen(0, '127.0.0.1'), 'listening');
  t.after(() => blocker.close());
  const { port } = blocker.address();
  const timeouts = { bind: 20 };
  const options = { host: '127.0.0.1', port, protocol: 'http', timeouts };
  const server = new Server({ console: logger }, { ...options, retry: 3 });
  const { httpServer } = server;
  const count = (name) => httpServer.listenerCount(name);
  const initial = [count('listening'), count('error')];
  await assert.rejects(server.listen(), { code: 'EADDRINUSE' });
  assert.deepStrictEqual([count('listening'), count('error')], initial);
});

test('Server / reports errors after listen and keeps serving', async (t) => {
  const errors = [];
  const error = (value) => errors.push(value);
  const application = { console: { ...logger, error } };
  const { server, port } = await startServer(t, {}, application);
  const first = new Error('accept EMFILE');
  const second = new Error('accept ENFILE');
  server.httpServer.emit('error', first);
  server.httpServer.emit('error', second);
  assert.deepStrictEqual(errors, [first, second]);
  const client = new ProtocolClient(`ws://127.0.0.1:${port}/`);
  t.after(() => client.close());
  await once(client, 'open');
});

test('Server / rejects oversized requests', async (t) => {
  const noop = () => {};
  const console = { log: noop, info: noop, warn: noop, error: noop };
  const application = { console, auth: {}, getMethod: () => null };
  const limits = { maxBodySize: 64, maxMessageSize: 64 };
  const options = { host: 'localhost', port: 8006, protocol: 'http' };
  const server = new Server(application, { ...options, ...limits });
  await server.listen();
  t.after(() => server.close());
  const args = { name: 'x'.repeat(100) };
  const packet = { type: 'call', id: randomUUID(), method: 'test/hello', args };
  const body = JSON.stringify(packet);
  const res = await fetch(`http://${options.host}:${options.port}/api`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  });
  assert.strictEqual(res.status, 413);
  const socket = new ProtocolClient(`ws://${options.host}:${options.port}`);
  await new Promise((resolve) => {
    socket.once('open', resolve);
  });
  const closed = new Promise((resolve) => {
    socket.once('close', resolve);
  });
  socket.send(body);
  assert.strictEqual(await closed, 1009);
});

test('Session / saves writes made in one tick once', async () => {
  const saved = [];
  const saveSession = async (token, data) => {
    saved.push({ token, data: { ...data } });
  };
  const context = { console: { error: () => {} }, auth: { saveSession } };
  const session = new Session('token', {}, context);
  Object.assign(session.state, { a: 1, b: 2 });
  session.state.c = 3;
  await new Promise(setImmediate);
  session.state.d = 4;
  await new Promise(setImmediate);
  const last = { a: 1, b: 2, c: 3, d: 4 };
  assert.deepStrictEqual(saved, [
    { token: 'token', data: { a: 1, b: 2, c: 3 } },
    { token: 'token', data: last },
  ]);
});
