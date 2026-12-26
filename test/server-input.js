'use strict';

const http = require('node:http');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { chunkEncode } = require('../lib/chunks-node.js');
const { startServer } = require('./helpers/server.js');
const sealed = require('./helpers/sealed.js');
const { maskedText, openRaw } = require('./helpers/raw-ws.js');
const { until } = require('./helpers/until.js');

// A name whose conversion to text throws
const CRASH = { type: 'stream', id: 'a', name: { toString: null }, size: 1 };
const CALL = { type: 'call', id: 'c', method: 'test/hello', args: {} };

const startHello = async (t) => {
  const { server, port } = await startServer(t);
  const enter = (args, { client }) => client.initializeSession('limits');
  server.register('test', { hello: () => 'hi', enter });
  return port;
};

test('Server input: a stream name that is no text over WS', async (t) => {
  const port = await startHello(t);
  const client = openRaw(port);
  t.after(() => client.close());
  await client.opened();
  client.send(CRASH);
  const refused = await client.reply('a');
  assert.equal(refused.error.code, 400);
  client.send(CALL);
  assert.equal((await client.reply('c')).result, 'hi');
});

test('Server input: a stream name that is no text over HTTP', async (t) => {
  const port = await startHello(t);
  const res = await fetch(`http://127.0.0.1:${port}/api`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(CRASH),
  });
  assert.equal(res.status, 400);
  const { error } = await res.json();
  assert.equal(error.code, 400);
});

test('Server input: a bad frame sent with the upgrade', async (t) => {
  const port = await startHello(t);
  // RSV bits set: a protocol error
  const head = Buffer.from([0xf1, 0x80, 0, 0, 0, 0]);
  const broken = openRaw(port, { head });
  t.after(() => broken.close());
  await until(() => broken.closed);
  assert.equal(broken.status, 101);
  const close = broken.frames.find((frame) => frame.opcode === 8);
  assert.equal(close.payload.readUInt16BE(0), 1002);
  const client = openRaw(port);
  t.after(() => client.close());
  await client.opened();
  client.send(CALL);
  assert.equal((await client.reply('c')).result, 'hi');
});

test('Server input: a call sent with the upgrade is answered', async (t) => {
  const port = await startHello(t);
  const head = maskedText(JSON.stringify(CALL));
  const client = openRaw(port, { head });
  t.after(() => client.close());
  assert.equal((await client.reply('c')).result, 'hi');
});

test('Server input: a malformed packet is answered with its id', async (t) => {
  const port = await startHello(t);
  const client = openRaw(port);
  t.after(() => client.close());
  await client.opened();
  client.send({ type: 'call', id: 'm' });
  const { error } = await client.reply('m');
  assert.deepEqual(error, { message: 'Packet structure error', code: 500 });
  client.send({ type: 'call', id: 42, method: 'test/hello' });
  const anonymous = await client.reply('');
  assert.equal(anonymous.error.code, 500);
});

test('Server input: a call that cannot be serialized gets 400', async (t) => {
  const port = await startHello(t);
  const url = `http://127.0.0.1:${port}/api/test/hello`;
  const body = '['.repeat(12000) + ']'.repeat(12000);
  const signal = AbortSignal.timeout(3000);
  const res = await fetch(url, { method: 'POST', body, signal });
  assert.equal(res.status, 400);
  const { error } = await res.json();
  assert.deepEqual(error, { code: 400, message: 'Bad Request' });
});

// Methods of a server where a call can start an application session
const startLimited = async (t, options) => {
  const { server, port } = await startServer(t, options);
  server.register('test', {
    size: ({ text }) => text.length,
    enter: (args, { client }) => client.initializeSession('token'),
    leave: (args, { client }) => client.finalizeSession(),
  });
  const client = openRaw(port);
  t.after(() => client.close());
  await client.opened();
  const call = (id, method, args = {}) => {
    client.send({ type: 'call', id, method: `test/${method}`, args });
    return client.reply(id);
  };
  const closeCode = async () => {
    const isClose = ({ opcode }) => opcode === 8;
    await until(() => client.frames.some(isClose));
    return client.frames.find(isClose).payload.readUInt16BE(0);
  };
  return { client, call, closeCode };
};

const TEXT_LIMITS = { maxTextSize: 4096, maxInitialTextSize: 1024 };

