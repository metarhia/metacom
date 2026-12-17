'use strict';

const vm = require('node:vm');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { once } = require('node:events');
const { setTimeout: setTimeoutPromise } = require('node:timers/promises');
const { MessageChannel, Worker } = require('node:worker_threads');
const { DomainError } = require('metautil');
const { watcher } = require('./helpers/watcher.js');
const { MetacomPeer } = require('../lib/peer.js');
const { MetacomError, isMetacomError } = require('../lib/utils.js');

const createPair = (options = {}) => {
  const { port1, port2 } = new MessageChannel();
  const left = new MetacomPeer({ port: port1, ...options });
  const right = new MetacomPeer({ port: port2, ...options });
  return { left, right };
};

const openPair = async (options) => {
  const pair = createPair(options);
  await pair.left.open();
  await pair.right.open();
  return pair;
};

const wait = (ms) => setTimeoutPromise(ms);

test('Port: calls both ways at the same time', async () => {
  const { left, right } = await openPair();
  left.register('a', { twice: async (n) => n * 2 });
  right.register('b', { inc: async (n) => n + 1 });
  const results = await Promise.all([
    left.call('b', 'inc', 1),
    right.call('a', 'twice', 5),
  ]);
  assert.deepEqual(results, [2, 10]);
  await left.close();
  await right.close();
});

test('Port: abort from a getter prevents dispatch', async (t) => {
  const { left, right } = await openPair();
  t.after(() => left.close());
  t.after(() => right.close());
  const run = t.mock.fn(() => true);
  right.register('test', { run, check: () => run.mock.callCount() });
  const controller = new AbortController();
  const reason = new Error('cancel from getter');
  const args = {
    get value() {
      controller.abort(reason);
      return 1;
    },
  };
  const options = { signal: controller.signal, timeout: 0 };
  const call = left.call('test', 'run', args, options);
  await assert.rejects(call, (error) => error === reason);
  assert.equal(await left.call('test', 'check'), 0);
});

test('Port: events both ways, subscribe and unsubscribe', async () => {
  const { left, right } = await openPair();
  const got = [];
  const onReady = (data) => got.push(['right', data]);
  right.subscribe('thread', 'ready', onReady);
  left.subscribe('thread', 'ready', (data) => got.push(['left', data]));
  left.send('thread', 'ready', 1);
  right.send('thread', 'ready', 2);
  await wait(20);
  assert.deepEqual(got.toSorted(), [
    ['left', 2],
    ['right', 1],
  ]);
  right.unsubscribe('thread', 'ready', onReady);
  left.send('thread', 'ready', 3);
  await wait(20);
  assert.equal(got.length, 2);
  await left.close();
  await right.close();
});

test('Port: context.peer.send from a served method', async () => {
  const { left, right } = await openPair();
  right.register('svc', {
    start: async (args, context) => {
      context.peer.send('svc', 'started', args);
      return true;
    },
  });
  const events = [];
  left.subscribe('svc', 'started', (data) => events.push(data));
  assert.equal(await left.call('svc', 'start', { n: 1 }), true);
  await wait(20);
  assert.deepEqual(events, [{ n: 1 }]);
  await left.close();
  await right.close();
});

test('Port: structured types survive a call and a result', async () => {
  const { left, right } = await openPair();
  right.register('echo', { run: async (args) => args });
  const value = {
    date: new Date(1700000000000),
    map: new Map([['k', { x: 1 }]]),
    set: new Set([1, 2]),
    missing: undefined,
    bytes: new Uint8Array([1, 2, 3]),
    nested: { list: [{ deep: new Date(0) }] },
  };
  const result = await left.call('echo', 'run', value);
  assert.deepEqual(result, value);
  assert.ok(result.date instanceof Date);
  assert.ok(result.map instanceof Map);
  assert.ok(result.set instanceof Set);
  assert.ok(result.bytes instanceof Uint8Array);
  assert.ok(Object.hasOwn(result, 'missing'));
  await left.close();
  await right.close();
});

