'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  setTimeout: delay,
  setImmediate: settle,
} = require('node:timers/promises');
const { Metacom, MetacomPeer } = require('../metacom.js');
const { coded } = require('./helpers/server.js');
const { until } = require('./helpers/until.js');
const { watcher } = require('./helpers/watcher.js');
const { RtcMockPeer, rtcSignals, rtcOptions } = require('./helpers/rtc.js');
const { createKeys, identityOf } = require('./helpers/sealed.js');

globalThis.RTCPeerConnection = RtcMockPeer;

test('Peer: absent peers do not interrupt an established caller', async (t) => {
  const signaling = rtcSignals();
  const host = new MetacomPeer({
    reconnectTimeout: 5,
    rtc: [
      rtcOptions(signaling, 'answerer'),
      {
        ...rtcOptions(signaling, 'answerer'),
        peerId: 'absent',
        handshakeTimeout: 5,
      },
    ],
  });
  host.on('error', () => {});
  host.register('test', { echo: (args) => args });
  const client = Metacom.create('host', {
    transport: 'webrtc',
    rtc: rtcOptions(signaling),
  });
  t.after(() => {
    host.close();
    client.close();
  });
  await host.open();
  await client.open();
  await client.load('test');
  await delay(20);
  assert.equal(await client.api.test.echo(7), 7);
});

test('Peer: local RPC, errors, events and bidirectional streams', async (t) => {
  const signaling = rtcSignals();
  const host = new MetacomPeer({ rtc: rtcOptions(signaling, 'answerer') });
  const failure = new Error('local failure');
  const errors = [];
  host.on('error', (error) => void errors.push(error));
  host.register('test', {
    echo: (args) => args,
    fail: () => {
      throw failure;
    },
    event: (_args, context) => {
      context.emit('test/changed', 7);
    },
    upload: async ({ id }, context) => {
      const blob = await context.getStream(id).toBlob();
      return [...new Uint8Array(await blob.arrayBuffer())];
    },
    download: ({ id }, context) => {
      const stream = context.createStream('download', 3, id);
      stream.write(new Uint8Array([4, 5, 6]));
      stream.end();
      return id;
    },
  });
  const client = Metacom.create('host', {
    transport: 'webrtc',
    rtc: rtcOptions(signaling),
  });
  t.after(() => {
    client.close();
    host.close();
  });
  await Promise.all([host.open(), client.open()]);
  await client.load('test');
  assert.deepEqual(await client.api.test.echo({ a: 1 }), { a: 1 });
  await assert.rejects(client.api.test.fail(), {
    code: 500,
    message: 'Internal Server Error',
  });
  assert.equal(errors[0], failure);
  assert.match(errors[0].stack, /local failure\n\s+at /);
  const event = client.api.test.toPromise('changed');
  await client.api.test.event();
  assert.equal(await event, 7);
  const uploader = client.createBlobUploader(
    new Blob([new Uint8Array([1, 2, 3])]),
  );
  const uploaded = client.api.test.upload({ id: uploader.id });
  await uploader.upload();
  assert.deepEqual(await uploaded, [1, 2, 3]);
  const readable = client.createReadable();
  await client.api.test.download({ id: readable.id });
  assert.deepEqual(
    [...new Uint8Array(await (await readable.toBlob()).arrayBuffer())],
    [4, 5, 6],
  );
});

test('Peer: a sender learns why its stream ended', async (t) => {
  const signaling = rtcSignals();
  const host = new MetacomPeer({ rtc: rtcOptions(signaling, 'answerer') });
  const client = Metacom.create('host', {
    transport: 'webrtc',
    rtc: rtcOptions(signaling),
  });
  t.after(() => {
    client.close();
    host.close();
  });
  const received = [];
  host.on('error', (error) => received.push(error.message));
  await Promise.all([host.open(), client.open()]);
  const stream = client.createStream('x', 2);
  const failures = [];
  stream.on('error', ({ message, code }) => failures.push({ message, code }));
  stream.write(Buffer.from('abcd'));
  await until(() => failures.length > 0);
  const message = 'Stream exceeded its declared size';
  assert.deepEqual(failures, [{ message, code: 400 }]);
  assert.deepEqual(received, [message]);
});