test('Server input: a text is limited more before a session', async (t) => {
  const { call, client, closeCode } = await startLimited(t, TEXT_LIMITS);
  const text = 'a'.repeat(2000);
  assert.equal((await call('a', 'enter')).result, true);
  assert.equal((await call('b', 'size', { text })).result, 2000);
  assert.equal((await call('c', 'leave')).result, true);
  client.send({ type: 'call', id: 'd', method: 'test/size', args: { text } });
  assert.equal(await closeCode(), 1009);
});

test('Server input: a text is limited in a session too', async (t) => {
  const { call, client, closeCode } = await startLimited(t, TEXT_LIMITS);
  assert.equal((await call('a', 'enter')).result, true);
  const args = { text: 'a'.repeat(5000) };
  client.send({ type: 'call', id: 'b', method: 'test/size', args });
  assert.equal(await closeCode(), 1009);
});

test('Server input: binary is limited more before a session', async (t) => {
  const options = { maxMessageSize: 4096, maxInitialBinarySize: 1024 };
  const { call, client, closeCode } = await startLimited(t, options);
  const isRefused = ({ error }) => error?.code === 400;
  assert.equal((await call('a', 'enter')).result, true);
  // No stream has it: the message itself is accepted
  client.sendBinary(chunkEncode('x', Buffer.alloc(2000)));
  await until(() => client.messages.some(isRefused));
  assert.equal((await call('b', 'leave')).result, true);
  client.sendBinary(chunkEncode('x', Buffer.alloc(2000)));
  assert.equal(await closeCode(), 1009);
});

// Server with a policy for keys of its clients, and a client that has one
const connectKeyed = async (t, judge, proof, options = TEXT_LIMITS) => {
  const own = await sealed.createKeys();
  const { keys, fingerprint } = await sealed.createKeys();
  const policy = sealed.responder(keys, judge(own.fingerprint));
  const started = await sealed.startServer(t, policy, options);
  const identity = proof ? sealed.identityOf(own.keys) : undefined;
  const settings = sealed.initiator(fingerprint, { identity });
  const connected = sealed.connectRelay(started.port, settings);
  t.after(() => connected.client.close());
  return { ...started, ...connected };
};

const LONG = 'a'.repeat(2000);
const MIB = 1024 * 1024;

test('Server input: an accepted key raises the text limit', async (t) => {
  const policies = [
    (fingerprint) => ({ trusted: [fingerprint] }),
    () => ({ verify: async () => true }),
  ];
  for (const judge of policies) {
    const { client } = await connectKeyed(t, judge, true);
    await client.open();
    // Written right behind the confirm that the server is still to check
    const call = client.call('secure', 'echo', { text: LONG });
    const { args, sealed: isSealed } = await call;
    assert.equal(args.text, LONG);
    assert.equal(isSealed, true);
  }
});

test('Server input: a key alone does not raise the limit', async (t) => {
  const cases = [
    [() => ({}), false],
    [() => ({}), true],
    // Without a key the policy has nothing to judge
    [() => ({ verify: async () => true }), false],
  ];
  for (const [judge, proof] of cases) {
    const { client, state, logger } = await connectKeyed(t, judge, proof);
    await client.open();
    const early = client.call('secure', 'echo', { text: LONG });
    await assert.rejects(early, { code: 'ECONNRESET' });
    assert.ok(logger.errors.some((line) => /Message too big/.test(line)));
    await client.open();
    await client.load('secure');
    const isEstablished = () =>
      client.protection.endpoint.state === 'established';
    await until(isEstablished);
    const text = 'a'.repeat(200);
    const reply = await client.api.secure.echo({ text });
    assert.equal(reply.sealed, true);
    const late = client.api.secure.echo({ text: LONG });
    await assert.rejects(late, { code: 'ECONNRESET' });
    assert.equal(state.contexts.length, 1);
  }
});

// A client whose key the server judges until the verdict is given. Behind its
// handshake it writes 16 texts of a MiB, four times the limit before a session
const startJudged = async (t) => {
  const verdict = Promise.withResolvers();
  let isJudging = false;
  const verify = () => {
    isJudging = true;
    return verdict.promise;
  };
  const judged = await connectKeyed(t, () => ({ verify }), true, {});
  const { server, client } = judged;
  const sockets = [];
  server.httpServer.on('connection', (socket) => sockets.push(socket));
  await client.open();
  await until(() => isJudging);
  const args = { text: 'a'.repeat(MIB) };
  const calls = Array.from({ length: 16 }, () =>
    client.call('open', 'echo', args).then(
      () => 'answered',
      ({ code }) => code,
    ),
  );
  await delay(200);
  return { ...judged, calls, verdict, socket: sockets[0] };
};

