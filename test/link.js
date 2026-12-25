'use strict';

const v8 = require('node:v8');
const vm = require('node:vm');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');

// Plain wire copies a link makes are counted, so it is loaded after this
const records = require('../lib/records.js');
const { wirePlainChunk } = records;
const wireCopies = { count: 0 };
records.wirePlainChunk = (bytes) => {
  wireCopies.count++;
  return wirePlainChunk(bytes);
};

const { ProtectedLink } = require('../lib/link.js');
const { createPolicy } = require('../lib/policy.js');
const { urlHop, unknownHop, portHop } = require('../lib/protection.js');
const { chunkEncode, chunkDecode } = require('../lib/chunks-node.js');
const { createKeys, identityOf } = require('./helpers/sealed.js');
const { until } = require('./helpers/until.js');

const { subtle } = globalThis.crypto;
const HOPS = [urlHop('websocket', 'wss://link.test/')];

// One side of a connection in memory: what it wrote, what reached its
// host, and a tap on the way out that may hold, drop or replace data
const createSide = (name) => ({
  name,
  link: null,
  written: [],
  delivered: [],
  failures: [],
  states: [],
  released: 0,
  writable: true,
  tap: (data) => data,
  drain: async () => {},
});

const sealedOf = (side) =>
  side.written.filter(
    (data) => typeof data !== 'string' || data.includes('"sealed"'),
  );

// Initiator and responder links joined by an ordered in-memory channel
const connect = (initiator, responder, options = {}) => {
  const client = createSide('initiator');
  const server = createSide('responder');
  const state = { closed: false };
  const close = () => {
    if (state.closed) return;
    state.closed = true;
    client.link.close();
    server.link.close();
  };
  const channelOf = (side, other) => ({
    duplex: true,
    write: (data) => {
      if (state.closed) throw new Error('Not connected');
      side.written.push(data);
      const passed = side.tap(data);
      if (passed === null) return true;
      queueMicrotask(() => {
        if (!state.closed) other.link.receive(passed);
      });
      return side.writable;
    },
    deliver: (data, packet, sealed) => {
      side.delivered.push({ data, packet, sealed });
    },
    close,
    drain: () => side.drain(),
    hops: () => HOPS,
    audience: () => 'https://link.test',
    change: () => void side.states.push(side.link.endpoint.state),
    established: () => void side.released++,
    fail: (error) => void side.failures.push(error),
  });
  const clientPolicy = createPolicy(initiator, 'initiator');
  const serverPolicy = createPolicy(responder, 'responder');
  const { recordLimit, serverLimit = recordLimit } = options;
  const clientChannel = channelOf(client, server);
  clientChannel.serves = options.serves;
  const serverChannel = channelOf(server, client);
  const { readerLimit } = options;
  const serverLimits = { recordLimit: serverLimit, readerLimit };
  client.link = new ProtectedLink(clientPolicy, clientChannel, { recordLimit });
  server.link = new ProtectedLink(serverPolicy, serverChannel, serverLimits);
  return {
    client,
    server,
    state,
    inject: (side, data) => side.link.receive(data),
  };
};

const setup = async (initiator = {}, responder = {}, options = {}) => {
  const { keys, fingerprint } = await createKeys();
  const client = { trusted: [fingerprint], protect: ['secure'], ...initiator };
  const server = { identity: identityOf(keys), ...responder };
  const pair = connect(client, server, options);
  pair.server.link.open();
  pair.client.link.open();
  return pair;
};

const call = (id, method = 'secure/run') =>
  JSON.stringify({ type: 'call', id, method, args: {} });

const reply = (id) => JSON.stringify({ type: 'callback', id, result: id });

test('Link: established only on the responder confirmation', async () => {
  const pair = await setup();
  const { client, server } = pair;
  let held = null;
  server.tap = (data) => {
    if (held || !data.includes('"sealed"')) return data;
    held = data;
    return null;
  };
  await until(() => held !== null, 'responder sent its confirmation');
  assert.equal(server.link.endpoint.state, 'established');
  assert.equal(client.link.endpoint.state, 'pending');
  assert.equal(client.link.endpoint.id, '');
  assert.equal(client.link.protectable, true, 'it may seal already');
  client.link.write(call('a'));
  await until(() => server.delivered.length === 1);
  assert.equal(server.delivered[0].sealed, true);
  await delay(20);
  assert.equal(client.link.endpoint.state, 'pending', 'still unconfirmed');
  client.link.receive(held);
  await until(() => client.link.endpoint.state === 'established');
  assert.deepEqual(client.states, ['pending', 'established']);
  assert.equal(client.link.endpoint.id, server.link.endpoint.id);
  assert.deepEqual(client.failures, []);
});

