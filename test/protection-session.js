'use strict';

const { randomUUID } = require('node:crypto');
const { Blob } = require('node:buffer');
const { setTimeout: delay } = require('node:timers/promises');
const { MessageChannel } = require('node:worker_threads');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { Server } = require('../lib/server.js');
const { Metacom } = require('../lib/metacom.js');
const { ClientTransport, ClientWsTransport } = require('../lib/client.js');
const { ClientEventTransport } = require('../lib/client.js');
const { MetacomRouter } = require('../lib/router.js');
const { keyFingerprint, createPolicy } = require('../lib/policy.js');
const { EndpointSession } = require('../lib/session.js');
const { until } = require('./helpers/until.js');

const { subtle } = globalThis.crypto;
const noop = () => {};

const ed25519 = () =>
  subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);

const identityOf = ({ publicKey, privateKey }, credential) => ({
  publicKey,
  privateKey,
  credential,
});

const createLogger = () => {
  const errors = [];
  const error = (...args) => void errors.push(args.join(' '));
  return { errors, log: noop, info: noop, warn: noop, debug: noop, error };
};

const startServer = async (t, protection, options = {}) => {
  const logger = createLogger();
  const settings = {
    host: '127.0.0.1',
    port: 0,
    protocol: 'http',
    timeouts: { bind: 100 },
    generateId: randomUUID,
    protection,
    ...options,
  };
  const server = new Server({ console: logger }, settings);
  const state = { aborted: [], contexts: [], connections: 0 };
  server.wsServer.on('connection', () => void state.connections++);
  server.register('test', {
    hello: ({ name }) => `Hello, ${name}`,
    who: (args, context) => {
      state.contexts.push(context);
      return context.protection;
    },
    slow: (args, context) =>
      new Promise((resolve) => {
        context.signal.addEventListener('abort', () => {
          state.aborted.push(context.signal.reason.code);
          resolve('aborted');
        });
      }),
    notify: ({ marker }, context) => {
      context.client.emit('test/changed', marker);
      return true;
    },
    upload: async ({ id }, context) => {
      const stream = context.client.getStream(id);
      const chunks = [];
      for await (const chunk of stream) chunks.push(Buffer.from(chunk));
      return Buffer.concat(chunks).toString();
    },
    download: ({ id }, context) => {
      const payload = Buffer.from('sealed path bytes');
      const stream = context.client.createStream('d', payload.length, id);
      queueMicrotask(() => {
        stream.write(payload);
        stream.end();
      });
      return id;
    },
  });
  await server.listen();
  t.after(() => server.close());
  const { port } = server.httpServer.address();
  return { server, port, state, logger };
};

const createKeys = async () => {
  const keys = await ed25519();
  const fingerprint = await keyFingerprint(keys.publicKey);
  return { keys, fingerprint };
};

const responder = (keys, extra = {}) => ({
  session: 'auto',
  identity: identityOf(keys, { node: 'test' }),
  ...extra,
});

const required = (fingerprint, extra = {}) => ({
  session: 'required',
  trusted: [fingerprint],
  timeout: 2000,
  ...extra,
});

const passThrough = (data) => data;
const typeOf = (data) => JSON.parse(data).type;

// In-process attacker between a client and the network: it sees every
// packet, and may drop, replace or inject one
class RelayTransport extends ClientTransport {
  sent = [];
  received = [];
  outbound = passThrough;
  inbound = passThrough;

  constructor(url) {
    super(url);
    this.inner = new ClientWsTransport(url);
    this.inner.on('open', () => {
      this.active = true;
      this.emit('open');
    });
    this.inner.on('close', () => {
      this.active = false;
      this.emit('close');
    });
    this.inner.on('message', (data) => {
      this.received.push(data);
      const passed = this.inbound(data);
      if (passed !== null) this.emit('message', passed);
    });
  }

  open() {
    return this.inner.open();
  }

  close() {
    this.inner.close();
  }

  hops() {
    return this.inner.hops();
  }

  inject(packet) {
    queueMicrotask(() => this.emit('message', JSON.stringify(packet)));
  }

  write(data) {
    this.sent.push(data);
    const passed = this.outbound(data);
    if (passed === null) return true;
    return this.inner.write(passed);
  }
}

const connectRelay = (port, protection, options = {}) => {
  const url = `ws://127.0.0.1:${port}/`;
  const relay = new RelayTransport(url);
  const settings = { protection, reconnectTimeout: 50, ...options };
  const client = new Metacom(url, relay, settings);
  const errors = [];
  client.on('error', (error) => void errors.push(error));
  return { client, relay, errors };
};

const expectCode = (code) => (error) => {
  assert.equal(error.code, code);
  return true;
};

