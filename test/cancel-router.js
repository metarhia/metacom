'use strict';

const timers = require('node:timers/promises');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { Server, MetacomRouter, Metacom } = require('../metacom.js');
const { logger } = require('./helpers/server.js');
const { RecordingTransport } = require('./helpers/transport.js');
const { until } = require('./helpers/until.js');
const { watcher } = require('./helpers/watcher.js');
const { RtcTarget, localHops } = require('./helpers/rtc.js');

class Port extends RtcTarget {
  hops = localHops;
  packets = [];
  closed = false;
  postMessage(data) {
    this.packets.push(JSON.parse(data));
  }
  // eslint-disable-next-line class-methods-use-this
  start() {}
  close() {
    this.closed = true;
  }
  call(router, id, method, extra = {}) {
    const packet = { type: 'call', id, method, args: {}, ...extra };
    router.receive(this, JSON.stringify(packet));
  }
  cancel(router, id) {
    router.receive(this, JSON.stringify({ type: 'cancel', id }));
  }
  replies(id) {
    return this.packets.filter((packet) => packet.id === id);
  }
}

const createRouter = async (t, options = {}) => {
  Metacom.transport.cancelrouter = RecordingTransport;
  const settings = { url: 'peer', transport: 'cancelrouter', ...options };
  const router = new MetacomRouter(settings);
  t.after(() => {
    router.close();
    delete Metacom.transport.cancelrouter;
  });
  await router.open();
  const upstream = RecordingTransport.last;
  const attach = (id) => {
    const port = new Port();
    router.attach(port, { id });
    return port;
  };
  return { router, upstream, attach };
};

const tick = () => timers.setTimeout(20);

test('Router: a client tells that its port is detached', async (t) => {
  const { router, attach } = await createRouter(t);
  const clients = [];
  const seen = [];
  const run = (args, { client, signal }) => {
    clients.push(client);
    signal.addEventListener('abort', () => void seen.push(client.closed));
    return new Promise(() => {});
  };
  router.register('unit', { run });
  const port = attach('tab');
  port.call(router, '1', 'unit/run');
  await until(() => clients.length === 1);
  const [client] = clients;
  assert.equal(client.closed, false);
  client.on('close', () => void seen.push(client.closed));
  router.detach('tab');
  assert.deepEqual(seen, [true, true]);
  // The same port attached again is another client
  router.attach(port, { id: 'tab' });
  port.call(router, '2', 'unit/run');
  await until(() => clients.length === 2);
  assert.deepEqual([client.closed, clients[1].closed], [true, false]);
});

test('Router: cancel from the port aborts a local handler', async (t) => {
  const { router, attach } = await createRouter(t);
  const { seen, run } = watcher();
  router.register('slow', { run });
  const port = attach('a');
  port.call(router, 'x', 'slow/run');
  await tick();
  assert.equal(seen.contexts[0].signal.aborted, false);
  port.cancel(router, 'x');
  await tick();
  assert.equal(seen.reasons[0].code, 'ECANCELED');
  assert.deepEqual(port.replies('x'), []);
});

test('Router: cancel from another port does not stop the call', async (t) => {
  const { router, attach } = await createRouter(t);
  const { seen, run } = watcher();
  router.register('slow', { run });
  const owner = attach('a');
  const other = attach('b');
  owner.call(router, 'x', 'slow/run', { args: { finish: 100 } });
  await tick();
  other.cancel(router, 'x');
  await tick();
  assert.equal(seen.contexts[0].signal.aborted, false);
  await timers.setTimeout(120);
  assert.equal(owner.replies('x')[0].result, 'finished');
  assert.deepEqual(other.packets, []);
});

test('Router: cancel after the reply sends nothing', async (t) => {
  const { router, upstream, attach } = await createRouter(t);
  const { seen, run } = watcher();
  router.register('slow', { run });
  const port = attach('a');
  port.call(router, 'x', 'slow/run', { args: { finish: 5 } });
  await tick();
  const count = port.packets.length;
  port.cancel(router, 'x');
  port.cancel(router, 'unknown');
  await tick();
  assert.equal(seen.contexts[0].signal.aborted, false);
  assert.equal(port.packets.length, count);
  assert.deepEqual(upstream.ofType('cancel'), []);
});

test('Router: a port that leaves aborts its local handlers', async (t) => {
  const { router, attach } = await createRouter(t);
  const { seen, run } = watcher();
  router.register('slow', { run });
  const port = attach('a');
  port.call(router, 'x', 'slow/run');
  await tick();
  router.detach('a');
  await tick();
  assert.equal(seen.reasons[0].code, 'ECONNRESET');
  assert.deepEqual(port.replies('x'), []);
});

