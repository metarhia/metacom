'use strict';

const vm = require('node:vm');
const timers = require('node:timers/promises');
const { test } = require('node:test');
const assert = require('node:assert');

class MockWebSocket {
  static OPEN = 1;
  readyState = 0;
  bufferedAmount = 0;
  static last = null;
  static autoOpen = true;
  static respond = null;

  constructor() {
    MockWebSocket.last = this;
    this.sent = [];
    this.listeners = new Map();
    if (MockWebSocket.autoOpen) queueMicrotask(() => this.open());
  }

  addEventListener(type, listener) {
    const listeners = this.listeners.get(type);
    if (listeners) listeners.push(listener);
    else this.listeners.set(type, [listener]);
  }

  removeEventListener(type, listener) {
    const listeners = this.listeners.get(type) || [];
    const index = listeners.indexOf(listener);
    if (index !== -1) listeners.splice(index, 1);
  }

  emit(type, payload) {
    const listeners = this.listeners.get(type) || [];
    for (const listener of listeners) listener(payload);
  }

  open() {
    this.readyState = MockWebSocket.OPEN;
    this.emit('open');
  }

  dispatchMessage(data) {
    this.emit('message', { data });
  }

  send(data) {
    this.sent.push(data);
    const { respond } = MockWebSocket;
    if (respond) queueMicrotask(() => respond(this, data));
  }

  close() {
    this.readyState = 3;
    this.emit('close');
  }
}

globalThis.WebSocket = MockWebSocket;

const { Metacom } = require('../lib/metacom.js');
const { MetacomProxy } = require('../lib/proxy.js');
const { ClientEventTransport } = require('../lib/client.js');
const { coded } = require('./helpers/server.js');
const { createEnvironment } = require('./helpers/worker.js');
const { RtcTarget, localHops } = require('./helpers/rtc.js');
const { until } = require('./helpers/until.js');

const HOST = 'localhost:8020';
const URL = `ws://${HOST}`;
const DELIVERY_MS = 30;
const RECONNECT_MS = 40;

const createContainer = () => {
  const listeners = new Map();
  return {
    controller: null,
    addEventListener(type, listener) {
      listeners.set(type, listener);
    },
    removeEventListener(type) {
      listeners.delete(type);
    },
    dispatch(type, event) {
      const listener = listeners.get(type);
      if (listener) listener(event);
    },
  };
};

const createWorker = (environment, id, container = null) => {
  const postMessage = (data) => {
    if (container) container.dispatch('message', { data });
  };
  const source = { id, postMessage };
  return {
    environment,
    types: [],
    postMessage(data, ports = []) {
      this.types.push(data.type);
      this.environment.dispatch({ data, ports, source });
    },
  };
};

const createTab = (environment, id, options = {}) => {
  const worker = createWorker(environment, id);
  const transport = new ClientEventTransport(URL);
  const tabOptions = { worker, callTimeout: 300, ...options };
  return new Metacom(URL, transport, tabOptions);
};

const restartWorker = async (t, worker) => {
  const environment = createEnvironment(HOST);
  globalThis.self = environment;
  const proxy = new MetacomProxy({ reconnectTimeout: RECONNECT_MS });
  t.after(() => void proxy.close());
  await proxy.open();
  worker.environment = environment;
  return proxy;
};

const INTROSPECT = 'system/introspect';

const introspect = (units) => {
  if (!units.includes('test')) return {};
  return { test: { echo: {} } };
};

const echoServer = (socket, data) => {
  const packet = JSON.parse(data);
  if (packet.type !== 'call') return;
  const { id, method, args } = packet;
  const result = method === INTROSPECT ? introspect(args) : args;
  socket.dispatchMessage(JSON.stringify({ type: 'callback', id, result }));
};

const getCalls = (socket) => {
  const packets = socket.sent.filter((data) => data.startsWith('{'));
  const calls = packets.map((data) => JSON.parse(data));
  return calls.filter((packet) => packet.method !== INTROSPECT);
};

const getPackets = (socket, type) => {
  const packets = socket.sent.filter((data) => data.startsWith('{'));
  return packets.map((data) => JSON.parse(data)).filter((p) => p.type === type);
};

