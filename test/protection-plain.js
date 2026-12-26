'use strict';

// Plain streams of a connection whose session may seal others: their
// chunks are never taken for records, whenever they started

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { until } = require('./helpers/until.js');
const sealed = require('./helpers/sealed.js');

const { createKeys, startServer, responder, initiator, connectRelay } = sealed;
const { passThrough } = sealed;

const KiB = 1024;
// Every chunk starts with the byte that marks a sealed chunk
const MARKED = new Uint8Array(64 * KiB).fill(1);
const LONG_CALLS = { callTimeout: 60000 };

const isHello = (data) =>
  typeof data === 'string' && data.includes('"metacom:hello"');

// Client whose hello waits until the test lets it go
const connectHeld = async (t, server, client) => {
  const { keys, fingerprint } = await createKeys();
  const started = await startServer(t, responder(keys, server));
  const protection = initiator(fingerprint, client);
  const connected = connectRelay(started.port, protection, LONG_CALLS);
  t.after(() => connected.client.close());
  const { relay } = connected;
  const held = [];
  relay.outbound = (data) => {
    if (!isHello(data)) return data;
    held.push(data);
    return null;
  };
  const release = async () => {
    relay.outbound = passThrough;
    relay.forge(held.shift());
    const { client: metacom } = connected;
    await until(() => metacom.protection.endpoint.state === 'established');
  };
  await connected.client.open();
  await until(() => held.length === 1);
  return { ...started, ...connected, release };
};

const writeMarked = async (writable, count) => {
  for (let i = 0; i < count; i++) {
    if (!writable.write(MARKED)) await writable.drain();
  }
};

test('Plain: an upload started before the hello', async (t) => {
  const { client, relay, errors, release } = await connectHeld(t);
  await client.load('open');
  const count = 64;
  const writable = client.createStream('u', count * MARKED.length, {
    protect: false,
  });
  const counting = client.api.open.count({ id: writable.id });
  await writable.write(MARKED);
  await release();
  await writeMarked(writable, count - 1);
  writable.end();
  assert.equal(await counting, count * MARKED.length);
  await client.load('secure');
  const echo = await client.api.secure.echo({ after: true });
  assert.equal(echo.sealed, true);
  assert.equal(relay.closes, 0);
  assert.deepEqual(errors, []);
});

test('Plain: a stream refused while a required session held it', async (t) => {
  const server = { session: 'required' };
  const { client, relay, release } = await connectHeld(t, server, {});
  const writable = client.createStream('u', 64 * MARKED.length, {
    protect: false,
  });
  await release();
  // The server never took the stream: it answers its chunks with an error
  const refusal = await writeMarked(writable, 64).catch((error) => error);
  assert.match(refusal.message, /is not initialized/);
  await client.load('secure');
  const echo = await client.api.secure.echo({ after: true });
  assert.equal(echo.sealed, true);
  assert.equal(relay.closes, 0);
});

test('Plain: more open plain uploads than protected streams', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const count = 4097;
  const limits = { maxCalls: 2 * count };
  const started = await startServer(t, responder(keys), limits);
  const protection = initiator(fingerprint);
  const { client, relay } = connectRelay(started.port, protection, LONG_CALLS);
  t.after(() => client.close());
  await client.open();
  await client.load('open', 'secure');
  await until(() => client.protection.endpoint.state === 'established');
  const uploads = [];
  for (let i = 0; i < count; i++) {
    const writable = client.createStream('u', 2, { protect: false });
    const counting = client.api.open.count({ id: writable.id });
    writable.write(MARKED.subarray(0, 1));
    uploads.push({ writable, counting });
  }
  await client.api.secure.echo({ opened: count });
  for (const { writable } of uploads) {
    writable.write(MARKED.subarray(0, 1));
    writable.end();
  }
  const totals = await Promise.all(uploads.map(({ counting }) => counting));
  assert.ok(totals.every((total) => total === 2));
  assert.equal(relay.closes, 0);
});