test('Link: a required initiator holds traffic until confirmed', async () => {
  const pair = await setup({ session: 'required' });
  const { client, server } = pair;
  let held = null;
  server.tap = (data) => {
    if (held || !data.includes('"sealed"')) return data;
    held = data;
    return null;
  };
  let ready = false;
  client.link.ready().then(() => void (ready = true));
  await until(() => held !== null);
  await delay(20);
  assert.equal(client.link.held, true);
  assert.equal(ready, false);
  assert.equal(client.released, 0);
  client.link.receive(call('reverse', 'plain/read'));
  client.link.receive(wirePlainChunk(chunkEncode('u', new Uint8Array(1))));
  assert.deepEqual(client.delivered, []);
  client.link.receive(held);
  await until(() => ready);
  assert.equal(client.link.held, false);
  assert.equal(client.released, 1);
  assert.deepEqual(client.delivered, []);
});

test('Link: a client without handlers keeps no sealed calls', async () => {
  const { client, server } = await setup({}, {}, { serves: false });
  await until(() => client.link.endpoint.state === 'established');
  server.link.write(call('reverse'), { protect: true });
  server.link.write(reply('after'), { protect: true });
  await until(() => client.delivered.length > 0);
  assert.deepEqual(
    client.delivered.map((item) => item.packet.id),
    ['after'],
  );
  assert.equal(client.link.tracked.calls, 0);
});

test('Link: without a confirmation the initiator gives up', async () => {
  const pair = await setup({ timeout: 2000 });
  const { client, server, state } = pair;
  server.tap = (data) => (data.includes('"sealed"') ? null : data);
  await until(() => server.link.endpoint.state === 'established');
  client.link.write(call('lost'));
  await until(() => state.closed, 'the initiator closes the connection');
  assert.equal(client.link.endpoint.state, 'unavailable');
  assert.equal(client.link.halted, false, 'it may reconnect');
  assert.equal(client.failures[0].code, 'EPROTECTION');
  assert.ok(client.states.includes('unavailable'));
});

test('Link: records behind a confirm wait for it and die with it', async () => {
  const verify = () => delay(50).then(() => false);
  const own = await createKeys();
  const identity = identityOf(own.keys);
  const pair = await setup({ identity }, { verify });
  const { client, server, state } = pair;
  await until(() => client.link.protectable && client.written.length >= 2);
  client.link.write(call('early'));
  client.link.write(JSON.stringify({ type: 'event', name: 'secure/x' }));
  await until(() => state.closed);
  assert.deepEqual(server.delivered, [], 'nothing opened for the host');
  assert.equal(server.link.endpoint.state, 'failed');
  assert.equal(server.link.endpoint.code, 'EUNTRUSTED');
});

const SEGMENT_BYTES = 64 * 1024;

// Collected memory is given back in the background, so a test asks again
const heldBytes = () => {
  v8.setFlagsFromString('--expose-gc');
  vm.runInNewContext('gc')();
  return process.memoryUsage().arrayBuffers;
};

test('Link: a chunk that waits holds only its bytes', async () => {
  const gate = Promise.withResolvers();
  const own = await createKeys();
  const identity = identityOf(own.keys);
  const pair = await setup({ identity }, { verify: () => gate.promise });
  const { client, server } = pair;
  await until(() => client.link.protectable && client.written.length >= 2);
  // What a socket read: a small chunk at its start, then other frames
  const count = 50;
  const before = heldBytes();
  for (let i = 0; i < count; i++) {
    const chunk = wirePlainChunk(chunkEncode('u', Uint8Array.of(i)));
    const segment = Buffer.allocUnsafeSlow(SEGMENT_BYTES);
    segment.set(chunk);
    server.link.receive(segment.subarray(0, chunk.length));
  }
  assert.deepEqual(server.delivered, []);
  const limit = 5 * SEGMENT_BYTES;
  await until(() => heldBytes() - before < limit, 'Segments held');
  gate.resolve(true);
  await until(() => server.delivered.length === count);
  const values = server.delivered.map((item) => chunkDecode(item.data));
  assert.deepEqual(
    values.map(({ payload }) => payload[0]),
    Array.from({ length: count }, (_, i) => i),
  );
});

test('Link: a text that waits for keys is not kept parsed', async () => {
  const gate = Promise.withResolvers();
  const own = await createKeys();
  const identity = identityOf(own.keys);
  const pair = await setup({ identity }, { verify: () => gate.promise });
  const { client, server } = pair;
  await until(() => client.link.protectable && client.written.length >= 2);
  const heldHeap = () => {
    heldBytes();
    return process.memoryUsage().heapUsed;
  };
  // Parsed, each empty array takes many times its three characters
  const count = 4;
  const list = '[],'.repeat(300 * 1024);
  const before = heldHeap();
  for (let i = 0; i < count; i++) {
    server.link.receive(`{"type":"call","id":"${i}","args":[${list}0]}`);
  }
  assert.deepEqual(server.delivered, []);
  const limit = 3 * count * list.length;
  await until(() => heldHeap() - before < limit, 'Parsed packets held');
  gate.resolve(true);
  await until(() => server.delivered.length === count);
  const ids = server.delivered.map(({ packet }) => packet.id);
  assert.deepEqual(ids, ['0', '1', '2', '3']);
});

