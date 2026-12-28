'use strict';

// Tier A: a party on the path that reads, drops, reorders, replays and
// injects records, with no keys of either endpoint

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');

const { chunkEncode, chunkDecode } = require('../lib/chunks-node.js');
const { wirePlainChunk } = require('../lib/records.js');
const { until } = require('./helpers/until.js');
const helpers = require('./helpers/sealed.js');
const { createKeys, startServer, responder, initiator } = helpers;
const { connectRelay, isSealedText, textOf } = helpers;

const isBinary = (data) => typeof data !== 'string';

const codesOf = (errors) => errors.map((error) => error.code);

const setup = async (t, options = {}) => {
  const { keys, fingerprint } = await createKeys();
  const started = await startServer(t, responder(keys));
  const policy = initiator(fingerprint);
  const connect = () => {
    const connected = connectRelay(started.port, policy, options);
    t.after(() => connected.client.close());
    return connected;
  };
  const first = connect();
  await first.client.open();
  await first.client.load('secure', 'open');
  await until(() => first.client.protection.endpoint.state === 'established');
  return { ...started, ...first, connect };
};

// Sealed call records the client wrote, from a count on
const sealedSince = (relay, count) =>
  relay.sent.slice(count).filter(isSealedText);

test('Attack: a call replayed on its connection', async (t) => {
  const { client, relay, state, logger } = await setup(t);
  const count = relay.sent.length;
  assert.equal((await client.api.secure.echo({ n: 1 })).sealed, true);
  const [record] = sealedSince(relay, count);
  relay.forge(record);
  await until(() => state.closed === 1, 'the server closes the connection');
  assert.equal(state.contexts.length, 1, 'the replay never ran');
  assert.ok(logger.errors.some((line) => /ERECORD/.test(line)));
});

test('Attack: a reply replayed to the client', async (t) => {
  const { client, relay, errors } = await setup(t);
  await client.api.secure.echo({ n: 1 });
  const reply = relay.received.filter(isSealedText).at(-1);
  relay.inject(reply);
  await until(() => codesOf(errors).includes('ERECORD'));
  await until(() => relay.closes === 1, 'the client closes');
});

test('Attack: a call replayed on the next connection', async (t) => {
  const { client, relay, state } = await setup(t);
  const count = relay.sent.length;
  await client.api.secure.echo({ n: 1 });
  const [record] = sealedSince(relay, count);
  relay.close();
  await until(() => state.connections === 2 && client.active);
  await until(() => client.protection.endpoint.state === 'established');
  relay.forge(record);
  await until(() => state.closed === 2, 'the second connection closes');
  assert.equal(state.contexts.length, 1);
});

test('Attack: records written out of order', async (t) => {
  const { client, relay, state } = await setup(t);
  const held = [];
  relay.outbound = (data) => {
    if (!isSealedText(data)) return data;
    held.push(data);
    return null;
  };
  const first = client.api.secure.echo({ n: 1 }).catch((error) => error);
  const second = client.api.secure.echo({ n: 2 }).catch((error) => error);
  await until(() => held.length === 2);
  relay.outbound = helpers.passThrough;
  relay.forge(held[1]);
  relay.forge(held[0]);
  await until(() => state.closed === 1);
  assert.equal(state.contexts.length, 0, 'nothing out of order runs');
  await Promise.all([first, second]);
});

test('Attack: a record spliced from a parallel session', async (t) => {
  const { client, relay, state, connect } = await setup(t);
  const other = connect();
  await other.client.open();
  await other.client.load('secure');
  await until(() => other.client.protection.endpoint.state === 'established');
  const count = other.relay.sent.length;
  await other.client.api.secure.echo({ from: 'other' });
  const [record] = sealedSince(other.relay, count);
  const before = state.contexts.length;
  const ids = [client, other.client].map((c) => c.protection.endpoint.id);
  assert.notEqual(ids[0], ids[1]);
  assert.equal(sealedSince(relay, 0).length, 0, 'same sequence number');
  relay.forge(record);
  await until(() => state.closed === 1, 'the spliced connection closes');
  assert.equal(state.contexts.length, before, 'the splice never ran');
  assert.equal(other.client.active, true, 'the other session is intact');
  assert.equal((await other.client.api.secure.echo({})).sealed, true);
});

