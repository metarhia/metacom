'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { monitorEventLoopDelay } = require('node:perf_hooks');
const { spawn } = require('node:child_process');
const { scrypt } = require('node:crypto');
const path = require('node:path');

const { Metacom } = require('../lib/metacom.js');
const { MetacomPeer } = require('../lib/peer.js');
const { until } = require('./helpers/until.js');
const rtc = require('./helpers/rtc.js');
const helpers = require('./helpers/sealed.js');
const { createKeys, startServer, responder, initiator, connectRelay } = helpers;
const { identityOf } = helpers;
const { RtcMockPeer, rtcSignals, rtcOptions } = rtc;

globalThis.RTCPeerConnection = RtcMockPeer;

const MiB = 1024 * 1024;
// Calls that carry a whole bulk transfer, given time on a loaded machine
const LONG_CALLS = { callTimeout: 60000 };

const setup = async (t) => {
  const { keys, fingerprint } = await createKeys();
  const started = await startServer(t, responder(keys));
  const protection = initiator(fingerprint);
  const connected = connectRelay(started.port, protection, LONG_CALLS);
  t.after(() => connected.client.close());
  const { client } = connected;
  await client.open();
  await client.load('secure', 'open');
  await until(() => client.protection.endpoint.state === 'established');
  return { ...started, ...connected };
};

const countReadable = async (readable) => {
  let total = 0;
  for await (const chunk of readable) total += chunk.length;
  return total;
};

test('Volume: server streams pass backpressure', async (t) => {
  const { client } = await setup(t);
  const size = 8 * MiB;
  const cases = [
    ['open', false, false],
    ['open', true, false],
    ['secure', false, true],
  ];
  for (const [unit, own, protect] of cases) {
    const readable = client.createReadable({ protect });
    const counting = countReadable(readable);
    await client.api[unit].bulk({ id: readable.id, size, own });
    assert.equal(await counting, size, `${unit} own=${own}`);
  }
});

const upload = async (client, unit, size, protect) => {
  const writable = client.createStream('u', size, { protect });
  const counting = client.api[unit].count({ id: writable.id });
  const chunk = new Uint8Array(64 * 1024).fill(3);
  for (let sent = 0; sent < size; sent += chunk.length) {
    if (!writable.write(chunk)) await writable.drain();
  }
  writable.end();
  return counting;
};

// Larger than what waited for delivery before records opened pipelined
test('Volume: protected bulk both ways stays open', async (t) => {
  const { client, relay } = await setup(t);
  const size = 128 * MiB;
  assert.equal(await upload(client, 'secure', size, true), size);
  const readable = client.createReadable({ protect: true });
  const counting = countReadable(readable);
  await client.api.secure.bulk({ id: readable.id, size });
  assert.equal(await counting, size);
  assert.equal(relay.closes, 0);
});

// More records than could wait for delivery before
test('Volume: a burst of sealed calls', async (t) => {
  const { client, relay } = await setup(t);
  const count = 9000;
  const calls = [];
  for (let i = 0; i < count; i++) calls.push(client.api.secure.echo({ i }));
  const results = await Promise.all(calls);
  assert.ok(results.every((result, i) => result.args.i === i && result.sealed));
  assert.equal(relay.closes, 0);
});

test('Volume: an RTC host takes protected bursts and bulk', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const signaling = rtcSignals();
  const protection = { session: 'auto', identity: identityOf(keys) };
  const options = rtcOptions(signaling, 'answerer');
  const host = new MetacomPeer({ rtc: options, protection });
  host.register(
    'secure',
    {
      echo: (args, context) => ({ args, sealed: context.sealed }),
      count: async ({ id }, context) => {
        let total = 0;
        for await (const chunk of context.getStream(id)) total += chunk.length;
        return total;
      },
    },
    { protect: true },
  );
  t.after(() => host.close());
  await host.open();
  const client = Metacom.create('rtc-host', {
    transport: 'webrtc',
    rtc: rtcOptions(signaling),
    protection: initiator(fingerprint),
    ...LONG_CALLS,
  });
  t.after(() => client.close());
  await client.open();
  await client.load('secure');
  await until(() => client.protection.endpoint.state === 'established');
  const calls = [];
  for (let i = 0; i < 9000; i++) calls.push(client.api.secure.echo({ i }));
  const results = await Promise.all(calls);
  assert.ok(results.every((result, i) => result.args.i === i && result.sealed));
  const size = 64 * MiB;
  assert.equal(await upload(client, 'secure', size, true), size);
  assert.equal(client.active, true);
});