test('Peer: a text has a lower limit until the peer is known', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const own = await createKeys();
  const limits = { maxTextSize: 20000, maxInitialTextSize: 4000 };
  const session = 'required';
  const answering = { session, identity: identityOf(keys) };
  const trusting = { session, trusted: [fingerprint] };
  const proving = { ...trusting, identity: identityOf(own.keys) };
  const open = async ([answerer, offerer]) => {
    const signaling = rtcSignals();
    const host = new MetacomPeer({
      rtc: rtcOptions(signaling, 'answerer'),
      reconnectTimeout: 60000,
      ...limits,
      protection: answerer,
    });
    const client = Metacom.create('host', {
      transport: 'webrtc',
      rtc: rtcOptions(signaling),
      reconnectTimeout: 60000,
      ...limits,
      protection: offerer,
    });
    t.after(() => {
      client.close();
      host.close();
    });
    host.on('error', () => {});
    client.on('error', () => {});
    const seen = [];
    const measure = ({ text, size }) => {
      seen.push(text.length);
      return 'y'.repeat(size);
    };
    host.register('test', { measure });
    await Promise.all([host.open(), client.open()]);
    const call = async (length, size = 0) => {
      const args = { text: 'x'.repeat(length), size };
      const reply = await client.call('test', 'measure', args);
      return reply.length;
    };
    return { call, seen, client };
  };
  const judging = { ...answering, trusted: [own.fingerprint] };
  // What the host accepts and what the client does: a client always judges
  // the key of its host, a host knows only a key it judged itself
  for (const [policies, asks, gets] of [
    [[undefined, undefined], 3000, 3000],
    [[answering, trusting], 3000, 19000],
    [[answering, proving], 3000, 19000],
    [[judging, trusting], 3000, 19000],
    [[judging, proving], 19000, 19000],
  ]) {
    const asked = await open(policies);
    assert.equal(await asked.call(asks, gets), gets);
    await assert.rejects(asked.call(asks + 2000), { code: 'ECONNRESET' });
    assert.deepEqual(asked.seen, [asks], 'refused before the handler');
    // The limit holds for both ends
    const replied = await open(policies);
    const closed = replied.client.toPromise('close');
    const reply = replied.call(0, gets + 2000);
    await assert.rejects(reply, (error) => {
      assert.equal(error.code, 'ECONNRESET');
      assert.equal(error.cause.message, 'RTC message limit exceeded');
      return true;
    });
    assert.equal((await closed).message, 'RTC message limit exceeded');
  }
});

test('Peer: an RTC host rejects an upstream connection or URL', (t) => {
  const rtc = rtcOptions(rtcSignals(), 'answerer');
  const url = 'ws://127.0.0.1:1/';
  const upstream = Metacom.create(url);
  t.after(() => upstream.close());
  const error = { name: 'TypeError', message: /upstream/ };
  assert.throws(() => new MetacomPeer({ rtc, upstream }), error);
  assert.throws(() => new MetacomPeer({ rtc, url }), error);
});

test('Peer: isolated clients share only local handlers', async (t) => {
  const signaling = rtcSignals();
  const host = new MetacomPeer({
    rtc: ['one', 'two'].map((peerId) => ({
      ...rtcOptions(signaling, 'answerer'),
      peerId,
    })),
  });
  host.register('local', {
    who: (_args, { peerId, server }) => ({ peerId, server }),
  });
  const clients = ['one', 'two'].map((localId) =>
    Metacom.create('host', {
      transport: 'webrtc',
      rtc: { ...rtcOptions(signaling), localId },
    }),
  );
  t.after(() => {
    for (const client of clients) client.close();
    host.close();
  });
  await Promise.all([host.open(), ...clients.map((client) => client.open())]);
  for (let index = 0; index < clients.length; index++) {
    const client = clients[index];
    await client.load('remote', 'local');
    assert.equal(client.api.remote, undefined);
    const peerId = index === 0 ? 'one' : 'two';
    assert.deepEqual(await client.api.local.who(), { peerId, server: null });
  }
  for (const client of clients) {
    client.register('local', { who: () => clients.indexOf(client) });
  }
  const who = (peerId) => host.call('local', 'who', {}, { peerId });
  assert.equal(await who('two'), 1);
  await assert.rejects(who('missing'), { code: 503 });
  await assert.rejects(who(), { code: 503 });
  clients[0].close();
  assert.equal(await who('two'), 1);
  assert.equal((await clients[1].api.local.who()).peerId, 'two');
});