test('Link: plain and sealed packets keep their written order', async () => {
  const pair = await setup();
  const { client, server } = pair;
  await until(() => client.link.endpoint.state === 'established');
  client.link.write(call('1'));
  client.link.write(call('2', 'open/run'));
  client.link.write(call('3'));
  client.link.write(call('4', 'open/run'));
  await until(() => server.delivered.length === 4);
  const ids = server.delivered.map(({ packet }) => packet.id);
  assert.deepEqual(ids, ['1', '2', '3', '4']);
  const sealed = server.delivered.map((item) => item.sealed);
  assert.deepEqual(sealed, [true, false, true, false]);
  for (const id of ['1', '2', '3', '4']) server.link.write(reply(id));
  await until(() => client.delivered.length === 4);
  const order = client.delivered.map(({ packet }) => packet.id);
  assert.deepEqual(order, ['1', '2', '3', '4']);
  const replies = client.delivered.map((item) => item.sealed);
  assert.deepEqual(replies, [true, false, true, false], 'replies follow calls');
});

test('Link: protected traffic waits for keys, then goes sealed', async () => {
  const pair = await setup();
  const { client, server } = pair;
  assert.equal(client.link.endpoint.state, 'pending');
  client.link.write(call('first'));
  client.link.write(call('plain', 'open/run'));
  await until(() => server.delivered.length === 2);
  assert.deepEqual(
    server.delivered.map((item) => [item.packet.id, item.sealed]),
    [
      ['first', true],
      ['plain', false],
    ],
  );
});

test('Link: withdrawal unblocks the next packet', async () => {
  const { client, server } = await setup();
  client.link.write(call('first'), { id: 'first' });
  client.link.write(call('next', 'open/run'), { id: 'next' });
  const drained = client.link.drain();
  assert.equal(client.link.withdraw('first'), true);
  assert.equal(client.link.withdraw('first'), false);
  assert.equal(client.link.tracked.calls, 0);
  await drained;
  await until(() => client.link.endpoint.state === 'established');
  client.link.write(call('assigned'), { id: 'assigned' });
  assert.equal(client.link.withdraw('assigned'), false);
  await until(() => server.delivered.length === 2);
  assert.deepEqual(
    server.delivered.map(({ packet }) => packet.id),
    ['next', 'assigned'],
  );
});

test('Link: accepted records wait for drain without replay', async () => {
  const { client, server } = await setup();
  await until(() => client.link.endpoint.state === 'established');
  const gate = Promise.withResolvers();
  client.drain = () => gate.promise;
  client.writable = false;
  client.link.write(call('first'));
  await until(() => server.delivered.length === 1);
  const count = client.written.length;
  client.link.write(call('plain', 'open/run'));
  client.link.write(call('last'));
  const drained = client.link.drain();
  assert.equal(client.written.length, count);
  client.writable = true;
  gate.resolve();
  await drained;
  await until(() => server.delivered.length === 3);
  const ids = server.delivered.map(({ packet }) => packet.id);
  assert.deepEqual(ids, ['first', 'plain', 'last']);
});

test('Link: a stale drain cannot affect a reopened link', async () => {
  const { client, server } = await setup({ session: 'off', protect: [] });
  const gate = Promise.withResolvers();
  client.drain = () => gate.promise;
  client.writable = false;
  assert.equal(client.link.write(call('first')), false);
  client.link.write(call('discard'));
  client.link.close();
  client.link.open();
  client.writable = true;
  client.drain = async () => {};
  gate.reject(new Error('Old connection closed'));
  client.link.write(call('next'));
  await until(() => server.delivered.length === 2);
  const ids = server.delivered.map(({ packet }) => packet.id);
  assert.deepEqual(ids, ['first', 'next']);
  assert.deepEqual(client.failures, []);
});

test('Link: only explicit local hops allow local protection', () => {
  const local = portHop();
  const unknown = unknownHop();
  const channel = { duplex: false, change: () => {} };
  const strict = createPolicy({ encryption: 'required' }, 'initiator');
  const selected = createPolicy(
    { session: 'off', protect: ['secure'] },
    'initiator',
  );
  for (const hops of [[], [unknown], [local, unknown], [local]]) {
    const isLocal = hops.length === 1 && hops[0] === local;
    const adapter = { ...channel, hops: () => hops, write: () => true };
    const refusal = new ProtectedLink(strict, adapter).refusal();
    assert.equal(refusal?.code, isLocal ? undefined : 'EUNENCRYPTED');
    const link = new ProtectedLink(selected, adapter);
    link.open();
    assert.equal(link.local, isLocal);
    if (isLocal) assert.equal(link.write(call('x')), true);
    else assert.throws(() => link.write(call('x')), { code: 'EPROTECTION' });
  }
});

test('Link: no session refuses protected traffic before writing', () => {
  const policy = createPolicy(
    { protect: ['secure'], session: 'off' },
    'initiator',
  );
  const written = [];
  const link = new ProtectedLink(policy, {
    duplex: true,
    write: (data) => void written.push(data),
    deliver: () => {},
    close: () => {},
    hops: () => HOPS,
    audience: () => '',
    change: () => {},
    established: () => {},
    fail: () => {},
  });
  link.open();
  assert.throws(() => link.write(call('x')), { code: 'EPROTECTION' });
  const event = JSON.stringify({ type: 'event', name: 'secure/e', data: 1 });
  assert.throws(() => link.write(event), { code: 'EPROTECTION' });
  link.write(call('y', 'open/run'));
  assert.deepEqual(written, [call('y', 'open/run')]);
});

