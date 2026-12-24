'use strict';

const http = require('node:http');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { chunkEncode } = require('../lib/chunks-node.js');
const { startServer } = require('./helpers/server.js');
const sealed = require('./helpers/sealed.js');
const { maskedText, openRaw } = require('./helpers/raw-ws.js');
const { until } = require('./helpers/until.js');

// A name whose conversion to text throws
const CRASH = { type: 'stream', id: 'a', name: { toString: null }, size: 1 };
const CALL = { type: 'call', id: 'c', method: 'test/hello', args: {} };

const startHello = async (t) => {
  const { server, port } = await startServer(t);
  server.register('test', { hello: () => 'hi' });
  return port;
};

test('Server input: a stream name that is no text over WS', async (t) => {
  const port = await startHello(t);
  const client = openRaw(port);
  t.after(() => client.close());
  await client.opened();
  client.send(CRASH);
  const refused = await client.reply('a');
  assert.equal(refused.error.code, 400);
  client.send(CALL);
  assert.equal((await client.reply('c')).result, 'hi');
});

test('Server input: a stream name that is no text over HTTP', async (t) => {
  const port = await startHello(t);
  const res = await fetch(`http://127.0.0.1:${port}/api`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(CRASH),
  });
  assert.equal(res.status, 400);
  const { error } = await res.json();
  assert.equal(error.code, 400);
});

test('Server input: a bad frame sent with the upgrade', async (t) => {
  const port = await startHello(t);
  // RSV bits set: a protocol error
  const head = Buffer.from([0xf1, 0x80, 0, 0, 0, 0]);
  const broken = openRaw(port, { head });
  t.after(() => broken.close());
  await until(() => broken.closed);
  assert.equal(broken.status, 101);
  const close = broken.frames.find((frame) => frame.opcode === 8);
  assert.equal(close.payload.readUInt16BE(0), 1002);
  const client = openRaw(port);
  t.after(() => client.close());
  await client.opened();
  client.send(CALL);
  assert.equal((await client.reply('c')).result, 'hi');
});

test('Server input: a call sent with the upgrade is answered', async (t) => {
  const port = await startHello(t);
  const head = maskedText(JSON.stringify(CALL));
  const client = openRaw(port, { head });
  t.after(() => client.close());
  assert.equal((await client.reply('c')).result, 'hi');
});

test('Server input: a malformed packet is answered with its id', async (t) => {
  const port = await startHello(t);
  const client = openRaw(port);
  t.after(() => client.close());
  await client.opened();
  client.send({ type: 'call', id: 'm' });
  const { error } = await client.reply('m');
  assert.deepEqual(error, { message: 'Packet structure error', code: 500 });
  client.send({ type: 'call', id: 42, method: 'test/hello' });
  const anonymous = await client.reply('');
  assert.equal(anonymous.error.code, 500);
});

test('Server input: a call that cannot be serialized gets 400', async (t) => {
  const port = await startHello(t);
  const url = `http://127.0.0.1:${port}/api/test/hello`;
  const body = '['.repeat(12000) + ']'.repeat(12000);
  const signal = AbortSignal.timeout(3000);
  const res = await fetch(url, { method: 'POST', body, signal });
  assert.equal(res.status, 400);
  const { error } = await res.json();
  assert.deepEqual(error, { code: 400, message: 'Bad Request' });
});

// Methods of a server where a call can start an application session
const startLimited = async (t, options) => {
  const { server, port } = await startServer(t, options);
  server.register('test', {
    size: ({ text }) => text.length,
    enter: (args, { client }) => client.initializeSession('token'),
    leave: (args, { client }) => client.finalizeSession(),
  });
  const client = openRaw(port);
  t.after(() => client.close());
  await client.opened();
  const call = (id, method, args = {}) => {
    client.send({ type: 'call', id, method: `test/${method}`, args });
    return client.reply(id);
  };
  const closeCode = async () => {
    const isClose = ({ opcode }) => opcode === 8;
    await until(() => client.frames.some(isClose));
    return client.frames.find(isClose).payload.readUInt16BE(0);
  };
  return { client, call, closeCode };
};

const TEXT_LIMITS = { maxTextSize: 4096, maxInitialTextSize: 1024 };

test('Server input: a text is limited more before a session', async (t) => {
  const { call, client, closeCode } = await startLimited(t, TEXT_LIMITS);
  const text = 'a'.repeat(2000);
  assert.equal((await call('a', 'enter')).result, true);
  assert.equal((await call('b', 'size', { text })).result, 2000);
  assert.equal((await call('c', 'leave')).result, true);
  client.send({ type: 'call', id: 'd', method: 'test/size', args: { text } });
  assert.equal(await closeCode(), 1009);
});

test('Server input: a text is limited in a session too', async (t) => {
  const { call, client, closeCode } = await startLimited(t, TEXT_LIMITS);
  assert.equal((await call('a', 'enter')).result, true);
  const args = { text: 'a'.repeat(5000) };
  client.send({ type: 'call', id: 'b', method: 'test/size', args });
  assert.equal(await closeCode(), 1009);
});

test('Server input: binary is limited more before a session', async (t) => {
  const options = { maxMessageSize: 4096, maxInitialBinarySize: 1024 };
  const { call, client, closeCode } = await startLimited(t, options);
  const isRefused = ({ error }) => error?.code === 400;
  assert.equal((await call('a', 'enter')).result, true);
  // No stream has it: the message itself is accepted
  client.sendBinary(chunkEncode('x', Buffer.alloc(2000)));
  await until(() => client.messages.some(isRefused));
  assert.equal((await call('b', 'leave')).result, true);
  client.sendBinary(chunkEncode('x', Buffer.alloc(2000)));
  assert.equal(await closeCode(), 1009);
});