test('Port: error code survives', async () => {
  const { left, right } = await openPair();
  right.register('svc', {
    thrown: async () => {
      throw new DomainError('E_LIMIT');
    },
    coded: async () => {
      throw Object.assign(new Error('Denied'), { code: 403 });
    },
    returned: async () => new Error('Returned', { cause: 1 }),
    foreign: () => vm.runInNewContext('new TypeError("Not here")'),
  });
  await assert.rejects(left.call('svc', 'foreign'), {
    message: 'Not here',
    code: 500,
  });
  await assert.rejects(left.call('svc', 'thrown'), { code: 'E_LIMIT' });
  await assert.rejects(left.call('svc', 'coded'), {
    message: 'Denied',
    code: 403,
  });
  await assert.rejects(left.call('svc', 'returned'), {
    message: 'Returned',
    code: 500,
  });
  await left.close();
  await right.close();
});

test('Port: unknown unit and method', async () => {
  const { left, right } = await openPair();
  right.register('svc', {});
  const notFound = { message: 'Not Found', code: 404 };
  await assert.rejects(left.call('svc', 'nope'), notFound);
  await assert.rejects(left.call('nope', 'run'), notFound);
  await left.close();
  await right.close();
});

test('Port: a failed reply after a clone error is reported', async (t) => {
  const { port1, port2 } = new MessageChannel();
  const peer = new MetacomPeer({ port: port2 });
  t.after(() => {
    peer.close();
    port1.close();
  });
  peer.register('test', { run: () => () => {} });
  await peer.open();
  const call = { type: 'call', id: '1', method: 'test/run' };
  const reply = once(port1, 'message');
  port1.postMessage(call);
  const [packet] = await reply;
  assert.match(packet.error.message, /clone/);
  const failure = new Error('Port closed');
  const post = t.mock.method(port2, 'postMessage', (packet) => {
    structuredClone(packet);
    throw failure;
  });
  const reported = peer.toPromise('error');
  port1.postMessage(call);
  assert.equal(await reported, failure);
  assert.equal(post.mock.callCount(), 2);
});

test('Port: timeout ignores a late reply', async () => {
  const { left, right } = await openPair({ callTimeout: 1000 });
  right.register('slow', {
    run: async (ms) => {
      await wait(ms);
      return ms;
    },
  });
  await assert.rejects(
    left.call('slow', 'run', 80, { timeout: 20 }),
    /Request timeout/,
  );
  await wait(120);
  assert.equal(await left.call('slow', 'run', 1), 1);
  await left.close();
  await right.close();
});

test('Port: callTimeout is the default', async () => {
  const { left, right } = await openPair({ callTimeout: 20 });
  right.register('slow', { run: () => wait(100) });
  await assert.rejects(left.call('slow', 'run'), /Request timeout/);
  await left.close();
  await right.close();
});

test('Port: close rejects pending calls from either end', async () => {
  for (const closer of ['left', 'right']) {
    const pair = await openPair();
    const { left, right } = pair;
    left.register('slow', { run: () => wait(200) });
    right.register('slow', { run: () => wait(200) });
    const closed = [];
    left.on('close', () => closed.push('left'));
    right.on('close', () => closed.push('right'));
    const pending = [left.call('slow', 'run'), right.call('slow', 'run')];
    const rejections = pending.map((promise) =>
      assert.rejects(promise, { message: 'Link closed', code: 'ECONNRESET' }),
    );
    await wait(10);
    await pair[closer].close();
    await Promise.all(rejections);
    await wait(20);
    assert.deepEqual(closed.toSorted(), ['left', 'right']);
    assert.equal(left.active, false);
    assert.equal(right.active, false);
  }
});

test('Port: double close is harmless', async () => {
  const { left, right } = await openPair();
  let count = 0;
  left.on('close', () => count++);
  await left.close();
  await left.close();
  await right.close();
  assert.equal(count, 1);
  await assert.rejects(left.call('a', 'b'), { message: 'Link closed' });
});

