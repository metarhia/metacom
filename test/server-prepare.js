'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Listener } = require('../lib/listener.js');
const { Server } = require('../lib/server.js');
const {
  createKeys,
  createLogger,
  connectRelay,
} = require('./helpers/sealed.js');

const { subtle } = globalThis.crypto;
const host = '127.0.0.1';

const createServer = (t, identity) => {
  const protection = { identity, session: 'required' };
  const options = { host, protocol: 'http', port: 0, protection };
  const server = new Server({ console: createLogger() }, options);
  t.after(() => server.close());
  return server;
};

const createListener = (t, server) => {
  const handlers = { 'http/1.1': server };
  const protocols = ['http/1.1'];
  const listener = new Listener({ host, ports: [0], protocols, handlers });
  t.after(() => listener.close());
  return listener;
};

test('Invalid identities prevent Server and Listener binding', async (t) => {
  const { keys } = await createKeys();
  const { publicKey, privateKey } = keys;
  const other = await createKeys();
  const spki = await subtle.exportKey('spki', publicKey);
  const closed = await subtle.importKey('spki', spki, 'Ed25519', false, [
    'verify',
  ]);
  const crossed = { publicKey, privateKey: other.keys.privateKey };
  const hidden = { publicKey: closed, privateKey };
  for (const identity of [crossed, hidden, { publicKey: closed, sign() {} }]) {
    const reason =
      identity === crossed ? /does not match/ : /must be extractable/;
    for (const source of [identity, async () => identity]) {
      const server = createServer(t, source);
      const listener = createListener(t, server);
      await assert.rejects(listener.listen(), reason);
      assert.deepEqual(listener.ports, []);
      await assert.rejects(server.listen(), reason);
      assert.equal(server.httpServer.listening, false);
    }
  }
});

test('Server shares preparation and checks rotated keys on use', async (t) => {
  const first = await createKeys();
  const second = await createKeys();
  let current = first.keys;
  let reads = 0;
  const server = createServer(t, async () => {
    reads++;
    return current;
  });
  const preparing = server.prepare();
  assert.equal(server.prepare(), preparing);
  await Promise.all([preparing, server.listen()]);
  assert.equal(reads, 1);
  const { port } = server.httpServer.address();
  const trusted = [first.fingerprint, second.fingerprint];
  const connect = () => {
    const { client } = connectRelay(port, { session: 'required', trusted });
    t.after(() => client.close());
    return client;
  };
  current = second.keys;
  const client = connect();
  await client.open();
  assert.equal(client.protection.endpoint.peer.fingerprint, second.fingerprint);
  current = {
    publicKey: first.keys.publicKey,
    privateKey: second.keys.privateKey,
  };
  await assert.rejects(connect().open(), { code: 'EHANDSHAKE' });
  assert.equal(reads, 3);
});

test('Listener calls a signing hook only at handshake', async (t) => {
  const { keys, fingerprint } = await createKeys();
  let signatures = 0;
  const sign = (data) => {
    signatures++;
    return subtle.sign('Ed25519', keys.privateKey, data);
  };
  const server = createServer(t, { publicKey: keys.publicKey, sign });
  const listener = createListener(t, server);
  await listener.listen();
  assert.equal(signatures, 0);
  const [{ port }] = listener.ports;
  const options = { session: 'required', trusted: [fingerprint] };
  const { client } = connectRelay(port, options);
  t.after(() => client.close());
  await client.open();
  assert.equal(signatures, 1);
});