test('Attack: a plain cancel of a sealed call is dropped', async (t) => {
  const { client, relay, state } = await setup(t);
  const count = relay.sent.length;
  const call = client.api.secure.slow({ ms: 100, value: 'done' });
  await until(() => state.contexts.length === 1);
  const [record] = sealedSince(relay, count);
  assert.ok(record, 'the call went sealed');
  const [id] = state.contexts[0].client.calls.keys();
  relay.forge(JSON.stringify({ type: 'cancel', id }));
  assert.equal(await call, 'done');
  assert.equal(state.closed, 0);
});

test('Attack: a plain reply to a sealed call is dropped', async (t) => {
  const { client, relay, state, errors } = await setup(t);
  const call = client.api.secure.slow({ ms: 100, value: 'real' });
  await until(() => state.contexts.length === 1);
  const [id] = state.contexts[0].client.calls.keys();
  const forged = { type: 'callback', id, result: 'forged' };
  relay.inject(JSON.stringify(forged));
  assert.equal(await call, 'real');
  assert.ok(codesOf(errors).includes('EPROTECTION'), 'the drop is reported');
});

test('Attack: a plain event of the selection is dropped', async (t) => {
  const { client, relay, errors } = await setup(t);
  const seen = [];
  client.api.secure.on('changed', (data) => void seen.push(data));
  const event = { type: 'event', name: 'secure/changed', data: 'forged' };
  relay.inject(JSON.stringify(event));
  await client.api.secure.notify({ name: 'secure/changed', marker: 'real' });
  await until(() => seen.length === 1);
  await delay(20);
  assert.deepEqual(seen, ['real']);
  assert.ok(codesOf(errors).includes('EPROTECTION'));
});

const download = async (client, text) => {
  const readable = client.createReadable({ protect: true });
  const reading = readable.toBlob();
  await client.api.secure.download({ id: readable.id, text });
  const blob = await reading;
  return { readable, text: Buffer.from(await blob.arrayBuffer()).toString() };
};

test('Attack: a plain chunk and terminate of a sealed download', async (t) => {
  const { client, relay, errors } = await setup(t);
  relay.inbound = (data) => {
    if (!isBinary(data)) return data;
    const { id } = chunkDecode(new Uint8Array(data));
    const chunk = wirePlainChunk(chunkEncode(id, Buffer.from('EVIL')));
    const end = JSON.stringify({ type: 'stream', id, status: 'terminate' });
    relay.inbound = helpers.passThrough;
    relay.inject(data);
    relay.inject(chunk);
    relay.inject(end);
    return null;
  };
  const { text } = await download(client, 'sealed download');
  assert.equal(text, 'sealed download');
  const drops = codesOf(errors).filter((code) => code === 'EPROTECTION');
  assert.equal(drops.length, 2, 'both injections dropped and reported');
  assert.equal(relay.closes, 0);
});

test('Attack: a plain stream started ahead of a sealed one', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const { server, port } = await startServer(t, responder(keys));
  const read = async (args, context) => {
    const payload = Buffer.from('GENUINE');
    const stream = context.createStream('doc', payload.length);
    stream.write(payload);
    stream.end();
    return stream.id;
  };
  server.register('files', { read }, { protect: true });
  const policy = initiator(fingerprint, { protect: ['files'] });
  const { client, relay } = connectRelay(port, policy);
  t.after(() => client.close());
  await client.open();
  await client.load('files');
  await until(() => client.protection.endpoint.state === 'established');
  const held = [];
  relay.inbound = (data) => {
    held.push(data);
    if (!isBinary(data)) return null;
    const { id } = chunkDecode(new Uint8Array(data));
    const init = JSON.stringify({ type: 'stream', id, name: 'doc', size: 4 });
    relay.inbound = helpers.passThrough;
    relay.inject(init);
    relay.inject(wirePlainChunk(chunkEncode(id, Buffer.from('EVIL'))));
    const forged = client.getStream(id);
    for (const item of held) relay.inject(item);
    const reading = forged.toBlob();
    reading.catch(() => {});
    held.push(reading);
    return null;
  };
  const id = await client.api.files.read();
  const blob = await client.getStream(id).toBlob();
  assert.equal(await blob.text(), 'GENUINE');
  await assert.rejects(held.at(-1), { code: 'EPROTECTION' });
});