test('Peer: RTC caller cancel aborts the host handler', async (t) => {
  const signaling = rtcSignals();
  const host = new MetacomPeer({ rtc: rtcOptions(signaling, 'answerer') });
  const { seen, run } = watcher();
  host.register('test', { run });
  const client = Metacom.create('host', {
    transport: 'webrtc',
    rtc: rtcOptions(signaling),
  });
  t.after(() => {
    client.close();
    host.close();
  });
  await Promise.all([host.open(), client.open()]);
  await client.load('test');
  const controller = new AbortController();
  const call = client.api.test.run({}, { signal: controller.signal });
  call.catch(() => {});
  await delay(30);
  assert.equal(seen.contexts[0].signal.aborted, false);
  controller.abort();
  await assert.rejects(call, { name: 'AbortError' });
  await delay(30);
  assert.equal(seen.reasons[0].code, 'ECANCELED');
});

test('Peer: RTC caller close aborts the host handler', async (t) => {
  const signaling = rtcSignals();
  const host = new MetacomPeer({ rtc: rtcOptions(signaling, 'answerer') });
  const { seen, run } = watcher();
  host.register('test', { run });
  const client = Metacom.create('host', {
    transport: 'webrtc',
    rtc: rtcOptions(signaling),
  });
  t.after(() => {
    client.close();
    host.close();
  });
  await Promise.all([host.open(), client.open()]);
  await client.load('test');
  const call = client.api.test.run();
  await delay(30);
  client.close();
  await assert.rejects(call, { code: 'ECONNRESET' });
  await delay(50);
  assert.equal(seen.reasons[0].code, 'ECONNRESET');
});

test('Peer: a broadcast passes a peer that broke its session', async (t) => {
  const { ClientRtcTransport } = require('../lib/client.js');
  const signaling = rtcSignals();
  const peers = ['broken', 'good'];
  const host = new MetacomPeer({
    rtc: peers.map((peerId) => ({
      ...rtcOptions(signaling, 'answerer'),
      peerId,
    })),
  });
  host.on('error', () => {});
  host.register('test', { echo: (args) => args });
  const created = t.mock.method(RtcMockPeer.prototype, 'createDataChannel');
  const broken = new ClientRtcTransport('host');
  const good = Metacom.create('host', {
    transport: 'webrtc',
    rtc: { ...rtcOptions(signaling), localId: 'good' },
  });
  good.on('error', () => {});
  t.after(() => {
    broken.close();
    good.close();
    host.close();
  });
  await host.open();
  await broken.open({ rtc: { ...rtcOptions(signaling), localId: 'broken' } });
  await good.open();
  await good.load('test');
  let ticks = 0;
  good.api.test.on('tick', () => void ticks++);
  // The host can not write to the broken peer any more
  const ownChannel = created.mock.calls[0].result;
  const hostChannel = ownChannel.other;
  Object.defineProperty(hostChannel, 'bufferedAmount', { value: 1e9 });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const junk = 'x'.repeat(200_000);
  broken.write(JSON.stringify({ type: 'metacom:hello', junk }));
  await settle();
  assert.equal(host.protection('broken').endpoint.state, 'failed');
  const peer = { peerId: 'broken' };
  await assert.rejects(host.call('test', 'echo', {}, peer), {
    code: 'EPROTECTION',
  });
  assert.throws(() => host.createStream('file', 1, peer), {
    code: 'EPROTECTION',
  });
  for (let i = 0; i < 3; i++) host.broadcast('test/tick', i);
  await settle();
  assert.equal(ticks, 3);
  assert.equal(hostChannel.readyState, 'open', 'the alert may still leave');
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(hostChannel.readyState, 'closed');
});