test('Server input: an endpoint session raises the text limit', async (t) => {
  const { keys, fingerprint } = await sealed.createKeys();
  const policy = sealed.responder(keys);
  const { port } = await sealed.startServer(t, policy, TEXT_LIMITS);
  const settings = sealed.initiator(fingerprint, { session: 'required' });
  const { client } = sealed.connectRelay(port, settings);
  t.after(() => client.close());
  const text = 'a'.repeat(2000);
  await client.open();
  await client.load('secure');
  const { args } = await client.api.secure.echo({ text });
  assert.equal(args.text, text);
});

test('Server input: the default limits', async (t) => {
  const port = await startHello(t);
  const request = (bytes) => {
    const headers = { 'Content-Length': bytes };
    const path = '/api/test/hello';
    const options = { host: '127.0.0.1', port, path, method: 'POST', headers };
    const req = http.request(options);
    req.on('error', () => {});
    t.after(() => req.destroy());
    req.flushHeaders();
    return req;
  };
  const [res] = await once(request(4 * 1024 * 1024 + 1), 'response');
  res.resume();
  assert.equal(res.statusCode, 413);
});

// Header of a final masked frame, its payload is not sent
const headerOf = (opcode, bytes) => {
  const header = Buffer.alloc(14);
  header[0] = 0x80 | opcode;
  header[1] = 0xff;
  header.writeUInt32BE(bytes, 6);
  return header;
};

// Opcode, whether the client has a session, the limit in bytes
const DEFAULT_SIZES = [
  [1, false, 256 * 1024],
  [2, false, 1024 * 1024],
  [1, true, 4 * 1024 * 1024],
  [2, true, 16 * 1024 * 1024],
];

test('Server input: the default limits of a message', async (t) => {
  for (const [opcode, hasSession, limit] of DEFAULT_SIZES) {
    const fits = await startLimited(t);
    const exceeds = await startLimited(t);
    if (hasSession) {
      await fits.call('a', 'enter');
      await exceeds.call('a', 'enter');
    }
    fits.client.socket.write(headerOf(opcode, limit));
    exceeds.client.socket.write(headerOf(opcode, limit + 1));
    assert.equal(await exceeds.closeCode(), 1009);
    await delay(20);
    const isClose = (frame) => frame.opcode === 8;
    assert.equal(fits.client.frames.some(isClose), false);
  }
});

test('Server input: calls in flight have a limit', async (t) => {
  const { server, port } = await startServer(t, { maxCalls: 2 });
  const waiting = [];
  const wait = () => {
    const { promise, resolve } = Promise.withResolvers();
    waiting.push(resolve);
    return promise;
  };
  server.register('test', { wait, hello: () => 'hi' });
  const client = openRaw(port);
  t.after(() => client.close());
  await client.opened();
  for (const id of ['1', '2']) {
    client.send({ type: 'call', id, method: 'test/wait' });
  }
  await until(() => waiting.length === 2);
  // A cancelled call counts until its handler returns
  client.send({ type: 'cancel', id: '1' });
  client.send(CALL);
  const { error } = await client.reply('c');
  assert.deepEqual(error, { message: 'Too Many Requests', code: 429 });
  const other = openRaw(port);
  t.after(() => other.close());
  await other.opened();
  other.send(CALL);
  assert.equal((await other.reply('c')).result, 'hi');
  waiting[0]('done');
  waiting[1]('done');
  assert.equal((await client.reply('2')).result, 'done');
  client.send({ ...CALL, id: 'd' });
  assert.equal((await client.reply('d')).result, 'hi');
});

const upgradeFrom = async (t, port, origin) => {
  const headers = origin === null ? {} : { Origin: origin };
  const client = openRaw(port, { headers });
  t.after(() => client.close());
  await until(() => client.status !== 0);
  return client;
};

const ORIGIN_CASES = [
  [{ cors: { origin: 'https://a.test' } }, [101, 403, 403, 101]],
  [{ cors: { origin: '*' } }, [101, 101, 101, 101]],
  [{}, [101, 101, 101, 101]],
  [
    { cors: { origin: 'https://a.test' }, origins: ['*'] },
    [101, 101, 101, 101],
  ],
  [{ origins: ['https://B.test:8000'] }, [403, 101, 403, 101]],
  [{ origins: [], websocketPath: '/' }, [403, 403, 403, 101]],
];

test('Server input: origins that may open a WebSocket', async (t) => {
  const origins = ['https://a.test', 'https://b.test:8000', 'null', null];
  for (const [options, statuses] of ORIGIN_CASES) {
    const { port } = await startServer(t, options);
    const seen = [];
    for (const origin of origins) {
      const { status } = await upgradeFrom(t, port, origin);
      seen.push(status);
    }
    assert.deepEqual(seen, statuses, JSON.stringify(options));
  }
  const invalid = [{ origins: 'https://a.test' }, { origins: [''] }];
  for (const options of invalid) {
    await assert.rejects(startServer(t, options), TypeError);
  }
});

test('Server input: a handler sees the origin of its client', async (t) => {
  const { server, port } = await startServer(t);
  const read = (args, { client }) => client.connection.origin;
  server.register('origin', { read });
  const call = { type: 'call', id: 'o', method: 'origin/read' };
  for (const origin of ['https://a.test', null]) {
    const client = await upgradeFrom(t, port, origin);
    client.send(call);
    assert.equal((await client.reply('o')).result, origin ?? '');
  }
});