test('Server input: a refused key brings nothing meanwhile', async (t) => {
  const { state, logger, calls, verdict, socket } = await startJudged(t);
  // What one read brings behind the confirm, not even one of the texts
  assert.ok(socket.bytesRead < MIB / 2, `${socket.bytesRead} bytes`);
  assert.equal(socket.destroyed, false);
  verdict.resolve(false);
  assert.deepEqual(new Set(await Promise.all(calls)), new Set(['ECONNRESET']));
  assert.ok(logger.errors.some((line) => /EUNTRUSTED/.test(line)));
  assert.deepEqual(state.contexts, []);
});

test('Server input: a key accepted late loses nothing', async (t) => {
  const { state, logger, calls, verdict, socket } = await startJudged(t);
  assert.ok(socket.bytesRead < MIB / 2, `${socket.bytesRead} bytes`);
  verdict.resolve(true);
  assert.deepEqual(new Set(await Promise.all(calls)), new Set(['answered']));
  assert.equal(state.contexts.length, 16);
  assert.deepEqual(logger.errors, []);
});

test('Server input: a session raises the limit of any key', async (t) => {
  const { server, client } = await connectKeyed(t, () => ({}), true);
  const signIn = (args, context) => context.client.startSession('keyed');
  server.register('auth', { signIn });
  await client.open();
  await client.call('auth', 'signIn');
  const { args } = await client.call('secure', 'echo', { text: LONG });
  assert.equal(args.text, LONG);
});

const requestApi = async (port, path, options, body) => {
  const target = { host: '127.0.0.1', port, path, agent: false, ...options };
  const req = http.request(target);
  // A server may answer and close before it took the whole body
  req.on('error', () => {});
  req.end(body);
  const [res] = await once(req, 'response');
  res.setEncoding('utf8');
  let text = '';
  for await (const chunk of res) text += chunk;
  return { status: res.statusCode, text };
};

test('Server input: the default limits', async (t) => {
  const port = await startHello(t);
  const request = (bytes, cookie = {}) => {
    const headers = { 'Content-Length': bytes, ...cookie };
    const path = '/api/test/hello';
    const options = { host: '127.0.0.1', port, path, method: 'POST', headers };
    const req = http.request(options);
    req.on('error', () => {});
    t.after(() => req.destroy());
    req.flushHeaders();
    return req;
  };
  const [res] = await once(request(256 * 1024 + 1), 'response');
  res.resume();
  assert.equal(res.statusCode, 413);
  const body = 'a'.repeat(4 * 1024 * 1024 + 1);
  const client = openRaw(port);
  t.after(() => client.close());
  await client.opened();
  client.send({ type: 'call', id: 'a', method: 'test/enter' });
  assert.equal((await client.reply('a')).result, true);
  const headers = { Cookie: 'token=limits' };
  const options = { method: 'POST', headers };
  const post = (text) => requestApi(port, '/api/test/hello', options, text);
  const fits = JSON.stringify(body.slice(3));
  assert.equal((await post(fits)).status, 200);
  const [refused] = await once(request(body.length, headers), 'response');
  refused.resume();
  assert.equal(refused.statusCode, 413);
});

// Header of a final masked frame, its payload is not sent
const headerOf = (opcode, bytes) => {
  const header = Buffer.alloc(14);
  header[0] = 0x80 | opcode;
  header[1] = 0xff;
  header.writeUInt32BE(bytes, 6);
  return header;
};

// Opcode, whether the client has a session, the limit in bytes
const DEFAULT_SIZES = [
  [1, false, 256 * 1024],
  [2, false, 1024 * 1024],
  [1, true, 4 * 1024 * 1024],
  [2, true, 16 * 1024 * 1024],
];

