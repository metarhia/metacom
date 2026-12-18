'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const timers = require('node:timers/promises');

const { setTimeout: delay, setImmediate: settle } = timers;

const { ProtectedLink } = require('../lib/link.js');
const { createPolicy } = require('../lib/policy.js');
const { urlHop } = require('../lib/protection.js');

const MARK = 1024;
const ENTRY = 'x'.repeat(600);
const HOPS = [urlHop('websocket', 'ws://link.test/')];

// A responder whose transport is full: each write fills it again and
// drain() resolves only when the test lets one more write leave
const createFull = () => {
  const channel = {
    written: [],
    events: [],
    drains: [],
    closed: false,
    duplex: true,
    write: (data) => {
      channel.written.push(data);
      return false;
    },
    drain: () =>
      new Promise((resolve) => {
        channel.drains.push(resolve);
      }),
    deliver: () => {},
    close: () => {
      channel.closed = true;
    },
    pause: () => channel.events.push('pause'),
    resume: () => channel.events.push('resume'),
    hops: () => HOPS,
    audience: () => '',
    change: () => {},
    established: () => {},
    fail: () => {},
  };
  const policy = createPolicy({}, 'responder');
  const options = { maxUnsentBytes: MARK };
  const link = new ProtectedLink(policy, channel, options);
  link.open();
  // Lets one write through: the pump writes the next entry
  channel.release = () => channel.drains.shift()?.();
  return { link, channel };
};

test('Unsent: a peer that never reads is closed', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { link, channel } = createFull();
  for (let i = 0; i < 4; i++) link.write(ENTRY);
  assert.deepEqual(channel.events, ['pause']);
  t.mock.timers.tick(29_999);
  await settle();
  assert.equal(channel.closed, false);
  t.mock.timers.tick(1);
  await settle();
  const alert = JSON.parse(channel.written.at(-1));
  assert.equal(alert.type, 'metacom:alert');
  assert.equal(alert.code, 'limit');
  assert.equal(channel.closed, false, 'the alert may still leave');
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(channel.closed, true);
});

test('Unsent: a slow reader is not closed', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { link, channel } = createFull();
  const count = 12;
  for (let i = 0; i < count; i++) link.write(`${i}`.padEnd(600, 'x'));
  assert.deepEqual(channel.events, ['pause']);
  // One entry leaves every 20 s: each restarts the time without progress
  for (let i = 1; i < count; i++) {
    t.mock.timers.tick(20_000);
    channel.release();
    await settle();
  }
  assert.equal(channel.closed, false);
  assert.deepEqual(channel.events, ['pause', 'resume']);
  const order = channel.written.map((data) => parseInt(data, 10));
  assert.deepEqual(
    order,
    Array.from({ length: count }, (_, i) => i),
  );
  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(channel.closed, false);
});

test('Unsent: the time counts from the last progress', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { link, channel } = createFull();
  for (let i = 0; i < 6; i++) link.write(ENTRY);
  t.mock.timers.tick(20_000);
  channel.release();
  await settle();
  t.mock.timers.tick(29_999);
  await settle();
  assert.equal(channel.written.length, 2, 'no alert yet');
  t.mock.timers.tick(1);
  await settle();
  assert.equal(JSON.parse(channel.written.at(-1)).code, 'limit');
});

test('Unsent: a server stops reading a client that reads late', async (t) => {
  const { startServer } = require('./helpers/server.js');
  const { openRaw } = require('./helpers/raw-ws.js');
  const { until } = require('./helpers/until.js');
  const options = { maxUnsentBytes: 64 * 1024 };
  const { server, port } = await startServer(t, options);
  const sockets = [];
  server.httpServer.on('upgrade', (req, socket) => sockets.push(socket));
  const reply = 'x'.repeat(64 * 1024);
  let invoked = 0;
  server.register('big', {
    get: () => {
      invoked++;
      return reply;
    },
  });
  const client = openRaw(port);
  t.after(() => client.close());
  await client.opened();
  client.socket.pause();
  const count = 400;
  for (let i = 0; i < count; i++) {
    client.send({ type: 'call', id: `${i}`, method: 'big/get', args: {} });
  }
  await until(() => sockets[0].isPaused(), 'Server still reads');
  const before = invoked;
  const late = 100;
  for (let i = count; i < count + late; i++) {
    client.send({ type: 'call', id: `${i}`, method: 'big/get', args: {} });
  }
  await delay(100);
  assert.equal(invoked, before, 'no calls while paused');
  client.socket.resume();
  const total = count + late;
  await until(() => client.messages.length === total);
  const ids = client.messages.map(({ id }) => Number(id));
  assert.deepEqual(
    ids,
    Array.from({ length: total }, (_, i) => i),
  );
  assert.equal(client.closed, false);
});
