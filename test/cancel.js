'use strict';

const timers = require('node:timers/promises');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { Metacom } = require('../metacom.js');
const { noop, logger, startServer } = require('./helpers/server.js');
const { RecordingTransport } = require('./helpers/transport.js');
const { until } = require('./helpers/until.js');

// Ids are predictable, so tests can address calls with raw packets
const sequence = (prefix) => {
  let count = 0;
  return () => `${prefix}${++count}`;
};

const connect = async (t, port, options = {}) => {
  const url = `ws://127.0.0.1:${port}/`;
  const generateId = sequence('c');
  const client = await Metacom.connect(url, { generateId, ...options });
  t.after(() => client.close());
  return client;
};

// Handler that records its context and waits until the call is aborted
const watcher = () => {
  const seen = { contexts: [], replies: [], reasons: [] };
  const run = async (args, context) => {
    seen.contexts.push(context);
    const { client, signal } = context;
    const send = client.send.bind(client);
    const error = client.error.bind(client);
    client.send = (packet, options) => {
      seen.replies.push(packet);
      send(packet, options);
    };
    client.error = (code, options) => {
      seen.replies.push({ code, ...options });
      error(code, options);
    };
    await new Promise((resolve) => {
      signal.addEventListener('abort', resolve, { once: true });
      if (args?.finish) setTimeout(resolve, args.finish);
    });
    seen.reasons.push(signal.reason);
    return 'finished';
  };
  return { seen, run };
};

test('Cancel: WebSocket abort stops the handler without a reply', async (t) => {
  const { server, port } = await startServer(t);
  const { seen, run } = watcher();
  server.register('slow', { run });
  const client = await connect(t, port);
  await client.load('slow');
  const controller = new AbortController();
  const call = client.api.slow.run({}, { signal: controller.signal });
  await until(() => seen.contexts.length > 0, 'Handler not started');
  assert.equal(seen.contexts.length, 1);
  controller.abort(new Error('stop it'));
  await assert.rejects(call, { message: 'stop it' });
  await until(() => seen.reasons.length > 0, 'Reason not recorded');
  assert.equal(seen.reasons.length, 1);
  assert.equal(seen.reasons[0].code, 'ECANCELED');
  assert.equal(seen.contexts[0].signal.aborted, true);
  assert.deepEqual(seen.replies, []);
  assert.equal(seen.contexts[0].client.calls.size, 0);
});

test('Cancel: timer rejects with ETIMEOUT and cancels the call', async (t) => {
  const { server, port } = await startServer(t);
  const { seen, run } = watcher();
  server.register('slow', { run });
  const client = await connect(t, port);
  await client.load('slow');
  const call = client.api.slow.run({}, { timeout: 30 });
  await assert.rejects(call, { code: 'ETIMEOUT', message: 'Request timeout' });
  await until(() => seen.reasons.length > 0, 'Reason not recorded');
  assert.equal(seen.reasons[0].code, 'ECANCELED');
  assert.deepEqual(seen.replies, []);
});

test('Cancel: signal aborted before the call sends nothing', async (t) => {
  const { server, port } = await startServer(t);
  const { seen, run } = watcher();
  server.register('slow', { run });
  const client = await connect(t, port);
  await client.load('slow');
  const reason = new Error('already');
  const signal = AbortSignal.abort(reason);
  await assert.rejects(client.api.slow.run({}, { signal }), reason);
  await timers.setTimeout(20);
  assert.equal(seen.contexts.length, 0);
});

test('Cancel: call options are validated', async (t) => {
  const { server, port } = await startServer(t);
  server.register('slow', { run: () => 1 });
  const client = await connect(t, port);
  await client.load('slow');
  const invalid = [{ timeout: 0 }, { timeout: -1 }, { timeout: Infinity }];
  invalid.push({ timeout: '5' }, { timeout: NaN }, { signal: {} });
  // Longer timers fire at once, a fractional one is not a timeout
  invalid.push({ timeout: 2 ** 31 }, { timeout: Number.MAX_SAFE_INTEGER });
  invalid.push({ timeout: 1.5 });
  for (const options of invalid) {
    await assert.rejects(client.api.slow.run({}, options), TypeError);
  }
  const controller = new AbortController();
  const options = { timeout: 0, signal: controller.signal };
  assert.equal(await client.api.slow.run({}, options), 1);
  assert.equal(await client.api.slow.run({}, { timeout: 2 ** 31 - 1 }), 1);
});