test('Port: 1000 concurrent calls', async () => {
  const { left, right } = await openPair();
  right.register('math', { square: async (n) => n * n });
  const calls = new Array(1000).fill(null);
  for (let i = 0; i < calls.length; i++) {
    calls[i] = left.call('math', 'square', i);
  }
  const results = await Promise.all(calls);
  for (let i = 0; i < 1000; i++) assert.equal(results[i], i * i);
  await left.close();
  await right.close();
});

test('Port: worker_threads Worker as the other end', async () => {
  const { port1, port2 } = new MessageChannel();
  const file = path.join(__dirname, 'fixtures', 'peer-worker.js');
  const worker = new Worker(file, {
    workerData: { port: port2 },
    transferList: [port2],
  });
  const peer = new MetacomPeer({ port: port1 });
  peer.register('main', { double: async (n) => n * 2 });
  const ready = new Promise((resolve) => {
    peer.subscribe('worker', 'ready', resolve);
  });
  await peer.open();
  assert.deepEqual(await ready, { at: new Date(0) });
  const input = { when: new Date(5), tags: new Set(['a']) };
  assert.deepEqual(await peer.call('echo', 'run', input), input);
  assert.deepEqual(
    await peer.call('echo', 'reverse', { list: [1, 2] }),
    [2, 1],
  );
  assert.equal(await peer.call('echo', 'ask', { value: 21 }), 42);
  await assert.rejects(peer.call('echo', 'fail'), { code: 403 });
  const exited = once(worker, 'exit');
  await peer.close();
  await worker.terminate();
  await exited;
});

test('Port: call options are validated', async () => {
  const { left, right } = await openPair();
  right.register('a', { b: () => 1 });
  const invalid = [{ timeout: 0 }, { timeout: -1 }, { timeout: NaN }];
  invalid.push({ timeout: '5' }, { signal: {} });
  invalid.push({ timeout: 2 ** 31 }, { timeout: 1.5 });
  for (const options of invalid) {
    await assert.rejects(left.call('a', 'b', 0, options), TypeError);
  }
  const reason = new Error('before');
  const signal = AbortSignal.abort(reason);
  await assert.rejects(left.call('a', 'b', 0, { signal }), reason);
  const controller = new AbortController();
  const options = { timeout: 0, signal: controller.signal };
  assert.equal(await left.call('a', 'b', 0, options), 1);
  await left.close();
  await right.close();
});

test('Port: an error of Metacom is told from others', async () => {
  const { left, right } = await openPair();
  const fail = async ({ message, code }) => {
    throw Object.assign(new Error(message), { code });
  };
  const nested = () => right.call('slow', 'run', 0, { timeout: 5 });
  right.register('a', { fail, nested });
  left.register('slow', { run: () => wait(50) });
  const reject = async (method, args) => {
    let failure = null;
    await left.call('a', method, args).catch((error) => {
      failure = error;
    });
    return failure;
  };
  const relayed = await reject('nested');
  assert.equal(relayed.code, 'ETIMEOUT');
  assert.equal(isMetacomError(relayed), true, 'made in another thread');
  const message = 'connect ETIMEOUT 10.0.0.1:5432';
  const foreign = await reject('fail', { message, code: 'ETIMEOUT' });
  assert.ok(foreign instanceof MetacomError);
  assert.equal(isMetacomError(foreign), false);
  await left.close();
  await right.close();
});

test('Port: abort rejects with the reason and signal timer code', async () => {
  const { left, right } = await openPair();
  right.register('slow', { run: () => wait(100) });
  const controller = new AbortController();
  const options = { signal: controller.signal };
  const call = left.call('slow', 'run', 0, options);
  controller.abort(new Error('stop'));
  await assert.rejects(call, { message: 'stop' });
  const timed = left.call('slow', 'run', 0, { timeout: 10 });
  await assert.rejects(timed, { code: 'ETIMEOUT' });
  await left.close();
  await right.close();
});