test('Link: queued protected traffic fails when no session comes', async () => {
  const pair = await setup({}, { identity: undefined });
  const { client, server } = pair;
  const failures = [];
  const fail = (error) => void failures.push(error.code);
  client.link.write(call('a'), { fail });
  client.link.write(call('b', 'open/run'), { fail });
  await until(() => failures.length === 1);
  assert.deepEqual(failures, ['EPROTECTION']);
  assert.equal(client.link.endpoint.state, 'unavailable');
  await until(() => server.delivered.length === 1);
  assert.equal(server.delivered[0].packet.id, 'b');
});

test('Link: the record limit closes, the receiver enforces it', async () => {
  const pair = await setup({}, {}, { recordLimit: 3 });
  const { client, server, state } = pair;
  await until(() => client.link.endpoint.state === 'established');
  client.link.write(call('1'));
  client.link.write(call('2'));
  client.link.write(call('3'));
  await until(() => server.delivered.length === 3);
  assert.equal(state.closed, false);
  client.link.write(call('4'));
  await until(() => state.closed, 'alert limit and close');
  const last = client.written.at(-1);
  assert.deepEqual(JSON.parse(last), { type: 'metacom:alert', code: 'limit' });
  assert.equal(server.delivered.length, 3);
  assert.equal(client.link.halted, false, 'a normal close, it reconnects');
  assert.deepEqual(client.failures, []);
});

test('Link: a record past the receiver limit fails it', async () => {
  const pair = await setup({}, {}, { recordLimit: 10, serverLimit: 2 });
  const { client, server, state } = pair;
  await until(() => client.link.endpoint.state === 'established');
  client.link.write(call('1'));
  client.link.write(call('2'));
  client.link.write(call('3'));
  await until(() => state.closed);
  assert.equal(server.delivered.length, 2);
  assert.equal(server.link.endpoint.code, 'ERECORD');
  assert.equal(server.link.endpoint.state, 'failed');
});

const TEARDOWNS = [
  ['a forged record alert', '{"type":"metacom:alert","code":"record"}'],
  ['a forged limit alert', '{"type":"metacom:alert","code":"limit"}'],
  ['a broken record', '{"type":"sealed","data":"AAAA"}'],
];

for (const [name, packet] of TEARDOWNS) {
  test(`Link: a late reply stays off the wire after ${name}`, async () => {
    const pair = await setup();
    const { client, server } = pair;
    await until(() => client.link.endpoint.state === 'established');
    client.link.write(call('late'));
    await until(() => server.delivered.length === 1);
    const drained = Promise.withResolvers();
    server.drain = () => drained.promise;
    pair.inject(server, packet);
    await until(() => pair.state.closed || server.failures.length > 0);
    const count = server.written.length;
    const event = JSON.stringify({ type: 'event', name: 'open/news' });
    assert.equal(server.link.write(reply('late')), false);
    assert.equal(server.link.write(event), false);
    const leaked = server.written.slice(count);
    assert.deepEqual(leaked, []);
    drained.resolve();
    await until(() => pair.state.closed);
  });
}

test('Link: a client past its record limit writes nothing plain', async () => {
  const options = { recordLimit: 3, serverLimit: 1000 };
  const initiator = { session: 'required' };
  const pair = await setup(initiator, { protect: '*' }, options);
  const { client } = pair;
  await until(() => client.link.endpoint.state === 'established');
  client.drain = () => new Promise(() => {});
  for (let i = 0; i < 4; i++) client.link.write(call(`${i}`, 'open/run'));
  const hasAlert = (data) => `${data}`.includes('"limit"');
  await until(() => client.written.some(hasAlert));
  const count = client.written.length;
  assert.equal(client.link.write(call('plain', 'open/run')), false);
  assert.equal(client.written.length, count);
});

test('Link: a required responder writes nothing without one', async () => {
  const { keys } = await createKeys();
  const identity = identityOf(keys);
  const { server } = connect({}, { identity, session: 'required' });
  server.link.open();
  const event = JSON.stringify({ type: 'event', name: 'open/news' });
  assert.throws(() => server.link.write(event), { code: 'EPROTECTION' });
  assert.deepEqual(server.written, []);
  server.link.close();
});