test('Cancel: a call with timeout 0 ends with the link', async (t) => {
  const { server, port } = await startServer(t);
  const { seen, run } = watcher();
  server.register('slow', { run });
  const client = await connect(t, port, { callTimeout: 20 });
  await client.load('slow');
  const { signal } = new AbortController();
  const call = client.api.slow.run({}, { timeout: 0, signal });
  const failed = assert.rejects(call, { code: 'ECONNRESET' });
  await until(() => seen.contexts.length > 0, 'Handler not started');
  await timers.setTimeout(80);
  assert.equal(seen.reasons.length, 0);
  client.close();
  await failed;
});

test('Cancel: a refused HTTP request ends its call', async (t) => {
  const { server, port } = await startServer(t, { maxBodySize: 256 });
  const { seen, run } = watcher();
  server.register('slow', { run });
  const client = await Metacom.connect(`http://127.0.0.1:${port}/api`);
  t.after(() => client.close());
  const errors = [];
  client.on('error', (error) => void errors.push(error));
  const { signal } = new AbortController();
  const options = { timeout: 0, signal };
  const call = (args) => client.call('slow', 'run', args, options);
  const long = call({ text: 'x'.repeat(512) });
  await assert.rejects(long, { code: 413, message: 'Payload Too Large' });
  const failed = assert.rejects(call({}), { code: 503 });
  await until(() => seen.contexts.length > 0, 'Handler not started');
  await Promise.all([server.close(), failed]);
  assert.deepEqual(errors, []);
});

test('Cancel: timeout 0 has no timer, the signal ends it', async (t) => {
  const { server, port } = await startServer(t);
  const { seen, run } = watcher();
  server.register('slow', { run });
  const client = await connect(t, port, { callTimeout: 20 });
  await client.load('slow');
  const controller = new AbortController();
  const options = { timeout: 0, signal: controller.signal };
  const call = client.api.slow.run({}, options);
  call.catch(noop);
  await until(() => seen.contexts.length > 0, 'Handler not started');
  await timers.setTimeout(80);
  assert.equal(seen.reasons.length, 0);
  controller.abort();
  await assert.rejects(call, { name: 'AbortError' });
  await until(() => seen.reasons.length > 0, 'Reason not recorded');
  assert.equal(seen.reasons[0].code, 'ECANCELED');
});

test('Cancel: late cancel after the reply changes nothing', async (t) => {
  const { server, port } = await startServer(t);
  const { seen, run } = watcher();
  server.register('slow', { run });
  const client = await connect(t, port);
  await client.load('slow');
  assert.equal(await client.api.slow.run({ finish: 10 }), 'finished');
  const [context] = seen.contexts;
  const replies = seen.replies.length;
  client.send({ type: 'cancel', id: 'c2' });
  client.send({ type: 'cancel', id: 'unknown' });
  await timers.setTimeout(30);
  assert.equal(context.signal.aborted, false);
  assert.equal(seen.replies.length, replies);
});

test('Cancel: another client cannot cancel the call', async (t) => {
  const { server, port } = await startServer(t);
  const { seen, run } = watcher();
  server.register('slow', { run });
  const owner = await connect(t, port);
  const other = await connect(t, port);
  await owner.load('slow');
  const call = owner.api.slow.run({ finish: 150 });
  await until(() => seen.contexts.length > 0, 'Handler not started');
  // Both clients number their calls the same way
  other.send({ type: 'cancel', id: 'c2' });
  other.send({ type: 'cancel', id: 'c1' });
  await timers.setTimeout(30);
  assert.equal(seen.contexts[0].signal.aborted, false);
  assert.equal(await call, 'finished');
  assert.equal(seen.replies.length, 1);
});

test('Cancel: duplicate active call id is answered 409', async (t) => {
  const { server, port } = await startServer(t);
  const { seen, run } = watcher();
  server.register('slow', { run });
  const client = await connect(t, port);
  const errors = [];
  client.on('error', (error) => errors.push(error));
  const call = { type: 'call', id: 'dup', method: 'slow/run', args: {} };
  client.send(call);
  await until(() => seen.contexts.length > 0, 'Handler not started');
  client.send(call);
  await until(() => seen.replies.length > 0, 'Reply not recorded');
  assert.equal(seen.contexts.length, 1);
  assert.equal(seen.contexts[0].client.calls.size, 1);
  client.send({ type: 'cancel', id: 'dup' });
  await until(() => seen.contexts[0].client.calls.size === 0, 'Not done');
  assert.equal(seen.contexts[0].client.calls.size, 0);
  assert.equal(seen.replies.length, 1);
  assert.equal(seen.replies[0].code, 409);
});

