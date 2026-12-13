'use strict';

const net = require('node:net');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { Server } = require('../lib/server.js');
const { Metacom } = require('../lib/metacom.js');
const { MetacomProxy } = require('../lib/proxy.js');
const { ClientEventTransport } = require('../lib/client.js');
const { keyFingerprint } = require('../lib/policy.js');
const { until } = require('./helpers/until.js');

const { subtle } = globalThis.crypto;
const noop = () => {};
const logger = { log: noop, info: noop, warn: noop, error: noop, debug: noop };
const LABEL = 'test/close';
const BOUND_MS = 1000;

const hex = (bytes) => Buffer.from(bytes).toString('hex');

// Settles with the promise or rejects after ms, so a stall fails the test
const within = (promise, ms, what) => {
  let timer = null;
  const late = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${what}: still pending`)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
};

const startServer = async (t) => {
  const algorithm = { name: 'Ed25519' };
  const keys = await subtle.generateKey(algorithm, true, ['sign', 'verify']);
  const fingerprint = await keyFingerprint(keys.publicKey);
  const { publicKey, privateKey } = keys;
  const settings = {
    host: '127.0.0.1',
    port: 0,
    protocol: 'http',
    timeouts: { bind: 100 },
    generateId: randomUUID,
    protection: { identity: { publicKey, privateKey } },
  };
  const server = new Server({ console: logger }, settings);
  const state = { slow: 0, connections: 0 };
  server.register('test', {
    hello: ({ name }) => `Hello, ${name}`,
    slow: () => {
      state.slow++;
      return new Promise(noop);
    },
  });
  await server.listen();
  t.after(() => server.close());
  server.wsServer.on('connection', () => void state.connections++);
  const { port } = server.httpServer.address();
  return { port, fingerprint, state };
};

// TCP relay to the server whose connections can fall silent: the peer stays
// connected and reads, but nothing passes in either direction, so a close
// frame is never answered. New connections pass again
const startSilencer = async (t, target) => {
  const pairs = [];
  const state = { muted: false };
  const server = net.createServer((socket) => {
    const upstream = net.connect(target, '127.0.0.1');
    const pair = { socket, upstream, silent: state.muted };
    pairs.push(pair);
    socket.on('data', (data) => {
      if (!pair.silent) upstream.write(data);
    });
    upstream.on('data', (data) => {
      if (!pair.silent) socket.write(data);
    });
    const end = () => {
      socket.destroy();
      upstream.destroy();
    };
    socket.on('close', end);
    upstream.on('close', end);
    socket.on('error', noop);
    upstream.on('error', noop);
  });
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => {
    for (const { socket, upstream } of pairs) {
      socket.destroy();
      upstream.destroy();
    }
    server.close();
  });
  const silence = () => {
    for (const pair of pairs) pair.silent = true;
  };
  // New connections are silent too: an upgrade is never answered
  const mute = (muted = true) => {
    state.muted = muted;
    if (muted) silence();
  };
  return { port: server.address().port, pairs, silence, mute };
};

// Grace for events that would arrive late
const settle = () =>
  new Promise((resolve) => {
    setTimeout(resolve, 200);
  });

// Unmasked text frame as a server sends it
const textFrame = (text) => {
  const payload = Buffer.from(text);
  return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
};

const required = (fingerprint) => ({
  session: 'required',
  trusted: [fingerprint],
  timeout: 2000,
});

const MODES = {
  off: () => ({ session: 'off' }),
  auto: (fingerprint) => ({ session: 'auto', trusted: [fingerprint] }),
  required,
};

test('Close: a peer that never answers the close frame', async (t) => {
  const { port, fingerprint } = await startServer(t);
  const silencer = await startSilencer(t, port);
  const url = `ws://127.0.0.1:${silencer.port}/`;
  const client = Metacom.create(url, { protection: required(fingerprint) });
  t.after(() => client.close());
  const closes = [];
  client.on('close', () => void closes.push(Date.now()));
  await client.open();
  await client.load('test');
  const old = hex(await client.exportBinding(LABEL));
  silencer.silence();
  const started = Date.now();
  client.close();
  await within(client.open(), BOUND_MS * 4, 'open after close');
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= BOUND_MS - 50, `waited for the bound: ${elapsed}`);
  assert.equal(closes.length, 1, 'one close event, at the bound');
  assert.equal(silencer.pairs.length, 2, 'a new socket');
  assert.equal(client.protection.endpoint.state, 'established');
  assert.notEqual(hex(await client.exportBinding(LABEL)), old);
  assert.equal(await client.api.test.hello({ name: 'x' }), 'Hello, x');

  // The old socket, still connected, now speaks and then goes away: its
  // events reach nobody
  const [first] = silencer.pairs;
  const alert = JSON.stringify({ type: 'metacom:alert', code: 'handshake' });
  first.socket.write(textFrame(alert));
  first.socket.destroy();
  await new Promise((resolve) => {
    setTimeout(resolve, 100);
  });
  assert.equal(closes.length, 1, 'no close from the old socket');
  assert.equal(client.active, true);
  assert.equal(client.protection.endpoint.state, 'established');
  assert.equal(await client.api.test.hello({ name: 'y' }), 'Hello, y');
});