test('Peer: a returned Error fails the call in an RTC host', async (t) => {
  const signaling = rtcSignals();
  const host = new MetacomPeer({ rtc: rtcOptions(signaling, 'answerer') });
  host.register('test', {
    refuse: () => coded('Not allowed', 403),
    plain: () => new Error('Returned'),
    slow: () => {
      throw coded('Too slow', 'ETIMEOUT');
    },
    coded: () => {
      throw coded('Public', 500);
    },
    protected: () => {
      throw coded('Session required', 'EPROTECTION');
    },
  });
  const client = Metacom.create('host', {
    transport: 'webrtc',
    rtc: rtcOptions(signaling),
  });
  t.after(() => {
    client.close();
    host.close();
  });
  await Promise.all([host.open(), client.open()]);
  await client.load('test');
  const { refuse, plain, slow } = client.api.test;
  await assert.rejects(refuse(), { message: 'Not allowed', code: 403 });
  await assert.rejects(plain(), { message: 'Returned', code: 500 });
  await assert.rejects(slow(), { message: 'Too slow', code: 408 });
  await assert.rejects(client.api.test.coded(), {
    message: 'Public',
    code: 500,
  });
  await assert.rejects(client.api.test.protected(), {
    message: 'Session required',
    code: 'EPROTECTION',
  });
});

// RTC host and one client with the given bounds of unclaimed streams
const startBounded = async (t, options) => {
  const signaling = rtcSignals();
  const rtc = rtcOptions(signaling, 'answerer');
  const host = new MetacomPeer({ rtc, ...options });
  host.on('error', () => {});
  host.register('test', {
    read: async ({ id }, context) => {
      const blob = await context.getStream(id).toBlob();
      return blob.size;
    },
  });
  const client = Metacom.create('host', {
    transport: 'webrtc',
    rtc: rtcOptions(signaling),
  });
  client.on('error', () => {});
  t.after(() => {
    client.close();
    host.close();
  });
  await Promise.all([host.open(), client.open()]);
  await client.load('test');
  const refusals = [];
  const open = (size) => {
    const writable = client.createStream('f', size);
    writable.on('error', (error) => refusals.push([writable.id, error.code]));
    return writable;
  };
  return { client, open, refusals };
};

test('Peer: an RTC host bounds the count of unclaimed streams', async (t) => {
  const bounds = { maxUnclaimedStreams: 2 };
  const { client, open, refusals } = await startBounded(t, bounds);
  const first = open(2);
  open(2);
  const third = open(2);
  await until(() => refusals.length === 1);
  assert.deepEqual(refusals, [[third.id, 429]]);
  const reading = client.api.test.read({ id: first.id });
  await first.write(new Uint8Array([1, 2]));
  await first.end();
  assert.equal(await reading, 2);
  open(2);
  const fifth = open(2);
  await until(() => refusals.length === 2);
  assert.deepEqual(refusals[1], [fifth.id, 429]);
});

test('Peer: an RTC host bounds the bytes of unclaimed streams', async (t) => {
  const bounds = { maxUnclaimedBytes: 1500 };
  const { open, refusals } = await startBounded(t, bounds);
  const first = open(2000);
  await first.write(new Uint8Array(600));
  // Each stream counts about 300 bytes itself and its chunk 256: the third
  // does not fit
  open(2000);
  const third = open(2000);
  await until(() => refusals.length === 1);
  assert.deepEqual(refusals, [[third.id, 429]]);
});

const openPeers = async (t, hostOptions = {}, clientOptions = {}) => {
  const signaling = rtcSignals();
  const rtc = rtcOptions(signaling, 'answerer');
  const host = new MetacomPeer({ rtc, ...hostOptions });
  const client = Metacom.create('host', {
    transport: 'webrtc',
    rtc: rtcOptions(signaling),
    ...clientOptions,
  });
  t.after(() => {
    client.close();
    host.close();
  });
  await Promise.all([host.open(), client.open()]);
  return { host, client };
};

