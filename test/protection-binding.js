'use strict';

const { randomUUID, hkdfSync } = require('node:crypto');
const vm = require('node:vm');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { Server, Context } = require('../lib/server.js');
const { Metacom } = require('../lib/metacom.js');
const { MetacomProxy } = require('../lib/proxy.js');
const { ClientEventTransport, ClientWsTransport } = require('../lib/client.js');
const { keyFingerprint } = require('../lib/policy.js');
const { readProtection } = require('../lib/protection.js');
const { readExport, exportBytes } = require('../lib/session.js');
const { until } = require('./helpers/until.js');

const { subtle } = globalThis.crypto;
const noop = () => {};
const logger = { log: noop, info: noop, warn: noop, error: noop, debug: noop };
const LABEL = 'test/binding';
const VECTOR =
  'b53b27fbd5e744434f73281237e7a611415ebf1db3d2cc4654b9cd0c098abc02';

const hex = (bytes) => Buffer.from(bytes).toString('hex');
const codeOf = (promise) =>
  promise.then(
    () => 'resolved',
    (error) => error.code ?? error.name,
  );

const createKeys = async () => {
  const algorithm = { name: 'Ed25519' };
  const keys = await subtle.generateKey(algorithm, true, ['sign', 'verify']);
  const fingerprint = await keyFingerprint(keys.publicKey);
  return { keys, fingerprint };
};

// Server answering sessions with its own key; bind reports what the call
// context and the client derive for a label and a hex context
const startServer = async (t, keys, session = 'auto') => {
  const { publicKey, privateKey } = keys;
  const protection = { session, identity: { publicKey, privateKey } };
  const settings = {
    host: '127.0.0.1',
    port: 0,
    protocol: 'http',
    timeouts: { bind: 100 },
    generateId: randomUUID,
    protection,
  };
  const server = new Server({ console: logger }, settings);
  const state = { fenced: null, closing: null, connections: 0 };
  state.described = '';
  server.wsServer.on('connection', () => void state.connections++);
  server.register('test', {
    who: (args, context) => context.protection,
    bind: async ({ label, context: data }, context) => {
      const bytes = data === undefined ? undefined : Buffer.from(data, 'hex');
      const own = await codeOf(context.exportBinding(label, bytes));
      if (own !== 'resolved') return { error: own };
      const fromContext = await context.exportBinding(label, bytes);
      const fromClient = await context.client.exportBinding(label, bytes);
      return { context: hex(fromContext), client: hex(fromClient) };
    },
    sandboxed: async ({ label }, context) => {
      const data = vm.runInNewContext('new Uint8Array([1, 2, 3])');
      return hex(await context.exportBinding(label, data));
    },
    // Close, then ask again at once, after I/O and after a timer
    closing: (args, context) => {
      const during = codeOf(context.exportBinding(LABEL));
      context.client.close();
      state.described = context.protection.endpoint.state;
      const inline = codeOf(context.exportBinding(LABEL));
      const later = (schedule) =>
        new Promise((resolve) => {
          schedule(() => resolve(codeOf(context.exportBinding(LABEL))));
        });
      const asked = [during, inline, later(setImmediate)];
      asked.push(later((fn) => setTimeout(fn, 0)));
      Promise.all(asked).then((codes) => {
        state.closing = codes;
      });
      return true;
    },
    fence: (args, context) => {
      const pending = codeOf(context.exportBinding(LABEL));
      context.client.destroy();
      context.client.close();
      pending.then((code) => {
        state.fenced = code;
      });
      return true;
    },
  });
  await server.listen();
  t.after(() => server.close());
  const { port } = server.httpServer.address();
  return { server, port, state };
};

const required = (fingerprint) => ({
  session: 'required',
  trusted: [fingerprint],
  timeout: 2000,
});

const connect = async (t, url, protection) => {
  const client = Metacom.create(url, { protection, reconnectTimeout: 50 });
  t.after(() => client.close());
  await client.open();
  await client.load('test');
  return client;
};

const hasExporter = (value) => JSON.stringify(value).includes('exporter');

