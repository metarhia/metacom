'use strict';

const fs = require('node:fs');
const path = require('node:path');
const tls = require('node:tls');
const { randomUUID } = require('node:crypto');
const { Emitter } = require('metautil');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { Server, Client } = require('../lib/server.js');
const { ServerTransport } = require('../lib/transport.js');
const { Listener } = require('../lib/listener.js');
const { Metacom } = require('../lib/metacom.js');
const { until } = require('./helpers/until.js');

const noop = () => {};
const logger = { log: noop, info: noop, warn: noop, error: noop, debug: noop };
const FIXTURES = path.join(__dirname, 'fixtures');
const KEY = fs.readFileSync(path.join(FIXTURES, 'turn-key.pem'));
const CERT = fs.readFileSync(path.join(FIXTURES, 'turn-cert.pem'));

const describeCall = (args, context) => ({
  protection: context.protection,
  client: context.client.protection,
  connection: context.client.connection,
});

const createServer = (options = {}) => {
  const base = { host: '127.0.0.1', port: 0, protocol: 'http' };
  const settings = { ...base, timeouts: { bind: 100 }, ...options };
  const server = new Server(
    { console: logger },
    { generateId: randomUUID, ...settings },
  );
  server.register('probe', { describe: describeCall });
  return server;
};

const listen = async (t, options) => {
  const server = createServer(options);
  await server.listen();
  t.after(() => server.close());
  return { server, port: server.httpServer.address().port };
};

const probe = async (t, url) => {
  const client = Metacom.create(url);
  t.after(() => client.close());
  await client.open();
  await client.load('probe');
  return client.api.probe.describe();
};

test('Server protection: WebSocket client', async (t) => {
  const { port } = await listen(t);
  const { protection, client, connection } = await probe(
    t,
    `ws://127.0.0.1:${port}/`,
  );
  assert.deepEqual(protection, client);
  assert.equal(protection.version, 1);
  assert.equal(protection.hops.length, 1);
  const [hop] = protection.hops;
  assert.equal(hop.link, 'websocket');
  assert.equal(hop.network, true);
  assert.equal(hop.encryption, 'none');
  assert.equal(hop.authenticated, 'none');
  assert.equal(hop.name, '');
  assert.equal(hop.loopback, true);
  assert.equal(hop.route, '');
  assert.equal(hop.fingerprints, null);
  assert.equal(hop.remote.address, '127.0.0.1');
  assert.ok(hop.remote.port > 0);
  assert.equal(protection.ordinary, 'none');
  assert.equal(protection.selected, 'refused');
  assert.equal(protection.intermediaries, 'unknown');
  assert.equal(protection.endpoint.state, 'off');
  assert.equal(connection.transport, 'websocket');
  assert.equal(connection.secure, false);
});

test('Server protection: HTTP request', async (t) => {
  const { port } = await listen(t);
  const { protection, connection } = await probe(
    t,
    `http://127.0.0.1:${port}/api`,
  );
  const [hop] = protection.hops;
  assert.equal(hop.link, 'http');
  assert.equal(hop.encryption, 'none');
  assert.equal(hop.loopback, true);
  assert.equal(hop.remote.address, '127.0.0.1');
  assert.equal(connection, null);
});

test('Server protection: client of an event port is local', async (t) => {
  const server = createServer();
  t.after(() => server.close());
  const port = new Emitter();
  const sent = [];
  port.postMessage = (data) => void sent.push(JSON.parse(data));
  port.close = () => void port.emit('close');
  server.emit('port', port);
  const call = { type: 'call', id: '1', method: 'probe/describe', args: {} };
  port.emit('message', JSON.stringify(call));
  await until(() => sent.length > 0);
  const { protection } = sent[0].result;
  assert.deepEqual(
    protection.hops.map((hop) => hop.link),
    ['port'],
  );
  assert.equal(protection.hops[0].network, false);
  assert.equal(protection.ordinary, 'local');
  assert.equal(protection.selected, 'local');
  assert.equal(protection.intermediaries, 'none');
});

class Duplex extends Emitter {
  static capabilities = { duplex: true, streams: true, events: true };
  written = [];

  write(data) {
    this.written.push(data);
  }
}