test('Peer: a peer has fewer unclaimed bytes until it is known', async (t) => {
  const [server, own] = await Promise.all([createKeys(), createKeys()]);
  const limits = { maxInitialUnclaimedBytes: 1000 };
  const answering = { session: 'required', identity: identityOf(server.keys) };
  const trusting = { session: 'required', trusted: [server.fingerprint] };
  const proving = { ...trusting, identity: identityOf(own.keys) };
  const judging = { ...answering, verify: async () => true };
  const upload = async (from, to) => {
    const writable = from.createStream('f', 2000);
    const failures = [];
    writable.on('error', ({ message }) => failures.push(message));
    writable.write(new Uint8Array(900));
    await settle();
    await until(() => {
      if (failures.length > 0) return true;
      return to.getStream(writable.id).queue.length > 0;
    });
    return failures.length === 0;
  };
  for (const [host, client, isClientKnown, isHostKnown] of [
    [undefined, undefined, false, false],
    [answering, proving, false, true],
    [judging, trusting, false, true],
    [judging, proving, true, true],
  ]) {
    const hosting = { ...limits, protection: host };
    const calling = { ...limits, protection: client };
    const peers = await openPeers(t, hosting, calling);
    for (const peer of [peers.host, peers.client]) peer.on('error', () => {});
    assert.equal(await upload(peers.client, peers.host), isClientKnown);
    assert.equal(await upload(peers.host, peers.client), isHostKnown);
  }
  const rtc = rtcOptions(rtcSignals(), 'answerer');
  const invalid = { rtc, maxInitialUnclaimedBytes: '1000' };
  assert.throws(() => new MetacomPeer(invalid), TypeError);
});

// A caller whose key the host judges until the verdict is given
const openJudged = async (t) => {
  const [server, own] = await Promise.all([createKeys(), createKeys()]);
  const verdict = Promise.withResolvers();
  let isJudging = false;
  const verify = () => {
    isJudging = true;
    return verdict.promise;
  };
  const identity = identityOf(server.keys);
  const hosting = { identity, verify };
  const calling = {
    protect: ['secure'],
    trusted: [server.fingerprint],
    identity: identityOf(own.keys),
  };
  const { host, client } = await openPeers(
    t,
    { protection: hosting },
    { protection: calling },
  );
  const errors = [];
  host.on('error', ({ code }) => errors.push(code));
  client.on('error', () => {});
  let count = 0;
  host.register('test', { size: ({ text }) => ++count && text.length });
  await until(() => isJudging);
  const send = (bytes) =>
    client.call('test', 'size', { text: 'a'.repeat(bytes) }).then(
      (size) => size === bytes,
      ({ code }) => code,
    );
  return { send, verdict, errors, runs: () => count };
};

const KIB = 1024;

test('Peer: a key that is judged has the limits before it', async (t) => {
  // One text past the limit of its size, then many past that of what waits
  for (const [count, bytes] of [
    [1, 300 * KIB],
    [24, 200 * KIB],
  ]) {
    const { send, verdict, runs } = await openJudged(t);
    const calls = Array.from({ length: count }, () => send(bytes));
    // The link closes before the verdict, which then changes nothing
    const results = await Promise.all(calls);
    assert.deepEqual(new Set(results), new Set(['ECONNRESET']));
    verdict.resolve(true);
    await settle();
    assert.equal(runs(), 0);
  }
});

test('Peer: a key refused late brings nothing', async (t) => {
  const { send, verdict, errors, runs } = await openJudged(t);
  const calls = Array.from({ length: 10 }, () => send(200 * KIB));
  await delay(50);
  verdict.resolve(false);
  const results = await Promise.all(calls);
  assert.deepEqual(new Set(results), new Set(['ECONNRESET']));
  assert.deepEqual(errors, ['EUNTRUSTED']);
  assert.equal(runs(), 0);
});

test('Peer: a key accepted late raises the limits', async (t) => {
  const { send, verdict, errors } = await openJudged(t);
  const early = Array.from({ length: 10 }, () => send(200 * KIB));
  await delay(50);
  verdict.resolve(true);
  assert.deepEqual(new Set(await Promise.all(early)), new Set([true]));
  const late = Array.from({ length: 8 }, () => send(1024 * KIB));
  assert.deepEqual(new Set(await Promise.all(late)), new Set([true]));
  assert.deepEqual(errors, []);
});