test('Attack: a plain chunk and terminate of a sealed upload', async (t) => {
  const { client, relay, state } = await setup(t);
  const text = 'sealed upload';
  const writable = client.createStream('u', text.length, { protect: true });
  const uploading = client.api.secure.upload({ id: writable.id });
  await until(() => relay.sent.some(isSealedText));
  relay.forge(wirePlainChunk(chunkEncode(writable.id, Buffer.from('EVIL'))));
  const terminate = { type: 'stream', id: writable.id, status: 'terminate' };
  relay.forge(JSON.stringify(terminate));
  writable.write(Buffer.from(text.slice(0, 6)));
  await delay(10);
  writable.write(Buffer.from(text.slice(6)));
  writable.end();
  assert.equal(await uploading, text);
  assert.equal(state.closed, 0);
});

test('Attack: a sealed download cut short is aborted', async (t) => {
  const { client, relay, errors } = await setup(t);
  relay.inbound = (data) => {
    if (!isBinary(data)) return data;
    relay.inbound = helpers.passThrough;
    return null;
  };
  const readable = client.createReadable({ protect: true });
  const reading = readable.toBlob();
  const call = client.api.secure.download({ id: readable.id, text: 'cut' });
  await Promise.allSettled([call]);
  await assert.rejects(reading);
  await until(() => codesOf(errors).includes('ERECORD'));
  assert.equal(relay.closes, 1);
});

test('Attack: a cancel replayed on its connection', async (t) => {
  const { client, relay, state } = await setup(t);
  const controller = new AbortController();
  const { signal } = controller;
  const waiting = client.api.secure.wait({}, { signal, timeout: 0 });
  await until(() => state.contexts.length === 1);
  const count = relay.sent.length;
  controller.abort();
  await assert.rejects(waiting);
  await until(() => state.aborted.length === 1);
  const [cancel] = sealedSince(relay, count);
  relay.forge(cancel);
  await until(() => state.closed === 1);
});

test('Attack: an event replayed to the client', async (t) => {
  const { client, relay, errors } = await setup(t);
  const seen = [];
  client.api.secure.on('changed', (data) => void seen.push(data));
  await client.api.secure.notify({ name: 'secure/changed', marker: 'once' });
  await until(() => seen.length === 1);
  const event = relay.received
    .filter(isSealedText)
    .find((data, i, all) => i < all.length - 1);
  relay.inject(event);
  await until(() => codesOf(errors).includes('ERECORD'));
  await delay(20);
  assert.deepEqual(seen, ['once']);
});

test('Attack: a chunk replayed to the client', async (t) => {
  const { client, relay, errors } = await setup(t);
  relay.inbound = (data) => {
    if (!isBinary(data)) return data;
    relay.inbound = helpers.passThrough;
    relay.inject(data);
    relay.inject(data);
    return null;
  };
  const readable = client.createReadable({ protect: true });
  const reading = readable.toBlob();
  await client.api.secure
    .download({ id: readable.id, text: 'twice' })
    .catch(() => {});
  await assert.rejects(reading);
  await until(() => codesOf(errors).includes('ERECORD'));
  assert.equal(relay.closes, 1);
});

// Client whose next call id is known, with a sealed call of it in flight
const setupKnown = async (t) => {
  let count = 0;
  const generateId = () => `known-${++count}`;
  const parts = await setup(t, { generateId });
  const { client, relay } = parts;
  const id = `known-${count + 1}`;
  const start = () => {
    const from = relay.sent.length;
    const args = { ms: 60, value: 'SECRET' };
    const reply = client.api.secure.slow(args, { timeout: 1000 });
    reply.catch(() => {});
    return { reply, sent: () => sealedSince(relay, from).length === 1 };
  };
  const isLeaked = () =>
    relay.received.some((data) => textOf(data).includes('SECRET'));
  return { ...parts, id, start, isLeaked };
};

const plain = (packet) => JSON.stringify(packet);

const FORGED = {
  'packet of an unknown type': (id) => plain({ type: 'x', id }),
  'packet without a type': (id) => plain({ id }),
  'event with an id': (id) => plain({ type: 'event', name: 'x/y', id }),
  callback: (id) => plain({ type: 'callback', id, result: 1 }),
  'stream end': (id) => plain({ type: 'stream', id, status: 'end' }),
  'stream init': (id) => plain({ type: 'stream', id, size: -1 }),
  chunk: (id) => wirePlainChunk(chunkEncode(id, Buffer.from('x'))),
};