test('Cancel: connection close aborts handlers with ECONNRESET', async (t) => {
  const { server, port } = await startServer(t);
  const { seen, run } = watcher();
  server.register('slow', { run });
  const client = await connect(t, port);
  await client.load('slow');
  const call = client.api.slow.run();
  await until(() => seen.contexts.length > 0, 'Handler not started');
  const [context] = seen.contexts;
  client.close();
  await assert.rejects(call, { code: 'ECONNRESET' });
  await until(() => seen.reasons.length > 0, 'Reason not recorded');
  assert.equal(seen.reasons[0].code, 'ECONNRESET');
  assert.equal(context.signal.aborted, true);
  assert.deepEqual(seen.replies, []);
});

test('Cancel: server side close rejects written calls', async (t) => {
  const { server, port } = await startServer(t);
  const { seen, run } = watcher();
  server.register('slow', { run });
  const client = await connect(t, port);
  await client.load('slow');
  const call = client.api.slow.run();
  await until(() => seen.contexts.length > 0, 'Handler not started');
  seen.contexts[0].client.close();
  await assert.rejects(call, { code: 'ECONNRESET' });
  await until(() => seen.reasons.length > 0, 'Reason not recorded');
  assert.equal(seen.reasons[0].code, 'ECONNRESET');
});

test('Cancel: call waiting in enter() never runs after a cancel', async (t) => {
  const events = [];
  let release = null;
  const gate = new Promise((resolve) => void (release = resolve));
  const procedure = {
    access: 'public',
    enter: async () => {
      events.push('enter');
      await gate;
    },
    leave: () => void events.push('leave'),
    invoke: () => void events.push('invoke'),
  };
  const getMethod = (unit, version, name) =>
    unit === 'queued' && name === 'run' ? procedure : null;
  const { port } = await startServer(t, {}, { console: logger, getMethod });
  const client = await connect(t, port);
  const errors = [];
  client.on('error', (error) => errors.push(error));
  const call = { type: 'call', id: 'queued', method: 'queued/run', args: {} };
  client.send(call);
  client.send({ type: 'cancel', id: 'queued' });
  await until(() => events.includes('enter'), 'enter not called');
  release();
  await until(() => events.includes('leave'), 'leave not called');
  await timers.setTimeout(30);
  assert.deepEqual(events, ['enter', 'leave']);
  assert.deepEqual(errors, []);
});

test('Cancel: wrapped host signal follows the original', async (t) => {
  const seen = [];
  let started = false;
  const procedure = {
    access: 'public',
    enter: async () => {},
    leave: () => {},
    invoke: async (context) => {
      started = true;
      const own = new AbortController();
      const wrapped = AbortSignal.any([context.signal, own.signal]);
      await new Promise((resolve) => {
        wrapped.addEventListener('abort', resolve, { once: true });
      });
      seen.push(wrapped.reason);
    },
  };
  const getMethod = () => procedure;
  const { port } = await startServer(t, {}, { console: logger, getMethod });
  const client = await connect(t, port);
  const call = { type: 'call', id: 'w', method: 'a/b', args: {} };
  client.send(call);
  await until(() => started, 'Handler not started');
  client.send({ type: 'cancel', id: 'w' });
  await until(() => seen.length > 0, 'Reason not recorded');
  assert.equal(seen[0].code, 'ECANCELED');
});

test('Cancel: HTTP abort stops the handler without a reply', async (t) => {
  const { server, port } = await startServer(t);
  const { seen, run } = watcher();
  server.register('slow', { run });
  const url = `http://127.0.0.1:${port}/api`;
  const client = await Metacom.connect(url, { generateId: sequence('h') });
  t.after(() => client.close());
  await client.load('slow');
  const controller = new AbortController();
  const call = client.api.slow.run({}, { signal: controller.signal });
  await until(() => seen.contexts.length > 0, 'Handler not started');
  assert.equal(seen.contexts.length, 1);
  controller.abort();
  await assert.rejects(call, { name: 'AbortError' });
  await until(() => seen.reasons.length > 0, 'Reason not recorded');
  assert.equal(seen.reasons.length, 1);
  assert.equal(seen.contexts[0].signal.aborted, true);
  assert.deepEqual(seen.replies, []);
  assert.equal(await client.api.slow.run({ finish: 5 }), 'finished');
});

const createOffline = async (t, options = {}) => {
  Metacom.transport.offline = RecordingTransport;
  const generateId = sequence('o');
  const settings = { transport: 'offline', queueSize: 10, generateId };
  const client = Metacom.create('offline', { ...settings, ...options });
  t.after(() => {
    client.close();
    delete Metacom.transport.offline;
  });
  await client.open();
  const transport = RecordingTransport.last;
  return { client, transport };
};