test('Peer: simultaneous RTC calls with the same id', async (t) => {
  const options = { generateId: () => 'same' };
  const { host, client } = await openPeers(t, options, options);
  const reply = Promise.withResolvers();
  host.register('math', { double: () => reply.promise });
  await client.load('math');
  const { seen, run } = watcher();
  client.register('math', { run });
  const waiting = client.api.math.double();
  const controller = new AbortController();
  const signal = controller.signal;
  const call = host.call('math', 'run', {}, { peerId: 'caller', signal });
  await until(() => seen.contexts.length === 1);
  const [context] = seen.contexts;
  assert.equal(context.peerId, 'host');
  assert.equal(context.server, null);
  assert.equal(context.sealed, false);
  const reason = new Error('Stop');
  controller.abort(reason);
  await assert.rejects(call, (error) => error === reason);
  await until(() => seen.reasons.length === 1);
  assert.equal(seen.reasons[0].code, 'ECANCELED');
  reply.resolve(42);
  assert.equal(await waiting, 42);
  client.register('math', { add: (n) => n + 1 });
  assert.deepEqual(
    await Promise.all([client.api.math.double(), host.call('math', 'add', 6)]),
    [42, 7],
  );
});

test('Peer: RTC calls reach only methods registered here', async (t) => {
  const { host, client } = await openPeers(t);
  host.register('files', { list: () => 'remote' });
  await client.load('files');
  const packet = t.mock.fn();
  client.setProxy({ packet });
  const list = () => host.call('files', 'list');
  await assert.rejects(list(), { code: 503 });
  await assert.rejects(host.call('system', 'introspect', ['files']), {
    code: 503,
  });
  const remove = client.register('files', { list: () => 'local' });
  assert.equal(await list(), 'local');
  remove();
  await assert.rejects(list(), { code: 503 });
  assert.equal(packet.mock.callCount(), 0);
  const failure = Object.assign(new Error('Private path'), { code: 'ENOENT' });
  const errors = [];
  client.on('error', (error) => void errors.push(error));
  client.register('files', {
    list: () => Object.assign(new Error('Refused'), { code: 403 }),
    fail: () => {
      throw failure;
    },
  });
  await assert.rejects(list(), { code: 403, message: 'Refused' });
  await assert.rejects(host.call('files', 'fail'), {
    code: 500,
    message: 'Internal Server Error',
  });
  assert.equal(errors[0], failure);
  assert.match(errors[0].stack, /Private path\n\s+at /);
});

test('Peer: RTC host timeout, abort before send and close', async (t) => {
  const { host, client } = await openPeers(t);
  const { seen, run } = watcher();
  client.register('service', { run });
  const call = (options) => host.call('service', 'run', {}, options);
  await assert.rejects(call({ timeout: 0 }), TypeError);
  await assert.rejects(call({ signal: AbortSignal.abort() }), {
    name: 'AbortError',
  });
  await assert.rejects(call({ timeout: 25 }), { code: 'ETIMEOUT' });
  await until(() => seen.reasons.length === 1);
  assert.equal(seen.reasons[0].code, 'ECANCELED');
  const signal = new AbortController().signal;
  const waiting = call({ timeout: 0, signal });
  await until(() => seen.contexts.length === 2);
  client.close();
  await assert.rejects(waiting, { code: 'ECONNRESET' });
  await until(() => seen.reasons.length === 2);
  assert.equal(seen.reasons[1].code, 'ECONNRESET');
});

test('Peer: one busy RTC handler on each side', async (t) => {
  const options = { maxCalls: 1 };
  const { host, client } = await openPeers(t, options, options);
  const { seen, run } = watcher();
  const methods = { run, ping: () => true };
  host.register('test', methods);
  client.register('test', methods);
  await client.load('test');
  const first = host.call('test', 'run');
  const second = client.api.test.run();
  await until(() => seen.contexts.length === 2);
  await assert.rejects(host.call('test', 'ping'), { code: 429 });
  await assert.rejects(client.api.test.ping(), { code: 429 });
  host.close();
  await assert.rejects(first, { code: 'ECONNRESET' });
  await assert.rejects(second, { code: 'ECONNRESET' });
});

