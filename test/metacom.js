'use strict';

const http = require('node:http');
const timers = require('node:timers/promises');
const { Blob } = require('node:buffer');
const { test } = require('node:test');
const assert = require('node:assert');
const { randomUUID } = require('node:crypto');

const metautil = require('metautil');

const { WebsocketServer } = require('#ws');
const { Metacom } = require('../lib/metacom.js');
const { chunkEncode, chunkDecode } = require('../lib/chunks-node.js');

const createWsServer = () => {
  const httpServer = http.createServer();
  const wsServer = new WebsocketServer({ server: httpServer });
  return { httpServer, wsServer };
};

const listen = (httpServer, port) => {
  const executor = (resolve, reject) => {
    httpServer.listen(port, (error) => (error ? reject(error) : resolve()));
  };
  return new Promise(executor);
};

test('Client / calls', async (t) => {
  const api = {
    system: {
      introspect: { handler: async () => api },
    },
    test: {
      test: {
        handler: async () => {
          await timers.setTimeout(10);
          return { success: true };
        },
      },
      timeout: {
        handler: async () => {
          await timers.setTimeout(350);
          return { success: true };
        },
      },
      error: {
        handler: async () => {
          throw new Error('Error message');
        },
      },
    },
  };

  let serverConnection = null;
  const { httpServer, wsServer: mockServer } = createWsServer();
  await listen(httpServer, 8000);
  mockServer.on('connection', (connection) => {
    serverConnection = connection;
    connection.on('message', async (raw) => {
      const packet = metautil.jsonParse(raw.toString()) || {};
      const { type, id, method } = packet;
      if (type !== 'call') return;
      const route = method.split('/');
      const unit = route[0];
      const name = route[1];
      try {
        const result = await api[unit][name].handler();
        connection.send(JSON.stringify({ type: 'callback', id, result }));
      } catch ({ message }) {
        const packet = { type: 'callback', id, error: { code: 400, message } };
        connection.send(JSON.stringify(packet));
      }
    });
  });

  let client = null;

  t.after(() => void httpServer.close());

  t.beforeEach(async () => {
    const options = { callTimeout: 300 };
    client = await Metacom.connect('ws://localhost:8000/', options);
    await client.load('test');
  });

  t.afterEach(() => void client.close());

  await t.test('handles simple api calls', async () => {
    const result = await client.api.test.test();
    assert.deepStrictEqual(result, { success: true });
  });

  await t.test('handles parallel api calls', async () => {
    const promises = new Array(10).fill(null);
    for (let i = 0; i < promises.length; i++) {
      promises[i] = client.api.test.test();
    }
    const results = await Promise.all(promises);
    for (const result of results) {
      assert.deepStrictEqual(result, { success: true });
    }
  });

  await t.test('handles call timeouts', async () => {
    const promise = client.api.test.timeout();
    await assert.rejects(promise, new Error('Request timeout'));
  });

  await t.test('handles api errors', async () => {
    await assert.rejects(
      client.api.test.error(),
      (error) => error.message === 'Error message' && error.code === 400,
    );
  });

  await t.test('emits error when server sends invalid JSON', async () => {
    const errorPromise = new Promise((resolve) => {
      client.once('error', resolve);
    });
    assert.ok(
      serverConnection,
      'expected WebSocket connection from mock server',
    );
    serverConnection.send('not json');
    const error = await errorPromise;
    assert.match(error.message, /Invalid JSON packet/);
  });

  await t.test('ignores packet errors without error listener', async () => {
    serverConnection.send('not json');
    await timers.setTimeout(20);
    const result = await client.api.test.test();
    assert.deepStrictEqual(result, { success: true });
  });
});

