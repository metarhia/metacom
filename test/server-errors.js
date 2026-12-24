'use strict';

const vm = require('node:vm');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');

const { chunkEncode } = require('../lib/chunks-node.js');
const { Metacom } = require('../lib/metacom.js');
const { logger, startServer } = require('./helpers/server.js');
const { openRaw, maskedText } = require('./helpers/raw-ws.js');
const { createKeys, identityOf } = require('./helpers/sealed.js');
const { until } = require('./helpers/until.js');

const coded = (message, code) => Object.assign(new Error(message), { code });

// Procedures that fail in different ways, a console that keeps errors
const startFailing = async (t) => {
  const errors = [];
  const console = { ...logger, error: (text) => errors.push(text) };
  const procedures = {
    thrown: () => {
      throw new Error('Secret detail');
    },
    text: () => {
      throw 'Secret text';
    },
    unknownCode: () => {
      throw coded('Secret path', 'ENOENT');
    },
    numeric: () => {
      throw coded('Not yours', 403);
    },
    timeout: () => {
      throw coded('Too slow', 'ETIMEOUT');
    },
    protection: () => {
      throw coded('Session required', 'EPROTECTION');
    },
    cause: (args) => {
      throw new Error('Invalid input', { cause: args });
    },
    args: (args) => {
      throw args;
    },
    returned: () => new Error('Returned text'),
    returnedCode: () => coded('Gone away', 410),
  };
  const getMethod = (unit, _version, name) => {
    const handler = procedures[name];
    if (!handler) return null;
    return {
      access: 'public',
      enter: async () => {},
      leave: () => {},
      invoke: (_context, args) => handler(args),
    };
  };
  const application = { console, auth: {}, getMethod };
  const { port } = await startServer(t, {}, application);
  return { port, errors };
};

const callHttp = async (port, name) => {
  const packet = { type: 'call', id: '1', method: `test/${name}`, args: {} };
  const res = await fetch(`http://127.0.0.1:${port}/api`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(packet),
  });
  const { error } = await res.json();
  return { status: res.status, ...error };
};

const EXPECTED = [
  ['thrown', 500, 'Internal Server Error'],
  ['text', 500, 'Internal Server Error'],
  ['unknownCode', 500, 'Internal Server Error'],
  ['numeric', 403, 'Not yours'],
  ['timeout', 408, 'Too slow'],
  ['protection', 'EPROTECTION', 'Session required'],
  ['returned', 500, 'Returned text'],
  ['returnedCode', 410, 'Gone away'],
];

test('Errors: thrown text is hidden over WebSocket', async (t) => {
  const { port, errors } = await startFailing(t);
  const client = openRaw(port);
  t.after(() => client.close());
  await client.opened();
  for (const [name] of EXPECTED) {
    client.send({ type: 'call', id: name, method: `test/${name}`, args: {} });
  }
  for (const [name, code, message] of EXPECTED) {
    const { error } = await client.reply(name);
    assert.deepEqual(error, { message, code }, name);
  }
  const logged = errors.join('\n');
  assert.match(logged, /500\tError: Secret detail\n\s+at /);
  assert.match(logged, /Secret text/);
  assert.match(logged, /Error: Secret path/);
});

test('Errors: thrown text is hidden over HTTP', async (t) => {
  const { port, errors } = await startFailing(t);
  for (const [name, code, message] of EXPECTED) {
    const reply = await callHttp(port, name);
    const status = typeof code === 'number' ? code : 500;
    assert.deepEqual(reply, { status, message, code }, name);
  }
  assert.match(errors.join('\n'), /Error: Secret detail\n\s+at /);
});

// A server whose console keeps every line, and one client of it
const openLogged = async (t, options) => {
  const lines = [];
  const keep = (text) => void lines.push(text);
  const console = { ...logger, log: keep, error: keep };
  const { server, port } = await startServer(t, options, { console });
  server.register('test', { hello: () => 'hi' });
  const client = openRaw(port);
  t.after(() => client.close());
  await client.opened();
  return { client, server, port, lines };
};

