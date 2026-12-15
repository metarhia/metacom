'use strict';

const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { Server, Context } = require('../lib/server.js');
const { ClientWsTransport } = require('../lib/client.js');
const { until } = require('./helpers/until.js');

const noop = () => {};
const logger = { log: noop, info: noop, warn: noop, error: noop, debug: noop };

// Records every context it is given, enter() may be held or refused
class RecordingProcedure {
  access = 'public';
  entered = [];
  left = [];
  invoked = [];
  gate = null;
  refusal = null;

  constructor(handler) {
    this.handler = handler;
  }

  async enter(context) {
    this.entered.push(context);
    if (this.gate) await this.gate;
    if (this.refusal) throw this.refusal;
  }

  leave(context) {
    this.left.push(context);
  }

  invoke(context, args) {
    this.invoked.push(context);
    return this.handler(args, context);
  }
}

const startServer = async (t, procedures) => {
  const application = {
    console: logger,
    auth: {},
    getMethod: (unit, _version, name) => procedures[name] ?? null,
  };
  const options = {
    host: '127.0.0.1',
    port: 0,
    protocol: 'http',
    timeouts: { bind: 100 },
    generateId: randomUUID,
  };
  const server = new Server(application, options);
  await server.listen();
  t.after(() => server.close());
  const { port } = server.httpServer.address();
  const transport = new ClientWsTransport(`ws://127.0.0.1:${port}/`);
  const replies = new Map();
  transport.on('message', (data) => {
    const packet = JSON.parse(data);
    replies.set(packet.id, packet);
  });
  await transport.open();
  t.after(() => transport.close());
  const call = (name, id = randomUUID()) => {
    const packet = { type: 'call', id, method: `test/${name}`, args: {} };
    transport.write(JSON.stringify(packet));
    return id;
  };
  const cancel = (id) =>
    transport.write(JSON.stringify({ type: 'cancel', id }));
  const reply = async (id) => {
    await until(() => replies.has(id));
    return replies.get(id);
  };
  return { server, call, cancel, reply };
};

test('Procedure: enter and leave get the call context', async (t) => {
  const ok = new RecordingProcedure((args, context) => context.signal.aborted);
  const failing = new RecordingProcedure(() => {
    throw new Error('Handler failed');
  });
  const { call, reply } = await startServer(t, { ok, failing });

  const done = await reply(call('ok'));
  assert.equal(done.result, false);
  assert.equal(ok.entered.length, 1);
  const context = ok.entered[0];
  assert.ok(context instanceof Context);
  assert.ok(context.client);
  assert.ok(context.signal instanceof AbortSignal);
  assert.equal(ok.invoked[0], context);
  assert.deepEqual(ok.left, [context]);

  const failed = await reply(call('failing'));
  assert.equal(failed.error.code, 500);
  assert.equal(failing.entered.length, 1);
  assert.deepEqual(failing.left, [failing.entered[0]]);
  assert.equal(failing.invoked[0], failing.entered[0]);
});

test('Procedure: a call cancelled before invoke still leaves', async (t) => {
  const held = new RecordingProcedure(() => 'never');
  let release = null;
  held.gate = new Promise((resolve) => {
    release = resolve;
  });
  const { server, call, cancel } = await startServer(t, { held });
  const id = call('held');
  await until(() => held.entered.length === 1);
  const context = held.entered[0];
  cancel(id);
  await until(() => context.signal.aborted);
  assert.equal(await server.drain(0), false);
  const drained = server.drain(1000);
  release();
  assert.equal(await drained, true);
  assert.deepEqual(held.left, [context]);
  assert.deepEqual(held.invoked, []);
});

test('Procedure: an enter refusal is answered with its code', async (t) => {
  const limited = new RecordingProcedure(() => 'never');
  limited.refusal = Object.assign(new Error('Too many calls'), { code: 429 });
  const busy = new RecordingProcedure(() => 'never');
  busy.refusal = new Error('Queue is full');
  const named = new RecordingProcedure(() => 'never');
  named.refusal = Object.assign(new Error('Odd code'), { code: 'EBUSY' });
  const { call, reply } = await startServer(t, { limited, busy, named });
  const tooMany = await reply(call('limited'));
  assert.equal(tooMany.error.code, 429);
  const unavailable = await reply(call('busy'));
  assert.equal(unavailable.error.code, 503);
  const other = await reply(call('named'));
  assert.equal(other.error.code, 503);
  for (const proc of [limited, busy, named]) {
    assert.equal(proc.entered.length, 1);
    assert.deepEqual(proc.left, [], 'a refused call never entered');
    assert.deepEqual(proc.invoked, []);
  }
});