test('Session: calls, cancel, events and streams run in it', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const { port, state } = await startServer(t, responder(keys));
  const url = `ws://127.0.0.1:${port}/`;
  const events = [];
  const client = Metacom.create(url, { protection: required(fingerprint) });
  client.on('protection', (protection) => void events.push(protection));
  t.after(() => client.close());
  await client.open();
  assert.equal(client.active, true);
  assert.deepEqual(
    events.map((item) => item.endpoint.state),
    ['off', 'pending', 'established'],
  );
  const { endpoint } = client.protection;
  assert.equal(endpoint.state, 'established');
  assert.equal(endpoint.role, 'initiator');
  assert.equal(endpoint.sealing, 'selected');
  assert.equal(endpoint.audience, url.slice(0, -1));
  assert.equal(endpoint.binding, 'none');
  assert.deepEqual(endpoint.peer, {
    fingerprint,
    algorithm: 'Ed25519',
    verified: true,
    credential: { node: 'test' },
  });
  assert.equal(client.protection.selected, 'endpoint');
  assert.equal(client.protection.ordinary, 'none', 'plain ws hop');
  assert.equal(client.protection.hops[0].authenticated, 'none');

  await client.load('test');
  assert.equal(await client.api.test.hello({ name: 'x' }), 'Hello, x');
  const seen = await client.api.test.who();
  assert.equal(seen.endpoint.state, 'established');
  assert.equal(seen.endpoint.role, 'responder');
  assert.equal(seen.endpoint.peer, null);
  assert.equal(seen.endpoint.id, endpoint.id);
  assert.equal(Object.hasOwn(seen.endpoint, 'exporter'), false);
  assert.equal(Object.hasOwn(endpoint, 'exporter'), false);
  assert.deepEqual(state.contexts[0].protection, seen);

  const controller = new AbortController();
  const slow = client.api.test.slow({}, { signal: controller.signal });
  await delay(20);
  controller.abort();
  await assert.rejects(slow);
  await until(() => state.aborted.length === 1);
  assert.deepEqual(state.aborted, ['ECANCELED']);

  const changed = new Promise((resolve) => {
    client.api.test.once('changed', resolve);
  });
  await client.api.test.notify({ marker: 'm' });
  assert.equal(await changed, 'm');

  const blob = new Blob(['uploaded through a session']);
  const uploader = client.createBlobUploader(blob);
  const uploading = client.api.test.upload({ id: uploader.id });
  await uploader.upload();
  assert.equal(await uploading, 'uploaded through a session');
  const readable = client.createReadable();
  await client.api.test.download({ id: readable.id });
  const downloaded = await readable.toBlob();
  assert.equal(await downloaded.text(), 'sealed path bytes');

  const timed = client.api.test.slow({}, { timeout: 50 });
  await assert.rejects(timed, expectCode('ETIMEOUT'));
  await until(() => state.aborted.length === 2);
  const last = client.api.test.slow({});
  await delay(20);
  client.close();
  await assert.rejects(last);
  await until(() => state.aborted.length === 3);
  assert.deepEqual(state.aborted, ['ECANCELED', 'ECANCELED', 'ECONNRESET']);
  await until(() => client.protection.endpoint.state === 'off');
});

test('Session: required holds traffic until established', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const { port } = await startServer(t, responder(keys));
  const options = { queueSize: 10 };
  const { client, relay } = connectRelay(port, required(fingerprint), options);
  t.after(() => client.close());
  let release = null;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  relay.inbound = (data) => {
    if (typeOf(data) !== 'metacom:accept') return data;
    held.then(() => relay.emit('message', data));
    return null;
  };
  const opening = client.open();
  await until(() => client.protection.endpoint.state === 'pending');
  await until(() => relay.received.length === 1);
  assert.equal(client.active, false);
  assert.throws(() => client.write('{}'), /Not connected/);
  assert.throws(() => client.send({ type: 'event' }), /Not connected/);
  assert.throws(() => client.createReadable(), /Not connected/);
  const call = { type: 'call', id: 'early', method: 'test/hello', args: {} };
  const queued = client.deliver(JSON.stringify(call), 1000, 'early');
  assert.equal(queued, true);
  assert.equal(client.queued('early'), true);
  assert.deepEqual(relay.sent.map(typeOf), ['metacom:hello']);
  release();
  await opening;
  assert.equal(client.active, true);
  await until(() => relay.sent.length === 3);
  assert.deepEqual(relay.sent.map(typeOf), [
    'metacom:hello',
    'metacom:confirm',
    'call',
  ]);
});