const setup = async (t, options = {}) => {
  const environment = createEnvironment(HOST);
  globalThis.self = environment;
  MockWebSocket.autoOpen = true;
  MockWebSocket.respond = echoServer;
  const proxyOptions = { reconnectTimeout: RECONNECT_MS, ...options };
  const { offline = false } = options;
  if (offline) MockWebSocket.autoOpen = false;
  const proxy = new MetacomProxy(proxyOptions);
  const tabs = [];
  const connect = async (id, tabOptions) => {
    const tab = createTab(environment, id, tabOptions);
    tabs.push(tab);
    await tab.open();
    return tab;
  };
  t.after(() => {
    for (const tab of tabs) tab.close();
    proxy.close();
    MockWebSocket.autoOpen = true;
    MockWebSocket.respond = null;
    delete globalThis.self;
  });
  if (!offline) await proxy.open();
  return { environment, proxy, connect };
};

const goOffline = async () => {
  MockWebSocket.autoOpen = false;
  const previous = MockWebSocket.last;
  previous.close();
  await timers.setTimeout(RECONNECT_MS * 2);
  assert.notStrictEqual(MockWebSocket.last, previous);
  return MockWebSocket.last;
};

test('MetacomProxy: throws when not in Service Worker context', () => {
  delete globalThis.self;
  assert.throws(
    () => new MetacomProxy(),
    /MetacomProxy must run in ServiceWorker context/,
  );
});

test('worker startup extends the connect event', async (t) => {
  const startup = Promise.withResolvers();
  const ready = () => startup.promise;
  const { environment } = await setup(t, { ready });
  const channel = new MessageChannel();
  t.after(() => channel.port2.close());
  const messages = [];
  channel.port2.on('message', (event) => messages.push(event.type));
  let lifetime;
  environment.dispatch({
    data: { type: 'metacom:connect', id: 'waiting' },
    source: { id: 'waiting' },
    ports: [channel.port1],
    waitUntil: (task) => {
      lifetime = task;
    },
  });
  assert.ok(lifetime instanceof Promise);
  await timers.setImmediate();
  assert.deepEqual(messages, []);
  startup.resolve();
  await lifetime;
  await timers.setTimeout(DELIVERY_MS);
  assert.equal(messages[0], 'metacom:ready');
});

test('MetacomProxy: control messages online and offline', async (t) => {
  const { environment } = await setup(t);
  const calls = [];
  const { online, offline } = Metacom;
  Metacom.online = () => calls.push('online');
  Metacom.offline = () => calls.push('offline');
  environment.dispatch({ data: { type: 'metacom:online' } });
  environment.dispatch({ data: { type: 'metacom:offline' } });
  environment.dispatch({ data: { type: 'updateCache' } });
  environment.dispatch({ data: 'text' });
  Metacom.online = online;
  Metacom.offline = offline;
  assert.deepStrictEqual(calls, ['online', 'offline']);
});

test('MetacomProxy: routes callbacks to calling tab', async (t) => {
  const { connect } = await setup(t);
  const tab1 = await connect('tab1');
  const tab2 = await connect('tab2');
  await tab1.load('test');
  await tab2.load('test');
  const results = await Promise.all([
    tab1.api.test.echo({ from: 1 }),
    tab2.api.test.echo({ from: 2 }),
    tab1.api.test.echo({ from: 3 }),
  ]);
  assert.deepStrictEqual(results, [{ from: 1 }, { from: 2 }, { from: 3 }]);
});

test('MetacomProxy: uses custom id generator of the tab', async (t) => {
  const { connect } = await setup(t);
  let counter = 0;
  const generateId = () => `tab1-${++counter}`;
  const tab = await connect('tab1', { generateId });
  await tab.load('test');
  await tab.api.test.echo({});
  const packets = MockWebSocket.last.sent.map((data) => JSON.parse(data));
  const ids = packets.map((packet) => packet.id);
  assert.deepStrictEqual(ids, ['tab1-1', 'tab1-2']);
});

test('MetacomProxy: broadcasts server events to all tabs', async (t) => {
  const { connect } = await setup(t);
  const tab1 = await connect('tab1');
  const tab2 = await connect('tab2');
  await tab1.load('test');
  await tab2.load('test');
  const received = [];
  tab1.api.test.on('ping', (data) => received.push({ tab: 1, data }));
  tab2.api.test.on('ping', (data) => received.push({ tab: 2, data }));
  const event = { type: 'event', name: 'test/ping', data: { ping: true } };
  MockWebSocket.last.dispatchMessage(JSON.stringify(event));
  await timers.setTimeout(DELIVERY_MS);
  const ordered = received.toSorted((a, b) => a.tab - b.tab);
  assert.deepStrictEqual(ordered, [
    { tab: 1, data: { ping: true } },
    { tab: 2, data: { ping: true } },
  ]);
});

