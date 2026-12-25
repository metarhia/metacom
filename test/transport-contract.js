'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { Metacom } = require('../lib/metacom.js');
const { ClientTransport } = require('../lib/client.js');
const transport = require('../lib/transport.js');
const { allTransports, getTransport, registerTransport } = transport;

const REQUIRED_CAPABILITIES = ['duplex', 'streams', 'events'];

const assertCapabilities = (capabilities, name) => {
  assert.ok(
    capabilities && typeof capabilities === 'object',
    `${name}: capabilities must be an object`,
  );
  for (const key of REQUIRED_CAPABILITIES) {
    assert.ok(
      typeof capabilities[key] === 'boolean',
      `${name}: capabilities.${key} must be a boolean`,
    );
  }
};

const assertMethod = (target, method, name) => {
  assert.equal(
    typeof target.prototype[method],
    'function',
    `${name}: must have method '${method}'`,
  );
};

test('Transport registry: built-in adapters are registered', () => {
  const names = Array.from(allTransports(), (entry) => entry[0]);
  assert.ok(names.includes('ws'), 'ws adapter must be registered');
  assert.ok(names.includes('http'), 'http adapter must be registered');
  assert.ok(names.includes('event'), 'event adapter must be registered');
});

test('Transport registry: getTransport throws for unknown name', () => {
  assert.throws(() => getTransport('unknown-transport'), /Unknown transport/);
});

test('registerTransport: rejects empty name', () => {
  assert.throws(
    () =>
      registerTransport('', {
        Client: class {},
        Server: class {},
        capabilities: {},
      }),
    /Transport name must be a non-empty string/,
  );
});

test('registerTransport: rejects non-string name', () => {
  assert.throws(
    () =>
      registerTransport(42, {
        Client: class {},
        Server: class {},
        capabilities: {},
      }),
    /Transport name must be a non-empty string/,
  );
});

test('registerTransport: rejects missing Client', () => {
  assert.throws(
    () => registerTransport('test', { Server: class {}, capabilities: {} }),
    /Client must be a constructor/,
  );
});

test('registerTransport: rejects non-function Client', () => {
  assert.throws(
    () =>
      registerTransport('test', {
        Client: 'not-a-function',
        Server: class {},
        capabilities: {},
      }),
    /Client must be a constructor/,
  );
});

test('registerTransport: rejects missing Server', () => {
  assert.throws(
    () => registerTransport('test', { Client: class {}, capabilities: {} }),
    /Server must be a constructor/,
  );
});

test('registerTransport: rejects missing capabilities', () => {
  assert.throws(
    () => registerTransport('test', { Client: class {}, Server: class {} }),
    /capabilities must be an object/,
  );
});

test('registerTransport: rejects null capabilities', () => {
  assert.throws(
    () =>
      registerTransport('test', {
        Client: class {},
        Server: class {},
        capabilities: null,
      }),
    /capabilities must be an object/,
  );
});

for (const entry of allTransports()) {
  const name = entry[0];
  const adapter = entry[1];

  // eslint-disable-next-line max-len
  test(`Transport adapter '${name}': has Client and Server constructors`, () => {
    assert.equal(typeof adapter.Client, 'function');
    assert.equal(typeof adapter.Server, 'function');
  });

  test(`Transport adapter '${name}': capabilities are valid`, () => {
    assertCapabilities(adapter.capabilities, name);
  });

  test(`Transport adapter '${name}': Client has required methods`, () => {
    for (const method of ['open', 'close', 'write', 'send']) {
      assertMethod(adapter.Client, method, `Client '${name}'`);
    }
  });

  test(`Transport adapter '${name}': Server has required methods`, () => {
    for (const method of ['write', 'close', 'send', 'error']) {
      assertMethod(adapter.Server, method, `Server '${name}'`);
    }
  });

  // eslint-disable-next-line max-len
  test(`Transport adapter '${name}': Server.capabilities match adapter capabilities`, () => {
    const serverCapabilities = adapter.Server.capabilities;
    assertCapabilities(serverCapabilities, `Server '${name}'`);
    assert.deepEqual(
      serverCapabilities,
      adapter.capabilities,
      `Server.capabilities for '${name}' must match adapter-level capabilities`,
    );
  });

  if (typeof adapter.attach !== 'undefined') {
    test(`Transport adapter '${name}': attach is a function`, () => {
      assert.equal(typeof adapter.attach, 'function');
    });

    // eslint-disable-next-line max-len
    test(`Transport adapter '${name}': attach accepts (server, options, onConnection)`, () => {
      assert.equal(
        adapter.attach.length,
        3,
        `attach for '${name}' must accept exactly 3 arguments`,
      );
    });
  }
}