test('Errors: packet errors are logged as one short line', async (t) => {
  const { client, lines } = await openLogged(t);
  const forged = `x\n203.0.113.9\tCALL\u2028${'y'.repeat(1000)}`;
  client.send({ type: 'stream', id: forged, status: 'end' });
  await client.reply(forged);
  client.send({ type: 'call', id: '1', method: `test.${forged}/hello` });
  assert.equal((await client.reply('1')).result, 'hi');
  client.send({ type: 'nothing' });
  await client.reply('');
  assert.equal(lines.length, 3);
  for (const line of lines) {
    assert.doesNotMatch(line, /[\n\u2028]| at /);
    assert.ok(line.length < 300, `${line.length} characters`);
  }
  assert.match(lines[0], /^127\.0\.0\.1\t400\tStream x\\u\{a\}203/);
  assert.match(lines[1], /^127\.0\.0\.1\tCALL\ttest\.x\\u\{a\}203.*\tOK$/);
  assert.equal(lines[2], '127.0.0.1\t500\tPacket structure error');
});

test('Errors: a stream id is not in what a handler throws', async (t) => {
  const { client, server, lines } = await openLogged(t);
  const forged = `x\n203.0.113.9\tCALL${'y'.repeat(5000)}`;
  server.register('files', {
    get: ({ id }, context) => void context.getStream(id),
    create: ({ id }, context) => {
      context.createStream('a', 1, id);
      context.createStream('b', 1, id);
    },
  });
  for (const name of ['get', 'create']) {
    const args = { id: forged };
    client.send({ type: 'call', id: name, method: `files/${name}`, args });
    assert.equal((await client.reply(name)).error.code, 500);
  }
  assert.equal(lines.length, 2);
  for (const line of lines) assert.doesNotMatch(line, /203\.0|yyy/);
});

test('Errors: an upload past its size is answered and logged', async (t) => {
  const { client, lines } = await openLogged(t);
  client.send({ type: 'stream', id: 's', name: 'x', size: 2 });
  client.sendBinary(chunkEncode('s', Buffer.from('abcd')));
  const isError = ({ error }) => error !== undefined;
  await until(() => client.messages.some(isError), 'answered');
  const message = 'Stream exceeded its declared size';
  // The reason comes first: a client takes only the first end of a stream
  const [reply] = client.messages;
  assert.equal(client.messages.length, 1);
  assert.equal(reply.id, 's');
  assert.deepEqual(reply.error, { message, code: 400 });
  assert.deepEqual(lines, [`127.0.0.1\t400\t${message}`]);
});

const closeCode = ({ frames }) => {
  const frame = frames.find(({ opcode }) => opcode === 8);
  return frame ? frame.payload.readUInt16BE(0) : 0;
};

test('Errors: a connection closed for a limit leaves one line', async (t) => {
  const { keys } = await createKeys();
  const identity = identityOf(keys);
  const text = JSON.stringify({ type: 'x\n', text: 'y'.repeat(1000) });
  for (const [options, code, reason, act] of [
    [
      { messageTimeout: 50 },
      1008,
      'Message timeout',
      ({ socket }) => socket.write(maskedText(text).subarray(0, 100)),
    ],
    [
      { maxInitialTextSize: 500 },
      1009,
      'Message too big',
      ({ socket }) => {
        for (let i = 0; i < 3; i++) socket.write(maskedText(text));
      },
    ],
    [
      { maxInitialBinarySize: 500 },
      1009,
      'Message too big',
      (client) => client.sendBinary(Buffer.alloc(1000)),
    ],
    [
      { protection: { identity } },
      1008,
      'Too much waits for the endpoint session',
      ({ socket }) => {
        const hello = maskedText('{"type":"metacom:hello"}');
        const packets = new Array(1100).fill(maskedText('{"type":"x"}'));
        socket.write(Buffer.concat([hello, ...packets]));
      },
    ],
  ]) {
    const { client, lines } = await openLogged(t, options);
    await act(client);
    await until(() => client.closed || closeCode(client) !== 0);
    client.close();
    await delay(20);
    assert.equal(closeCode(client), code, reason);
    assert.deepEqual(lines, [`127.0.0.1\t${code}\t${reason}`]);
  }
});