test('Client / stale callback', async (t) => {
  const api = {
    system: {
      introspect: { handler: async () => api },
    },
    test: {
      test: {
        handler: async () => {
          await timers.setTimeout(10);
          return { success: true };
        },
      },
    },
  };

  const { httpServer, wsServer: mockServer } = createWsServer();
  await listen(httpServer, 8010);
  mockServer.on('connection', (connection) => {
    connection.on('message', async (raw) => {
      const packet = metautil.jsonParse(raw.toString()) || {};
      const { type, id, method } = packet;
      const route = method?.split('/') || [];
      const unit = route[0];
      const name = route[1];
      if (type !== 'call') return;
      try {
        const handler = api[unit]?.[name]?.handler;
        const result = (handler ? await handler() : undefined) ?? { ok: true };
        connection.send(JSON.stringify({ type: 'callback', id, result }));
        const staleId = 'stale-id-not-in-calls';
        const stale = { type: 'callback', id: staleId, result: null };
        connection.send(JSON.stringify(stale));
      } catch ({ message }) {
        const errorPacket = {
          type: 'callback',
          id,
          error: { code: 400, message },
        };
        connection.send(JSON.stringify(errorPacket));
      }
    });
  });

  t.after(() => void httpServer.close());

  await t.test('drops a late callback for an unknown id', async () => {
    const client = await Metacom.connect('ws://localhost:8010/');
    const errors = [];
    client.on('error', (error) => errors.push(error));
    await client.load('test');
    const result = await client.api.test.test();
    assert.deepStrictEqual(result, { success: true });
    await timers.setTimeout(20);
    assert.deepStrictEqual(errors, []);
    client.close();
  });
});

test('Client / events', async (t) => {
  const api = {
    system: {
      introspect: { handler: async () => api },
    },
    test: {
      echo: {
        handler: async () => {
          await timers.setTimeout(10);
          return { success: true };
        },
      },
    },
  };

  const { httpServer, wsServer: mockServer } = createWsServer();
  await listen(httpServer, 8001);
  mockServer.on('connection', (connection) => {
    const pingInterval = setInterval(() => {
      const packet = { type: 'event', name: 'test/ping', data: { ping: true } };
      connection.send(JSON.stringify(packet));
    }, 100);
    connection.on('close', () => void clearInterval(pingInterval));
    connection.on('message', async (raw) => {
      const packet = metautil.jsonParse(raw.toString()) || {};
      if (packet.type === 'call' && packet.method === 'system/introspect') {
        const introspection = { type: 'callback', id: packet.id, result: api };
        connection.send(JSON.stringify(introspection));
        return;
      }
      const { type, name, data } = packet;
      if (type !== 'event') return;
      const route = name.split('/');
      const unit = route[0];
      const event = route[1];
      const result = await api[unit][event].handler(data);
      connection.send(JSON.stringify({ type: 'event', name, data: result }));
    });
  });

  let client = null;

  t.after(() => void httpServer.close());

  t.beforeEach(async () => {
    client = await Metacom.connect('ws://localhost:8001/');
    await client.load('test');
  });

  t.afterEach(() => void client.close());

  await t.test('handles events from server', async () => {
    const ping = await new Promise((resolve) => {
      client.api.test.on('ping', resolve);
    });
    assert.deepStrictEqual(ping, { ping: true });
  });
});