// Calls of one connection, one after another, while another connection
// sends a burst: the slowest of them and the event loop delay meanwhile
const probeBurst = async (t, unit) => {
  const { keys, fingerprint } = await createKeys();
  const started = await startServer(t, responder(keys));
  const connect = async () => {
    const protection = initiator(fingerprint);
    const connected = connectRelay(started.port, protection, LONG_CALLS);
    t.after(() => connected.client.close());
    const { client } = connected;
    await client.open();
    await client.load('secure', 'open');
    await until(() => client.protection.endpoint.state === 'established');
    return connected;
  };
  const burst = await connect();
  const probe = await connect();
  await probe.client.api.secure.echo({ warm: true });
  const delay = monitorEventLoopDelay({ resolution: 10 });
  delay.enable();
  const calls = [];
  for (let i = 0; i < 8000; i++) calls.push(burst.client.api[unit].echo({ i }));
  const state = { done: false, slowest: 0, count: 0 };
  const burstDone = Promise.all(calls).then((results) => {
    state.done = true;
    return results;
  });
  while (!state.done) {
    const begin = performance.now();
    await probe.client.api.secure.echo({ probe: state.count });
    state.slowest = Math.max(state.slowest, performance.now() - begin);
    state.count++;
  }
  delay.disable();
  const results = await burstDone;
  assert.equal(results.length, 8000);
  assert.equal(burst.relay.closes + probe.relay.closes, 0);
  const lag = { max: delay.max / 1e6, p99: delay.percentile(99) / 1e6 };
  return { slowest: state.slowest, count: state.count, lag };
};

test('Volume: a sealed burst does not stall other connections', async (t) => {
  const plain = await probeBurst(t, 'open');
  const sealed = await probeBurst(t, 'secure');
  t.diagnostic(`plain ${JSON.stringify(plain)}`);
  t.diagnostic(`sealed ${JSON.stringify(sealed)}`);
  // A sanity bound: the two bursts run at different moments of a loaded
  // machine, the window itself is checked by a link test
  const bound = Math.max(plain.slowest, 250) * 4 + 1000;
  assert.ok(sealed.slowest < bound, JSON.stringify({ plain, sealed }));
});

// Jobs that hold every crypto thread of this process for a while
const stallThreads = (count) => {
  const options = { N: 2 ** 17, r: 8, p: 2, maxmem: 256 * MiB };
  const jobs = [];
  for (let i = 0; i < count; i++) {
    const job = new Promise((resolve) => {
      scrypt('stall', `salt${i}`, 32, options, () => resolve());
    });
    jobs.push(job);
  }
  return Promise.all(jobs);
};

// Lines a child process printed, each a JSON message
const runUpload = (args, onMessage) =>
  new Promise((resolve) => {
    const file = path.join(__dirname, 'fixtures', 'sealed-upload.js');
    const child = spawn(process.execPath, [file, ...args], {
      stdio: ['ignore', 'pipe', 'inherit'],
      timeout: 120000,
    });
    let rest = '';
    child.stdout.on('data', (data) => {
      const lines = (rest + data).split('\n');
      rest = lines.pop();
      for (const line of lines) onMessage(JSON.parse(line));
    });
    child.on('exit', (code) => resolve(code));
  });

test('Volume: a protected upload while the crypto threads stall', async (t) => {
  const { keys, fingerprint } = await createKeys();
  const { port, logger } = await startServer(t, responder(keys));
  const size = 512 * MiB;
  const messages = [];
  const stalls = [];
  const args = [String(port), fingerprint, String(size)];
  const code = await runUpload(args, (message) => {
    messages.push(message);
    if (message.uploading) stalls.push(stallThreads(16));
  });
  await Promise.all(stalls);
  const result = messages.at(-1);
  t.diagnostic(JSON.stringify(result));
  assert.equal(code, 0, JSON.stringify(result));
  assert.equal(stalls.length, 1);
  assert.equal(result.total, size);
  assert.equal(result.closes, 0);
  assert.deepEqual(logger.errors, []);
});