test('Errors: a client learns why its upload ended', async (t) => {
  const { port } = await startServer(t, {}, { console: logger });
  const client = await Metacom.connect(`ws://127.0.0.1:${port}/`);
  t.after(() => client.close());
  const upload = client.createStream('x', 2);
  const failures = [];
  upload.on('error', ({ message, code }) => failures.push({ message, code }));
  const unexpected = [];
  client.on('error', (error) => unexpected.push(error));
  for (let i = 0; i < 3; i++) upload.write(Buffer.from('abcd'));
  await until(() => failures.length > 0, 'told');
  const message = 'Stream exceeded its declared size';
  assert.deepEqual(failures, [{ message, code: 400 }]);
  await assert.rejects(upload.drain(), { message });
  assert.deepEqual(unexpected, []);
});

test('Errors: a message of an error is one line in the log', async (t) => {
  const { client, server, lines } = await openLogged(t);
  const forged = `x\n203.0.113.9\tCALL\u001b[2J${'y'.repeat(5000)}`;
  const failWith = (text) => new Error(`No file ${text}`);
  server.register('files', {
    returned: ({ text }) => failWith(text),
    thrown: ({ text }) => {
      throw failWith(text);
    },
    changed: ({ text }) => {
      const error = failWith(text);
      error.message = 'Another';
      return error;
    },
    text: ({ text }) => {
      throw text;
    },
    // A short message is a part of the name before it
    short: () => new TypeError('Type'),
  });
  for (const name of ['returned', 'thrown', 'changed', 'text', 'short']) {
    lines.length = 0;
    const args = { text: forged };
    client.send({ type: 'call', id: name, method: `files/${name}`, args });
    const { error } = await client.reply(name);
    assert.equal(error.code, 500);
    if (name === 'returned') assert.equal(error.message, `No file ${forged}`);
    assert.equal(lines.length, 1);
    const [first, ...frames] = lines[0].split('\n');
    assert.match(first, /^127\.0\.0\.1\t500\t/, name);
    // eslint-disable-next-line no-control-regex
    assert.doesNotMatch(lines[0], /[\u0000-\u0009\u000b-\u001f]203|\u001b/);
    assert.ok(lines[0].length < 3000, `${name}: ${lines[0].length}`);
    for (const frame of frames) assert.match(frame, /^ {4}at /, name);
    if (name !== 'changed' && name !== 'text') assert.ok(frames.length > 0);
  }
});

test('Errors: failures outside a call are escaped too', async (t) => {
  const { server, lines, port } = await openLogged(t);
  const forged = 'x\n203.0.113.9\tCALL';
  server.on('request', ({ req, res }) => {
    res.end();
    const cause = new Error(`Cause ${forged}`);
    throw new Error(`No page ${req.headers['x-page']}\n${forged}`, { cause });
  });
  await fetch(`http://127.0.0.1:${port}/page`);
  await until(() => lines.length > 0);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^Error: No page/);
  assert.match(lines[0], /\nCause: Error: Cause x/);
  assert.doesNotMatch(lines[0], /\n203/);
});

test('Errors: every packet over HTTP is answered', async (t) => {
  const { keys } = await createKeys();
  const identity = identityOf(keys);
  const required = { identity, session: 'required' };
  const packets = [
    { type: 'stream', id: 's', name: 'f', size: 5 },
    { type: 'metacom:confirm' },
    { type: 'metacom:accept' },
    { type: 'metacom:alert', code: 'limit' },
    { type: 'metacom:alert', code: 'unknown' },
    { type: 'metacom:confirmed' },
  ];
  const kinds = [undefined, { identity, protect: ['a'] }, required];
  for (const protection of kinds) {
    const { port } = await startServer(t, { protection });
    const answers = packets.map(async (packet) => {
      const res = await fetch(`http://127.0.0.1:${port}/api`, {
        method: 'POST',
        body: JSON.stringify(packet),
        signal: AbortSignal.timeout(2000),
      });
      return res.json();
    });
    const [stream, ...rest] = await Promise.all(answers);
    const isRequired = protection === required;
    assert.equal(stream.error.code, isRequired ? 'EPROTECTION' : 400);
    const unsupported = { type: 'metacom:alert', code: 'unsupported' };
    for (const alert of rest.slice(0, 4)) assert.deepEqual(alert, unsupported);
    assert.equal(rest[4].type, 'callback');
  }
});