test('Session: a required responder refuses traffic before it', async (t) => {
  const { keys } = await createKeys();
  const strict = responder(keys, { session: 'required', timeout: 300 });
  const { port, logger } = await startServer(t, strict);
  const url = `ws://127.0.0.1:${port}/`;
  const plain = Metacom.create(url, { reconnectTimeout: 10000 });
  t.after(() => plain.close());
  await plain.open();
  const call = plain.api;
  assert.deepEqual(call, {});
  const loading = plain.load('test');
  await assert.rejects(loading, expectCode('EPROTECTION'));
  await until(() => !plain.active, 'closed after the timeout');
  assert.equal(logger.errors.length, 1);
  assert.match(logger.errors[0], /EPROTECTION/);
});

test('Stripping (a): a dropped hello leaves no session', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const { port, state } = await startServer(t, responder(keys));
  const policy = required(fingerprint, { timeout: 200 });
  const { client, relay, errors } = connectRelay(port, policy);
  t.after(() => client.close());
  relay.outbound = (data) => (typeOf(data) === 'metacom:hello' ? null : data);
  await assert.rejects(client.open(), expectCode('EPROTECTION'));
  const { endpoint } = client.protection;
  assert.equal(endpoint.state, 'unavailable');
  assert.equal(endpoint.code, 'EPROTECTION');
  assert.equal(client.protection.selected, 'refused');
  assert.deepEqual(relay.sent.map(typeOf), ['metacom:hello']);
  assert.equal(errors[0].code, 'EPROTECTION');
  await until(() => state.connections >= 2, 'reconnect is allowed');
});

test('Stripping (b): a forged unsupported leaves no session', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const { port } = await startServer(t, responder(keys));
  const { client, relay } = connectRelay(port, required(fingerprint));
  t.after(() => client.close());
  relay.outbound = (data) => {
    if (typeOf(data) !== 'metacom:hello') return data;
    relay.inject({ type: 'metacom:alert', code: 'unsupported' });
    return null;
  };
  await assert.rejects(client.open(), expectCode('EPROTECTION'));
  assert.equal(client.protection.endpoint.state, 'unavailable');
  assert.deepEqual(relay.sent.map(typeOf), ['metacom:hello']);
  const { port: other } = await startServer(t, { session: 'off' });
  const honest = connectRelay(other, required(fingerprint));
  t.after(() => honest.client.close());
  await assert.rejects(honest.client.open(), expectCode('EPROTECTION'));
});

const expectFailure = async (t, client, relay, state, code) => {
  await assert.rejects(client.open(), expectCode(code));
  const { endpoint } = client.protection;
  assert.equal(endpoint.state, 'failed');
  assert.equal(endpoint.code, code);
  assert.equal(endpoint.peer, null);
  assert.equal(Object.hasOwn(endpoint, 'exporter'), false);
  await assert.rejects(
    client.exportBinding('test/x'),
    expectCode('EPROTECTION'),
  );
  assert.equal(client.protection.selected, 'refused');
  await until(() => !relay.active);
  const count = state.connections;
  await delay(250);
  assert.equal(state.connections, count, 'no reconnect after a failure');
  assert.equal(client.active, false);
};

test('Stripping (c): flipped sealing or requireKey', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const { port, state } = await startServer(t, responder(keys));
  const flips = [
    ['outbound', 'metacom:hello', (packet) => ({ ...packet, sealing: 'all' })],
    [
      'inbound',
      'metacom:accept',
      (packet) => ({ ...packet, requireKey: true }),
    ],
    ['inbound', 'metacom:accept', (packet) => ({ ...packet, sealing: 'all' })],
  ];
  for (const entry of flips) {
    const { client, relay, errors } = connectRelay(port, required(fingerprint));
    t.after(() => client.close());
    const direction = entry[0];
    relay[direction] = (data) => {
      if (typeOf(data) !== entry[1]) return data;
      return JSON.stringify(entry[2](JSON.parse(data)));
    };
    await expectFailure(t, client, relay, state, 'EHANDSHAKE');
    assert.equal(errors.at(-1).code, 'EHANDSHAKE');
  }
});

test('Stripping (d): another responder key', async (t) => {
  const real = await createKeys();
  const other = await createKeys();
  const { port, state } = await startServer(t, responder(other.keys));
  const { client, relay } = connectRelay(port, required(real.fingerprint));
  t.after(() => client.close());
  await expectFailure(t, client, relay, state, 'EUNTRUSTED');
  const sent = relay.sent.map(typeOf);
  assert.deepEqual(sent, ['metacom:hello', 'metacom:alert']);
  assert.equal(JSON.parse(relay.sent[1]).code, 'untrusted');
  const both = required(real.fingerprint);
  const trusting = { ...both, trusted: [real.fingerprint, other.fingerprint] };
  const accepted = connectRelay(port, trusting);
  t.after(() => accepted.client.close());
  await accepted.client.open();
  const { peer } = accepted.client.protection.endpoint;
  assert.equal(peer.fingerprint, other.fingerprint);
});