test('Link: sealing all seals every packet and chunk', async () => {
  const pair = await setup({ protect: '*' });
  const { client, server } = pair;
  client.link.write(call('a', 'open/run'));
  const init = { type: 'stream', id: 's', name: 'n', size: 3 };
  client.link.write(JSON.stringify(init), { packet: init });
  client.link.write(chunkEncode('s', new Uint8Array([1, 2, 3])));
  await until(() => server.delivered.length === 3);
  assert.ok(server.delivered.every((item) => item.sealed));
  const binary = client.written.filter((data) => typeof data !== 'string');
  assert.equal(chunkDecode(binary[0]).payload.length, 1 + 3 + 16);
  assert.equal(server.link.endpoint.sealing, 'all');
  await until(() => client.link.endpoint.state === 'established');
  assert.equal(client.link.endpoint.sealing, 'all');
  const plain = JSON.stringify({ type: 'event', name: 'open/x', data: 1 });
  client.link.receive(plain);
  server.link.receive(call('injected', 'open/run'));
  server.link.receive(wirePlainChunk(chunkEncode('s', new Uint8Array([9]))));
  await delay(20);
  assert.equal(client.delivered.filter((item) => item.packet?.id).length, 0);
  assert.equal(server.delivered.length, 3, 'nothing plain gets through');
  assert.equal(server.failures.length, 2);
  server.link.write(reply('a'));
  await until(() => client.delivered.length === 1);
  assert.equal(client.delivered[0].sealed, true);
  assert.equal(sealedOf(server).length >= 2, true);
});

const streamPacket = (id, status) => {
  const packet = { type: 'stream', id, name: 's', size: 1 };
  if (status) return JSON.stringify({ type: 'stream', id, status });
  return JSON.stringify(packet);
};

test('Link: streams the hosts let go leave the tables', async () => {
  const pair = await setup();
  const { client, server } = pair;
  await until(() => client.link.endpoint.state === 'established');
  for (let i = 0; i < 25; i++) {
    const id = `d${i}`;
    client.link.write(streamPacket(id), { protect: true });
    client.link.write(chunkEncode(id, new Uint8Array([i])));
    await until(() => server.delivered.length === 2 * (i + 1));
    server.link.release(id);
    server.link.write(streamPacket(id, 'terminate'));
    await until(() => client.delivered.length === i + 1);
    assert.equal(client.delivered[i].sealed, true, 'terminate after release');
    client.link.release(id);
  }
  assert.equal(client.link.tracked.streams, 0, 'writer entries');
  assert.equal(server.link.tracked.streams, 0, 'reader entries');
  assert.equal(server.link.tracked.ended, 25);
});

test('Link: reader entries are bounded', async () => {
  const pair = await setup({}, {}, { readerLimit: 4 });
  const { client, server, state } = pair;
  await until(() => client.link.endpoint.state === 'established');
  for (let i = 0; i < 6; i++) {
    client.link.write(streamPacket(`e${i}`), { protect: true });
    client.link.write(streamPacket(`e${i}`, 'end'));
  }
  await until(() => server.delivered.length === 12);
  assert.equal(server.link.tracked.streams, 4);
  assert.equal(server.link.tracked.ended, 2);
  assert.equal(state.closed, false);
  for (let i = 0; i < 5; i++) {
    client.link.write(streamPacket(`o${i}`), { protect: true });
  }
  await until(() => state.closed, 'open streams past the bound close it');
  assert.ok(server.written.includes('{"type":"metacom:alert","code":"limit"}'));
});

test('Link: the reader that ended first makes room first', async () => {
  const pair = await setup({}, {}, { readerLimit: 4 });
  const { client, server, state } = pair;
  await until(() => client.link.endpoint.state === 'established');
  const ids = ['a', 'b', 'c', 'd'];
  for (const id of ids) client.link.write(streamPacket(id), { protect: true });
  client.link.write(streamPacket('c', 'end'));
  client.link.write(streamPacket('a', 'terminate'));
  client.link.write(streamPacket('e'), { protect: true });
  await until(() => server.delivered.length === 7);
  const { link } = server;
  assert.deepEqual(
    ids.map((id) => link.protects(id)),
    [true, true, false, true],
  );
  // One that is opened again is no ended one
  client.link.write(streamPacket('a'), { protect: true });
  client.link.write(streamPacket('b', 'end'));
  client.link.write(streamPacket('f'), { protect: true });
  await until(() => server.delivered.length === 10);
  assert.equal(link.protects('a'), true);
  assert.equal(link.protects('b'), false);
  assert.deepEqual(link.tracked, { calls: 0, streams: 4, ended: 2 });
  assert.equal(state.closed, false);
});

test('Link: a stream of this side under a reader id frees it', async () => {
  const pair = await setup({}, {}, { readerLimit: 4 });
  const { client, server, state } = pair;
  await until(() => client.link.endpoint.state === 'established');
  const ids = ['a', 'b', 'c', 'd'];
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    client.link.write(streamPacket(id), { protect: true });
    await until(() => server.delivered.length === i + 1);
    server.link.write(streamPacket(id), { protect: true });
    server.link.write(streamPacket(id, 'end'));
  }
  assert.equal(server.link.tracked.streams, 0);
  for (let i = 0; i < 4; i++) {
    client.link.write(streamPacket(`o${i}`), { protect: true });
  }
  const count = ids.length + 4;
  await until(() => server.delivered.length === count || state.closed);
  assert.equal(state.closed, false, 'four readers are within the bound');
  assert.equal(server.link.tracked.streams, 4);
  client.link.write(streamPacket('o4'), { protect: true });
  await until(() => state.closed, 'the fifth is past it');
});