test('Client / stream', async (t) => {
  const storage = new Map();

  const handleBinary = (chunk) => {
    const { id, payload } = chunkDecode(chunk);
    const stream = storage.get(id);
    if (!stream) return;
    const stringChunk = Buffer.from(payload).toString('utf8');
    stream.data.push(stringChunk);
  };

  const handleOutgoingStream = async (connection, { id, name, blob }) => {
    const initPacket = { type: 'stream', id, name, size: blob.size };
    const endPacket = { type: 'stream', id, status: 'end' };
    connection.send(JSON.stringify(initPacket));
    const reader = blob.stream().getReader();
    let chunk = await reader.read();
    while (!chunk.done) {
      const encoded = chunkEncode(id, chunk.value);
      connection.sendBinary(Buffer.from(encoded));
      chunk = await reader.read();
    }
    connection.send(JSON.stringify(endPacket));
  };

  const handleIncomingStream = ({ id, name, size, status }) => {
    const stream = storage.get(id);
    if (status) {
      if (!stream) throw new Error(`Stream ${id} is not initialized`);
      if (status === 'end') stream.status = 'ended';
      if (status === 'terminate') stream.status = 'terminated';
      return;
    }
    const valid = typeof name === 'string' && Number.isSafeInteger(size);
    if (!valid) throw new Error('Stream packet structure error');
    if (stream) throw new Error(`Stream ${id} is already initialized`);
    {
      const stream = { name, size, data: [], status: 'init' };
      storage.set(id, stream);
    }
  };

  const api = {
    system: {
      introspect: { handler: async () => api },
    },
    test: {
      getStreamData: {
        handler: async ({ id }) => storage.get(id),
      },
      download: {
        handler: async ({ name }, connection) => {
          const id = randomUUID();
          const data = 'Some random data for upload to the client';
          const blob = new Blob([data]);
          handleOutgoingStream(connection, { id, name, blob });
          return { id };
        },
      },
    },
  };

  const { httpServer, wsServer: mockServer } = createWsServer();
  await listen(httpServer, 8002);
  mockServer.on('connection', (connection) => {
    const pingInterval = setInterval(() => {
      const packet = { type: 'event', name: 'test/ping', data: { ping: true } };
      connection.send(JSON.stringify(packet));
    }, 100);
    connection.on('close', () => void clearInterval(pingInterval));
    connection.on('message', async (raw, isBinary) => {
      if (isBinary) return void handleBinary(new Uint8Array(raw));
      const packet = metautil.jsonParse(raw.toString()) || {};
      if (packet.type === 'call' && packet.method === 'system/introspect') {
        const introspection = { type: 'callback', id: packet.id, result: api };
        return void connection.send(JSON.stringify(introspection));
      }
      if (packet.type === 'stream') return void handleIncomingStream(packet);
      const { type, id, method, args } = packet;
      const route = method.split('/');
      const unit = route[0];
      const name = route[1];
      if (type !== 'call') return;
      const result = await api[unit][name].handler(args, connection);
      connection.send(JSON.stringify({ type: 'callback', id, result }));
    });
  });

  let client = null;

  t.after(() => void httpServer.close());

  t.beforeEach(async () => {
    client = await Metacom.connect('ws://localhost:8002/');
    await client.load('test');
  });

  t.afterEach(() => void client.close());

  await t.test('handles file uploads', async () => {
    const data = 'Some random data for upload to the server';
    const name = 'upload-stream';
    const blob = new Blob([data]);
    blob.name = name;
    const stream = client.createBlobUploader(blob);
    await stream.upload();
    const uploadedFile = await client.api.test.getStreamData({ id: stream.id });
    assert.strictEqual(uploadedFile.name, name);
    assert.strictEqual(uploadedFile.size, blob.size);
    assert.strictEqual(uploadedFile.data.join(''), data);
    assert.strictEqual(uploadedFile.status, 'ended');
  });

  await t.test('uploads a blob in small chunks', async () => {
    const chunk = 64 * 1024;
    const text = 'a'.repeat(chunk) + 'b'.repeat(chunk) + 'c'.repeat(5);
    const bytes = new TextEncoder().encode(text);
    // One chunk of the size of the file, as some browsers give it
    const stream = () => ReadableStream.from([bytes]);
    const blob = { name: 'large', size: bytes.length, stream };
    const uploader = client.createBlobUploader(blob);
    await uploader.upload();
    const { data } = await client.api.test.getStreamData({ id: uploader.id });
    const sizes = data.map((part) => part.length);
    assert.deepStrictEqual(sizes, [chunk, chunk, 5]);
    assert.strictEqual(data.join(''), text);
  });

  await t.test('handles file downloads', async () => {
    const name = 'download-stream';
    const { id } = await client.api.test.download({ name });
    const readable = client.getStream(id);
    const blob = await readable.toBlob();
    const data = await blob.text();
    assert.strictEqual(data, 'Some random data for upload to the client');
  });
});

test('Client / different ID generation strategies', async (t) => {
  const api = {
    system: {
      introspect: { handler: async () => api },
    },
    test: {
      test: {
        handler: async () => {
          await timers.setTimeout(10);
          return { success: true };
        },
      },
    },
  };

  const { httpServer, wsServer: mockServer } = createWsServer();
  await listen(httpServer, 8004);
  mockServer.on('connection', (connection) => {
    connection.on('message', async (raw) => {
      const packet = metautil.jsonParse(raw.toString()) || {};
      const { type, id, method } = packet;
      if (type !== 'call') return;
      const route = method.split('/');
      const unit = route[0];
      const name = route[1];
      try {
        const result = await api[unit][name].handler();
        connection.send(JSON.stringify({ type: 'callback', id, result }));
      } catch ({ message }) {
        const packet = { type: 'callback', id, error: { code: 400, message } };
        connection.send(JSON.stringify(packet));
      }
    });
  });

  t.after(() => void httpServer.close());

  await t.test('works with UUID generation', async () => {
    const client = await Metacom.connect('ws://localhost:8004/');
    await client.load('test');
    const result = await client.api.test.test();
    assert.deepStrictEqual(result, { success: true });
    client.close();
  });
});