test('Peer: RTC downloads choose ids together, one reader stops', async (t) => {
  const options = { generateId: () => 'same' };
  const { host, client } = await openPeers(t, options, options);
  const writers = new Map();
  const download = ({ id }, context) => {
    const writable = context.createStream('file', 2, id);
    writers.set(id, writable);
    writable.write(Buffer.from('a'));
  };
  host.register('files', { download });
  client.register('files', { download });
  await client.load('files');
  const peer = { peerId: 'caller' };
  const first = host.createReadable(peer);
  const second = client.createReadable();
  assert.notEqual(first.id, second.id);
  await Promise.all([
    host.call('files', 'download', { id: first.id }, peer),
    client.api.files.download({ id: second.id }),
  ]);
  const stopped = writers.get(first.id);
  const closed = stopped.toPromise('close');
  await first.terminate();
  await closed;
  assert.throws(() => stopped.write(Buffer.from('b')), /terminated/);
  const other = writers.get(second.id);
  other.write(Buffer.from('b'));
  other.end();
  assert.equal(await (await second.toBlob()).text(), 'ab');
});

test('Peer: RTC client bounds unclaimed streams and bytes', async (t) => {
  const limits = { maxUnclaimedStreams: 2, maxUnclaimedBytes: 800 };
  const { host, client } = await openPeers(t, {}, limits);
  client.register('files', {
    read: async ({ id }, context) =>
      (await context.getStream(id).toBlob()).size,
  });
  const open = () => host.createStream('f', 600, { peerId: 'caller' });
  const first = open();
  const second = open();
  assert.equal((await open().toPromise('error')).code, 429);
  const reading = host.call('files', 'read', { id: first.id });
  first.write(new Uint8Array(600));
  first.end();
  assert.equal(await reading, 600);
  const overhead = 2 * 256 + second.id.length + second.name.length;
  second.write(new Uint8Array(limits.maxUnclaimedBytes - overhead));
  assert.equal((await open().toPromise('error')).code, 429);
  second.terminate();
  const last = open();
  const accepted = host.call('files', 'read', { id: last.id });
  last.write(new Uint8Array(600));
  last.end();
  assert.equal(await accepted, 600);
});

test('Peer: idle RTC uploads give back their slots on both ends', async (t) => {
  const options = { maxUnclaimedStreams: 2, callTimeout: 100 };
  const { host, client } = await openPeers(t, options, options);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const idle = host.createStream('idle', 1);
  const other = client.createStream('idle', 1);
  const started = host.createStream('started', 1);
  started.write(Buffer.from('a'));
  await settle();
  t.mock.timers.tick(100);
  await settle();
  assert.throws(() => idle.write(Buffer.from('b')), /terminated/);
  assert.throws(() => other.write(Buffer.from('c')), /terminated/);
  const next = host.createStream('next', 1);
  await settle();
  assert.equal(client.getStream(next.id).name, 'next');
  started.end();
  assert.equal(await (await client.getStream(started.id).toBlob()).text(), 'a');
});

test('Peer: a refused stream is no reply to a running call', async (t) => {
  // Ids of the introspection, the call and the stream, which gets c: added
  const ids = ['load', 'c:same', 'same'];
  const caller = { generateId: () => ids.shift() };
  const { host, client } = await openPeers(t, { maxUnclaimedBytes: 1 }, caller);
  const reply = Promise.withResolvers();
  host.register('math', { double: () => reply.promise });
  await client.load('math');
  const seen = [];
  client.on('error', (error) => void seen.push(error.message));
  const waiting = client.api.math.double();
  waiting.catch((error) => void seen.push(error.message));
  assert.equal(client.createStream('f', 1).id, 'c:same');
  await until(() => seen.length === 1);
  reply.resolve(42);
  assert.equal(await waiting, 42);
  assert.deepEqual(seen, ['Packet structure error']);
});

test('Peer: RTC handlers choose stream ids on both ends', async (t) => {
  const options = { generateId: () => 'same' };
  const { host, client } = await openPeers(t, options, options);
  const send = (text, context) => {
    const stream = context.createStream('file', text.length);
    stream.write(Buffer.from(text));
    stream.end();
    return stream.id;
  };
  host.register('files', { send });
  client.register('files', { send });
  const peer = { peerId: 'caller' };
  const [first, second] = await Promise.all([
    host.call('files', 'send', 'a', peer),
    client.call('files', 'send', 'b'),
  ]);
  assert.notEqual(first, second);
  assert.equal(await (await host.getStream(first, peer).toBlob()).text(), 'a');
  assert.equal(await (await client.getStream(second).toBlob()).text(), 'b');
});