test('Server input: the default limits of a message', async (t) => {
  for (const [opcode, hasSession, limit] of DEFAULT_SIZES) {
    const fits = await startLimited(t);
    const exceeds = await startLimited(t);
    if (hasSession) {
      await fits.call('a', 'enter');
      await exceeds.call('a', 'enter');
    }
    fits.client.socket.write(headerOf(opcode, limit));
    exceeds.client.socket.write(headerOf(opcode, limit + 1));
    assert.equal(await exceeds.closeCode(), 1009);
    await delay(20);
    const isClose = (frame) => frame.opcode === 8;
    assert.equal(fits.client.frames.some(isClose), false);
  }
});

test('Server input: calls in flight have a limit', async (t) => {
  const { server, port } = await startServer(t, { maxCalls: 2 });
  const waiting = [];
  const wait = () => {
    const { promise, resolve } = Promise.withResolvers();
    waiting.push(resolve);
    return promise;
  };
  server.register('test', { wait, hello: () => 'hi' });
  const client = openRaw(port);
  t.after(() => client.close());
  await client.opened();
  for (const id of ['1', '2']) {
    client.send({ type: 'call', id, method: 'test/wait' });
  }
  await until(() => waiting.length === 2);
  // A cancelled call counts until its handler returns
  client.send({ type: 'cancel', id: '1' });
  client.send(CALL);
  const { error } = await client.reply('c');
  assert.deepEqual(error, { message: 'Too Many Requests', code: 429 });
  const other = openRaw(port);
  t.after(() => other.close());
  await other.opened();
  other.send(CALL);
  assert.equal((await other.reply('c')).result, 'hi');
  waiting[0]('done');
  waiting[1]('done');
  assert.equal((await client.reply('2')).result, 'done');
  client.send({ ...CALL, id: 'd' });
  assert.equal((await client.reply('d')).result, 'hi');
});

const upgradeFrom = async (t, port, origin) => {
  const headers = origin === null ? {} : { Origin: origin };
  const client = openRaw(port, { headers });
  t.after(() => client.close());
  await until(() => client.status !== 0);
  return client;
};

const ORIGIN_CASES = [
  [{ cors: { origin: 'https://a.test' } }, [101, 403, 403, 101]],
  [{ cors: { origin: '*' } }, [101, 101, 101, 101]],
  [{}, [101, 101, 101, 101]],
  [
    { cors: { origin: 'https://a.test' }, origins: ['*'] },
    [101, 101, 101, 101],
  ],
  [{ origins: ['https://B.test:8000'] }, [403, 101, 403, 101]],
  [{ origins: [], websocketPath: '/' }, [403, 403, 403, 101]],
];

test('Server input: origins that may open a WebSocket', async (t) => {
  const origins = ['https://a.test', 'https://b.test:8000', 'null', null];
  for (const [options, statuses] of ORIGIN_CASES) {
    const { port } = await startServer(t, options);
    const seen = [];
    for (const origin of origins) {
      const { status } = await upgradeFrom(t, port, origin);
      seen.push(status);
    }
    assert.deepEqual(seen, statuses, JSON.stringify(options));
  }
  const invalid = [{ origins: 'https://a.test' }, { origins: [''] }];
  for (const options of invalid) {
    await assert.rejects(startServer(t, options), TypeError);
  }
});