test('MetacomProxy: drops callback with unknown id', async (t) => {
  const { proxy, connect } = await setup(t);
  const tab = await connect('tab1');
  const errors = [];
  tab.on('error', (error) => errors.push(error));
  proxy.on('error', (error) => errors.push(error));
  const callback = { type: 'callback', id: 'unknown', result: {} };
  MockWebSocket.last.dispatchMessage(JSON.stringify(callback));
  await timers.setTimeout(DELIVERY_MS);
  assert.deepStrictEqual(errors, []);
});

test('MetacomProxy: rejects invalid packet from tab', async (t) => {
  const { connect } = await setup(t);
  const tab = await connect('tab1');
  const errors = [];
  tab.on('error', (error) => errors.push(error.message));
  const sentBefore = MockWebSocket.last.sent.length;
  tab.write('not json');
  tab.send({ type: 'unknown', id: 'id1' });
  await timers.setTimeout(DELIVERY_MS);
  assert.strictEqual(MockWebSocket.last.sent.length, sentBefore);
  assert.deepStrictEqual(errors, ['Packet structure error']);
});

test('MetacomProxy: other tabs get status past a broken port', async (t) => {
  const { environment, proxy, connect } = await setup(t);
  const { port1, port2 } = new MessageChannel();
  t.after(() => port2.close());
  proxy.attach(port1, { id: 'broken' });
  const failure = new Error('Port closed');
  t.mock.method(port1, 'postMessage', () => {
    throw failure;
  });
  const errors = [];
  proxy.on('error', (error) => void errors.push(error));
  environment.dispatch({ data: { type: 'metacom:ping', id: 'broken' } });
  const tab = await connect('tab1');
  const statuses = [];
  tab.on('status', ({ connected }) => statuses.push(connected));
  const socket = await goOffline();
  socket.open();
  await timers.setTimeout(DELIVERY_MS);
  assert.deepStrictEqual(statuses, [false, true]);
  assert.deepStrictEqual(errors, [failure, failure, failure]);
  assert.strictEqual(tab.active, true);
});

test('MetacomProxy: reports status change once', async (t) => {
  const { connect } = await setup(t);
  const tab = await connect('tab1');
  const statuses = [];
  tab.on('status', ({ connected }) => statuses.push(connected));
  const socket = await goOffline();
  socket.emit('error');
  socket.emit('close');
  await timers.setTimeout(RECONNECT_MS * 2);
  assert.notStrictEqual(MockWebSocket.last, socket);
  MockWebSocket.last.open();
  await timers.setTimeout(DELIVERY_MS);
  assert.deepStrictEqual(statuses, [false, true]);
});

test('MetacomProxy: queues calls while offline', async (t) => {
  const { connect } = await setup(t);
  const tab = await connect('tab1');
  await tab.load('test');
  const socket = await goOffline();
  const first = tab.api.test.echo({ order: 1 });
  const second = tab.api.test.echo({ order: 2 });
  await timers.setTimeout(DELIVERY_MS);
  assert.strictEqual(socket.sent.length, 0);
  socket.open();
  assert.deepStrictEqual(await first, { order: 1 });
  assert.deepStrictEqual(await second, { order: 2 });
  const orders = getCalls(socket).map((packet) => packet.args.order);
  assert.deepStrictEqual(orders, [1, 2]);
});

test('MetacomProxy: restores session before queue flush', async (t) => {
  const restore = async (server) => {
    await timers.setTimeout(DELIVERY_MS);
    server.write('"restore"');
  };
  const { connect } = await setup(t, { restore });
  const tab = await connect('tab1');
  await tab.load('test');
  const socket = await goOffline();
  const queued = tab.api.test.echo({ order: 1 });
  await timers.setTimeout(DELIVERY_MS);
  socket.open();
  const during = tab.api.test.echo({ order: 2 });
  await Promise.all([queued, during]);
  assert.strictEqual(socket.sent[0], '"restore"');
  const orders = getCalls(socket).map((packet) => packet.args.order);
  assert.deepStrictEqual(orders, [1, 2]);
});

test('MetacomProxy: rejects new call when queue is full', async (t) => {
  const { connect } = await setup(t, { queueSize: 1 });
  const tab = await connect('tab1');
  await tab.load('test');
  const socket = await goOffline();
  const first = tab.api.test.echo({ order: 1 });
  const second = tab.api.test.echo({ order: 2 });
  await assert.rejects(second, (error) => error.code === 503);
  socket.open();
  assert.deepStrictEqual(await first, { order: 1 });
});