test('Cancel: abort while serializing sends nothing', async (t) => {
  const { client, transport } = await createOffline(t);
  for (const timeout of [1000, 0]) {
    const controller = new AbortController();
    const reason = new Error('cancel from toJSON');
    const args = { toJSON: () => controller.abort(reason) };
    const options = { signal: controller.signal, timeout };
    const call = client.call('slow', 'run', args, options);
    assert.deepEqual(transport.sent, []);
    await assert.rejects(call, (error) => error === reason);
  }
});

// Introspection answers, then the transport goes offline
const loadOffline = async ({ client, transport }) => {
  const loading = client.load('unit');
  await until(() => transport.sent.length > 0, 'Call not sent');
  const [packet] = transport.sent;
  const result = { unit: { run: {} } };
  const reply = { type: 'callback', id: packet.id, result };
  transport.emit('message', JSON.stringify(reply));
  await loading;
  transport.sent.length = 0;
};

test('Cancel: no queue rejects an offline call immediately', async (t) => {
  const offline = await createOffline(t, { queueSize: 0 });
  await loadOffline(offline);
  const { client, transport } = offline;
  transport.close();
  const { signal } = new AbortController();
  const call = client.api.unit.run({}, { signal, timeout: 0 });
  assert.equal(client.pending('o2'), false);
  assert.equal(client.queued('o2'), false);
  await assert.rejects(call, { code: 503 });
  await client.open();
  assert.deepEqual(transport.sent, []);
});

test('Cancel: written call cancel sends one cancel packet', async (t) => {
  const offline = await createOffline(t);
  await loadOffline(offline);
  const { client, transport } = offline;
  const controller = new AbortController();
  const call = client.api.unit.run({}, { signal: controller.signal });
  call.catch(noop);
  await until(() => transport.sent.length > 0, 'Call not sent');
  assert.equal(transport.sent.length, 1);
  assert.equal(transport.sent[0].type, 'call');
  assert.equal('timeout' in transport.sent[0], false);
  controller.abort();
  await assert.rejects(call);
  assert.deepEqual(transport.sent[1], { type: 'cancel', id: 'o2' });
  // Reply of the cancelled call is dropped silently
  const errors = [];
  client.on('error', (error) => errors.push(error));
  const reply = { type: 'callback', id: 'o2', result: 1 };
  transport.emit('message', JSON.stringify(reply));
  assert.deepEqual(errors, []);
});

test('Cancel: call packet carries timeout only when passed', async (t) => {
  const offline = await createOffline(t);
  await loadOffline(offline);
  const { client, transport } = offline;
  client.api.unit.run({}, { timeout: 1000 }).catch(noop);
  await until(() => transport.sent.length > 0, 'Call not sent');
  assert.equal(transport.sent[0].timeout, 1000);
});

test('Cancel: queued call leaves the queue and is never sent', async (t) => {
  const offline = await createOffline(t);
  await loadOffline(offline);
  const { client, transport } = offline;
  transport.close();
  const controller = new AbortController();
  const queued = client.api.unit.run({}, { signal: controller.signal });
  const kept = client.api.unit.run({ keep: true });
  queued.catch(noop);
  controller.abort();
  await assert.rejects(queued);
  transport.active = true;
  transport.emit('open');
  await until(() => transport.sent.length > 0, 'Call not sent');
  await timers.setTimeout(10);
  const calls = transport.sent.filter((packet) => packet.type === 'call');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, { keep: true });
  assert.equal(
    transport.sent.some((p) => p.type === 'cancel'),
    false,
  );
  transport.emit(
    'message',
    JSON.stringify({ type: 'callback', id: calls[0].id, result: 7 }),
  );
  assert.equal(await kept, 7);
});

test('Cancel: transport close rejects written calls only', async (t) => {
  const offline = await createOffline(t);
  await loadOffline(offline);
  const { client, transport } = offline;
  const written = client.api.unit.run({ written: true });
  written.catch(noop);
  await until(() => transport.sent.length > 0, 'Call not sent');
  transport.close();
  await assert.rejects(written, { code: 'ECONNRESET' });
  const queued = client.api.unit.run({ queued: true });
  transport.active = true;
  transport.emit('open');
  const isQueued = (packet) => packet.args?.queued;
  await until(() => transport.sent.some(isQueued), 'Call not sent');
  const calls = transport.sent.filter(isQueued);
  assert.equal(calls.length, 1);
  transport.emit(
    'message',
    JSON.stringify({ type: 'callback', id: calls[0].id, result: 3 }),
  );
  assert.equal(await queued, 3);
});