test('Link: plain packets waiting for keys are sealed under all', async () => {
  const pair = await setup({}, { protect: '*' });
  const { client, server } = pair;
  // The responder's confirmation may reach the initiator after its own
  // records reached the responder
  server.tap = (data) => {
    if (typeof data !== 'string' || !data.includes('"sealed"')) return data;
    setTimeout(() => client.link.receive(data), 20);
    return null;
  };
  client.link.write(call('a'));
  client.link.write(call('b', 'open/run'));
  await until(() => server.delivered.length === 2);
  const ids = server.delivered.map(({ packet }) => packet.id);
  assert.deepEqual(ids, ['a', 'b']);
  assert.ok(server.delivered.every(({ sealed }) => sealed));
  await until(() => client.link.endpoint.state === 'established');
  assert.equal(client.link.endpoint.sealing, 'all');
});

test('Link: a Blob chunk and the record after it', async () => {
  const pair = await setup();
  const { client, server } = pair;
  await until(() => client.link.endpoint.state === 'established');
  const held = [];
  server.tap = (data) => {
    if (typeof data !== 'string') {
      held.push(data);
      return null;
    }
    if (held.length > 0 && data.includes('"sealed"')) {
      client.link.receive(new Blob([held.shift()]));
    }
    return data;
  };
  server.link.write(streamPacket('b'), { protect: true });
  server.link.write(chunkEncode('b', new Uint8Array([7])));
  server.link.write(streamPacket('b', 'end'));
  await until(() => client.delivered.length === 3);
  const [init, chunk, end] = client.delivered;
  assert.equal(init.packet.type, 'stream');
  assert.deepEqual([...chunkDecode(chunk.data).payload], [7]);
  assert.equal(chunk.sealed, true);
  assert.equal(end.packet.status, 'end');
});

test('Link: a burst of records opens a window at a time', async () => {
  const pair = await setup();
  const { client, server } = pair;
  await until(() => client.link.endpoint.state === 'established');
  const held = [];
  client.tap = (data) => {
    held.push(data);
    return null;
  };
  const count = 2000;
  for (let i = 0; i < count; i++) client.link.write(call(`c${i}`));
  await until(() => held.length === count);
  const decrypt = subtle.decrypt;
  const opening = { now: 0, most: 0 };
  subtle.decrypt = async (...args) => {
    opening.now++;
    opening.most = Math.max(opening.most, opening.now);
    try {
      return await decrypt.apply(subtle, args);
    } finally {
      opening.now--;
    }
  };
  try {
    for (const data of held) server.link.receive(data);
    await until(() => server.delivered.length === count);
  } finally {
    subtle.decrypt = decrypt;
  }
  const ids = server.delivered.map(({ packet }) => packet.id);
  assert.deepEqual(
    ids,
    held.map((_, i) => `c${i}`),
  );
  assert.ok(opening.most <= 256, `${opening.most} opened at once`);
});

test('Link: a plain init held for a stream expected protected', async () => {
  const pair = await setup({}, { session: 'required' });
  const { client, server } = pair;
  server.link.expect('r');
  pair.inject(server, streamPacket('r'));
  await until(() => client.link.endpoint.state === 'established');
  client.link.write(streamPacket('r'), { protect: true });
  client.link.write(chunkEncode('r', new Uint8Array([1])));
  client.link.write(streamPacket('r', 'end'));
  await until(() => server.delivered.length === 3);
  assert.ok(server.delivered.every(({ sealed }) => sealed));
  server.link.release('r');
  assert.equal(server.link.tracked.streams, 0);
  client.link.write(chunkEncode('r', new Uint8Array([2])));
  const echo = call('after');
  client.link.write(echo);
  await until(() => server.delivered.length === 4);
  assert.equal(server.delivered[3].packet.id, 'after');
});

test('Link: plain binary is dropped under each protected id', async () => {
  const plain = (id) => chunkEncode(id, new Uint8Array([7]));
  const { client, server } = await setup();
  await until(() => client.link.endpoint.state === 'established');
  client.link.write(call('called'));
  client.link.write(streamPacket('open'), { protect: true });
  client.link.write(streamPacket('ended'), { protect: true });
  await until(() => server.delivered.length === 3);
  server.link.release('ended');
  const ids = ['called', 'open', 'ended', 'other'];
  for (const id of ids) server.link.receive(wirePlainChunk(plain(id)));
  assert.deepEqual(server.delivered[3].data, plain('other'));
  assert.equal(server.delivered.length, 4);
  assert.equal(server.failures.length, 3);
  // Before the handshake a chunk has no kind byte and is handled at once
  const early = connect({}, {}).server;
  early.link.open();
  early.link.receive(plain('expected'));
  early.link.expect('expected');
  early.link.receive(plain('expected'));
  early.link.receive(plain('other'));
  const delivered = early.delivered.map(({ data }) => chunkDecode(data).id);
  assert.deepEqual(delivered, ['expected', 'other']);
  assert.equal(early.failures[0].code, 'EPROTECTION');
});