test('Binding: the export step is HKDF over the framed label', async () => {
  const ikm = new Uint8Array(32).fill(7);
  const usages = ['deriveBits'];
  const key = await subtle.importKey('raw', ikm, 'HKDF', false, usages);
  const context = new Uint8Array([1, 2, 3]);
  const bytes = await exportBytes(key, readExport('test/vector', context));
  assert.equal(hex(bytes), VECTOR);
  const frame = (text) => {
    const data = Buffer.from(text);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    return Buffer.concat([length, data]);
  };
  const info = Buffer.concat([
    frame('metacom/1 export'),
    frame('test/vector'),
    frame(context),
  ]);
  const reference = hkdfSync('sha256', ikm, Buffer.alloc(0), info, 32);
  assert.equal(hex(new Uint8Array(reference)), VECTOR);
});

test('Binding: labels and contexts are checked first', async () => {
  const refused = [
    [''],
    ['x'.repeat(65)],
    ['with space'],
    ['ключ'],
    ['metacom/1 exporter'],
    ['metacom/own'],
    [42],
    [LABEL, 'text'],
    [LABEL, null],
    [LABEL, new Uint16Array(1)],
    [LABEL, new Uint8Array(1025)],
  ];
  for (const args of refused) {
    assert.throws(() => readExport(...args), TypeError, String(args[0]));
  }
  assert.throws(() => readExport('metacom/own'), /reserved/);
  assert.throws(() => readExport('with space'), /visible ASCII/);
  assert.equal(readExport('x'.repeat(64)).label.length, 64);
  assert.deepEqual(readExport(LABEL).context, new Uint8Array(0));
  assert.equal(readExport(LABEL, new Uint8Array(1024)).context.length, 1024);
  const given = new Uint8Array([1]);
  const { context } = readExport(LABEL, given);
  given[0] = 2;
  assert.equal(context[0], 1, 'the context is copied');
  const client = Metacom.create('ws://127.0.0.1:1', { reconnectTimeout: 0 });
  await assert.rejects(client.exportBinding('metacom/x'), TypeError);
  client.close();
  await assert.rejects(new Context(null).exportBinding(''), TypeError);
});

// Impress handlers run in vm contexts: their Uint8Array and Buffer are
// accepted, an object that only borrows the prototype is not
test('Binding: contexts from any realm, never a lookalike', async (t) => {
  const foreign = vm.runInNewContext('new Uint8Array([1, 2, 3])');
  assert.equal(foreign instanceof Uint8Array, false, 'another realm');
  const local = readExport(LABEL, new Uint8Array([1, 2, 3])).context;
  assert.deepEqual(readExport(LABEL, foreign).context, local);
  assert.deepEqual(readExport(LABEL, Buffer.from([1, 2, 3])).context, local);
  const large = vm.runInNewContext('new Uint8Array(1025)');
  assert.throws(() => readExport(LABEL, large), TypeError);
  const fake = Object.setPrototypeOf(
    {
      length: 0,
      *[Symbol.iterator]() {
        yield* new Array(2000).fill(1);
      },
    },
    Uint8Array.prototype,
  );
  assert.throws(() => readExport(LABEL, fake), TypeError, 'a lookalike');
  const view = new DataView(new ArrayBuffer(4));
  assert.throws(() => readExport(LABEL, view), TypeError, 'a DataView');

  const { keys, fingerprint } = await createKeys();
  const { port } = await startServer(t, keys);
  const url = `ws://127.0.0.1:${port}/`;
  const client = await connect(t, url, required(fingerprint));
  const expected = hex(await client.exportBinding(LABEL, local));
  assert.equal(hex(await client.exportBinding(LABEL, foreign)), expected);
  const remote = await client.api.test.sandboxed({ label: LABEL });
  assert.equal(remote, expected, 'a server context from a sandbox');
});

test('Binding: both ends of one session derive the same bytes', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const { port } = await startServer(t, keys);
  const url = `ws://127.0.0.1:${port}/`;
  const client = await connect(t, url, required(fingerprint));
  const own = await client.exportBinding(LABEL);
  assert.ok(own instanceof Uint8Array);
  assert.equal(own.length, 32);
  const seen = await client.api.test.bind({ label: LABEL });
  assert.equal(seen.context, hex(own));
  assert.equal(seen.client, hex(own));
  assert.equal(hex(await client.exportBinding(LABEL)), hex(own));
  const data = new Uint8Array([1, 2, 3]);
  const withContext = await client.exportBinding(LABEL, data);
  const remote = await client.api.test.bind({
    label: LABEL,
    context: '010203',
  });
  assert.equal(remote.context, hex(withContext));
  const values = new Set([
    hex(own),
    hex(withContext),
    hex(await client.exportBinding(LABEL, new Uint8Array(0))),
    hex(await client.exportBinding('test/other')),
    hex(await client.exportBinding(LABEL, new Uint8Array([1, 2, 4]))),
  ]);
  assert.equal(values.size, 4, 'an empty context is no context');
});