test('Cancel: queued timeout 0 call outlives the queue timeout', async (t) => {
  const offline = await createOffline(t, { callTimeout: 20 });
  await loadOffline(offline);
  const { client, transport } = offline;
  transport.close();
  const controller = new AbortController();
  const options = { timeout: 0, signal: controller.signal };
  const forever = client.api.unit.run({ forever: true }, options);
  const normal = client.api.unit.run({ normal: true });
  await assert.rejects(normal, { code: 'ETIMEOUT' });
  await timers.setTimeout(40);
  transport.active = true;
  transport.emit('open');
  await until(() => transport.sent.length > 0, 'Call not sent');
  await timers.setTimeout(10);
  const calls = transport.sent.filter((packet) => packet.type === 'call');
  assert.deepEqual(
    calls.map((packet) => packet.args),
    [{ forever: true }],
  );
  transport.emit(
    'message',
    JSON.stringify({ type: 'callback', id: calls[0].id, result: 5 }),
  );
  assert.equal(await forever, 5);
});

test('Cancel: close rejects every pending call with ECONNRESET', async (t) => {
  const offline = await createOffline(t);
  await loadOffline(offline);
  const { client, transport } = offline;
  const written = client.api.unit.run({});
  transport.close();
  await assert.rejects(written, { code: 'ECONNRESET' });
  const queued = client.api.unit.run({});
  client.close();
  await assert.rejects(queued, { code: 'ECONNRESET' });
});

test('Cancel: HTTP cancel packet is answered 400 at once', async (t) => {
  const { port } = await startServer(t);
  const url = `http://127.0.0.1:${port}/api`;
  const body = JSON.stringify({ type: 'cancel', id: 'x' });
  const start = Date.now();
  const response = await fetch(url, { method: 'POST', body });
  const packet = await response.json();
  assert.equal(response.status, 400);
  assert.deepEqual(packet, {
    type: 'callback',
    id: 'x',
    error: { message: 'Bad Request', code: 400 },
  });
  assert.ok(Date.now() - start < 1000);
});

test('Queue: one failed write rejects its call only', async (t) => {
  const { client, transport } = await createOffline(t);
  const write = transport.write.bind(transport);
  transport.write = (data) => {
    if (data.includes('broken')) throw new RangeError('Too large');
    write(data);
  };
  transport.close();
  const { signal } = new AbortController();
  const options = { signal, timeout: 0 };
  const call = (name) => client.call('unit', name, {}, options);
  const first = call('first');
  const broken = call('broken');
  const last = call('last');
  await client.open();
  await assert.rejects(broken, { message: 'Too large' });
  const calls = transport.sent.filter(({ type }) => type === 'call');
  const names = calls.map(({ method }) => method);
  assert.deepEqual(names, ['unit/first', 'unit/last'], 'in order, once');
  for (const { id } of calls) {
    const reply = { type: 'callback', id, result: id };
    transport.emit('message', JSON.stringify(reply));
  }
  const results = await Promise.all([first, last]);
  assert.deepEqual(
    results,
    calls.map(({ id }) => id),
  );
});

test('Queue: a failed restore refuses what waited for it', async (t) => {
  const failure = new Error('No session');
  const gates = [];
  const restore = () => {
    const gate = Promise.withResolvers();
    gates.push(gate);
    return gate.promise;
  };
  const { client, transport } = await createOffline(t, { restore });
  const errors = [];
  client.on('error', (error) => errors.push(error));
  const refused = [];
  client.setProxy({ refuse: (id, error) => refused.push([id, error.code]) });
  gates[0].resolve();
  transport.close();
  const { signal } = new AbortController();
  const own = client.call('unit', 'run', {}, { signal, timeout: 0 });
  assert.equal(client.deliver('{}', 0, 'routed'), true);
  assert.equal(client.deliver('{}', 0, 'routed'), false, 'already queued');
  await client.open();
  gates[1].reject(failure);
  await assert.rejects(own, { code: 503 });
  assert.deepEqual(refused, [['routed', 503]]);
  assert.deepEqual(errors, [failure]);
  assert.deepEqual(transport.sent, []);
});

test('Queue: a call for uploads does not wait for a connection', async (t) => {
  const { client, transport } = await createOffline(t);
  await assert.rejects(client.call('unit', 'run', {}, { streams: [''] }), {
    name: 'TypeError',
  });
  transport.close();
  const call = client.call('unit', 'run', {}, { streams: ['s'] });
  await assert.rejects(call, { code: 503 });
  await client.open();
  assert.deepEqual(transport.sent, []);
});