test('Stripping (f): truncated confirm', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const { port, state, logger } = await startServer(t, responder(keys));
  const { client, relay, errors } = connectRelay(port, required(fingerprint));
  t.after(() => client.close());
  relay.outbound = (data) => {
    if (typeOf(data) !== 'metacom:confirm') return data;
    const packet = JSON.parse(data);
    return JSON.stringify({ ...packet, data: packet.data.slice(0, -8) });
  };
  await assert.rejects(client.open(), expectCode('EHANDSHAKE'));
  await until(() => errors.length === 1);
  assert.equal(errors[0].code, 'EHANDSHAKE');
  assert.equal(client.protection.endpoint.state, 'failed');
  assert.equal(client.active, false);
  assert.ok(relay.received.some((data) => data.includes('"handshake"')));
  assert.match(logger.errors[0], /EHANDSHAKE/);
  await until(() => !relay.active);
  const count = state.connections;
  await delay(250);
  assert.equal(state.connections, count);
  await assert.rejects(client.load('test'), /Not connected/);
});

test('Stripping (g): an accept replayed from another connection', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const { port, state } = await startServer(t, responder(keys));
  const first = connectRelay(port, required(fingerprint));
  await first.client.open();
  first.client.close();
  const recorded = first.relay.received.find(
    (data) => typeOf(data) === 'metacom:accept',
  );
  const { client, relay } = connectRelay(port, required(fingerprint));
  t.after(() => client.close());
  relay.inbound = (data) =>
    typeOf(data) === 'metacom:accept' ? recorded : data;
  await expectFailure(t, client, relay, state, 'EHANDSHAKE');
});

test('Session: open() after a failure applies the policy again', async (t) => {
  const real = await createKeys();
  const other = await createKeys();
  const { port, state } = await startServer(t, responder(other.keys));
  const { client, relay } = connectRelay(port, required(real.fingerprint));
  t.after(() => client.close());
  await expectFailure(t, client, relay, state, 'EUNTRUSTED');
  Metacom.online();
  await delay(100);
  assert.equal(state.connections, 1, 'online does not reopen it');
  await assert.rejects(client.open(), expectCode('EUNTRUSTED'));
  assert.equal(state.connections, 2);
  assert.equal(client.protection.endpoint.code, 'EUNTRUSTED');
});

test('Session: alerts after establishment end the session', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const { port, state } = await startServer(t, responder(keys));
  const { client, relay, errors } = connectRelay(port, required(fingerprint));
  t.after(() => client.close());
  await client.open();
  relay.inject({ type: 'metacom:alert', code: 'record' });
  await until(() => errors.length === 1);
  assert.equal(errors[0].code, 'ERECORD');
  await until(() => !relay.active);
  await delay(150);
  assert.equal(state.connections, 1);
  await client.open();
  relay.inject({ type: 'metacom:hello' });
  await until(() => errors.length === 2);
  assert.equal(errors[1].code, 'EHANDSHAKE');
  await until(() => !relay.active, 'the failure closes it first');
  await client.open();
  relay.inject({ type: 'metacom:alert', code: 'limit' });
  await until(() => state.connections === 4, 'limit reconnects');
  assert.equal(errors.length, 2);
});

test('Session: handshake timeout on both sides', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const { port } = await startServer(t, responder(keys));
  const policy = required(fingerprint, { timeout: 100 });
  const { client, relay } = connectRelay(port, policy);
  t.after(() => client.close());
  relay.inbound = (data) => (typeOf(data) === 'metacom:accept' ? null : data);
  const started = Date.now();
  await assert.rejects(client.open(), expectCode('EPROTECTION'));
  assert.ok(Date.now() - started >= 90);
  // Long enough for a slow machine to reach verify before it expires
  const slow = async () => {
    await delay(1500);
    return true;
  };
  const judging = { trusted: [], verify: slow, timeout: 1000 };
  const judged = connectRelay(port, required('', judging));
  t.after(() => judged.client.close());
  await assert.rejects(judged.client.open(), expectCode('EUNTRUSTED'));
  const strict = responder(keys, { session: 'required', timeout: 100 });
  const { port: other, server } = await startServer(t, strict);
  const silent = new ClientWsTransport(`ws://127.0.0.1:${other}/`);
  await silent.open();
  await until(() => !silent.active, 'responder closes a silent client');
  assert.equal(server.httpServer.listening, true);
});