test('Errors: malformed packets close their connection', async (t) => {
  const { client } = await openLogged(t, { maxMalformedPackets: 3 });
  const stray = { type: 'stream', id: 'gone', status: 'end' };
  for (let i = 0; i < 5; i++) client.send(stray);
  client.send({ type: 'nothing' });
  client.send({ type: 'stream', id: 's', name: 1, size: 1 });
  client.sendBinary([0]);
  client.send({ type: 'call', id: '1', method: 'test/hello' });
  assert.equal((await client.reply('1')).result, 'hi');
  client.send({ type: 'nothing' });
  await until(() => client.closed, 'closed after the fourth one');
});

test('Errors: a returned error is told from data by its type', async (t) => {
  const { server, port } = await startServer(t);
  const data = { constructor: { name: 'Error' }, code: 403, message: 'text' };
  server.register('test', {
    data: () => data,
    foreign: () => vm.runInNewContext('new TypeError("Not here")'),
  });
  const client = openRaw(port);
  t.after(() => client.close());
  await client.opened();
  client.send({ type: 'call', id: 'd', method: 'test/data' });
  assert.deepEqual((await client.reply('d')).result, data);
  client.send({ type: 'call', id: 'f', method: 'test/foreign' });
  const { error } = await client.reply('f');
  assert.deepEqual(error, { message: 'Not here', code: 500 });
});

test('Errors: arguments in an error write no lines of their own', async (t) => {
  const { port, errors } = await startFailing(t);
  const client = openRaw(port);
  t.after(() => client.close());
  await client.opened();
  const stack = 'x\n203.0.113.9\tCALL\tadmin/drop\tOK';
  const list = [
    { message: '', stack },
    { message: 'x', stack: `x${'\n'.repeat(10000)}` },
    { message: { toString: 0 } },
    { message: { toString: 0 }, stack },
    { stack: 1, cause: { cause: [] } },
  ];
  for (const name of ['cause', 'args']) {
    for (let i = 0; i < list.length; i++) {
      const id = `${name}${i}`;
      const args = list[i];
      client.send({ type: 'call', id, method: `test/${name}`, args });
      const { error } = await client.reply(id);
      assert.deepEqual(error, { message: 'Internal Server Error', code: 500 });
    }
  }
  assert.equal(errors.length, list.length * 2);
  for (const text of errors) {
    const lines = text.split('\n').slice(1);
    for (const line of lines) assert.match(line, /^( {4}at |Cause: )/);
    assert.ok(lines.length < 100);
  }
});

test('Errors: any value has a text for the log', () => {
  const { logError } = require('../lib/log.js');
  const long = new Error('Long');
  long.stack = `Error: Long${'\n    at x'.repeat(1000)}`;
  assert.equal(logError(long).split('\n').length, 51);
  const shortened = new Error('one\ntwo');
  assert.match(shortened.stack, /one\ntwo\n {4}at /);
  shortened.message = 'one';
  assert.equal(logError(shortened).split('\n')[1].startsWith('    at '), true);
  assert.match(logError(new TypeError('')), /^TypeError\n {4}at /);
  const foreign = vm.runInNewContext('new TypeError("Not here")');
  assert.match(logError(foreign), /^TypeError: Not here\n {4}at /);
  assert.equal(logError({ message: 'plain\ntext' }), 'plain\\u{a}text');
  const throws = () => {
    throw new Error('No');
  };
  const bad = new Error('x');
  Object.defineProperty(bad, 'stack', { get: throws });
  const trap = new Proxy({}, { get: throws, getPrototypeOf: throws });
  const values = [bad, trap, Object.create(null), { message: Symbol('a') }];
  values.push(Symbol('a'), null, undefined, 0n, () => {}, new Error(''));
  for (const value of values) {
    for (const error of [value, new Error('Outer', { cause: value })]) {
      const text = logError(error);
      assert.equal(typeof text, 'string');
      assert.ok(text.length > 0);
    }
  }
  const outer = new Error('Outer', { cause: trap });
  assert.match(logError(outer), /^Error: Outer\n {4}at /);
});