test('Port: cancel aborts the handler and sends no reply', async () => {
  const { left, right } = await openPair();
  const { seen, run } = watcher();
  right.register('slow', { run });
  const controller = new AbortController();
  const options = { signal: controller.signal };
  const call = left.call('slow', 'run', {}, options);
  await wait(20);
  assert.equal(seen.contexts[0].signal.aborted, false);
  assert.equal(seen.contexts[0].peer, right);
  controller.abort(new Error('stop'));
  await assert.rejects(call, { message: 'stop' });
  await wait(20);
  assert.equal(seen.reasons[0].code, 'ECANCELED');
  await left.close();
  await right.close();
});

test('Port: timer cancels the call on the other end', async () => {
  const { left, right } = await openPair();
  const { seen, run } = watcher();
  right.register('slow', { run });
  const call = left.call('slow', 'run', {}, { timeout: 20 });
  await assert.rejects(call, { code: 'ETIMEOUT' });
  await wait(20);
  assert.equal(seen.reasons[0].code, 'ECANCELED');
  await left.close();
  await right.close();
});

test('Port: timeout 0 call is not cut by callTimeout', async () => {
  const { left, right } = await openPair({ callTimeout: 20 });
  const { seen, run } = watcher();
  right.register('slow', { run });
  const controller = new AbortController();
  const options = { timeout: 0, signal: controller.signal };
  const call = left.call('slow', 'run', { finish: 80 }, options);
  assert.equal(await call, 'finished');
  assert.equal(seen.reasons.length, 1);
  assert.equal(seen.contexts[0].signal.aborted, false);
  await left.close();
  await right.close();
});

test('Port: late and unknown cancels change nothing', async () => {
  const { port1, port2 } = new MessageChannel();
  const left = new MetacomPeer({ port: port1 });
  const right = new MetacomPeer({ port: port2 });
  await left.open();
  await right.open();
  const { seen, run } = watcher();
  right.register('slow', { run });
  const packets = [];
  port1.on('message', (packet) => packets.push(packet));
  const call = { type: 'call', id: 'x', method: 'slow/run', args: {} };
  port1.postMessage({ ...call, args: { finish: 10 } });
  await wait(60);
  const count = packets.length;
  port1.postMessage({ type: 'cancel', id: 'x' });
  port1.postMessage({ type: 'cancel', id: 'unknown' });
  await wait(30);
  assert.equal(seen.contexts[0].signal.aborted, false);
  assert.equal(packets.length, count);
  assert.equal(packets.filter((packet) => packet.id === 'x').length, 1);
  await left.close();
  await right.close();
});

test('Port: duplicate active call id is answered 409', async () => {
  const { port1, port2 } = new MessageChannel();
  const right = new MetacomPeer({ port: port2 });
  await right.open();
  const { seen, run } = watcher();
  right.register('slow', { run });
  const packets = [];
  port1.on('message', (packet) => packets.push(packet));
  const call = { type: 'call', id: 'x', method: 'slow/run', args: {} };
  port1.postMessage(call);
  port1.postMessage(call);
  await wait(30);
  assert.equal(seen.contexts.length, 1);
  assert.equal(packets[0].error.code, 409);
  port1.postMessage({ type: 'cancel', id: 'x' });
  await wait(20);
  assert.equal(packets.length, 1);
  await right.close();
  port1.close();
});

test('Port: close aborts the handlers of both ends', async () => {
  for (const closer of ['left', 'right']) {
    const pair = await openPair();
    const { left, right } = pair;
    const first = watcher();
    const second = watcher();
    left.register('slow', { run: first.run });
    right.register('slow', { run: second.run });
    const pending = [left.call('slow', 'run'), right.call('slow', 'run')];
    const rejections = pending.map((call) =>
      assert.rejects(call, { code: 'ECONNRESET' }),
    );
    await wait(20);
    await pair[closer].close();
    await Promise.all(rejections);
    await wait(30);
    assert.equal(first.seen.reasons[0].code, 'ECONNRESET');
    assert.equal(second.seen.reasons[0].code, 'ECONNRESET');
  }
});