test('Session: oversized and malformed handshake messages', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const { port, logger } = await startServer(t, responder(keys));
  const raw = new ClientWsTransport(`ws://127.0.0.1:${port}/`);
  const received = [];
  raw.on('message', (data) => void received.push(data));
  await raw.open();
  const huge = { type: 'metacom:hello', audience: 'x'.repeat(200 * 1024) };
  raw.write(JSON.stringify(huge));
  await until(() => !raw.active);
  assert.deepEqual(
    received.map((data) => JSON.parse(data)),
    [{ type: 'metacom:alert', code: 'handshake' }],
  );
  assert.match(logger.errors[0], /EHANDSHAKE/);
  const { client, relay, errors } = connectRelay(port, required(fingerprint));
  t.after(() => client.close());
  relay.inbound = (data) => {
    if (typeOf(data) !== 'metacom:accept') return data;
    const packet = JSON.parse(data);
    return JSON.stringify({ ...packet, data: 'A'.repeat(120 * 1024) });
  };
  await assert.rejects(client.open(), expectCode('EHANDSHAKE'));
  assert.equal(errors[0].code, 'EHANDSHAKE');
});

test('Session: encryption required refuses plain hops', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const { port, state } = await startServer(t, responder(keys));
  const url = `ws://127.0.0.1:${port}/`;
  const protection = { encryption: 'required' };
  const client = Metacom.create(url, { protection });
  const http = Metacom.create(`http://127.0.0.1:${port}/api`, { protection });
  await assert.rejects(client.open(), expectCode('EUNENCRYPTED'));
  await assert.rejects(http.open(), expectCode('EUNENCRYPTED'));
  assert.equal(client.protection.endpoint.state, 'off');
  assert.equal(client.protection.endpoint.code, 'EUNENCRYPTED');
  assert.equal(Metacom.connections.has(client), false);
  await delay(50);
  assert.equal(state.connections, 0, 'nothing was connected');
  const strict = responder(keys, { encryption: 'required' });
  const { port: other } = await startServer(t, strict);
  const plain = new ClientWsTransport(`ws://127.0.0.1:${other}/`);
  const received = [];
  plain.on('message', (data) => void received.push(data));
  await plain.open();
  plain.write(JSON.stringify({ type: 'call', id: '1', method: 'test/hello' }));
  await until(() => !plain.active);
  assert.deepEqual(received, []);
  const secure = Metacom.create(`wss://127.0.0.1:${port}/`, {
    protection: required(fingerprint, { encryption: 'required' }),
  });
  assert.equal(secure.protection.hops[0].encryption, 'tls');
});

test('Session: HTTP carries no session', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const strict = responder(keys, { session: 'required' });
  const { port } = await startServer(t, strict);
  const api = `http://127.0.0.1:${port}/api`;
  const client = Metacom.create(api, { protection: required(fingerprint) });
  await assert.rejects(client.open(), expectCode('EPROTECTION'));
  assert.equal(client.protection.endpoint.state, 'unavailable');
  assert.equal(Metacom.connections.has(client), false);
  const plain = Metacom.create(api);
  t.after(() => plain.close());
  await plain.open();
  const call = plain.api;
  assert.deepEqual(call, {});
  await assert.rejects(plain.load('test'), expectCode('EPROTECTION'));
  const hello = { type: 'metacom:hello', version: 1 };
  const response = await fetch(api, {
    method: 'POST',
    body: JSON.stringify(hello),
  });
  const alert = { type: 'metacom:alert', code: 'unsupported' };
  assert.deepEqual(await response.json(), alert);
});

test('Session: policies a connection cannot have are refused', () => {
  assert.throws(
    () => Metacom.create('ws://localhost/', { protection: { foo: 1 } }),
    TypeError,
  );
  const tab = new ClientEventTransport('/');
  assert.throws(
    () => new Metacom('/', tab, { protection: {} }),
    /belongs to the upstream/,
  );
  assert.throws(
    () => new Server({ console: createLogger() }, { protection: [] }),
    TypeError,
  );
  const session = { session: 'required' };
  assert.throws(
    () => new Server({ console: createLogger() }, { protection: session }),
    /needs an identity/,
  );
});

test('Session: a responder without identity answers unsupported', async (t) => {
  const { fingerprint } = await createKeys();
  const { port } = await startServer(t, undefined);
  const { client, relay } = connectRelay(port, required(fingerprint));
  t.after(() => client.close());
  await assert.rejects(client.open(), expectCode('EPROTECTION'));
  const alert = relay.received.map((data) => JSON.parse(data));
  assert.deepEqual(alert, [{ type: 'metacom:alert', code: 'unsupported' }]);
  const plain = Metacom.create(`ws://127.0.0.1:${port}/`);
  t.after(() => plain.close());
  await plain.open();
  await plain.load('test');
  assert.equal(await plain.api.test.hello({ name: 'y' }), 'Hello, y');
  assert.equal(plain.protection.endpoint.state, 'off');
});

