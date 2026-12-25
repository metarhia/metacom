'use strict';

const net = require('node:net');
const { once } = require('node:events');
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
  assert.equal(reply.status, 504);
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

const callText = (id, name, version = '1.1') => {
  const packet = { type: 'call', id, method: `pipe/${name}`, args: {} };
  const body = JSON.stringify(packet);
  const { length } = body;
  const lines = [
    `POST /api HTTP/${version}`,
    'Host: a',
    'Connection: keep-alive',
    `Content-Length: ${length}`,
  ];
  return `${lines.join('\r\n')}\r\n\r\n${body}`;
};

const upgradeText = (path, protocol) =>
  [
    `GET ${path} HTTP/1.1`,
    'Host: a',
    'Connection: Upgrade',
    `Upgrade: ${protocol}`,
    'Sec-WebSocket-Version: 13',
    'Sec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==',
    '\r\n',
  ].join('\r\n');

// A raw HTTP/1.1 connection. Slow calls are answered at the release, quick
// ones at once, but their replies wait behind a slow one ahead of them
const openPipe = async (t) => {
  const { server, listener, address } = await setup(t);
  const [host, port] = address.split(':');
  const release = Promise.withResolvers();
  const signals = [];
  const slow = async (args, { signal }) => {
    signals.push(signal);
    await release.promise;
  };
  const sockets = [];
  server.httpServer.on('connection', (accepted) => sockets.push(accepted));
  server.register('pipe', { slow, quick: () => 'quick' });
  const socket = net.connect(Number(port), host);
  t.after(() => socket.destroy());
  socket.on('error', () => {});
  const state = { received: '' };
  socket.on('data', (data) => (state.received += data.toString('latin1')));
  await once(socket, 'connect');
  return { server, listener, socket, sockets, signals, release, state };
};

const TAKEOVERS = {
  connect: 'CONNECT a:1 HTTP/1.1\r\nHost: a:1\r\n\r\n',
  websocket: upgradeText('/api', 'websocket'),
  'unknown path': upgradeText('/other', 'websocket'),
  'unknown protocol': upgradeText('/api', 'h2c'),
};

// The parser of HTTP/1 takes these versions, whatever the client speaks
const VERSIONS = ['1.1', '1.0', '0.9', '2.0'];
const CASES = Object.keys(TAKEOVERS).flatMap((name) =>
  VERSIONS.map((version) => [name, version]),
);

for (const [name, version] of CASES) {
  const title = `replies that wait end with their socket: ${name}, ${version}`;
  test(title, async (t) => {
    const takeover = TAKEOVERS[name];
    const warnings = [];
    const onWarning = (warning) => warnings.push(warning.name);
    process.on('warning', onWarning);
    t.after(() => process.off('warning', onWarning));
    const pipe = await openPipe(t);
    const { server, listener, socket, sockets, signals } = pipe;
    const count = 12;
    const calls = [];
    for (let i = 0; i < count; i++) {
      calls.push(callText(`${i}`, i % 3 === 0 ? 'slow' : 'quick', version));
    }
    socket.write(calls.join(''));
    await until(() => signals.length === 4);
    const [accepted] = sockets;
    const closed = once(accepted, 'close');
    socket.write(takeover);
    await closed;
    assert.equal(pipe.state.received.includes(' 101 '), false);
    await until(() => signals.every((signal) => signal.aborted));
    assert.equal(await server.drain(1000), true);
    const isClosed = server.close().then(() => true);
    const expired = new Promise((resolve) => {
      setTimeout(resolve, 2000, false).unref();
    });
    assert.equal(await Promise.race([isClosed, expired]), true);
    await listener.close();
    assert.deepEqual(warnings, []);
  });
}

test('a kept connection answers in order and adds no listeners', async (t) => {
  const { server, socket, sockets, release, state } = await openPipe(t);
  const answers = () => state.received.split('HTTP/1.1 200 OK').length - 1;
  socket.write(callText('0', 'quick'));
  await until(() => answers() === 1);
  const before = sockets[0].listenerCount('close');
  for (let i = 1; i < 15; i++) {
    socket.write(callText(`${i}`, 'quick'));
    await until(() => answers() === i + 1);
  }
  assert.equal(sockets[0].listenerCount('close'), before);
  const names = ['slow', 'quick', 'slow', 'quick'];
  const ids = names.map((name, i) => `${15 + i}`);
  socket.write(names.map((name, i) => callText(ids[i], name)).join(''));
  release.resolve();
  await until(() => answers() === 19);
  const found = Array.from(state.received.matchAll(/"id":"(\d+)"/g));
  const expected = Array.from({ length: 19 }, (_, i) => `${i}`);
  assert.deepEqual(
    found.map((match) => match[1]),
    expected,
  );
  assert.equal(socket.destroyed, false);
  assert.equal(await server.drain(1000), true);
});

test('a connection is upgraded once its calls are answered', async (t) => {
  const { socket, sockets, release, state } = await openPipe(t);
  socket.write(callText('0', 'slow') + upgradeText('/api', 'websocket'));
  await until(() => / (101|403) /.test(state.received));
  assert.equal(state.received.includes(' 403 '), true);
  await until(() => sockets[0].destroyed);
  release.resolve();
  const kept = await openPipe(t);
  kept.socket.write(callText('1', 'quick'));
  await until(() => kept.state.received.includes('"id":"1"'));
  kept.socket.write(upgradeText('/api', 'websocket'));
  await until(() => kept.state.received.includes(' 101 '));
  const replies = state.received + kept.state.received;
  assert.equal(replies.split('HTTP/1.1 200 OK').length - 1, 1);
  assert.equal(kept.sockets[0].destroyed, false);
});

test('a reply of the host waits before an upgrade too', async (t) => {
  const pipe = await openPipe(t);
  const { server, socket, sockets, state } = pipe;
  const waiting = [];
  server.on('request', ({ res }) => void waiting.push(res));
  const file = 'GET /file HTTP/1.1\r\nHost: a\r\n\r\n';
  socket.write(file + upgradeText('/api', 'websocket'));
  await until(() => / (101|403) /.test(state.received));
  assert.equal(state.received.includes(' 403 '), true);
  await until(() => sockets[0].destroyed);
  assert.equal(waiting.length, 1);
  const kept = await openPipe(t);
  kept.server.on('request', ({ res }) => void res.end('file'));
  kept.socket.write(file);
  await until(() => kept.state.received.includes('file'));
  kept.socket.write(upgradeText('/api', 'websocket'));
  await until(() => / (101|403) /.test(kept.state.received));
  assert.equal(kept.state.received.includes(' 101 '), true);
});

test('the version a client writes changes no reply', async (t) => {
  const { socket, state } = await openPipe(t);
  const answers = () => state.received.split('HTTP/1.1 200 OK').length - 1;
  for (let i = 0; i < VERSIONS.length; i++) {
    socket.write(callText(`${i}`, 'quick', VERSIONS[i]));
    await until(() => answers() === i + 1);
  }
  assert.equal(socket.destroyed, false);
  const [first, ...rest] = state.received
    .split(/(?=HTTP\/1\.1 )/)
    .map((reply) => reply.replace(/Date: .*|"id":"\d"/g, ''));
  for (const reply of rest) assert.equal(reply, first);
});