test('MetacomProxy: drops expired calls on flush', async (t) => {
  const callTimeout = 50;
  const { connect } = await setup(t);
  const tab = await connect('tab1', { callTimeout });
  await tab.load('test');
  const socket = await goOffline();
  const expired = tab.api.test.echo({ order: 1 });
  await assert.rejects(expired, new Error('Request timeout'));
  // Queue deadline starts when the proxy receives the call
  await timers.setTimeout(callTimeout);
  const fresh = tab.api.test.echo({ order: 2 });
  socket.open();
  assert.deepStrictEqual(await fresh, { order: 2 });
  const orders = getCalls(socket).map((packet) => packet.args.order);
  assert.deepStrictEqual(orders, [2]);
});

test('MetacomProxy: answers stream packets with 503 offline', async (t) => {
  const { connect } = await setup(t);
  const tab = await connect('tab1');
  const socket = await goOffline();
  const stream = tab.createStream('file', 4);
  const failure = stream.toPromise('error');
  stream.write(new Uint8Array([1, 2, 3, 4]));
  const error = await failure;
  assert.strictEqual(error.code, 503);
  assert.strictEqual(socket.sent.length, 0);
});

test('MetacomProxy: local unit is handled in the worker', async (t) => {
  const { proxy, connect } = await setup(t);
  proxy.register('local', {
    sum: async ({ a, b }) => a + b,
    deny: async () => {
      const error = new Error('Denied');
      error.code = 403;
      throw error;
    },
    crash: async () => {
      throw new Error('Crashed');
    },
  });
  const tab = await connect('tab1');
  await tab.load('local');
  const socket = MockWebSocket.last;
  assert.strictEqual(await tab.api.local.sum({ a: 2, b: 3 }), 5);
  const { deny, crash } = tab.api.local;
  await assert.rejects(deny(), { message: 'Denied', code: 403 });
  await assert.rejects(crash(), { message: 'Crashed', code: 500 });
  assert.deepStrictEqual(getCalls(socket), []);
});

test('MetacomProxy: local method shadows server method', async (t) => {
  const { proxy, connect } = await setup(t);
  proxy.register('test', { echo: async () => 'local' });
  proxy.register('test', { extra: async () => 'extra' });
  const tab = await connect('tab1');
  await tab.load('test');
  assert.strictEqual(await tab.api.test.echo({ a: 1 }), 'local');
  assert.strictEqual(await tab.api.test.extra(), 'extra');
  assert.deepStrictEqual(getCalls(MockWebSocket.last), []);
});

test('MetacomProxy: merges local and server methods', async (t) => {
  const { proxy, connect } = await setup(t);
  proxy.register('test', { extra: async () => 'extra' });
  const tab = await connect('tab1');
  await tab.load('test', 'missing');
  assert.deepStrictEqual(await tab.api.test.echo({ a: 1 }), { a: 1 });
  assert.strictEqual(await tab.api.test.extra(), 'extra');
  assert.strictEqual(tab.api.missing, undefined);
});

test('MetacomProxy: local handler context', async (t) => {
  const { proxy, connect } = await setup(t);
  proxy.register('local', {
    reply: async (args, context) => void context.emit('local/own', args),
    share: async (args, context) => void context.broadcast('local/other', args),
    notify: async (args) => void proxy.broadcast('local/all', args),
    relay: async (args, context) => context.server.api.test.echo(args),
  });
  await proxy.server.load('test');
  const tab1 = await connect('tab1');
  const tab2 = await connect('tab2');
  await tab1.load('local');
  await tab2.load('local');
  const received = [];
  const listen = (tab, name) => {
    const events = ['own', 'other', 'all'];
    for (const event of events) {
      tab.api.local.on(event, () => received.push(`${name}:${event}`));
    }
  };
  listen(tab1, 'tab1');
  listen(tab2, 'tab2');
  await tab1.api.local.reply({});
  await tab1.api.local.share({});
  await tab1.api.local.notify({});
  assert.deepStrictEqual(await tab1.api.local.relay({ a: 1 }), { a: 1 });
  await timers.setTimeout(DELIVERY_MS);
  const expected = ['tab1:all', 'tab1:own', 'tab2:all', 'tab2:other'];
  assert.deepStrictEqual(received.toSorted(), expected);
});