test('Session: a router does not reopen a failed upstream', async (t) => {
  const real = await createKeys();
  const other = await createKeys();
  const { port, state } = await startServer(t, responder(other.keys));
  const url = `ws://127.0.0.1:${port}/`;
  const protection = required(real.fingerprint);
  const router = new MetacomRouter({ url, protection, reconnectTimeout: 50 });
  router.on('error', noop);
  t.after(() => router.close());
  await assert.rejects(router.open(), expectCode('EUNTRUSTED'));
  await delay(100);
  const { port1, port2 } = new MessageChannel();
  t.after(() => port2.close());
  router.attach(port1, { id: 'tab' });
  await delay(150);
  assert.equal(state.connections, 1);
  assert.equal(router.server.protection.endpoint.code, 'EUNTRUSTED');
});

// Each call waits until the test releases it, in call order
const createGates = () => {
  const releases = [];
  let calls = 0;
  const wait = () => {
    calls++;
    return new Promise((resolve) => void releases.push(resolve));
  };
  const release = (index, value) => releases[index](value);
  return { wait, release, count: () => calls };
};

test('Session: a verify pending across a reconnect stays behind', async (t) => {
  const { keys } = await createKeys();
  const { port, state } = await startServer(t, responder(keys));
  const gates = createGates();
  const policy = required('', { trusted: [], verify: gates.wait });
  const { client, relay, errors } = connectRelay(port, policy);
  t.after(() => client.close());
  const opening = client.open();
  opening.catch(noop);
  await until(() => gates.count() === 1);
  relay.inner.close();
  await until(() => gates.count() === 2, 'reconnected and judging again');
  gates.release(0, true);
  await delay(100);
  const confirms = () =>
    relay.sent.filter((data) => {
      const type = typeOf(data);
      return type === 'metacom:confirm';
    });
  assert.equal(confirms().length, 0, 'the old confirm is never sent');
  assert.equal(client.protection.endpoint.state, 'pending');
  assert.equal(client.active, false);
  gates.release(1, true);
  await until(() => client.active);
  const { endpoint } = client.protection;
  assert.equal(confirms().length, 1);
  assert.notEqual(endpoint.peer, null);
  assert.notEqual(endpoint.id, '');
  await client.load('test');
  const seen = await client.api.test.who();
  assert.equal(seen.endpoint.id, endpoint.id);
  assert.equal(state.connections, 2);
  assert.deepEqual(
    errors.map((error) => error.code),
    [],
  );
});

test('Session: a verify that answers after the timeout', async (t) => {
  const { keys } = await createKeys();
  const { port, state } = await startServer(t, responder(keys));
  const gates = createGates();
  const judging = { trusted: [], verify: gates.wait, timeout: 1000 };
  const { client, relay } = connectRelay(port, required('', judging));
  t.after(() => client.close());
  await assert.rejects(client.open(), expectCode('EUNTRUSTED'));
  gates.release(0, true);
  await delay(100);
  const { endpoint } = client.protection;
  assert.equal(endpoint.state, 'failed');
  assert.equal(endpoint.code, 'EUNTRUSTED');
  assert.equal(client.protection.selected, 'refused');
  const sent = relay.sent.map(typeOf);
  assert.deepEqual(sent, ['metacom:hello', 'metacom:alert']);
  Metacom.online();
  await delay(150);
  assert.equal(state.connections, 1, 'still halted');
});

test('Session: a responder signature after its timeout', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const { publicKey, privateKey } = keys;
  const sign = async (data) => {
    await delay(300);
    return subtle.sign({ name: 'Ed25519' }, privateKey, data);
  };
  const identity = { publicKey, sign };
  const slow = { session: 'auto', identity, timeout: 100 };
  const { port, logger } = await startServer(t, slow);
  const policy = required(fingerprint, { timeout: 600 });
  const { client, relay, errors } = connectRelay(port, policy);
  t.after(() => client.close());
  await assert.rejects(client.open(), expectCode('EPROTECTION'));
  await delay(100);
  assert.deepEqual(relay.received, [], 'the stale accept is never sent');
  const sent = relay.sent.map(typeOf);
  assert.ok(
    sent.every((type) => type === 'metacom:hello'),
    'reconnects',
  );
  assert.notEqual(client.protection.endpoint.state, 'failed');
  assert.ok(errors.every((error) => error.code === 'EPROTECTION'));
  assert.ok(logger.errors.every((line) => !line.includes('EHANDSHAKE')));
});