test('Client / terminates streams on disconnect', async (t) => {
  const id = randomUUID();
  const { httpServer, wsServer } = createWsServer();
  await listen(httpServer, 8094);
  t.after(() => void httpServer.close());
  wsServer.on('connection', (connection) => {
    const packet = { type: 'stream', id, name: 'file', size: 10 };
    connection.send(JSON.stringify(packet));
    connection.on('message', () => connection.terminate());
  });
  const options = { reconnectTimeout: 10_000 };
  const client = await Metacom.connect('ws://localhost:8094/', options);
  t.after(() => void client.close());
  await timers.setTimeout(50);
  const stream = client.getStream(id);
  const closed = client.toPromise('close');
  client.write('drop');
  await closed;
  await timers.setTimeout(10);
  assert.strictEqual(stream.status, 'terminated');
  const message = 'Stream is not initialized';
  assert.throws(() => client.getStream(id), { message });
});

test('Client / HTTP rejects call on failed request', async (t) => {
  const httpServer = http.createServer((req, res) => {
    res.writeHead(502, { 'Content-Type': 'text/html' });
    res.end('<h1>Bad Gateway</h1>');
  });
  await listen(httpServer, 8095);
  t.after(() => void httpServer.close());
  const options = { callTimeout: 5000 };
  const unreachable = await Metacom.connect(
    'http://localhost:8096/api',
    options,
  );
  const gateway = await Metacom.connect('http://localhost:8095/api', options);
  t.after(() => {
    unreachable.close();
    gateway.close();
  });
  const start = Date.now();
  await assert.rejects(unreachable.load('test'), { code: 503 });
  await assert.rejects(gateway.load('test'), { code: 502 });
  assert.ok(Date.now() - start < options.callTimeout);
});

test('Client / HTTP does not follow a redirect', async (t) => {
  const urls = [];
  const httpServer = http.createServer((req, res) => {
    req.resume();
    urls.push(req.url);
    const isFirst = req.url === '/api';
    const status = isFirst ? 307 : 200;
    const headers = { Location: '/other', 'Content-Type': 'application/json' };
    res.writeHead(status, headers);
    res.end('{}');
  });
  await listen(httpServer, 0);
  t.after(() => void httpServer.close());
  const { port } = httpServer.address();
  const client = await Metacom.connect(`http://127.0.0.1:${port}/api`);
  t.after(() => client.close());
  const refused = client.call('auth', 'signIn', { password: 'secret' });
  await assert.rejects(refused, { code: 503 });
  assert.deepEqual(urls, ['/api']);
});

test('Client / a late restore leaves the queue to the next', async (t) => {
  const { startServer } = require('./helpers/server.js');
  const { until } = require('./helpers/until.js');
  const { server, port } = await startServer(t);
  const sockets = [];
  server.httpServer.on('upgrade', (req, socket) => sockets.push(socket));
  const signedIn = new WeakSet();
  const order = [];
  server.register('auth', {
    restore: (args, context) => void signedIn.add(context.client),
  });
  server.register('data', {
    list: (args, context) => void order.push(signedIn.has(context.client)),
  });
  // Each run signs in, then holds until the test lets it end
  const runs = [];
  const restore = async (metacom) => {
    const run = { gate: Promise.withResolvers(), held: false, done: false };
    runs.push(run);
    try {
      await metacom.load('auth');
      await metacom.api.auth.restore();
      run.held = true;
      await run.gate.promise;
    } finally {
      run.done = true;
    }
  };
  const url = `ws://127.0.0.1:${port}/`;
  const options = { reconnectTimeout: 10, queueSize: 10, restore };
  const client = Metacom.create(url, options);
  client.on('error', () => {});
  t.after(() => client.close());
  await client.open();
  await until(() => runs[0]?.held);
  sockets[0].destroy();
  await until(() => runs[1]?.held);
  const call = { type: 'call', id: 'q', method: 'data/list', args: {} };
  assert.equal(client.deliver(JSON.stringify(call), 0, 'q'), true);
  runs[0].gate.resolve();
  await until(() => runs[0].done);
  await timers.setImmediate();
  assert.equal(client.queued('q'), true, 'the first run ended late');
  runs[1].gate.resolve();
  await until(() => order.length === 1);
  assert.deepEqual(order, [true]);
});