test('ClientHttpTransport: open emits open and sets active', async () => {
  const { Client } = getTransport('http');
  const transport = new Client('http://localhost:9999/api');
  const events = [];
  transport.on('open', () => events.push('open'));

  assert.equal(transport.active, false, 'initially inactive');
  await transport.open();
  assert.equal(transport.active, true, 'active after open');
  assert.deepEqual(events, ['open']);
});

test('ClientHttpTransport: close emits close and clears active', async () => {
  const { Client } = getTransport('http');
  const transport = new Client('http://localhost:9999/api');
  const events = [];
  transport.on('close', () => events.push('close'));

  await transport.open();
  transport.close();
  assert.equal(transport.active, false, 'inactive after close');
  assert.deepEqual(events, ['close']);
});

test('ClientHttpTransport: double open is idempotent', async () => {
  const { Client } = getTransport('http');
  const transport = new Client('http://localhost:9999/api');
  const opens = [];
  transport.on('open', () => opens.push('open'));

  await transport.open();
  await transport.open();
  assert.deepEqual(opens, ['open'], 'open event fires only once');
});

test('ClientHttpTransport: send serialises object to JSON', async () => {
  const { Client } = getTransport('http');
  const transport = new Client('http://localhost:9999/api');
  await transport.open();

  const written = [];
  transport.write = (data) => written.push(data);
  transport.send({ type: 'call', id: '1', method: 'unit/method', args: {} });
  assert.equal(written.length, 1);
  const parsed = JSON.parse(written[0]);
  assert.equal(parsed.type, 'call');
  assert.equal(parsed.id, '1');
});

test('ClientHttpTransport: a call is parsed only by its maker', async (t) => {
  const reply = { type: 'callback', id: 'x', result: 1 };
  const respond = async () => Response.json(reply);
  t.mock.method(globalThis, 'fetch', respond);
  const parse = t.mock.method(JSON, 'parse');
  const options = { generateId: () => 'x' };
  const url = 'http://localhost:9999/api';
  const client = await Metacom.connect(url, options);
  t.after(() => client.close());
  assert.equal(await client.call('unit', 'method', { a: 1 }), 1);
  const texts = parse.mock.calls.map((entry) => entry.arguments[0]);
  assert.deepEqual(texts, [JSON.stringify(reply)]);
});

test('ClientTransport: a transport of an application gets text alone', () => {
  const seen = [];
  class OneExchange extends ClientTransport {
    duplex = false;
    active = true;
    // eslint-disable-next-line class-methods-use-this
    write(...args) {
      seen.push(args);
    }
  }
  const client = new Metacom('one://host', new OneExchange('one://host'));
  const packet = { type: 'event', name: 'unit/event' };
  client.send(packet);
  assert.deepEqual(seen, [[JSON.stringify(packet)]]);
});

test('ClientTransport: only one that announces tells of readables', () => {
  const seen = [];
  class Quiet extends ClientTransport {
    active = true;
    // eslint-disable-next-line class-methods-use-this
    write(data) {
      seen.push(JSON.parse(data));
    }
  }
  class Announcing extends Quiet {
    announces = true;
  }
  const quiet = new Metacom('own://host', new Quiet('own://host'));
  quiet.createReadable().abort();
  assert.deepEqual(seen, []);
  const client = new Metacom('own://host', new Announcing('own://host'));
  const readable = client.createReadable();
  assert.deepEqual(seen, [{ type: 'metacom:stream', id: readable.id }]);
  readable.abort();
  const { event, webrtc, ws, http } = Metacom.transport;
  const announces = (Transport) => new Transport('own://host').announces;
  const seenBy = [event, webrtc, ws, http].map(announces);
  assert.deepEqual(seenBy, [true, true, false, false]);
});

test('http adapter: not duplex, no streams, no events', () => {
  const { capabilities } = getTransport('http');
  assert.equal(capabilities.duplex, false);
  assert.equal(capabilities.streams, false);
  assert.equal(capabilities.events, false);
});

test('ws adapter: duplex, streams, events all true', () => {
  const { capabilities } = getTransport('ws');
  assert.equal(capabilities.duplex, true);
  assert.equal(capabilities.streams, true);
  assert.equal(capabilities.events, true);
});

test('event adapter: duplex, streams, events all true', () => {
  const { capabilities } = getTransport('event');
  assert.equal(capabilities.duplex, true);
  assert.equal(capabilities.streams, true);
  assert.equal(capabilities.events, true);
});