test('Session: an accept after the timeout is ignored', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const { port } = await startServer(t, responder(keys));
  const policy = required(fingerprint, { timeout: 1000 });
  const options = { reconnectTimeout: 10000 };
  const { client, relay, errors } = connectRelay(port, policy, options);
  t.after(() => client.close());
  let held = '';
  relay.inbound = (data) => {
    if (typeOf(data) !== 'metacom:accept') return data;
    held = data;
    return null;
  };
  await assert.rejects(client.open(), expectCode('EPROTECTION'));
  assert.notEqual(held, '');
  relay.inbound = passThrough;
  relay.emit('message', held);
  await delay(50);
  const { endpoint } = client.protection;
  assert.equal(endpoint.state, 'unavailable');
  assert.equal(endpoint.code, 'EPROTECTION');
  assert.ok(errors.every((error) => error.code === 'EPROTECTION'));
  assert.ok(relay.sent.every((data) => typeOf(data) !== 'metacom:confirm'));
});

// A responder that signs slowly: its link queues what arrives meanwhile
const slowResponder = (keys, waitMs) => {
  const { publicKey, privateKey } = keys;
  const sign = async (data) => {
    await delay(waitMs);
    return subtle.sign({ name: 'Ed25519' }, privateKey, data);
  };
  return { session: 'auto', identity: { publicKey, sign }, timeout: 2000 };
};

const sendHello = async (transport, fingerprint) => {
  const policy = required(fingerprint);
  const initiator = new EndpointSession(
    createPolicy(policy, 'initiator'),
    'initiator',
  );
  const hello = await initiator.start(transport.url.slice(0, -1), '');
  transport.write(JSON.stringify(hello));
};

test('Session: what waits for a session is bounded', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const { port } = await startServer(t, slowResponder(keys, 300));
  const flood = async (count, packet) => {
    const raw = new ClientWsTransport(`ws://127.0.0.1:${port}/`);
    const received = [];
    raw.on('message', (data) => void received.push(JSON.parse(data)));
    await raw.open();
    t.after(() => raw.close());
    await sendHello(raw, fingerprint);
    for (let i = 0; i < count; i++) raw.write(packet);
    await until(() => !raw.active, 'closed over the limit');
    return received;
  };
  const event = JSON.stringify({ type: 'event', name: 'test/x', data: 1 });
  const many = await flood(1100, event);
  assert.deepEqual(many, [{ type: 'metacom:alert', code: 'limit' }]);
  const megabyte = 'x'.repeat(1024 * 1024);
  const large = JSON.stringify({ type: 'event', name: 'x', data: megabyte });
  const big = await flood(5, large);
  assert.deepEqual(big, [{ type: 'metacom:alert', code: 'limit' }]);
});

test('Session: a held proxy queue fits what waits for a session', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const clientKeys = await ed25519();
  const verify = async () => {
    await delay(200);
    return true;
  };
  const { port } = await startServer(t, responder(keys, { verify }));
  const policy = required(fingerprint, { identity: identityOf(clientKeys) });
  const options = { queueSize: 1000 };
  const { client } = connectRelay(port, policy, options);
  t.after(() => client.close());
  const opening = client.open();
  const replies = [];
  for (let i = 0; i < 1000; i++) {
    const id = `held-${i}`;
    const call = { type: 'call', id, method: 'test/hello', args: { name: i } };
    const text = JSON.stringify(call);
    replies.push(client.deliver(text, 5000, id));
  }
  assert.ok(replies.every((queued) => queued === true));
  await opening;
  await until(() => client.queued('held-999') === false);
  await client.load('test');
  assert.equal(await client.api.test.hello({ name: 'z' }), 'Hello, z');
  const sent = client.protection.endpoint.state;
  assert.equal(sent, 'established');
});

// The initiator is established once it sends its confirm, the application
// writes right after open() while the responder still completes
const uploadAfterOpen = async (t, port, policy, size) => {
  const { client, errors } = connectRelay(port, policy);
  t.after(() => client.close());
  await client.open();
  const uploader = client.createBlobUploader(new Blob([Buffer.alloc(size)]));
  const uploading = uploader.upload();
  await client.load('test');
  const text = await client.api.test.upload({ id: uploader.id });
  await uploading;
  assert.equal(text.length, size);
  assert.deepEqual(errors, []);
};

test('Session: an upload right after open() reaches a responder', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const { port, state } = await startServer(t, responder(keys));
  await uploadAfterOpen(t, port, required(fingerprint), 8 * 1024 * 1024);
  assert.equal(state.connections, 1);
});