for (const name of Object.keys(FORGED)) {
  test(`Attack: a plain ${name} for a sealed call`, async (t) => {
    const { relay, id, start, isLeaked } = await setupKnown(t);
    const { reply, sent } = start();
    await until(sent);
    relay.forge(FORGED[name](id));
    assert.equal(await reply, 'SECRET');
    assert.equal(isLeaked(), false);
  });
}

test('Attack: a plain stream that fails during a sealed call', async (t) => {
  const { server, relay, id, start, isLeaked } = await setupKnown(t);
  const readOne = async (args, context) => {
    const stream = context.getStream(args.id);
    await stream.read();
    await stream.terminate();
  };
  server.register('part', { readOne });
  const chunk = wirePlainChunk(chunkEncode(id, Buffer.from('abcd')));
  relay.forge(plain({ type: 'stream', id, name: 'x', size: 8 }));
  relay.forge(chunk);
  relay.forge(chunk);
  relay.forge(plain({ type: 'stream', id, status: 'end' }));
  const { reply, sent } = start();
  await until(sent);
  const call = { type: 'call', id: 'hop', method: 'part/readOne' };
  relay.forge(plain({ ...call, args: { id } }));
  assert.equal(await reply, 'SECRET');
  assert.equal(isLeaked(), false);
});

const HOP_CALL = { type: 'call', id: 'hop', method: 'open/upload' };

const replyTo = async (relay, id) => {
  const find = () => {
    const texts = relay.received.filter((data) => !isBinary(data));
    return texts.find((data) => data.includes(`"${id}"`));
  };
  await until(() => find() !== undefined);
  return JSON.parse(find());
};

test('Attack: a plain call for a sealed upload', async (t) => {
  const { client, relay } = await setup(t);
  const text = 'protected';
  const writable = client.createStream('u', text.length, { protect: true });
  const { id } = writable;
  writable.write(Buffer.from(text));
  await until(() => relay.sent.some(isBinary));
  relay.forge(plain({ ...HOP_CALL, args: { id } }));
  const { error } = await replyTo(relay, 'hop');
  assert.equal(error.code, 'EPROTECTION');
  const reply = client.api.secure.upload({ id });
  writable.end();
  assert.equal(await reply, text);
});

test('Attack: a plain init and call ahead of a sealed upload', async (t) => {
  const { client, relay } = await setup(t);
  const text = 'protected';
  const held = [];
  relay.outbound = (data) => {
    held.push(data);
    if (!isBinary(data)) return null;
    relay.outbound = helpers.passThrough;
    const { id } = chunkDecode(new Uint8Array(data));
    relay.forge(plain({ type: 'stream', id, name: 'x', size: text.length }));
    relay.forge(plain({ ...HOP_CALL, args: { id } }));
    for (const item of held) relay.forge(item);
    return null;
  };
  const writable = client.createStream('u', text.length, { protect: true });
  const reply = client.api.secure.upload({ id: writable.id });
  writable.write(Buffer.from(text));
  writable.end();
  assert.equal(await reply, text);
  const { error } = await replyTo(relay, 'hop');
  assert.equal(error.code, 'EPROTECTION');
});

test('Attack: a plain upload that ended before a sealed one', async (t) => {
  const { client, relay } = await setup(t);
  const text = 'protected';
  const held = [];
  relay.outbound = (data) => {
    held.push(data);
    if (!isBinary(data)) return null;
    relay.outbound = helpers.passThrough;
    const { id } = chunkDecode(new Uint8Array(data));
    relay.forge(plain({ type: 'stream', id, name: 'x', size: 1 }));
    relay.forge(wirePlainChunk(chunkEncode(id, Buffer.from('z'))));
    relay.forge(plain({ type: 'stream', id, status: 'end' }));
    for (const item of held) relay.forge(item);
    return null;
  };
  const writable = client.createStream('u', text.length, { protect: true });
  const failures = [];
  writable.on('error', (error) => void failures.push(error.message));
  writable.write(Buffer.from(text));
  // Whatever was answered to the plain stream arrives before this reply
  await client.api.secure.echo({ n: 1 });
  assert.deepEqual(failures, []);
  const reply = client.api.secure.upload({ id: writable.id });
  writable.end();
  assert.equal(await reply, text);
});
