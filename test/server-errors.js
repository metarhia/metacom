'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { chunkEncode } = require('../lib/chunks-node.js');
const { Metacom } = require('../lib/metacom.js');
const { logger, startServer } = require('./helpers/server.js');
const { openRaw } = require('./helpers/raw-ws.js');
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
  assert.ok(lines[0].includes(message));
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