test('Session: an upload waits for a slow responder verify', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const verify = async () => {
    await delay(300);
    return true;
  };
  const { port, state } = await startServer(t, responder(keys, { verify }));
  const identity = identityOf(await ed25519());
  const policy = required(fingerprint, { identity });
  await uploadAfterOpen(t, port, policy, 5 * 1024 * 1024);
  assert.equal(state.connections, 1);
});

test('Session: calls held and sent after open() all get replies', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const verify = async () => {
    await delay(200);
    return true;
  };
  const { port, state } = await startServer(t, responder(keys, { verify }));
  const identity = identityOf(await ed25519());
  const policy = required(fingerprint, { identity });
  const { client, relay } = connectRelay(port, policy, { queueSize: 1100 });
  t.after(() => client.close());
  const deliver = (id) => {
    const call = { type: 'call', id, method: 'test/hello', args: { name: id } };
    return client.deliver(JSON.stringify(call), 5000, id);
  };
  const opening = client.open();
  for (let i = 0; i < 1000; i++) assert.equal(deliver(`held-${i}`), true);
  await opening;
  for (let i = 0; i < 100; i++) deliver(`after-${i}`);
  const replies = () =>
    relay.received.filter((data) => {
      if (typeof data !== 'string') return false;
      return typeOf(data) === 'callback';
    });
  await until(() => replies().length === 1100, 'every call answered');
  assert.equal(state.connections, 1);
});

test('Session: a responder answers one hello per connection', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const verify = () => true;
  const auto = responder(keys, { verify, timeout: 100 });
  const { port } = await startServer(t, auto);
  const identity = identityOf(await ed25519());
  const policy = required(fingerprint, { identity });
  const { client, relay } = connectRelay(port, policy);
  t.after(() => client.close());
  relay.outbound = (data) => (typeOf(data) === 'metacom:confirm' ? null : data);
  client.open().catch(noop);
  await delay(200);
  assert.equal(client.protection.endpoint.state, 'pending', 'not confirmed');
  const replies = [];
  relay.inbound = (data) => {
    replies.push(JSON.parse(data));
    return null;
  };
  await sendHello(relay.inner, fingerprint);
  await until(() => !relay.active, 'the responder closes the connection');
  assert.deepEqual(replies, [{ type: 'metacom:alert', code: 'handshake' }]);
});

test('Session: a confirm after the responder timeout', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const auto = responder(keys, { timeout: 1000 });
  const { port, state } = await startServer(t, auto);
  const policy = required(fingerprint, { timeout: 10000 });
  const { client, relay, errors } = connectRelay(port, policy);
  t.after(() => client.close());
  let held = '';
  relay.outbound = (data) => {
    if (typeOf(data) !== 'metacom:confirm') return data;
    held = data;
    return null;
  };
  const opening = client.open().catch((error) => error);
  await until(() => held !== '', 'the confirm is held');
  // The responder's timer started before this one
  await delay(1100);
  assert.equal(client.protection.endpoint.state, 'pending', 'not confirmed');
  relay.outbound = passThrough;
  const count = relay.received.length;
  relay.inner.write(held);
  await until(() => errors.length === 1);
  assert.deepEqual(JSON.parse(relay.received[count]), {
    type: 'metacom:alert',
    code: 'unsupported',
  });
  assert.equal(errors[0].code, 'EPROTECTION');
  assert.equal((await opening).code, 'EPROTECTION');
  await until(() => state.connections === 2, 'reconnects');
  await until(() => client.protection.endpoint.state === 'established');
  assert.equal(errors.length, 1);
});

test('Session: a plain download after a late accept', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const { port } = await startServer(t, responder(keys));
  // Unit test stays plain, the selection only starts the handshake
  const trusted = [fingerprint];
  const policy = {
    session: 'auto',
    trusted,
    protect: ['secure'],
    timeout: 100,
  };
  const { client, relay } = connectRelay(port, policy);
  t.after(() => client.close());
  let held = '';
  relay.inbound = (data) => {
    if (typeof data !== 'string' || typeOf(data) !== 'metacom:accept') {
      return data;
    }
    held = data;
    return null;
  };
  await client.open();
  await until(() => client.protection.endpoint.state === 'unavailable');
  await until(() => held !== '', 'the accept is held');
  relay.inbound = passThrough;
  relay.emit('message', held);
  await client.load('test');
  const readable = client.createReadable();
  await client.api.test.download({ id: readable.id });
  const downloaded = await readable.toBlob();
  assert.equal(await downloaded.text(), 'sealed path bytes');
  assert.equal(client.active, true);
});