test('Router: close aborts local handlers', async (t) => {
  const { router, attach } = await createRouter(t);
  const { seen, run } = watcher();
  router.register('slow', { run });
  const port = attach('a');
  port.call(router, 'x', 'slow/run');
  await tick();
  router.close();
  await tick();
  assert.equal(seen.reasons[0].code, 'ECONNRESET');
  assert.deepEqual(port.replies('x'), []);
});

test('Router: duplicate call id of a local handler is 409', async (t) => {
  const { router, attach } = await createRouter(t);
  const { seen, run } = watcher();
  router.register('slow', { run });
  const owner = attach('a');
  const other = attach('b');
  owner.call(router, 'x', 'slow/run');
  other.call(router, 'x', 'slow/run');
  await tick();
  assert.equal(seen.contexts.length, 1);
  assert.equal(other.replies('x')[0].error.code, 409);
  owner.cancel(router, 'x');
});

test('Router: call timeout must be a number of 0 or more', async (t) => {
  const { router, upstream, attach } = await createRouter(t);
  const port = attach('a');
  for (const timeout of [-1, '5', null, NaN, 2 ** 31, 1.5]) {
    port.call(router, 'x', 'unit/method', { timeout });
    assert.equal(port.replies('x').at(-1).error.code, 400);
  }
  assert.deepEqual(upstream.ofType('call'), []);
});

test('Router: cancel of a forwarded call goes upstream', async (t) => {
  const { router, upstream, attach } = await createRouter(t);
  const port = attach('a');
  port.call(router, 'x', 'unit/method');
  assert.equal(upstream.ofType('call').length, 1);
  port.cancel(router, 'x');
  assert.deepEqual(upstream.ofType('cancel'), [{ type: 'cancel', id: 'x' }]);
  // A late reply has no route any more
  upstream.reply({ type: 'callback', id: 'x', result: 1 });
  assert.deepEqual(port.replies('x'), []);
});

test('Router: another port cannot cancel a forwarded call', async (t) => {
  const { router, upstream, attach } = await createRouter(t);
  const owner = attach('a');
  const other = attach('b');
  owner.call(router, 'x', 'unit/method');
  other.cancel(router, 'x');
  assert.deepEqual(upstream.ofType('cancel'), []);
  upstream.reply({ type: 'callback', id: 'x', result: 1 });
  assert.equal(owner.replies('x')[0].result, 1);
});

test('Router: cancel after the reply goes nowhere', async (t) => {
  const { router, upstream, attach } = await createRouter(t);
  const port = attach('a');
  port.call(router, 'x', 'unit/method');
  upstream.reply({ type: 'callback', id: 'x', result: 1 });
  const count = port.packets.length;
  port.cancel(router, 'x');
  assert.deepEqual(upstream.ofType('cancel'), []);
  assert.equal(port.packets.length, count);
});

test('Router: a port that leaves cancels its forwarded calls', async (t) => {
  const { router, upstream, attach } = await createRouter(t);
  const gone = attach('a');
  const stays = attach('b');
  gone.call(router, 'x', 'unit/method');
  stays.call(router, 'y', 'unit/method');
  router.detach('a');
  assert.deepEqual(upstream.ofType('cancel'), [{ type: 'cancel', id: 'x' }]);
  upstream.reply({ type: 'callback', id: 'y', result: 2 });
  assert.equal(stays.replies('y')[0].result, 2);
});

test('Router: timeout 0 call outlives the route lifetime', async (t) => {
  const options = { callTimeout: 30, sweepInterval: 10 };
  const { router, upstream, attach } = await createRouter(t, options);
  const port = attach('a');
  port.call(router, 'short', 'unit/method');
  port.call(router, 'long', 'unit/method', { timeout: 0 });
  port.call(router, 'own', 'unit/method', { timeout: 100 });
  const [short, long, own] = upstream.ofType('call');
  assert.equal(short.timeout, undefined);
  assert.equal(long.timeout, 0);
  assert.equal(own.timeout, 100);
  await timers.setTimeout(60);
  upstream.reply({ type: 'callback', id: 'short', result: 1 });
  upstream.reply({ type: 'callback', id: 'long', result: 2 });
  upstream.reply({ type: 'callback', id: 'own', result: 3 });
  assert.deepEqual(port.replies('short'), []);
  assert.equal(port.replies('long')[0].result, 2);
  assert.equal(port.replies('own')[0].result, 3);
});