test('Link: chunks of plain streams stay plain, whatever bytes', async () => {
  const pair = await setup();
  const { client, server } = pair;
  await until(() => client.link.endpoint.state === 'established');
  for (let i = 0; i < 5; i++) client.link.write(streamPacket(`p${i}`));
  // Record-shaped bytes of a plain stream stay plain
  const marked = new Uint8Array(32).fill(1);
  client.link.write(chunkEncode('p0', marked));
  client.link.write(chunkEncode('p4', marked));
  await until(() => server.delivered.length === 7);
  const inits = server.delivered.slice(0, 5).map(({ packet }) => packet.id);
  assert.deepEqual(inits, ['p0', 'p1', 'p2', 'p3', 'p4']);
  const chunks = server.delivered.slice(5).map(({ data }) => chunkDecode(data));
  assert.deepEqual(
    chunks.map(({ id }) => id),
    ['p0', 'p4'],
  );
  assert.deepEqual(chunks[0].payload, marked);
  assert.ok(server.delivered.every(({ sealed }) => !sealed));
  assert.equal(client.delivered.length, 0, 'nothing refused');
  assert.equal(server.link.endpoint.state, 'established');
});

test('Link: streams this side terminates leave the tables', async () => {
  const pair = await setup({}, {}, { readerLimit: 4 });
  const { client, server } = pair;
  await until(() => client.link.endpoint.state === 'established');
  // More than the bounds, each terminated by this side as it comes
  const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    client.link.write(streamPacket(`p${id}`));
    client.link.write(streamPacket(`s${id}`), { protect: true });
    await until(() => server.delivered.length === 2 * (i + 1));
    server.link.write(streamPacket(`p${id}`, 'terminate'));
    server.link.write(streamPacket(`s${id}`, 'terminate'));
  }
  assert.deepEqual(server.link.tracked, {
    calls: 0,
    streams: 0,
    ended: ids.length,
  });
  client.link.write(chunkEncode('sa', new Uint8Array([1])));
  client.link.write(streamPacket('honest'));
  client.link.write(chunkEncode('honest', new Uint8Array([1])));
  await until(() => server.delivered.length === 2 * ids.length + 2);
  const [init, chunk] = server.delivered.slice(-2);
  assert.equal(init.packet.id, 'honest');
  assert.equal(chunkDecode(chunk.data).id, 'honest');
  assert.equal(server.link.endpoint.state, 'established');
});

test('Link: a late chunk of a forgotten plain stream stays plain', async () => {
  const pair = await setup();
  const { client, server } = pair;
  await until(() => client.link.endpoint.state === 'established');
  client.link.write(streamPacket('late'));
  await until(() => server.delivered.length === 1);
  server.link.write(streamPacket('late', 'terminate'));
  // More plain streams let go than the link remembers
  const count = 1100;
  for (let i = 0; i < count; i++) client.link.write(streamPacket(`f${i}`));
  await until(() => server.delivered.length === count + 1);
  for (let i = 0; i < count; i++) {
    server.link.write(streamPacket(`f${i}`, 'terminate'));
  }
  // Longer than a record's tag and starting with the byte of a record
  const marked = new Uint8Array(32).fill(1);
  client.link.write(chunkEncode('late', marked));
  client.link.write(call('after'));
  await until(() => server.delivered.length === count + 3);
  const [chunk, after] = server.delivered.slice(-2);
  assert.equal(chunk.sealed, false);
  assert.deepEqual(chunkDecode(chunk.data).payload, marked);
  assert.equal(after.packet.id, 'after');
  assert.equal(server.link.endpoint.state, 'established');
});

test('Link: a chunk of an unknown kind fails the session', async () => {
  const pair = await setup();
  const { client, server } = pair;
  await until(() => client.link.endpoint.state === 'established');
  server.link.receive(chunkEncode('s', new Uint8Array([7, 1])));
  await until(() => server.link.endpoint.state === 'failed');
  assert.equal(server.link.endpoint.code, 'ERECORD');
});

test('Link: chunks carry their kind only in a session', async () => {
  const host = chunkEncode('s', new Uint8Array([1, 2]));
  const plain = await setup({ session: 'off', protect: [] });
  plain.client.link.write(host);
  await until(() => plain.server.delivered.length === 1);
  assert.deepEqual(plain.client.written.at(-1), host, 'as the host wrote it');
  assert.deepEqual(plain.server.delivered[0].data, host);
  const pair = await setup();
  await until(() => pair.client.link.endpoint.state === 'established');
  pair.client.link.write(host);
  await until(() => pair.server.delivered.length === 1);
  // What the sender wrote stays as it wrote it after the receiver read it
  const wire = pair.client.written.at(-1);
  assert.deepEqual([...chunkDecode(wire).payload], [0, 1, 2]);
  assert.deepEqual(pair.server.delivered[0].data, host);
});

// Holds the first text of a type on its way and gives it back later
const holdType = (side, type) => {
  const held = [];
  side.tap = (data) => {
    const isHeld = typeof data === 'string' && data.includes(`"${type}"`);
    if (!isHeld) return data;
    held.push(data);
    return null;
  };
  return held;
};

