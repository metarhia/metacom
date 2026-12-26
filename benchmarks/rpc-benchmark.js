'use strict';

const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const { Metacom, Server } = require('#metacom');

const WARMUP = 256;
const CALLS = 2048;
const noop = () => {};

const echo = (sealed) => (args, context) => {
  assert.equal(context.sealed, sealed);
  return args;
};

const measure = async (call, concurrency, count) => {
  const latencies = new Float64Array(count);
  const run = async (_, lane) => {
    for (let id = lane; id < count; id += concurrency) {
      const start = performance.now();
      const reply = await call({ id });
      latencies[id] = performance.now() - start;
      assert.equal(reply.id, id);
    }
  };
  const start = performance.now();
  await Promise.all(Array.from({ length: concurrency }, run));
  const duration = performance.now() - start;
  latencies.sort();
  const percentile = (p) => latencies[Math.ceil(count * p) - 1].toFixed(3);
  return {
    concurrency,
    'calls/s': Math.round((count * 1000) / duration),
    'p50 ms': percentile(0.5),
    'p95 ms': percentile(0.95),
  };
};

const main = async () => {
  const { subtle } = globalThis.crypto;
  const identity = await subtle.generateKey('Ed25519', false, [
    'sign',
    'verify',
  ]);
  const host = '127.0.0.1';
  const logger = { ...console, log: noop, info: noop };
  const server = new Server(
    { console: logger },
    {
      host,
      port: 0,
      protocol: 'http',
      nagle: false,
      protection: { identity },
    },
  );
  server.register('bench', { normal: echo(false), sealed: echo(true) });
  let client;
  try {
    await server.listen();
    const { port } = server.httpServer.address();
    const protection = {
      session: 'required',
      trusted: [identity.publicKey],
      protect: ['bench/sealed'],
    };
    client = await Metacom.connect(`ws://${host}:${port}/`, { protection });
    const session = client.protection.endpoint.id;
    await client.load('bench');
    const rows = [];
    for (const concurrency of [1, 32]) {
      for (const method of ['normal', 'sealed']) {
        const call = client.api.bench[method];
        await measure(call, concurrency, WARMUP);
        const result = await measure(call, concurrency, CALLS);
        assert.equal(client.protection.endpoint.id, session);
        rows.push({ method, ...result });
      }
    }
    console.log(
      `WebSocket loopback, Node ${process.version}, ${CALLS} calls per row`,
    );
    console.table(rows);
  } finally {
    client?.close();
    await server.close();
  }
};

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