test('Binding: every session has its own bytes', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const { port } = await startServer(t, keys);
  const url = `ws://127.0.0.1:${port}/`;
  const first = await connect(t, url, required(fingerprint));
  const second = await connect(t, url, required(fingerprint));
  const a = hex(await first.exportBinding(LABEL));
  const b = hex(await second.exportBinding(LABEL));
  assert.notEqual(a, b);
  const closed = new Promise((resolve) => {
    first.once('close', resolve);
  });
  first.close();
  await closed;
  await first.open();
  const again = hex(await first.exportBinding(LABEL));
  assert.notEqual(again, a, 'a new connection is a new session');
});

// Relay between a client and a node: it answers the client with its own
// key, which the client's verify accepts as on first use, runs its own
// session to the node and forwards the client's calls there. What the
// node derives for the forwarded call never matches what the client has
test('Binding: a forwarding relay terminates two sessions', async (t) => {
  const node = await createKeys();
  const relay = await createKeys();
  const { port: nodePort } = await startServer(t, node.keys);
  const relayed = await startServer(t, relay.keys);
  const upstream = await connect(
    t,
    `ws://127.0.0.1:${nodePort}/`,
    required(node.fingerprint),
  );
  relayed.server.register('relay', {
    bind: (args) => upstream.api.test.bind(args),
  });
  const seen = [];
  const verify = async (peer) => {
    seen.push(peer.fingerprint);
    return true;
  };
  const protection = { session: 'required', verify, timeout: 2000 };
  const client = await connect(
    t,
    `ws://127.0.0.1:${relayed.port}/`,
    protection,
  );
  await client.load('relay');
  assert.deepEqual(seen, [relay.fingerprint], 'the relay key was accepted');
  const own = hex(await client.exportBinding(LABEL));
  const atRelay = await client.api.test.bind({ label: LABEL });
  const atNode = await client.api.relay.bind({ label: LABEL });
  assert.equal(atRelay.context, own, 'the relay holds the client session');
  assert.equal(atNode.context, hex(await upstream.exportBinding(LABEL)));
  assert.notEqual(atNode.context, own, 'the node session is another one');
});

test('Binding: no established session, no bytes', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const { port } = await startServer(t, keys);
  const url = `ws://127.0.0.1:${port}/`;
  const plain = await connect(t, url, { session: 'off' });
  assert.equal(plain.protection.endpoint.state, 'off');
  assert.equal(await codeOf(plain.exportBinding(LABEL)), 'EPROTECTION');
  const seen = await plain.api.test.bind({ label: LABEL });
  assert.deepEqual(seen, { error: 'EPROTECTION' });

  const http = Metacom.create(`http://127.0.0.1:${port}/api`);
  t.after(() => http.close());
  await http.open();
  await http.load('test');
  assert.equal(await codeOf(http.exportBinding(LABEL)), 'EPROTECTION');
  const overHttp = await http.api.test.bind({ label: LABEL });
  assert.deepEqual(overHttp, { error: 'EPROTECTION' });

  const other = await createKeys();
  const refused = Metacom.create(url, {
    protection: required(other.fingerprint),
  });
  t.after(() => refused.close());
  const during = [];
  refused.on('protection', ({ endpoint }) => {
    if (endpoint.state !== 'pending') return;
    during.push(codeOf(refused.exportBinding(LABEL)));
  });
  assert.equal(await codeOf(refused.exportBinding(LABEL)), 'EPROTECTION');
  await assert.rejects(refused.open());
  assert.ok(during.length > 0, 'asked while pending');
  for (const code of await Promise.all(during)) {
    assert.equal(code, 'EPROTECTION');
  }
  assert.equal(refused.protection.endpoint.state, 'failed');
  assert.equal(await codeOf(refused.exportBinding(LABEL)), 'EPROTECTION');

  const internal = new Context(null);
  assert.equal(await codeOf(internal.exportBinding(LABEL)), 'EPROTECTION');
  const good = await connect(t, url, required(fingerprint));
  assert.equal((await good.exportBinding(LABEL)).length, 32);
});