test('Router: a callTimeout that is no time leaves the default', async (t) => {
  const options = { callTimeout: 300, sweepInterval: 10 };
  const { router, upstream } = await createRouter(t, options);
  const values = [NaN, 'soon', '30000', 0, -1, 1.5, Infinity, 2 ** 40, {}];
  const ports = values.map((callTimeout, i) => {
    const port = new Port();
    router.attach(port, { id: `p${i}`, callTimeout });
    port.call(router, `c${i}`, 'unit/method');
    const expected = { type: 'metacom:stream', id: `d${i}` };
    router.receive(port, JSON.stringify(expected));
    return port;
  });
  await timers.setTimeout(60);
  assert.deepEqual(upstream.ofType('cancel'), [], 'no route expires early');
  assert.ok(ports.every((port) => port.packets.length === 0));
  const count = values.length;
  await until(() => upstream.ofType('cancel').length === count);
  await until(() => ports.every((port) => port.packets.length === 1));
  for (let i = 0; i < count; i++) {
    const terminate = { type: 'stream', id: `d${i}`, status: 'terminate' };
    assert.deepEqual(ports[i].packets, [terminate], String(values[i]));
  }
});

test('Router: a sweepInterval that is no time is not used', async (t) => {
  const createSwept = (sweepInterval) => {
    const state = { sweeps: 0 };
    const getClients = async () => void state.sweeps++;
    const router = new MetacomRouter({ sweepInterval, getClients });
    t.after(() => router.close());
    router.attach(new Port(), { id: 'tab' });
    return state;
  };
  const values = [NaN, 'soon', '1', 0, -1, 1.5, Infinity, 2 ** 40, {}];
  const states = values.map(createSwept);
  const swept = createSwept(5);
  await until(() => swept.sweeps > 3);
  for (let i = 0; i < values.length; i++) {
    assert.equal(states[i].sweeps, 0, String(values[i]));
  }
});

test('Router: no queue rejects an offline call once', async (t) => {
  const { router, attach, upstream } = await createRouter(t, { queueSize: 0 });
  const tab = attach('tab');
  upstream.close();
  tab.call(router, 'offline', 'api/read', { timeout: 0 });
  assert.equal(tab.replies('offline')[0].error.code, 503);
  await upstream.open();
  assert.equal(tab.replies('offline').length, 1);
  assert.deepEqual(upstream.sent, []);
});

test('Router: upstream close answers sent calls with 503', async (t) => {
  const { router, upstream, attach } = await createRouter(t);
  const port = attach('a');
  port.call(router, 'x', 'unit/method');
  upstream.close();
  assert.equal(port.replies('x')[0].error.code, 503);
  // The route is gone: a reply after reconnect is not delivered
  upstream.active = true;
  upstream.reply({ type: 'callback', id: 'x', result: 1 });
  assert.equal(port.replies('x').length, 1);
});

test('Router: calls queued while offline wait for the upstream', async (t) => {
  const { router, upstream, attach } = await createRouter(t);
  const port = attach('a');
  upstream.close();
  port.call(router, 'x', 'unit/method');
  port.call(router, 'gone', 'unit/method');
  port.cancel(router, 'gone');
  assert.deepEqual(port.packets, []);
  upstream.active = true;
  upstream.emit('open');
  await tick();
  const calls = upstream.ofType('call').map((packet) => packet.id);
  assert.deepEqual(calls, ['x']);
  assert.deepEqual(upstream.ofType('cancel'), []);
  upstream.reply({ type: 'callback', id: 'x', result: 1 });
  assert.equal(port.replies('x')[0].result, 1);
});

test('Router: a call queued during restore is not answered 503', async (t) => {
  const gate = Promise.withResolvers();
  const restore = () => gate.promise;
  const { router, upstream, attach } = await createRouter(t, { restore });
  const port = attach('a');
  // Session is being restored: the call is queued, not written
  port.call(router, 'x', 'unit/method');
  assert.deepEqual(upstream.ofType('call'), []);
  upstream.close();
  assert.deepEqual(port.packets, []);
  upstream.active = true;
  upstream.emit('open');
  gate.resolve();
  await tick();
  // It runs after the reconnect, so its reply reaches the tab
  assert.deepEqual(
    upstream.ofType('call').map((p) => p.id),
    ['x'],
  );
  upstream.reply({ type: 'callback', id: 'x', result: 1 });
  assert.equal(port.replies('x')[0].result, 1);
  assert.equal(port.replies('x').length, 1);
});

