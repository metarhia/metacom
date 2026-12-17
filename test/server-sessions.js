'use strict';

const fs = require('node:fs');
const path = require('node:path');
const tls = require('node:tls');
const http2 = require('node:http2');
const { once } = require('node:events');
const { setImmediate: settle } = require('node:timers/promises');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { Metacom } = require('../lib/metacom.js');
const { Server } = require('../lib/server.js');
const { Listener } = require('../lib/listener.js');
const { logger, startServer } = require('./helpers/server.js');

const FIXTURES = path.join(__dirname, 'fixtures');
const TLS_CONTEXT = tls.createSecureContext({
  key: fs.readFileSync(path.join(FIXTURES, 'turn-key.pem')),
  cert: fs.readFileSync(path.join(FIXTURES, 'turn-cert.pem')),
});
const COOKIE = 'Path=/; HttpOnly; SameSite=Lax';

const methods = {
  start: ({ token }, context) => context.client.startSession(token, {}),
  restore: ({ token }, context) => context.client.restoreSession(token),
  finish: (args, context) => context.client.finalizeSession(),
};

// WebSocket clients of one server: each can leave and be seen leaving
const startAuth = async (t) => {
  const { server, port } = await startServer(t);
  server.register('auth', methods);
  const sockets = [];
  server.httpServer.on('upgrade', (req, socket) => sockets.push(socket));
  const connect = async () => {
    const client = await Metacom.connect(`ws://127.0.0.1:${port}/`);
    t.after(() => client.close());
    await client.load('auth');
    const socket = sockets.at(-1);
    const leave = async () => {
      const closed = once(socket, 'close');
      client.close();
      await closed;
      await settle();
    };
    return { api: client.api.auth, leave };
  };
  return { port, connect };
};

test('Sessions: a shared session stays until its last client', async (t) => {
  const { connect } = await startAuth(t);
  const a = await connect();
  const b = await connect();
  const c = await connect();
  assert.equal(await a.api.start({ token: 't1' }), true);
  assert.equal(await b.api.restore({ token: 't1' }), true);
  await a.leave();
  assert.equal(await c.api.restore({ token: 't1' }), true);
  // C moves to another session, B is the last one to hold t1
  assert.equal(await c.api.start({ token: 't2' }), true);
  await b.leave();
  assert.equal(await c.api.restore({ token: 't1' }), false);
  assert.equal(await c.api.restore({ token: 't2' }), true);
});

test('Sessions: finalizeSession ends it for every client', async (t) => {
  const { connect } = await startAuth(t);
  const a = await connect();
  const b = await connect();
  assert.equal(await a.api.start({ token: 'f1' }), true);
  assert.equal(await b.api.restore({ token: 'f1' }), true);
  assert.equal(await a.api.finish(), true);
  assert.equal(await a.api.restore({ token: 'f1' }), false);
  // A new session under the token is not ended by an old holder
  assert.equal(await a.api.start({ token: 'f1' }), true);
  await b.leave();
  const c = await connect();
  assert.equal(await c.api.restore({ token: 'f1' }), true);
});

test('Sessions: an HTTP session lives while a client holds it', async (t) => {
  const { port, connect } = await startAuth(t);
  const url = `http://127.0.0.1:${port}/api/auth`;
  const started = await fetch(`${url}/start?token=h1`);
  assert.equal(started.headers.get('set-cookie'), `token=h1; ${COOKIE}`);
  assert.equal((await started.json()).result, true);
  const restored = await fetch(`${url}/restore?token=h1`);
  assert.equal(
    (await restored.json()).result,
    false,
    'ended with its response',
  );
  const a = await connect();
  assert.equal(await a.api.start({ token: 'w1' }), true);
  const shared = await fetch(`${url}/restore?token=w1`);
  assert.equal((await shared.json()).result, true);
  assert.equal(await a.api.restore({ token: 'w1' }), true);
});

test('Sessions: the cookie is Secure over TLS and HTTP/2', async (t) => {
  const server = new Server({ console: logger }, { protocol: 'http' });
  server.register('auth', methods);
  const listener = new Listener({
    host: '127.0.0.1',
    ports: [0],
    protocols: ['h2', 'http/1.1'],
    tls: true,
    handlers: { h2: server },
    secureContext: () => TLS_CONTEXT,
    console: logger,
  });
  t.after(async () => {
    await listener.close();
    await server.close();
  });
  await listener.listen();
  const { port } = listener.ports[0];
  const session = http2.connect(`https://localhost:${port}`, {
    rejectUnauthorized: false,
  });
  t.after(() => session.close());
  const request = session.request({ ':path': '/api/auth/start?token=s1' });
  const [headers] = await once(request, 'response');
  request.resume();
  await once(request, 'end');
  assert.equal(headers[':status'], 200);
  assert.deepEqual(headers['set-cookie'], [`token=s1; ${COOKIE}; Secure`]);
});

test('Sessions: removing the cookie keeps its attributes', () => {
  const { ServerHttpTransport } = require('../lib/transport.js');
  const headers = new Map();
  const res = {
    on: () => {},
    setHeader: (name, value) => headers.set(name, value),
  };
  const plain = { socket: { remoteAddress: '::1' }, headers: {} };
  new ServerHttpTransport(plain, res).removeSessionCookie();
  const removed = `token=deleted; Max-Age=0; ${COOKIE}`;
  assert.equal(headers.get('Set-Cookie'), removed);
  const encrypted = { socket: { remoteAddress: '::1', encrypted: true } };
  new ServerHttpTransport(
    { ...encrypted, headers: {} },
    res,
  ).removeSessionCookie();
  assert.equal(headers.get('Set-Cookie'), `${removed}; Secure`);
});
