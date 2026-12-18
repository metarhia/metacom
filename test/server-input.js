'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { startServer } = require('./helpers/server.js');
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
