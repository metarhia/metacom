'use strict';

const fs = require('node:fs');
const path = require('node:path');
const tls = require('node:tls');
const http2 = require('node:http2');
const { EventEmitter, once } = require('node:events');
const {
  setImmediate: settle,
  setTimeout: delay,
} = require('node:timers/promises');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { Metacom } = require('../lib/metacom.js');
const { Server } = require('../lib/server.js');
const { Listener } = require('../lib/listener.js');
const { logger, startServer } = require('./helpers/server.js');
const { openRaw } = require('./helpers/raw-ws.js');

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
  token: (args, context) => context.session?.token ?? null,
};

// WebSocket clients of one server: each can leave and be seen leaving
const startAuth = async (t) => {
  const { server, port } = await startServer(t);
  server.register('auth', methods);
  server.register('profile', { read: () => 'mine' }, { access: 'session' });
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
    const read = () => client.call('profile', 'read');
    return { api: client.api.auth, read, leave };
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

test('Sessions: a client that only ends its side is closed', async (t) => {
  const { server, port } = await startServer(t);
  const clients = [];
  const start = (args, { client }) => {
    clients.push(client);
    return client.startSession('half');
  };
  server.register('auth', { ...methods, start });
  const raw = openRaw(port);
  t.after(() => raw.close());
  await raw.opened();
  raw.send({ type: 'call', id: '1', method: 'auth/start' });
  assert.equal((await raw.reply('1')).result, true);
  const [client] = clients;
  const closed = once(client, 'close');
  // Its process ended: the system sends FIN, nobody a close frame
  raw.socket.end();
  const isInTime = await Promise.race([
    closed.then(() => true),
    delay(2000, false, { ref: false }),
  ]);
  assert.equal(isInTime, true);
  assert.equal(client.closed, true);
  const other = await Metacom.connect(`ws://127.0.0.1:${port}/`);
  t.after(() => other.close());
  await other.load('auth');
  assert.equal(await other.api.auth.restore({ token: 'half' }), false);
});

test('Sessions: finalizeSession ends it for every client', async (t) => {
  const { connect } = await startAuth(t);
  const a = await connect();
  const b = await connect();
  assert.equal(await a.api.start({ token: 'f1' }), true);
  assert.equal(await b.api.restore({ token: 'f1' }), true);
  assert.equal(await a.read(), 'mine');
  assert.equal(await b.read(), 'mine');
  assert.equal(await a.api.finish(), true);
  await assert.rejects(a.read(), { code: 403 });
  await assert.rejects(b.read(), { code: 403 });
  assert.equal(await b.api.token(), null, 'public methods see no session');
  assert.equal(await b.api.finish(), false);
  assert.equal(await a.api.restore({ token: 'f1' }), false);
  // A new session under the token is not ended by an old holder
  assert.equal(await a.api.start({ token: 'f1' }), true);
  await assert.rejects(b.read(), { code: 403 });
  await b.leave();
  const c = await connect();
  assert.equal(await c.api.restore({ token: 'f1' }), true);
  // A client that leaves without finish keeps the session for others
  await a.leave();
  assert.equal(await c.read(), 'mine');
});

test('Sessions: a call that waited does not outlive its session', async (t) => {
  const { createProcedure } = require('../lib/server.js');
  const gate = Promise.withResolvers();
  const ran = [];
  const wait = (name, access) => {
    const run = (args, { session }) => void ran.push([name, session]);
    const enter = () => gate.promise;
    return { ...createProcedure(run, access), enter };
  };
  const procedures = {
    guarded: wait('guarded', 'session'),
    open: wait('open', 'public'),
  };
  const getMethod = (unit, version, name) => procedures[name] ?? null;
  const application = { console: logger, getMethod };
  const { server, port } = await startServer(t, {}, application);
  server.register('auth', methods);
  const connect = () => Metacom.connect(`ws://127.0.0.1:${port}/`);
  const a = await connect();
  const b = await connect();
  t.after(() => void [a.close(), b.close()]);
  await a.call('auth', 'start', { token: 'q1' });
  await b.call('auth', 'restore', { token: 'q1' });
  const guarded = b.call('queue', 'guarded');
  const open = b.call('queue', 'open');
  await a.call('auth', 'finish');
  gate.resolve();
  await assert.rejects(guarded, { code: 403 });
  await open;
  assert.deepEqual(ran, [['open', null]]);
});

test('Sessions: a client tells that its connection is closed', async (t) => {
  const { server, port } = await startServer(t);
  const url = `ws://127.0.0.1:${port}/`;
  const opened = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const seen = [];
  const note = (name, client) => void seen.push([name, client.closed]);
  const hold = async (args, { client, signal }) => {
    note('call', client);
    client.on('close', () => note('close', client));
    signal.addEventListener('abort', () => note('abort', client));
    opened.resolve(client);
    await gate.promise;
    note('late', client);
  };
  server.register('test', { hold });
  const first = await Metacom.connect(url);
  first.call('test', 'hold').catch(() => {});
  const left = await opened.promise;
  first.close();
  await left.toPromise('close');
  gate.resolve();
  await settle();
  const names = ['abort', 'close', 'late'];
  const expected = names.map((name) => [name, true]);
  assert.deepEqual(seen, [['call', false], ...expected]);
  assert.throws(() => {
    left.closed = false;
  }, TypeError);
  // From its own close() on, before the transport reports it
  const kicked = Promise.withResolvers();
  const kick = (args, { client }) => {
    client.close();
    kicked.resolve([client.closed, client.startSession('late')]);
  };
  server.register('kick', { kick });
  const second = await Metacom.connect(url);
  t.after(() => second.close());
  second.call('kick', 'kick').catch(() => {});
  assert.deepEqual(await kicked.promise, [true, false]);
});

test('Sessions: a handler left by its client holds no session', async (t) => {
  const { server, port } = await startServer(t);
  server.register('auth', methods);
  const started = Promise.withResolvers();
  const ended = Promise.withResolvers();
  const late = async ({ token }, { client, signal }) => {
    started.resolve();
    await once(signal, 'abort');
    ended.resolve(client.startSession(token));
  };
  server.register('slow', { late });
  const url = `ws://127.0.0.1:${port}/`;
  const a = await Metacom.connect(url);
  a.call('slow', 'late', { token: 'z1' }).catch(() => {});
  await started.promise;
  a.close();
  assert.equal(await ended.promise, false);
  const b = await Metacom.connect(url);
  t.after(() => b.close());
  assert.equal(await b.call('auth', 'restore', { token: 'z1' }), false);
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

const socketOf = (fields) => Object.assign(new EventEmitter(), fields);

test('Sessions: removing the cookie keeps its attributes', () => {
  const { ServerHttpTransport } = require('../lib/transport.js');
  const headers = new Map();
  const res = {
    on: () => {},
    setHeader: (name, value) => headers.set(name, value),
  };
  const requestOf = (fields) => {
    const socket = socketOf({ remoteAddress: '::1', ...fields });
    return { socket, headers: {} };
  };
  new ServerHttpTransport(requestOf({}), res).removeSessionCookie();
  const removed = `token=deleted; Max-Age=0; ${COOKIE}`;
  assert.equal(headers.get('Set-Cookie'), removed);
  const encrypted = requestOf({ encrypted: true });
  new ServerHttpTransport(encrypted, res).removeSessionCookie();
  assert.equal(headers.get('Set-Cookie'), `${removed}; Secure`);
});

// Set-Cookie of a request from 127.0.0.1 with the forwarded protocol
const cookieFor = (proto, options) => {
  const { ServerHttpTransport } = require('../lib/transport.js');
  const headers = new Map();
  const res = {
    on: () => {},
    setHeader: (name, value) => headers.set(name, value),
  };
  const socket = socketOf({ remoteAddress: '127.0.0.1' });
  const req = { socket, headers: {} };
  if (proto !== null) req.headers['x-forwarded-proto'] = proto;
  new ServerHttpTransport(req, res, options).sendSessionCookie('s1');
  return headers.get('Set-Cookie');
};

test('Sessions: a cookie behind a proxy that ends TLS is secure', () => {
  const { createTrustedProxies } = require('../lib/transport.js');
  const behind = { trustedProxies: createTrustedProxies(['127.0.0.1']) };
  const other = { trustedProxies: createTrustedProxies(['10.0.0.1']) };
  const plain = `token=s1; ${COOKIE}`;
  const secure = `${plain}; Secure`;
  assert.equal(cookieFor('https', behind), secure);
  assert.equal(cookieFor('HTTPS, http', behind), secure);
  assert.equal(cookieFor('http', behind), plain);
  assert.equal(cookieFor(null, behind), plain);
  assert.equal(cookieFor('https', other), plain);
  assert.equal(cookieFor('https', {}), plain);
});
