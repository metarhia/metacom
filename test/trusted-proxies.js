'use strict';

const http = require('node:http');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { createTrustedProxies, readSource } = require('../lib/transport.js');
const { Server } = require('../lib/server.js');
const { logger, startServer } = require('./helpers/server.js');
const { openRaw } = require('./helpers/raw-ws.js');

const TRUSTED = ['127.0.0.1', '10.0.0.0/8', 'fd00::/8'];

const requestOf = (remoteAddress, forwarded) => {
  const headers = {};
  if (forwarded !== undefined) headers['x-forwarded-for'] = forwarded;
  return { socket: { remoteAddress }, headers };
};

const sourceOf = (remote, forwarded, list = TRUSTED) => {
  const trusted = createTrustedProxies(list);
  return readSource(requestOf(remote, forwarded), trusted);
};

test('Trusted proxies: no list ignores the header', () => {
  assert.equal(sourceOf('127.0.0.1', '203.0.113.7', []), '127.0.0.1');
  assert.equal(sourceOf('127.0.0.1', '203.0.113.7', null), '127.0.0.1');
  assert.equal(createTrustedProxies([]), null);
});

test('Trusted proxies: a forged header from an untrusted address', () => {
  assert.equal(sourceOf('198.51.100.1', '203.0.113.7'), '198.51.100.1');
  assert.equal(sourceOf('198.51.100.1', '10.0.0.1'), '198.51.100.1');
});

test('Trusted proxies: the last untrusted entry from the end', () => {
  assert.equal(sourceOf('127.0.0.1', '203.0.113.7'), '203.0.113.7');
  const chain = '6.6.6.6, 203.0.113.7, 10.0.0.2';
  assert.equal(sourceOf('127.0.0.1', chain), '203.0.113.7');
  assert.equal(sourceOf('127.0.0.1', '10.0.0.3,10.0.0.2'), '10.0.0.3');
  assert.equal(sourceOf('127.0.0.1', undefined), '127.0.0.1');
  assert.equal(sourceOf('127.0.0.1', ''), '127.0.0.1');
});

test('Trusted proxies: ports, IPv6 and mapped addresses', () => {
  assert.equal(sourceOf('127.0.0.1', '203.0.113.7:4711'), '203.0.113.7');
  assert.equal(sourceOf('127.0.0.1', '[2001:db8::7]:443'), '2001:db8::7');
  assert.equal(sourceOf('127.0.0.1', '[2001:db8::7]'), '2001:db8::7');
  assert.equal(sourceOf('127.0.0.1', '2001:db8::7'), '2001:db8::7');
  assert.equal(sourceOf('fd00::5', '2001:db8::7, fd00::9'), '2001:db8::7');
  assert.equal(sourceOf('::ffff:127.0.0.1', '203.0.113.7'), '203.0.113.7');
  const mapped = '203.0.113.7, ::ffff:10.0.0.1';
  assert.equal(sourceOf('127.0.0.1', mapped), '203.0.113.7');
  const list = ['::ffff:127.0.0.1'];
  assert.equal(sourceOf('127.0.0.1', '203.0.113.7', list), '203.0.113.7');
});

test('Trusted proxies: a malformed entry stops at its proxy', () => {
  assert.equal(sourceOf('127.0.0.1', 'unknown'), '127.0.0.1');
  const chain = '203.0.113.7, unknown, 10.0.0.2';
  assert.equal(sourceOf('127.0.0.1', chain), '10.0.0.2');
  assert.equal(sourceOf('127.0.0.1', '203.0.113.7:port'), '127.0.0.1');
  assert.equal(sourceOf('127.0.0.1', '2001:db8::7:443x'), '127.0.0.1');
});

test('Trusted proxies: invalid options throw', () => {
  const invalid = [
    '10.0.0.1:80',
    'fe80::1%eth0',
    '10.0.0.0/33',
    'fd00::/129',
    '10.0.0.0/8/1',
    '10.0.0.0/x',
    '10.0.0.0/',
    'proxy.local',
    42,
  ];
  for (const entry of invalid) {
    assert.throws(() => createTrustedProxies([entry]), TypeError, `${entry}`);
  }
  assert.throws(() => createTrustedProxies('127.0.0.1'), TypeError);
  const options = { host: '127.0.0.1', port: 0, protocol: 'http' };
  const settings = { ...options, trustedProxies: ['10.0.0.1:80'] };
  assert.throws(() => new Server({ console: logger }, settings), TypeError);
});

test('Trusted proxies: non-API requests report the visitor', async (t) => {
  const headers = { 'X-Forwarded-For': '203.0.113.7, 10.0.0.2' };
  for (const trustedProxies of [[], TRUSTED]) {
    const { server, port } = await startServer(t, { trustedProxies });
    server.on('request', ({ res, source }) => res.end(source));
    const response = await fetch(`http://127.0.0.1:${port}/file`, { headers });
    const expected = trustedProxies.length ? '203.0.113.7' : '127.0.0.1';
    assert.equal(await response.text(), expected);
  }
});

const startWho = async (t, trustedProxies) => {
  const { server, port } = await startServer(t, { trustedProxies });
  server.register('who', {
    see: (args, context) => {
      const remote = context.client.connection?.remoteAddress ?? null;
      return { source: context.client.source, remote };
    },
  });
  return port;
};

const askHttp = (port, forwarded) =>
  new Promise((resolve, reject) => {
    const packet = { type: 'call', id: '1', method: 'who/see', args: {} };
    const body = JSON.stringify(packet);
    const headers = { 'Content-Type': 'application/json' };
    const options = { host: '127.0.0.1', port, method: 'POST', path: '/api' };
    const req = http.request({ ...options, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks)).result));
    });
    req.on('error', reject);
    if (forwarded !== undefined) req.setHeader('X-Forwarded-For', forwarded);
    req.end(body);
  });

const askWs = async (t, port, forwarded) => {
  const headers =
    forwarded === undefined ? {} : { 'X-Forwarded-For': forwarded };
  const client = openRaw(port, { headers });
  t.after(() => client.close());
  await client.opened();
  client.send({ type: 'call', id: 'w', method: 'who/see', args: {} });
  const { result } = await client.reply('w');
  return result;
};

test('Trusted proxies: source over HTTP and WebSocket', async (t) => {
  const port = await startWho(t, ['127.0.0.1']);
  const visitor = '203.0.113.7';
  assert.equal((await askHttp(port, visitor)).source, visitor);
  const several = await askHttp(port, ['6.6.6.6', `${visitor}, 127.0.0.1`]);
  assert.equal(several.source, visitor, 'several headers are one list');
  assert.equal((await askHttp(port)).source, '127.0.0.1');
  const ws = await askWs(t, port, `6.6.6.6, ${visitor}`);
  assert.deepEqual(ws, { source: visitor, remote: '127.0.0.1' });
});

test('Trusted proxies: an untrusted peer can not choose source', async (t) => {
  const port = await startWho(t, ['10.0.0.0/8']);
  assert.equal((await askHttp(port, '203.0.113.7')).source, '127.0.0.1');
  const ws = await askWs(t, port, '203.0.113.7');
  assert.deepEqual(ws, { source: '127.0.0.1', remote: '127.0.0.1' });
});