test('Server protection: a transport without a hop is unknown', () => {
  class Bare extends ServerTransport {}
  const bare = new Client(new Bare('bare'), { console: logger });
  const duck = new Client(new Duplex(), { console: logger });
  for (const client of [bare, duck]) {
    const { protection } = client;
    assert.deepEqual(
      protection.hops.map((hop) => hop.link),
      ['unknown'],
    );
    assert.equal(protection.ordinary, 'none');
    assert.equal(protection.selected, 'refused');
    assert.equal(protection.intermediaries, 'unknown');
  }
});

test('Server protection: protection event stays on the server', () => {
  const transport = new Duplex();
  const client = new Client(transport, { console: logger });
  const events = [];
  client.on('protection', (value) => void events.push(value));
  client.emit('protection', { local: true });
  client.emit('other', 1);
  assert.deepEqual(events, [{ local: true }]);
  assert.equal(transport.written.length, 1);
  assert.equal(JSON.parse(transport.written[0]).name, 'other');
  assert.ok(Object.isFrozen(client.protection));
});

const trust = () => {
  const { setDefaultCACertificates, getCACertificates } = tls;
  const bundled = getCACertificates('default');
  setDefaultCACertificates(bundled.concat(CERT.toString()));
  return () => setDefaultCACertificates(bundled);
};

const secureProbe = (t, port) => {
  const restore = trust();
  t.after(restore);
  return probe(t, `wss://localhost:${port}/`);
};

test('Server protection: TLS terminated by the server', async (t) => {
  const { port } = await listen(t, { protocol: 'https', key: KEY, cert: CERT });
  const { protection, connection } = await secureProbe(t, port);
  const [hop] = protection.hops;
  assert.equal(hop.link, 'websocket');
  assert.equal(hop.encryption, 'tls');
  assert.equal(hop.authenticated, 'none');
  assert.equal(hop.name, 'localhost');
  assert.equal(hop.loopback, true);
  assert.equal(protection.ordinary, 'hop');
  assert.equal(protection.selected, 'refused');
  assert.equal(protection.intermediaries, 'unknown');
  assert.equal(connection.secure, true);
});

test('Client protection: untrusted certificate never connects', async (t) => {
  const { port } = await listen(t, { protocol: 'https', key: KEY, cert: CERT });
  const client = Metacom.create(`wss://localhost:${port}/`);
  t.after(() => client.close());
  await assert.rejects(client.open());
  assert.equal(client.active, false);
  assert.equal(client.protection.hops[0].authenticated, 'none');
});

const withListener = async (t, options) => {
  const server = createServer();
  const protocols = ['http/1.1'];
  const handlers = { 'http/1.1': server };
  const settings = { host: '127.0.0.1', ports: [0], transports: ['tcp'] };
  const timeouts = { bind: 2000, request: 5000 };
  const listener = new Listener({
    ...settings,
    protocols,
    handlers,
    nagle: false,
    timeouts,
    console: logger,
    tls: false,
    ...options,
  });
  await listener.listen();
  t.after(async () => {
    await listener.close();
    await server.close();
  });
  return listener.ports.find((entry) => entry.transport === 'tcp').port;
};

test('Server protection: Listener without TLS', async (t) => {
  const port = await withListener(t);
  const { protection } = await probe(t, `ws://127.0.0.1:${port}/`);
  const [hop] = protection.hops;
  assert.equal(hop.encryption, 'none');
  assert.equal(hop.name, '');
  assert.equal(hop.loopback, true);
  assert.equal(protection.ordinary, 'none');
});

test('Server protection: Listener terminating TLS', async (t) => {
  const context = tls.createSecureContext({ key: KEY, cert: CERT });
  const port = await withListener(t, {
    tls: true,
    secureContext: () => context,
  });
  const { protection } = await secureProbe(t, port);
  const [hop] = protection.hops;
  assert.equal(hop.link, 'websocket');
  assert.equal(hop.encryption, 'tls');
  assert.equal(hop.authenticated, 'none');
  assert.equal(hop.name, 'localhost');
  assert.equal(hop.remote.address, '127.0.0.1');
  assert.equal(protection.ordinary, 'hop');
});