test('MetacomProxy: keeps the mark of what arrived sealed', async (t) => {
  const { proxy } = await setup(t);
  const marks = [];
  const read = async (args, context) => void marks.push(context.sealed);
  proxy.register('local', { read });
  const port = new RtcTarget();
  const noop = () => {};
  Object.assign(port, { hops: localHops, postMessage: noop });
  Object.assign(port, { start: noop, close: noop });
  proxy.attach(port, { id: 'port' });
  const call = { type: 'call', method: 'local/read', args: {} };
  port.dispatch('message', { data: JSON.stringify({ ...call, id: '1' }) });
  const data = JSON.stringify({ ...call, id: '2' });
  port.dispatch('message', { data, sealed: true });
  await until(() => marks.length === 2);
  assert.deepStrictEqual(marks, [false, true]);
});

test('MetacomProxy: offline load is extended when online', async (t) => {
  const { proxy, connect } = await setup(t, { offline: true });
  proxy.register('local', { sum: async ({ a, b }) => a + b });
  const tab = await connect('tab1');
  const loading = tab.load('local', 'test');
  await timers.setTimeout(DELIVERY_MS);
  assert.strictEqual(tab.api.local, undefined);
  MockWebSocket.last.close();
  await loading;
  assert.strictEqual(await tab.api.local.sum({ a: 1, b: 1 }), 2);
  assert.strictEqual(tab.api.test, undefined);
  const events = [];
  const unit = tab.api.local;
  unit.on('changed', (data) => events.push(data));
  await timers.setTimeout(RECONNECT_MS * 2);
  MockWebSocket.last.open();
  await timers.setTimeout(DELIVERY_MS);
  assert.deepStrictEqual(await tab.api.test.echo({ a: 1 }), { a: 1 });
  assert.strictEqual(tab.api.local, unit);
  proxy.broadcast('local/changed', { ok: true });
  await timers.setTimeout(DELIVERY_MS);
  assert.deepStrictEqual(events, [{ ok: true }]);
});

test('MetacomProxy: offline load uses cached interface', async (t) => {
  const { connect } = await setup(t);
  const tab1 = await connect('tab1');
  await tab1.load('test');
  await goOffline();
  const tab2 = await connect('tab2');
  await tab2.load('test');
  assert.strictEqual(typeof tab2.api.test.echo, 'function');
});

test('ClientEventTransport: open fails without worker answer', async () => {
  const worker = { postMessage() {} };
  const transport = new ClientEventTransport(URL);
  const opening = transport.open({ worker, handshakeTimeout: 30 });
  await assert.rejects(opening, /handshake timeout/);
  assert.strictEqual(transport.active, false);
  transport.close();
  transport.close();
});

test('ClientEventTransport: close during handshake', async () => {
  const worker = { postMessage() {} };
  const transport = new ClientEventTransport(URL);
  const opening = transport.open({ worker });
  transport.close();
  await assert.rejects(opening, /Connection closed/);
});

test('ClientEventTransport: a failed write clears the handshake', async (t) => {
  const { environment } = await setup(t);
  const worker = createWorker(environment, 'tab1');
  const transport = new ClientEventTransport(URL);
  t.after(() => transport.close());
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(
    worker,
    'postMessage',
    () => {
      throw new Error('Worker gone');
    },
    { times: 1 },
  );
  await assert.rejects(transport.open({ worker }), /Worker gone/);
  await transport.open({ worker });
  t.mock.timers.tick(5000);
  assert.strictEqual(transport.active, true);
});

test('ClientEventTransport: pagehide preserves packet order', async (t) => {
  const { environment, proxy } = await setup(t);
  const window = createContainer();
  const previousWindow = globalThis.window;
  globalThis.window = window;
  t.after(() => {
    globalThis.window = previousWindow;
  });
  const worker = createWorker(environment, 'tab1');
  const transport = new ClientEventTransport(URL);
  t.after(() => transport.close());
  await transport.open({ worker });
  const socket = MockWebSocket.last;
  const disconnected = new Promise((resolve) => {
    proxy.once('disconnect', () => resolve(getCalls(socket)));
  });
  const packet = {
    type: 'call',
    id: 'leave-1',
    method: 'call/leave',
    args: { call: 'room', endpoint: 'peer:tab1' },
  };
  transport.send(packet);
  const schedule = t.mock.method(globalThis, 'setTimeout', () => {
    assert.fail('pagehide must send disconnect synchronously');
  });
  window.dispatch('pagehide', {});
  schedule.mock.restore();
  assert.strictEqual(transport.active, false);
  assert.deepStrictEqual(worker.types, ['metacom:connect']);
  assert.deepStrictEqual(await disconnected, [packet]);
});

