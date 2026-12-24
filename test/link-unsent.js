'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const timers = require('node:timers/promises');

const { setTimeout: delay, setImmediate: settle } = timers;

const { ProtectedLink } = require('../lib/link.js');
const { createPolicy } = require('../lib/policy.js');
const { urlHop } = require('../lib/protection.js');
const { EndpointSession } = require('../lib/session.js');
const { createKeys, identityOf } = require('./helpers/sealed.js');
const { until } = require('./helpers/until.js');

const MARK = 1024;
const ENTRY = 'x'.repeat(600);
const HOPS = [urlHop('websocket', 'ws://link.test/')];

// A responder whose transport is full: each write fills it again and
// drain() resolves only when the test lets one more write leave
const createFull = (protection = {}, maxUnsentBytes = MARK) => {
  const channel = {
    written: [],
    events: [],
    drains: [],
    passed: 0,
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
    bytesSent: () => channel.passed,
    deliver: () => {},
    reason: '',
    close: (reason) => {
      channel.closed = true;
      channel.reason = reason;
    },
    pause: () => channel.events.push('pause'),
    resume: () => channel.events.push('resume'),
    hops: () => HOPS,
    audience: () => '',
    change: () => {},
    established: () => {},
    fail: () => {},
  };
  const policy = createPolicy(protection, 'responder');
  const options = { maxUnsentBytes };
  const link = new ProtectedLink(policy, channel, options);
  link.open();
  // Lets one write through: the pump writes the next entry
  channel.release = () => channel.drains.shift()?.();
  return { link, channel };
};

test('Unsent: text counts its bytes in UTF-8', () => {
  const { link, channel } = createFull();
  link.write(ENTRY);
  // 600 characters of two bytes each
  link.write('\u044f'.repeat(600));
  assert.deepEqual(channel.events, ['pause']);
  link.close();
});

test('Unsent: many tiny replies count what they cost', () => {
  const { link, channel } = createFull();
  // The first goes to the transport
  for (let i = 0; i < 4; i++) link.write('x');
  assert.deepEqual(channel.events, []);
  link.write('x');
  assert.deepEqual(channel.events, ['pause']);
  link.close();
});

test('Unsent: a long reply that is being read is progress', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { link, channel } = createFull();
  for (let i = 0; i < 6; i++) link.write(ENTRY);
  assert.deepEqual(channel.events, ['pause']);
  // No write ends, the transport tells of its parts
  for (let i = 0; i < 10; i++) {
    channel.passed += 256;
    t.mock.timers.tick(120_000);
    await settle();
    assert.equal(channel.written.length, 1, 'no alert');
  }
  channel.passed += 255;
  t.mock.timers.tick(120_000);
  await settle();
  assert.equal(JSON.parse(channel.written.at(-1)).code, 'limit');
  link.close();
});

test('Unsent: a peer that never reads is closed', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { link, channel } = createFull();
  for (let i = 0; i < 4; i++) link.write(ENTRY);
  assert.deepEqual(channel.events, ['pause']);
  t.mock.timers.tick(119_999);
  await settle();
  assert.equal(channel.written.length, 1, 'no alert yet');
  t.mock.timers.tick(1);
  await settle();
  const alert = JSON.parse(channel.written.at(-1));
  assert.equal(alert.type, 'metacom:alert');
  assert.equal(alert.code, 'limit');
  assert.equal(channel.closed, false, 'the alert may still leave');
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(channel.closed, true);
  assert.equal(channel.reason, 'The client does not read what waits');
});

test('Unsent: a slow reader is not closed', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { link, channel } = createFull();
  const count = 12;
  for (let i = 0; i < count; i++) link.write(`${i}`.padEnd(600, 'x'));
  assert.deepEqual(channel.events, ['pause']);
  // One entry leaves every 100 s: each restarts the time without progress
  for (let i = 1; i < count; i++) {
    t.mock.timers.tick(100_000);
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
  t.mock.timers.tick(240_000);
  await settle();
  assert.equal(channel.closed, false);
});

test('Unsent: the time counts from the last progress', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const { link, channel } = createFull();
  for (let i = 0; i < 6; i++) link.write(ENTRY);
  t.mock.timers.tick(100_000);
  channel.release();
  await settle();
  t.mock.timers.tick(119_999);
  await settle();
  assert.equal(channel.written.length, 2, 'no alert yet');
  t.mock.timers.tick(1);
  await settle();
  assert.equal(JSON.parse(channel.written.at(-1)).code, 'limit');
});

test('Unsent: small replies taken one by one are too slow', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const mark = 64 * 1024;
  const small = 'x'.repeat(1000);
  // A quarter of the mark, 13 entries with their cost, has to leave in each
  // two minutes
  for (const [period, isClosed] of [
    [5_000, false],
    [14_000, true],
  ]) {
    const { link, channel } = createFull({}, mark);
    for (let i = 0; i < 100; i++) link.write(small);
    for (let time = 0; time < 240_000; time += period) {
      t.mock.timers.tick(period);
      channel.release();
      await settle();
    }
    t.mock.timers.tick(1000);
    await settle();
    assert.equal(channel.closed, isClosed, `one in ${period} ms`);
    link.close();
  }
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

const HELLO = JSON.stringify({ type: 'metacom:hello' });
const CONFIRM = JSON.stringify({ type: 'metacom:confirm' });
const CALL = JSON.stringify({ type: 'call', id: '1', method: 'a/b' });
const UNSUPPORTED = { type: 'metacom:alert', code: 'unsupported' };

const repeat = (count, action) => {
  for (let i = 0; i < count; i++) action();
};

test('Unsent: a stray hello is answered once', () => {
  const { link, channel } = createFull();
  repeat(100, () => link.receive(HELLO));
  repeat(100, () => link.receive(CONFIRM));
  assert.deepEqual(channel.written.map(JSON.parse), [UNSUPPORTED]);
  // The next connection of the link gets its own answer
  link.close();
  link.open();
  link.receive(HELLO);
  assert.equal(channel.written.length, 2);
  link.close();
});

test('Unsent: a late confirm is answered once', async (t) => {
  const { keys } = await createKeys();
  const identity = identityOf(keys);
  const { link, channel } = createFull({ identity, timeout: 1000 });
  const initiator = createPolicy(
    { verify: () => true, protect: ['a'] },
    'initiator',
  );
  const session = new EndpointSession(initiator, 'initiator');
  const hello = await session.start('ws://link.test', '');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  link.receive(JSON.stringify(hello));
  await until(() => channel.written.length === 1);
  t.mock.timers.tick(1000);
  repeat(100, () => link.receive(CONFIRM));
  assert.deepEqual(channel.written.slice(1).map(JSON.parse), [UNSUPPORTED]);
  link.close();
});

test('Unsent: refusals of calls count as unsent', async () => {
  const { keys } = await createKeys();
  const required = { identity: identityOf(keys), session: 'required' };
  const cases = [
    [undefined, (link) => link.refuse('1')],
    [required, (link) => link.receive(CALL)],
  ];
  for (const [protection, refuse] of cases) {
    const { link, channel } = createFull(protection);
    repeat(100, () => refuse(link));
    assert.equal(channel.written.length, 1);
    assert.deepEqual(channel.events, ['pause']);
    channel.release();
    await settle();
    assert.equal(channel.written.length, 2);
    const { id, error } = JSON.parse(channel.written[1]);
    assert.deepEqual([id, error.code], ['1', 'EPROTECTION']);
    link.close();
  }
});
