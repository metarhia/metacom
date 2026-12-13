'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { Metacom } = require('../lib/metacom.js');
const { MetacomPeer } = require('../lib/peer.js');
const { MetacomProxy } = require('../lib/proxy.js');
const { ClientEventTransport } = require('../lib/client.js');
const { until } = require('./helpers/until.js');
const sealed = require('./helpers/sealed.js');
const rtc = require('./helpers/rtc.js');

const { createKeys, startServer, responder, initiator, identityOf } = sealed;
const { RtcMockPeer, rtcSignals, rtcOptions } = rtc;

globalThis.RTCPeerConnection = RtcMockPeer;

const expectCode = (code) => (error) => {
  assert.equal(error.code, code);
  return true;
};

const readAll = async (readable) => {
  const blob = await readable.toBlob();
  return Buffer.from(await blob.arrayBuffer()).toString();
};

const createEnvironment = (port) => {
  const listeners = [];
  return {
    location: { protocol: 'http:', host: `127.0.0.1:${port}` },
    addEventListener(type, listener) {
      if (type === 'message') listeners.push(listener);
    },
    dispatch(event) {
      for (const listener of listeners) listener(event);
    },
  };
};

// Worker proxy to the server and one tab behind it
const startProxy = async (t, port, protection) => {
  const environment = createEnvironment(port);
  const previous = globalThis.self;
  globalThis.self = environment;
  const proxy = new MetacomProxy({ protection });
  ClientEventTransport.instance = null;
  const postMessage = (data, ports = []) => {
    environment.dispatch({ data, ports, source: { id: 'tab' } });
  };
  const url = `ws://127.0.0.1:${port}`;
  const transport = new ClientEventTransport(url);
  const tab = new Metacom(url, transport, { worker: { postMessage } });
  t.after(() => {
    tab.close();
    proxy.close();
    ClientEventTransport.instance = null;
    globalThis.self = previous;
  });
  await proxy.open();
  await tab.open();
  return { proxy, tab };
};

test('Routes: a tab calls and streams sealed through its worker', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const { port, state } = await startServer(t, responder(keys));
  const policy = initiator(fingerprint);
  const { proxy, tab } = await startProxy(t, port, policy);
  await until(() => proxy.server.protection.endpoint.state === 'established');
  await tab.load('secure', 'open');
  const result = await tab.api.secure.echo({ from: 'tab' });
  assert.deepEqual(result, { args: { from: 'tab' }, sealed: true });
  assert.equal((await tab.api.open.echo({})).sealed, false);
  const text = 'tab upload';
  const writable = tab.createStream('u', text.length, { protect: true });
  const uploading = tab.api.secure.upload({ id: writable.id });
  writable.write(Buffer.from(text));
  writable.end();
  assert.equal(await uploading, text);
  const readable = tab.createReadable({ protect: true });
  const secret = 'tab download';
  await tab.api.secure.download({ id: readable.id, text: secret });
  assert.equal(await readAll(readable), secret);
  const seen = [];
  tab.api.secure.on('changed', (data) => void seen.push(data));
  await tab.api.secure.notify({ name: 'secure/changed', marker: 'm' });
  await until(() => seen.length === 1);
  assert.deepEqual(seen, ['m']);
  const plain = tab.createStream('p', 5);
  const refused = tab.api.secure.upload({ id: plain.id });
  plain.write(Buffer.from('plain'));
  plain.end();
  await assert.rejects(refused, expectCode('EPROTECTION'));
  assert.deepEqual(
    state.contexts.map((context) => context.sealed),
    [true, false],
  );
});

test('Routes: a worker with no session refuses protected calls', async (t) => {
  const { fingerprint } = await createKeys();
  const { port, state } = await startServer(t, { protect: ['secure'] });
  const policy = initiator(fingerprint, { session: 'auto' });
  const { proxy, tab } = await startProxy(t, port, policy);
  await until(() => proxy.server.protection.endpoint.state === 'unavailable');
  await tab.load('secure', 'open');
  await assert.rejects(tab.api.secure.echo({}), expectCode('EPROTECTION'));
  assert.equal((await tab.api.open.echo({})).sealed, false);
  assert.equal(state.contexts.length, 1);
});

const startHost = (t, signaling, protection) => {
  const options = rtcOptions(signaling, 'answerer');
  const host = new MetacomPeer({ rtc: options, protection });
  const contexts = [];
  const methods = {
    echo: (args, context) => {
      contexts.push(context);
      return { args, sealed: context.sealed };
    },
    upload: async ({ id }, context) => {
      const stream = context.getStream(id);
      const chunks = [];
      for await (const chunk of stream) chunks.push(Buffer.from(chunk));
      return Buffer.concat(chunks).toString();
    },
    download: ({ id, text }, context) => {
      const payload = Buffer.from(text);
      const stream = context.createStream('d', payload.length, id);
      queueMicrotask(() => {
        stream.write(payload);
        stream.end();
      });
      return id;
    },
  };
  host.register('secure', methods, { protect: true });
  host.register('open', methods);
  t.after(() => host.close());
  return { host, contexts };
};

const createRtcClient = (t, signaling, protection) => {
  const client = Metacom.create('rtc-host', {
    transport: 'webrtc',
    rtc: rtcOptions(signaling),
    protection,
    reconnectTimeout: 50,
  });
  t.after(() => client.close());
  return client;
};

test('Routes: an RTC host runs protected methods sealed only', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const signaling = rtcSignals();
  const hostPolicy = { session: 'auto', identity: identityOf(keys) };
  const { host, contexts } = startHost(t, signaling, hostPolicy);
  await host.open();
  const client = createRtcClient(t, signaling, initiator(fingerprint));
  await client.open();
  await client.load('secure', 'open');
  await until(() => client.protection.endpoint.state === 'established');
  const result = await client.api.secure.echo({ peer: true });
  assert.deepEqual(result, { args: { peer: true }, sealed: true });
  assert.equal((await client.api.open.echo({})).sealed, false);
  assert.equal(contexts[0].sealed, true);
  const text = 'rtc upload';
  const writable = client.createStream('u', text.length, { protect: true });
  const uploading = client.api.secure.upload({ id: writable.id });
  writable.write(Buffer.from(text));
  writable.end();
  assert.equal(await uploading, text);
  const readable = client.createReadable({ protect: true });
  await client.api.secure.download({ id: readable.id, text: 'rtc down' });
  assert.equal(await readAll(readable), 'rtc down');
  const plain = client.createStream('p', 5);
  const refused = client.api.secure.upload({ id: plain.id });
  plain.write(Buffer.from('plain'));
  plain.end();
  await assert.rejects(refused, expectCode('EPROTECTION'));
});

test('Routes: an RTC host refuses unsealed protected calls', async (t) => {
  const { keys } = await createKeys();
  const signaling = rtcSignals();
  const hostPolicy = { session: 'auto', identity: identityOf(keys) };
  const { host, contexts } = startHost(t, signaling, hostPolicy);
  await host.open();
  const client = createRtcClient(t, signaling, { session: 'off' });
  await client.open();
  await client.load('secure', 'open');
  await assert.rejects(client.api.secure.echo({}), expectCode('EPROTECTION'));
  assert.equal((await client.api.open.echo({})).sealed, false);
  assert.equal(contexts.length, 1);
});