test('ClientEventTransport: pagehide without port uses worker', async (t) => {
  const { environment, proxy } = await setup(t);
  const window = createContainer();
  const previousWindow = globalThis.window;
  globalThis.window = window;
  t.after(() => {
    globalThis.window = previousWindow;
  });
  const listener = t.mock.method(window, 'addEventListener');
  const container = createContainer();
  const worker = createWorker(environment, 'tab1', container);
  const transport = new ClientEventTransport(URL);
  t.after(() => transport.close());
  let tabId = '';
  proxy.once('connect', (id) => {
    tabId = id;
  });
  await transport.open({ worker, container });
  const onPageHide = listener.mock.calls[0].arguments[1];
  container.dispatch('message', { data: { type: 'metacom:reset' } });
  assert.strictEqual(transport.active, false);
  assert.ok(proxy.port(tabId));
  onPageHide();
  assert.strictEqual(proxy.port(tabId), undefined);
  assert.deepStrictEqual(worker.types, [
    'metacom:connect',
    'metacom:disconnect',
  ]);
});

test('MetacomProxy: a failed heartbeat drops the worker port', async (t) => {
  const { environment, connect } = await setup(t);
  const worker = createWorker(environment, 'tab1');
  t.mock.timers.enable({ apis: ['setInterval'] });
  const tab = await connect('tab1', { worker, pingInterval: 20 });
  const failure = new Error('Worker gone');
  worker.postMessage = () => {
    throw failure;
  };
  const errors = [];
  tab.on('error', (error) => void errors.push(error));
  t.mock.timers.tick(20);
  assert.strictEqual(tab.active, false);
  assert.deepStrictEqual(errors, [failure]);
});

test('MetacomProxy: heartbeat keeps tab connected', async (t) => {
  const { environment, connect } = await setup(t);
  const worker = createWorker(environment, 'tab1');
  const timing = { pingInterval: 20, pongTimeout: 40 };
  const tab = await connect('tab1', { worker, ...timing });
  let closed = false;
  tab.on('close', () => {
    closed = true;
  });
  await timers.setTimeout(150);
  const pings = worker.types.filter((type) => type === 'metacom:ping');
  assert.ok(pings.length >= 3);
  assert.strictEqual(closed, false);
  assert.strictEqual(tab.active, true);
});

test('MetacomProxy: tab reconnects after worker restart', async (t) => {
  const { environment, connect } = await setup(t);
  const worker = createWorker(environment, 'tab1');
  const timing = { pingInterval: 20, pongTimeout: 40, reconnectTimeout: 30 };
  const tab = await connect('tab1', { worker, ...timing });
  await tab.load('test');
  const events = [];
  tab.on('close', () => events.push('close'));
  tab.on('open', () => events.push('open'));
  const restarted = await restartWorker(t, worker);
  const connected = new Promise((resolve) => {
    restarted.once('connect', resolve);
  });
  await connected;
  await timers.setTimeout(DELIVERY_MS);
  assert.deepStrictEqual(events, ['close', 'open']);
  assert.deepStrictEqual(await tab.api.test.echo({ a: 1 }), { a: 1 });
});

test('MetacomProxy: restarted worker resets tab at once', async (t) => {
  const { environment, connect } = await setup(t);
  const container = createContainer();
  const worker = createWorker(environment, 'tab1', container);
  const timing = { pingInterval: 20, pongTimeout: 5000, reconnectTimeout: 30 };
  const tab = await connect('tab1', { worker, container, ...timing });
  const events = [];
  tab.on('close', () => events.push('close'));
  tab.on('open', () => events.push('open'));
  await restartWorker(t, worker);
  await timers.setTimeout(150);
  assert.deepStrictEqual(events, ['close', 'open']);
});

test('MetacomProxy: tab follows new controller', async (t) => {
  const { environment, connect } = await setup(t);
  const container = createContainer();
  const worker = createWorker(environment, 'tab1', container);
  const tab = await connect('tab1', {
    worker,
    container,
    reconnectTimeout: 30,
  });
  const controller = createWorker(environment, 'tab1', container);
  const restarted = await restartWorker(t, controller);
  const connected = new Promise((resolve) => {
    restarted.once('connect', resolve);
  });
  container.controller = controller;
  container.dispatch('controllerchange', {});
  await connected;
  await timers.setTimeout(DELIVERY_MS);
  assert.strictEqual(tab.active, true);
  assert.ok(controller.types.includes('metacom:connect'));
});