test('Router: restore queued call cancelled never runs', async (t) => {
  const gate = Promise.withResolvers();
  const restore = () => gate.promise;
  const { router, upstream, attach } = await createRouter(t, { restore });
  const port = attach('a');
  port.call(router, 'x', 'unit/method');
  port.call(router, 'y', 'unit/method');
  port.cancel(router, 'x');
  gate.resolve();
  await tick();
  assert.deepEqual(
    upstream.ofType('call').map((p) => p.id),
    ['y'],
  );
  assert.deepEqual(upstream.ofType('cancel'), []);
});

test('Router: written call after restore gets 503 on close', async (t) => {
  const gate = Promise.withResolvers();
  const restore = () => gate.promise;
  const { router, upstream, attach } = await createRouter(t, { restore });
  const port = attach('a');
  port.call(router, 'queued', 'unit/method');
  gate.resolve();
  await tick();
  port.call(router, 'written', 'unit/method');
  assert.deepEqual(
    upstream.ofType('call').map((p) => p.id),
    ['queued', 'written'],
  );
  upstream.close();
  assert.equal(port.replies('queued')[0].error.code, 503);
  assert.equal(port.replies('written')[0].error.code, 503);
});

test('Router: HTTP upstream gets the abort of a tab', async (t) => {
  const options = { host: '127.0.0.1', port: 0, protocol: 'http' };
  const server = new Server(
    { console: logger },
    { ...options, timeouts: { bind: 50 } },
  );
  const { seen, run } = watcher();
  server.register('slow', { run });
  await server.listen();
  t.after(() => server.close());
  const { port: serverPort } = server.httpServer.address();
  const url = `http://127.0.0.1:${serverPort}/api`;
  const router = new MetacomRouter({ url });
  t.after(() => router.close());
  await router.open();
  const port = new Port();
  router.attach(port, { id: 'a' });
  const other = new Port();
  router.attach(other, { id: 'b' });
  port.call(router, 'x', 'slow/run');
  await until(() => seen.contexts.length === 1);
  other.cancel(router, 'x');
  await timers.setTimeout(50);
  assert.equal(seen.contexts[0].signal.aborted, false);
  port.cancel(router, 'x');
  await until(() => seen.reasons.length === 1);
  assert.equal(seen.contexts[0].signal.aborted, true);
  assert.equal(seen.reasons[0].code, 'ECONNRESET');
  assert.deepEqual(port.packets, []);
  assert.deepEqual(other.packets, []);
});

test('Router: port call cannot take the id of an upstream call', async (t) => {
  const generateId = () => 'own';
  const { router, upstream, attach } = await createRouter(t, { generateId });
  const port = attach('a');
  // The router makes a call of its own, as a handler does with context.server
  const own = router.server.load('unit');
  own.catch(() => {});
  assert.equal(upstream.ofType('call').length, 1);
  port.call(router, 'own', 'unit/method');
  assert.equal(port.replies('own')[0].error.code, 409);
  assert.equal(upstream.ofType('call').length, 1);
  // The cancel of the port must not stop the call of the router
  port.cancel(router, 'own');
  assert.deepEqual(upstream.ofType('cancel'), []);
  upstream.reply({ type: 'callback', id: 'own', result: { unit: {} } });
  await own;
  port.call(router, 'own', 'unit/method');
  assert.equal(upstream.ofType('call').length, 2);
});

test('Router: sweep cancels expired forwarded calls upstream', async (t) => {
  const options = { callTimeout: 20, sweepInterval: 10 };
  const { router, upstream, attach } = await createRouter(t, options);
  const port = attach('a');
  port.call(router, 'x', 'unit/method');
  port.call(router, 'long', 'unit/method', { timeout: 0 });
  port.call(router, 'i', 'system/introspect', { args: ['unit'] });
  await timers.setTimeout(80);
  const cancels = upstream.ofType('cancel');
  assert.deepEqual(cancels, [{ type: 'cancel', id: 'x' }]);
  upstream.reply({ type: 'callback', id: 'x', result: 1 });
  assert.deepEqual(port.replies('x'), []);
});

test('Router: close aborts the calls of a port with an empty id', async (t) => {
  const { router, upstream } = await createRouter(t);
  const { seen, run } = watcher();
  router.register('slow', { run });
  const port = new Port();
  router.attach(port, { id: '' });
  port.call(router, 'x', 'slow/run');
  port.call(router, 'y', 'unit/method');
  await tick();
  router.close();
  await tick();
  assert.equal(seen.reasons[0].code, 'ECONNRESET');
  assert.equal(port.closed, true);
  assert.deepEqual(upstream.ofType('cancel'), [{ type: 'cancel', id: 'y' }]);
  assert.deepEqual(port.packets, []);
});