test('Binding: a session that ends meanwhile yields nothing', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const { port, state } = await startServer(t, keys);
  const url = `ws://127.0.0.1:${port}/`;
  const transport = new ClientWsTransport(url);
  const protection = required(fingerprint);
  const client = new Metacom(url, transport, { protection });
  t.after(() => client.close());
  await client.open();
  assert.equal((await client.exportBinding(LABEL)).length, 32);
  const pending = codeOf(client.exportBinding(LABEL));
  transport.emit('close');
  assert.equal(await pending, 'EPROTECTION', 'ended while deriving');
  assert.equal(await codeOf(client.exportBinding(LABEL)), 'EPROTECTION');

  const caller = await connect(t, url, required(fingerprint));
  await caller.api.test.fence().catch(noop);
  await until(() => state.fenced !== null);
  assert.equal(state.fenced, 'EPROTECTION');
});

// Teardown starts before the close event: a limit alert from the peer
// stops the session at once, and so does the application's close()
test('Binding: a session being torn down yields nothing', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const { port } = await startServer(t, keys);
  const url = `ws://127.0.0.1:${port}/`;
  const protection = required(fingerprint);
  const transport = new ClientWsTransport(url);
  const client = new Metacom(url, transport, { protection });
  t.after(() => client.close());
  await client.open();
  assert.equal((await client.exportBinding(LABEL)).length, 32);
  const limit = JSON.stringify({ type: 'metacom:alert', code: 'limit' });
  transport.emit('message', limit);
  assert.equal(client.protection.endpoint.state, 'established');
  assert.equal(await codeOf(client.exportBinding(LABEL)), 'EPROTECTION');

  const closing = await connect(t, url, protection);
  const during = codeOf(closing.exportBinding(LABEL));
  const closed = new Promise((resolve) => {
    closing.once('close', resolve);
  });
  closing.close();
  assert.equal(await during, 'EPROTECTION', 'closed while deriving');
  assert.equal(await codeOf(closing.exportBinding(LABEL)), 'EPROTECTION');
  await closed;
  await closing.open();
  assert.equal((await closing.exportBinding(LABEL)).length, 32, 'reopened');
});

// close() stops the session before the transport reports the close
test('Binding: a closed server client yields nothing', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const { port, state } = await startServer(t, keys);
  const url = `ws://127.0.0.1:${port}/`;
  const client = await connect(t, url, required(fingerprint));
  client.api.test.closing().catch(noop);
  await until(() => state.closing !== null);
  const codes = ['EPROTECTION', 'EPROTECTION', 'EPROTECTION', 'EPROTECTION'];
  assert.deepEqual(state.closing, codes, 'in flight, inline, I/O, timer');
  assert.equal(state.described, 'off', 'no session right after close()');
});

test('Binding: a closed client describes no session', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const { port } = await startServer(t, keys);
  const url = `ws://127.0.0.1:${port}/`;
  const client = await connect(t, url, required(fingerprint));
  const during = codeOf(client.exportBinding(LABEL));
  client.close();
  assert.equal(client.protection.endpoint.state, 'off');
  assert.equal(client.active, false);
  assert.equal(await during, 'EPROTECTION');
  assert.equal(await codeOf(client.exportBinding(LABEL)), 'EPROTECTION');
});

// open() right after close() waits for the close and connects anew, in
// every session mode: a new socket, a new session, a new binding
test('Binding: close() then open() connects anew', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const { port, state } = await startServer(t, keys);
  const url = `ws://127.0.0.1:${port}/`;
  const policies = {
    off: { session: 'off' },
    auto: { session: 'auto', trusted: [fingerprint], protect: ['test'] },
    required: required(fingerprint),
  };
  for (const [mode, protection] of Object.entries(policies)) {
    const client = await connect(t, url, protection);
    const hasSession = mode !== 'off';
    const isEstablished = () =>
      client.protection.endpoint.state === 'established';
    if (hasSession) await until(isEstablished);
    const old = hasSession ? hex(await client.exportBinding(LABEL)) : '';
    const oldId = client.protection.endpoint.id;
    const pending = codeOf(client.exportBinding(LABEL));
    const before = state.connections;
    client.close();
    await client.open();
    assert.equal(state.connections, before + 1, `${mode}: a new socket`);
    assert.equal(client.active, true, mode);
    assert.equal(await pending, 'EPROTECTION', `${mode}: old one in flight`);
    if (hasSession) await until(isEstablished);
    assert.equal(
      await client.api.test.bind({ label: LABEL }).then(
        (seen) => seen.context ?? seen.error,
        (error) => error.code,
      ),
      hasSession ? hex(await client.exportBinding(LABEL)) : 'EPROTECTION',
    );
    if (!hasSession) {
      assert.equal(client.protection.endpoint.state, 'off', mode);
      continue;
    }
    const { endpoint } = client.protection;
    assert.equal(endpoint.state, 'established', mode);
    assert.notEqual(endpoint.id, oldId, `${mode}: a new session`);
    assert.notEqual(hex(await client.exportBinding(LABEL)), old, mode);
  }
});