test('Close: routed tab calls fail at the bound', async (t) => {
  const { port, fingerprint, state } = await startServer(t);
  const silencer = await startSilencer(t, port);
  const url = `ws://127.0.0.1:${silencer.port}`;
  const listeners = [];
  globalThis.self = {
    location: { protocol: 'http:', host: `127.0.0.1:${silencer.port}` },
    addEventListener(type, listener) {
      listeners.push({ type, listener });
    },
  };
  const proxy = new MetacomProxy({ url, protection: required(fingerprint) });
  t.after(() => {
    proxy.close();
    delete globalThis.self;
  });
  await proxy.open();
  const postMessage = (data, ports = []) => {
    const event = { data, ports, source: { id: 'tab' } };
    for (const { listener } of listeners) listener(event);
  };
  const tab = new Metacom(url, new ClientEventTransport(url), {
    worker: { postMessage },
    callTimeout: 10000,
  });
  t.after(() => tab.close());
  await tab.open();
  await tab.load('test');
  const pending = tab.api.test.slow();
  pending.catch(noop);
  await until(() => state.slow === 1);
  silencer.silence();
  const started = Date.now();
  proxy.server.close();
  await assert.rejects(within(pending, BOUND_MS * 4, 'routed call'));
  const elapsed = Date.now() - started;
  assert.ok(elapsed < BOUND_MS * 3, `failed at the bound: ${elapsed}`);
});

for (const [mode, protection] of Object.entries(MODES)) {
  test(`Close: while the socket connects, session ${mode}`, async (t) => {
    const { port, fingerprint, state } = await startServer(t);
    const silencer = await startSilencer(t, port);
    const url = `ws://127.0.0.1:${silencer.port}/`;
    const options = { protection: protection(fingerprint) };
    const client = Metacom.create(url, options);
    t.after(() => client.close());
    let opened = 0;
    client.on('open', () => void opened++);
    silencer.mute();
    const opening = client.open();
    await until(() => silencer.pairs.length === 1);
    client.close();
    const closed = within(opening, BOUND_MS, 'open while closing');
    await assert.rejects(closed, { message: 'Connection closed' });
    silencer.mute(false);
    await settle();
    assert.equal(opened, 0, 'never opened');
    assert.equal(client.active, false);
    assert.notEqual(client.protection.endpoint.state, 'established');
    assert.equal(state.connections, 0, 'no socket reached the server');

    // The client is not broken: it opens anew on request
    await client.open();
    await client.load('test');
    assert.equal(await client.api.test.hello({ name: 'x' }), 'Hello, x');
    assert.equal(state.connections, 1);
  });
}

test('Close: while the client identity is checked', async (t) => {
  const { port, fingerprint, state } = await startServer(t);
  const algorithm = { name: 'Ed25519' };
  const keys = await subtle.generateKey(algorithm, false, ['sign', 'verify']);
  const { publicKey, privateKey } = keys;
  const identity = { publicKey, privateKey };
  const protection = { ...required(fingerprint), identity };
  const client = Metacom.create(`ws://127.0.0.1:${port}/`, { protection });
  t.after(() => client.close());
  let opened = 0;
  client.on('open', () => void opened++);
  const opening = client.open();
  client.close();
  const closed = within(opening, BOUND_MS, 'open while closing');
  await assert.rejects(closed, { message: 'Connection closed' });
  await settle();
  assert.equal(opened, 0, 'never opened');
  assert.equal(client.active, false);
  assert.equal(state.connections, 0, 'no socket reached the server');
});