test('Client / refresh replaces methods and keeps listeners', async (t) => {
  const { Metacom } = require('../lib/metacom.js');
  const { ClientTransport, TRANSPORTS } = require('../lib/client.js');
  class TabTransport extends ClientTransport {
    sent = [];
    async open() {
      this.active = true;
      this.emit('open');
    }
    close() {
      this.active = false;
      this.emit('close');
    }
    // The worker negotiates for a tab
    // eslint-disable-next-line class-methods-use-this
    endpoint() {
      return {};
    }
    write(data) {
      this.sent.push(JSON.parse(data));
    }
    reply(index, names) {
      const methods = Object.fromEntries(names.map((name) => [name, {}]));
      const { id } = this.sent[index];
      const packet = { type: 'callback', id, result: { chat: methods } };
      this.emit('message', JSON.stringify(packet));
    }
  }
  TRANSPORTS.tabtest = TabTransport;
  t.after(() => delete TRANSPORTS.tabtest);
  const client = new Metacom('tab', new TabTransport('tab'));
  t.after(() => client.close());
  const transport = new TabTransport('tab');
  const tab = new Metacom('tab', transport);
  t.after(() => tab.close());
  await tab.open();
  const status = (connected, replaced = false) =>
    transport.emit('status', { connected, replaced });
  const names = () => Object.keys(tab.api.chat).sort();
  status(true);
  const loading = tab.load('chat');
  transport.reply(0, ['old', 'send']);
  await loading;
  const events = [];
  tab.api.chat.on('message', (data) => events.push(data));
  status(true);
  assert.equal(transport.sent.length, 1, 'only the protection changed');
  // An offline worker knows a part of the unit: what is known stays
  status(false);
  const offline = tab.load('chat');
  transport.reply(1, ['send', 'local']);
  await offline;
  assert.deepEqual(names(), ['local', 'old', 'send']);
  status(true);
  status(true, true);
  assert.equal(transport.sent.length, 4);
  transport.reply(3, ['send', 'fresh']);
  transport.reply(2, ['send', 'stale']);
  await timers.setImmediate();
  assert.deepEqual(names(), ['fresh', 'send'], 'the older answer came late');
  const event = { type: 'event', name: 'chat/message', data: 1 };
  transport.emit('message', JSON.stringify(event));
  assert.deepEqual(events, [1]);
});

// A client whose server is the test: `push` delivers a packet or a chunk
const startFake = async (t, options = {}) => {
  const { ClientTransport } = require('../lib/client.js');
  class FakeTransport extends ClientTransport {
    sent = [];
    answer = null;
    async open() {
      this.active = true;
      this.emit('open');
    }
    close() {
      this.active = false;
      this.emit('close');
    }
    write(data) {
      if (typeof data !== 'string') return;
      const packet = JSON.parse(data);
      this.sent.push(packet);
      if (this.answer) this.answer(packet);
    }
    push(data) {
      const isBinary = ArrayBuffer.isView(data);
      return this.emit('message', isBinary ? data : JSON.stringify(data));
    }
  }
  const transport = new FakeTransport('fake');
  const client = new Metacom('fake', transport, options);
  const errors = [];
  client.on('error', (error) => errors.push(error.message));
  t.after(() => client.close());
  await client.open();
  return { client, transport, errors };
};