test('Binding: close() then open() over HTTP and from a tab', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const { port } = await startServer(t, keys);
  const http = Metacom.create(`http://127.0.0.1:${port}/api`);
  t.after(() => http.close());
  await http.open();
  await http.load('test');
  http.close();
  await http.open();
  assert.equal(http.active, true);
  assert.equal((await http.api.test.who()).hops[0].link, 'http');

  const url = `ws://127.0.0.1:${port}`;
  const listeners = [];
  globalThis.self = {
    location: { protocol: 'http:', host: `127.0.0.1:${port}` },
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
  });
  t.after(() => tab.close());
  await tab.open();
  await tab.load('test');
  tab.close();
  await tab.open();
  assert.equal(tab.active, true);
  await until(() => tab.protection.endpoint.state === 'established');
  const seen = await tab.api.test.who();
  assert.equal(seen.endpoint.state, 'established');
  assert.equal(await codeOf(tab.exportBinding(LABEL)), 'EPROTECTION');
});

test('Binding: descriptions and tabs never carry it', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const { port } = await startServer(t, keys);
  const url = `ws://127.0.0.1:${port}`;
  const listeners = [];
  globalThis.self = {
    location: { protocol: 'http:', host: `127.0.0.1:${port}` },
    addEventListener(type, listener) {
      listeners.push({ type, listener });
    },
  };
  const proxy = new MetacomProxy({ url, protection: required(fingerprint) });
  const events = [];
  t.after(() => {
    proxy.close();
    delete globalThis.self;
  });
  await proxy.open();
  proxy.server.on('protection', (protection) => events.push(protection));
  const posted = [];
  const postMessage = (data, ports = []) => {
    for (const port of ports) {
      const post = port.postMessage.bind(port);
      port.postMessage = (message, transfer) => {
        posted.push(message);
        post(message, transfer);
      };
    }
    const event = { data, ports, source: { id: 'tab' } };
    for (const { listener } of listeners) listener(event);
  };
  const tab = new Metacom(url, new ClientEventTransport(url), {
    worker: { postMessage },
  });
  t.after(() => tab.close());
  await tab.open();
  await until(() => tab.protection.endpoint.state === 'established');
  const upstream = proxy.server;
  assert.equal((await upstream.exportBinding(LABEL)).length, 32);
  assert.equal(await codeOf(tab.exportBinding(LABEL)), 'EPROTECTION');
  await assert.rejects(tab.exportBinding(''), TypeError);
  await tab.load('test');
  const seen = await tab.api.test.who();
  assert.equal(seen.endpoint.state, 'established');
  const isState = (state) => (item) => item.endpoint.state === state;
  const closed = new Promise((resolve) => {
    upstream.once('close', resolve);
  });
  upstream.close();
  assert.ok(events.some(isState('off')), 'no session once closed');
  await closed;
  await upstream.open();
  await until(() => events.some(isState('established')));
  const ready = posted.find((message) => message?.type === 'metacom:ready');
  assert.equal(ready.protection.endpoint.state, 'established');
  assert.ok(posted.some((message) => message?.type === 'metacom:status'));
  const described = [upstream.protection, tab.protection, seen, ...events];
  for (const value of described.concat(posted)) {
    assert.equal(hasExporter(value), false, JSON.stringify(value));
  }
  const old = JSON.parse(JSON.stringify(seen));
  old.endpoint.exporter = 'c2VjcmV0';
  const read = readProtection(old);
  assert.equal(read.endpoint.state, 'established');
  assert.equal(hasExporter(read), false, 'an extra field is dropped');
});