test('MetacomProxy: tab keeps port when claimed by its worker', async (t) => {
  const { environment, connect } = await setup(t);
  const container = createContainer();
  const worker = createWorker(environment, 'tab1', container);
  const tab = await connect('tab1', { worker, container });
  let closed = false;
  tab.on('close', () => {
    closed = true;
  });
  container.controller = worker;
  container.dispatch('controllerchange', {});
  container.controller = null;
  container.dispatch('controllerchange', {});
  assert.strictEqual(closed, false);
  assert.strictEqual(tab.active, true);
});

test('MetacomProxy: emits connect and disconnect', async (t) => {
  const { proxy, connect } = await setup(t);
  const events = [];
  proxy.on('connect', (id) => events.push(`connect:${typeof id}`));
  proxy.on('disconnect', (id) => events.push(`disconnect:${typeof id}`));
  const tab = await connect('tab1');
  const disconnected = new Promise((resolve) => {
    proxy.once('disconnect', resolve);
  });
  tab.close();
  tab.close();
  await disconnected;
  assert.deepStrictEqual(events, ['connect:string', 'disconnect:string']);
});

test('MetacomProxy: reconnected tab replaces its port', async (t) => {
  const { environment, proxy, connect } = await setup(t);
  const container = createContainer();
  const worker = createWorker(environment, 'tab1', container);
  const tab = await connect('tab1', {
    worker,
    container,
    reconnectTimeout: 30,
  });
  await tab.load('test');
  const events = [];
  proxy.on('connect', () => events.push('connect'));
  proxy.on('disconnect', () => events.push('disconnect'));
  container.dispatch('message', { data: { type: 'metacom:reset' } });
  await timers.setTimeout(100);
  assert.deepStrictEqual(events, ['disconnect', 'connect']);
  const received = [];
  tab.api.test.on('ping', (data) => received.push(data));
  proxy.broadcast('test/ping', { ping: true });
  await timers.setTimeout(DELIVERY_MS);
  assert.deepStrictEqual(received, [{ ping: true }]);
});

test('MetacomProxy: removes closed tab and its routes', async (t) => {
  const { environment, proxy, connect } = await setup(t, { sweepInterval: 30 });
  const tab1 = await connect('tab1');
  const tab2 = await connect('tab2');
  await tab2.load('test');
  const stream = tab1.createStream('file', 8);
  await until(() => getPackets(MockWebSocket.last, 'stream').length === 1);
  const disconnected = [];
  proxy.on('disconnect', (id) => disconnected.push(id));
  environment.clients = { matchAll: async () => [{ id: 'tab2' }] };
  await until(() => disconnected.length > 0);
  assert.strictEqual(disconnected.length, 1);
  const terminate = { type: 'stream', id: stream.id, status: 'terminate' };
  const sent = MockWebSocket.last.sent.at(-1);
  assert.deepStrictEqual(JSON.parse(sent), terminate);
  assert.deepStrictEqual(await tab2.api.test.echo({ a: 1 }), { a: 1 });
});

test('MetacomProxy: load waits for the first connection', async (t) => {
  const { connect } = await setup(t, { offline: true });
  const tab = await connect('tab1');
  const loading = tab.load('test');
  await timers.setTimeout(DELIVERY_MS);
  MockWebSocket.last.open();
  await loading;
  assert.deepStrictEqual(await tab.api.test.echo({ a: 1 }), { a: 1 });
});

test('Metacom.create: callers share one Metacom over worker', () => {
  const worker = { postMessage() {} };
  const first = Metacom.create(URL, { worker });
  const second = Metacom.create(URL, { worker, callTimeout: 100 });
  ClientEventTransport.instance = null;
  assert.strictEqual(first, second);
});

// Server that never answers calls of the test unit, others as echo
const silentServer = (socket, data) => {
  const packet = JSON.parse(data);
  if (packet.method === 'test/echo') return;
  echoServer(socket, data);
};