const FROM = { 'Sec-Fetch-Site': 'cross-site' };
const LINK = { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' };
const FRAME = { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'iframe' };

// What a browser or a program sends, and whether a list with a.test takes it
const REQUEST_CASES = [
  [{ Origin: 'https://a.test' }, true],
  [{ Origin: 'https://A.test', ...FROM }, true],
  [{ Origin: 'https://b.test' }, false],
  [{ Origin: 'null' }, false],
  [{ Origin: 'null', ...FROM }, false],
  [{ Origin: 'null', 'Sec-Fetch-Site': 'same-site' }, false],
  // A page with Referrer-Policy: no-referrer that calls its own server
  [{ Origin: 'null', 'Sec-Fetch-Site': 'same-origin' }, true],
  [{ Origin: 'https://b.test', ...FROM, ...LINK }, false],
  [{}, true],
  [{ 'Sec-Fetch-Site': 'none', ...LINK }, true],
  [{ 'Sec-Fetch-Site': 'same-origin' }, true],
  [{ 'Sec-Fetch-Site': 'same-site' }, false],
  [{ ...FROM }, false],
  [{ ...FROM, 'Sec-Fetch-Mode': 'no-cors', 'Sec-Fetch-Dest': 'image' }, false],
  [{ ...FROM, ...FRAME }, false],
  [{ ...FROM, ...LINK }, true],
];

test('Server input: origins that may call over HTTP', async (t) => {
  let count = 0;
  const run = () => ++count;
  const start = async (options) => {
    const { server, port } = await startServer(t, options);
    server.register('test', { run });
    return port;
  };
  const listed = await start({ origins: ['https://a.test'] });
  const call = JSON.stringify({ type: 'call', id: '1', method: 'test/run' });
  const paths = [
    ['/api/test/run', 'GET', ''],
    ['/api/test/run', 'POST', '{}'],
    ['/api', 'POST', call],
  ];
  for (const [headers, isTaken] of REQUEST_CASES) {
    const name = JSON.stringify(headers);
    for (const [path, method, body] of paths) {
      count = 0;
      const options = { method, headers };
      const reply = await requestApi(listed, path, options, body);
      assert.equal(reply.status, isTaken ? 200 : 403, name);
      assert.equal(count, isTaken ? 1 : 0, name);
      if (isTaken) continue;
      const { error } = JSON.parse(reply.text);
      assert.deepEqual(error, { message: 'Forbidden', code: 403 });
    }
    const preflight = { method: 'OPTIONS', headers };
    const { status } = await requestApi(listed, '/api', preflight);
    assert.equal(status, isTaken ? 200 : 403, `OPTIONS ${name}`);
  }
  // Without a list of its own the server asks only who may read replies
  const cors = { origin: 'https://a.test' };
  for (const options of [{}, { cors }, { cors, origins: ['*'] }]) {
    const port = await start(options);
    const headers = { Origin: 'https://b.test', ...FROM };
    const reply = await requestApi(port, '/api/test/run', { headers });
    assert.equal(reply.status, 200);
  }
});

test('Server input: a body is limited more without a session', async (t) => {
  const options = { maxBodySize: 4096, maxInitialBodySize: 1024 };
  const { server, port } = await startServer(t, options);
  server.register('test', {
    size: ({ text }) => text.length,
    enter: (args, { client }) => client.initializeSession('body'),
    leave: (args, { client }) => client.finalizeSession(),
  });
  const send = async (bytes, cookie = '', headers = {}) => {
    const text = 'a'.repeat(bytes);
    const args = { text };
    const call = { type: 'call', id: '1', method: 'test/size', args };
    const seen = [];
    for (const [path, packet] of [
      ['/api', call],
      ['/api/test/size', args],
    ]) {
      const request = { method: 'POST', headers: { ...headers } };
      if (cookie) request.headers.Cookie = cookie;
      const body = JSON.stringify(packet);
      const { status } = await requestApi(port, path, request, body);
      seen.push(status);
    }
    return seen;
  };
  const token = 'a=b; token=body';
  assert.deepEqual(await send(500), [200, 200]);
  assert.deepEqual(await send(2000), [413, 413]);
  assert.deepEqual(await send(2000, token), [413, 413], 'no such session');
  const chunked = { 'Transfer-Encoding': 'chunked' };
  assert.deepEqual(await send(2000, '', chunked), [413, 413]);
  const client = openRaw(port);
  t.after(() => client.close());
  await client.opened();
  client.send({ type: 'call', id: 'a', method: 'test/enter' });
  assert.equal((await client.reply('a')).result, true);
  assert.deepEqual(await send(2000, token), [200, 200]);
  assert.deepEqual(await send(5000, token), [413, 413]);
  assert.deepEqual(await send(2000, 'token=other'), [413, 413]);
  client.send({ type: 'call', id: 'b', method: 'test/leave' });
  assert.equal((await client.reply('b')).result, true);
  assert.deepEqual(await send(2000, token), [413, 413]);
  for (const maxInitialBodySize of [0, -1, 1.5, '1024', null]) {
    const starting = startServer(t, { maxInitialBodySize });
    await assert.rejects(starting, { name: 'TypeError' });
  }
});

test('Server input: a handler sees the origin of its client', async (t) => {
  const { server, port } = await startServer(t);
  const read = (args, { client }) => client.connection.origin;
  server.register('origin', { read });
  const call = { type: 'call', id: 'o', method: 'origin/read' };
  for (const origin of ['https://a.test', null]) {
    const client = await upgradeFrom(t, port, origin);
    client.send(call);
    assert.equal((await client.reply('o')).result, origin ?? '');
  }
});