test('Client / a unit keeps its own members', async (t) => {
  const { client, transport, errors } = await startFake(t);
  const names = ['emit', 'on', '__proto__', 'constructor', 'then', 'send'];
  const listed = names.map((name) => [name, {}]);
  transport.answer = ({ id, method }) => {
    const isIntrospection = method === 'system/introspect';
    const chat = Object.fromEntries(listed);
    const result = isIntrospection ? { chat } : 'sent';
    transport.push({ type: 'callback', id, result });
  };
  await client.load('chat');
  await client.load('chat');
  const { chat } = client.api;
  assert.deepEqual(Object.keys(chat), ['send']);
  assert.ok(chat instanceof metautil.Emitter);
  const events = [];
  chat.on('message', (data) => events.push(data));
  transport.push({ type: 'event', name: 'chat/message', data: 1 });
  assert.deepEqual(events, [1]);
  assert.equal(await chat.send(), 'sent');
  const methods = transport.sent.map(({ method }) => method);
  const introspect = 'system/introspect';
  assert.deepEqual(methods, [introspect, introspect, 'chat/send']);
  assert.deepEqual(errors, []);
});

test('Client / a failed event listener is reported', async (t) => {
  const { client, transport, errors } = await startFake(t);
  transport.answer = ({ id }) => {
    transport.push({ type: 'callback', id, result: { chat: {} } });
  };
  await client.load('chat');
  client.api.chat.on('message', async () => {
    throw new Error('Listener failed');
  });
  transport.push({ type: 'event', name: 'chat/message', data: 1 });
  transport.push({ type: 'event', name: 'constructor/message', data: 1 });
  transport.push({ type: 'event', name: '__proto__/message', data: 1 });
  await timers.setImmediate();
  assert.deepEqual(errors, ['Listener failed']);
});

const streamInit = (id, size = 1000) => ({
  type: 'stream',
  id,
  name: 'f',
  size,
});

test('Client / streams nobody claimed share a quota', async (t) => {
  const limits = { maxUnclaimedStreams: 2, maxUnclaimedBytes: 1000 };
  const { client, transport, errors } = await startFake(t, limits);
  const expected = client.createReadable();
  for (const id of ['a', 'b', 'c', expected.id]) {
    transport.push(streamInit(id));
  }
  const refusal = { type: 'stream', id: 'c', status: 'terminate' };
  assert.deepEqual(transport.sent, [refusal]);
  assert.throws(() => client.getStream('c'), /not initialized/);
  transport.push(chunkEncode(expected.id, Buffer.alloc(1000)));
  // A claimed stream gives its place to the next one
  assert.equal(client.getStream('a').id, 'a');
  transport.push(streamInit('d'));
  assert.equal(transport.sent.length, 1);
  const b = client.getStream('b');
  transport.push(chunkEncode('b', Buffer.alloc(1000)));
  await timers.setImmediate();
  assert.equal(b.status, 'active');
  assert.deepEqual(errors, []);
  transport.push(chunkEncode('d', Buffer.alloc(1000)));
  await timers.setImmediate();
  assert.equal(errors.length, 1, 'over the bytes');
  assert.throws(() => client.getStream('d'), /not initialized/);
});

test('Client / errors show names of the peer on one line', async (t) => {
  const { transport, errors } = await startFake(t, {});
  const reported = async (data) => {
    errors.length = 0;
    transport.push(data);
    await timers.setImmediate();
    assert.equal(errors.length, 1);
    return errors[0];
  };
  const forged = `x\n203.0.113.9\tCALL\u001b[2J\u2028${'y'.repeat(200)}`;
  const shown = 'x\\u{a}203.0.113.9\\u{9}CALL\\u{1b}[2J\\u{2028}yyy';
  const named = {
    type: 'stream',
    id: 's',
    name: `${forged}${forged}`,
    size: 1,
  };
  transport.push(named);
  const chunk = chunkEncode(forged, Buffer.alloc(1));
  for (const data of [
    { type: 'stream', id: forged, status: 'end' },
    chunk,
    named,
  ]) {
    const message = await reported(data);
    assert.ok(message.includes(`Stream ${shown}`), message);
    assert.doesNotMatch(message, /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
    assert.ok(message.length < 300, `${message.length} characters`);
  }
});

test('Client / a stream nobody claimed expires', async (t) => {
  const { client, transport } = await startFake(t, { callTimeout: 100 });
  const expected = client.createReadable();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  transport.push(streamInit('a'));
  transport.push(streamInit(expected.id));
  t.mock.timers.tick(100);
  await timers.setImmediate();
  const end = { type: 'stream', id: 'a', status: 'terminate' };
  assert.deepEqual(transport.sent, [end]);
  assert.throws(() => client.getStream('a'), /not initialized/);
  assert.equal(expected.status, 'active');
});