test('MetacomProxy: tab abort cancels the call on the server', async (t) => {
  const { connect } = await setup(t);
  const tab = await connect('tab1');
  await tab.load('test');
  MockWebSocket.respond = silentServer;
  const controller = new AbortController();
  const call = tab.api.test.echo({ order: 1 }, { signal: controller.signal });
  await timers.setTimeout(DELIVERY_MS);
  const [packet] = getCalls(MockWebSocket.last);
  assert.equal(getPackets(MockWebSocket.last, 'cancel').length, 0);
  controller.abort();
  await assert.rejects(call, { name: 'AbortError' });
  await timers.setTimeout(DELIVERY_MS);
  const cancels = getPackets(MockWebSocket.last, 'cancel');
  assert.deepStrictEqual(cancels, [{ type: 'cancel', id: packet.id }]);
});

test('MetacomProxy: another tab cannot cancel the call', async (t) => {
  const { connect } = await setup(t);
  const owner = await connect('tab1');
  const other = await connect('tab2');
  await owner.load('test');
  MockWebSocket.respond = silentServer;
  const call = owner.api.test.echo({ order: 1 });
  call.catch(() => {});
  await timers.setTimeout(DELIVERY_MS);
  const [packet] = getCalls(MockWebSocket.last);
  other.send({ type: 'cancel', id: packet.id });
  await timers.setTimeout(DELIVERY_MS);
  assert.equal(getPackets(MockWebSocket.last, 'cancel').length, 0);
  const reply = { type: 'callback', id: packet.id, result: 'late' };
  MockWebSocket.last.dispatchMessage(JSON.stringify(reply));
  assert.strictEqual(await call, 'late');
});

test('MetacomProxy: timeout 0 call outlives the route lifetime', async (t) => {
  const callTimeout = 40;
  const { connect } = await setup(t, { callTimeout, sweepInterval: 10 });
  const tab = await connect('tab1', { callTimeout });
  await tab.load('test');
  MockWebSocket.respond = silentServer;
  const controller = new AbortController();
  const options = { timeout: 0, signal: controller.signal };
  const call = tab.api.test.echo({ order: 1 }, options);
  const short = tab.api.test.echo({ order: 2 });
  await assert.rejects(short, { code: 'ETIMEOUT' });
  await timers.setTimeout(callTimeout * 3);
  const calls = getCalls(MockWebSocket.last);
  assert.strictEqual(calls[0].timeout, 0);
  const reply = { type: 'callback', id: calls[0].id, result: 'long' };
  MockWebSocket.last.dispatchMessage(JSON.stringify(reply));
  assert.strictEqual(await call, 'long');
});

test('MetacomProxy: upstream close answers sent calls 503', async (t) => {
  const { connect } = await setup(t);
  const tab = await connect('tab1');
  await tab.load('test');
  MockWebSocket.respond = silentServer;
  const call = tab.api.test.echo({ order: 1 });
  await timers.setTimeout(DELIVERY_MS);
  MockWebSocket.last.close();
  await assert.rejects(call, { code: 503 });
});

test('MetacomProxy: a closed tab cancels its calls upstream', async (t) => {
  const { connect } = await setup(t);
  const tab = await connect('tab1');
  await tab.load('test');
  MockWebSocket.respond = silentServer;
  const call = tab.api.test.echo({ order: 1 });
  call.catch(() => {});
  await timers.setTimeout(DELIVERY_MS);
  const [packet] = getCalls(MockWebSocket.last);
  tab.close();
  await timers.setTimeout(DELIVERY_MS);
  const cancels = getPackets(MockWebSocket.last, 'cancel');
  assert.deepStrictEqual(cancels, [{ type: 'cancel', id: packet.id }]);
});

test('MetacomProxy: a returned Error fails the call', async (t) => {
  const { proxy, connect } = await setup(t);
  proxy.register('local', {
    refuse: async () => coded('Not allowed', 403),
    plain: async () => new Error('Returned'),
    foreign: async () => vm.runInNewContext('new TypeError("Not here")'),
    data: async () => ({ constructor: { name: 'Error' }, message: 'text' }),
    slow: async () => {
      throw coded('Too slow', 'ETIMEOUT');
    },
  });
  const tab = await connect('tab1');
  await tab.load('local');
  const { refuse, plain, slow, foreign, data } = tab.api.local;
  await assert.rejects(foreign(), { message: 'Not here', code: 500 });
  assert.equal((await data()).message, 'text');
  await assert.rejects(refuse(), { message: 'Not allowed', code: 403 });
  await assert.rejects(plain(), { message: 'Returned', code: 500 });
  await assert.rejects(slow(), { message: 'Too slow', code: 408 });
});