test('Link: an accept after the initiator timeout keeps chunks', async () => {
  const pair = await setup({ timeout: 100 });
  const { client, server } = pair;
  const held = holdType(server, 'metacom:accept');
  await until(() => held.length === 1);
  await until(() => client.link.endpoint.state === 'unavailable');
  client.link.receive(held[0]);
  const host = chunkEncode('d', new Uint8Array([0, 1, 2, 3]));
  server.link.write(host);
  await until(() => client.delivered.length === 1);
  assert.deepEqual(client.delivered[0].data, host, 'byte-exact');
  client.link.write(host);
  await until(() => server.delivered.length === 1);
  assert.deepEqual(server.delivered[0].data, host, 'byte-exact');
});

test('Link: a confirm after the responder timeout keeps chunks', async () => {
  const pair = await setup({ timeout: 10000 }, { timeout: 1000 });
  const { client, server } = pair;
  const held = holdType(client, 'metacom:confirm');
  await until(() => held.length === 1);
  await until(() => server.link.endpoint.state === 'unavailable');
  server.link.receive(held[0]);
  const host = chunkEncode('u', new Uint8Array([0, 1, 2, 3]));
  client.link.write(host);
  await until(() => server.delivered.length === 1);
  assert.deepEqual(server.delivered[0].data, host, 'byte-exact');
});

test('Link: a sealed chunk is not copied as plain first', async () => {
  const pair = await setup({ protect: '*' });
  const { client, server } = pair;
  await until(() => client.link.endpoint.state === 'established');
  const init = { type: 'stream', id: 's', name: 'n', size: 3 };
  client.link.write(JSON.stringify(init), { packet: init });
  const before = wireCopies.count;
  client.link.write(chunkEncode('s', new Uint8Array([1, 2, 3])));
  await until(() => server.delivered.length === 2);
  assert.equal(server.delivered[1].sealed, true);
  assert.equal(wireCopies.count, before);
  const plain = await setup();
  await until(() => plain.client.link.endpoint.state === 'established');
  plain.client.link.write(chunkEncode('p', new Uint8Array([1])));
  await until(() => plain.server.delivered.length === 1);
  assert.equal(wireCopies.count, before + 1);
});

test('Link: plain chunks behind records keep order, stay plain', async () => {
  const pair = await setup();
  const { client, server } = pair;
  await until(() => client.link.endpoint.state === 'established');
  const held = [];
  client.tap = (data) => {
    held.push(data);
    return null;
  };
  // Starting with the byte of a record
  const marked = new Uint8Array(32).fill(1);
  client.link.write(call('s1'));
  client.link.write(streamPacket('p'));
  client.link.write(call('s2'));
  client.link.write(chunkEncode('p', marked));
  client.link.write(chunkEncode('unknown', marked));
  client.link.write(call('s3'));
  await until(() => held.length === 6);
  for (const data of held) server.link.receive(data);
  await until(() => server.delivered.length === 6);
  const kinds = server.delivered.map(({ packet, data }) => {
    if (packet) return packet.id;
    return chunkDecode(data).id;
  });
  assert.deepEqual(kinds, ['s1', 'p', 's2', 'p', 'unknown', 's3']);
  const sealed = server.delivered.map((item) => item.sealed);
  assert.deepEqual(sealed, [true, false, true, false, false, true]);
  assert.deepEqual(chunkDecode(server.delivered[3].data).payload, marked);
  assert.equal(server.link.endpoint.state, 'established');
});

test('Link: a plain call that can not be written fails alone', async () => {
  const { client, server, state } = await setup({
    session: 'off',
    protect: [],
  });
  const gate = Promise.withResolvers();
  client.drain = () => gate.promise;
  client.writable = false;
  client.link.write(call('first'));
  client.tap = (data) => {
    if (data.includes('large')) throw new RangeError('Too large');
    return data;
  };
  const failures = [];
  const fail = (error) => failures.push(error.message);
  client.link.write(call('large'), { id: 'large', fail });
  client.link.write(call('next'), { id: 'next', fail });
  client.writable = true;
  gate.resolve();
  await until(() => server.delivered.length === 2);
  const ids = server.delivered.map(({ packet }) => packet.id);
  assert.deepEqual(ids, ['first', 'next']);
  assert.deepEqual(failures, ['Too large']);
  assert.equal(state.closed, false);
  // A lost chunk has nobody to settle it: the connection ends
  client.tap = () => {
    throw new RangeError('Too large');
  };
  client.writable = false;
  client.drain = async () => {};
  assert.throws(() => client.link.write(chunkEncode('s', new Uint8Array(1))));
});

test('Link: a record larger than the opening window is opened', async () => {
  const { client, server } = await setup();
  await until(() => client.link.endpoint.state === 'established');
  const large = (id) =>
    JSON.stringify({
      type: 'call',
      id,
      method: 'secure/run',
      args: '\u044f'.repeat(5 * 1024 * 1024),
    });
  client.link.write(call('1'));
  client.link.write(large('2'));
  client.link.write(large('3'));
  client.link.write(call('4'));
  await until(() => server.delivered.length === 4);
  const ids = server.delivered.map(({ packet }) => packet.id);
  assert.deepEqual(ids, ['1', '2', '3', '4']);
});
