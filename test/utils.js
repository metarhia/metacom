'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Emitter } = require('metautil');
const metacom = require('../metacom.js');

const { parseMethod, isStreamMeta, emitError, encodeEvent } = metacom;
const { retireRtcGeneration, isMetacomError } = metacom;

test('parseMethod: unit, version, and name', () => {
  assert.deepEqual(parseMethod('chat/send'), {
    unit: 'chat',
    version: '*',
    name: 'send',
  });
  assert.deepEqual(parseMethod('chat.2/send'), {
    unit: 'chat',
    version: '2',
    name: 'send',
  });
});

test('isStreamMeta: string name and non-negative integer size', () => {
  assert.equal(isStreamMeta('file', 0), true);
  assert.equal(isStreamMeta('file', -1), false);
  assert.equal(isStreamMeta('file', 1.5), false);
  assert.equal(isStreamMeta(1, 10), false);
});

test('emitError: reports only to listeners', () => {
  const emitter = new Emitter();
  const error = new Error('boom');
  assert.doesNotThrow(() => emitError(emitter, error));
  const errors = [];
  emitter.on('error', (reported) => errors.push(reported));
  emitError(emitter, error);
  assert.deepEqual(errors, [error]);
});

test('retireRtcGeneration: oldest generation is forgotten', () => {
  const retired = new Set();
  for (let i = 0; i <= 256; i++) retireRtcGeneration(retired, `g${i}`);
  assert.equal(retired.size, 256);
  assert.equal(retired.has('g0'), false);
  assert.equal(retired.has('g256'), true);
});

// Data with a getter that counts how many times it was serialized
const countReads = () => {
  const counter = { reads: 0 };
  const data = {};
  const get = () => ++counter.reads;
  Object.defineProperty(data, 'value', { enumerable: true, get });
  return { data, counter };
};

test('encodeEvent: frozen data is serialized once per event name', () => {
  const plain = countReads();
  encodeEvent('chat/log', plain.data);
  encodeEvent('chat/log', plain.data);
  assert.equal(plain.counter.reads, 2);
  const frozen = countReads();
  Object.freeze(frozen.data);
  const packet = encodeEvent('chat/log', frozen.data);
  assert.equal(encodeEvent('chat/log', frozen.data), packet);
  assert.equal(frozen.counter.reads, 1);
  encodeEvent('chat/other', frozen.data);
  assert.equal(frozen.counter.reads, 2);
  const event = { type: 'event', name: 'chat/log', data: { value: 1 } };
  assert.deepEqual(JSON.parse(packet), event);
});

test('utils: internal entry factory is not exported', () => {
  const utils = require('../lib/utils.js');
  assert.equal(utils.createEntry, undefined);
  assert.equal(typeof utils.registerUnit, 'function');
});

test('codeOf: numeric codes, a timeout and EPROTECTION, else 500', () => {
  const { codeOf } = require('../lib/utils.js');
  const coded = (code) => Object.assign(new Error('x'), { code });
  assert.equal(codeOf(coded(403)), 403);
  assert.equal(codeOf(coded('ETIMEOUT')), 408);
  // The resolver of Node.js has the same code and names the host it asked
  const lookup = Object.assign(coded('ETIMEOUT'), { syscall: 'queryA' });
  assert.equal(codeOf(lookup), 500);
  assert.equal(codeOf(lookup, null), null);
  assert.equal(codeOf(coded('EPROTECTION')), 'EPROTECTION');
  assert.equal(codeOf(coded('ENOENT')), 500);
  assert.equal(codeOf(new Error('plain')), 500);
  assert.equal(codeOf(null), 500);
  assert.equal(codeOf('text'), 500);
});

test('Fifo: keeps order through shifts, unshift and removal', () => {
  const { Fifo } = require('../lib/utils.js');
  const queue = new Fifo();
  assert.equal(queue.length, 0);
  assert.equal(queue.shift(), null);
  for (let i = 0; i < 5; i++) queue.push(i);
  assert.equal(queue.shift(), 0);
  assert.equal(queue.shift(), 1);
  queue.unshift('head');
  assert.equal(queue.length, 4);
  assert.equal(queue.at(0), 'head');
  assert.equal(
    queue.findIndex((item) => item === 3),
    2,
  );
  assert.equal(
    queue.findIndex((item) => item === 9),
    -1,
  );
  queue.remove(2);
  const rest = [];
  while (queue.length > 0) rest.push(queue.shift());
  assert.deepEqual(rest, ['head', 2, 4]);
  queue.unshift('only');
  assert.equal(queue.shift(), 'only');
  assert.equal(queue.length, 0);
});

test('Fifo: a long queue compacts and stays in order', () => {
  const { Fifo } = require('../lib/utils.js');
  const queue = new Fifo();
  const count = 10000;
  for (let i = 0; i < count; i++) queue.push(i);
  for (let i = 0; i < count / 2; i++) assert.equal(queue.shift(), i);
  for (let i = count; i < count + 100; i++) queue.push(i);
  assert.equal(queue.length, count / 2 + 100);
  assert.equal(queue.at(0), count / 2);
  let expected = count / 2;
  while (queue.length > 0) assert.equal(queue.shift(), expected++);
  assert.equal(expected, count + 100);
});

test('SizedFifo: bytes follow every change of the queue', () => {
  const { SizedFifo } = require('../lib/utils.js');
  const queue = new SizedFifo();
  for (const size of [1, 2, 4]) queue.push({ size });
  queue.unshift({ size: 8 });
  assert.equal(queue.bytes, 15);
  assert.equal(queue.shift().size, 8);
  assert.equal(queue.remove(1).size, 2);
  assert.equal(queue.bytes, 5);
  queue.shift();
  queue.shift();
  assert.equal(queue.shift(), null);
  assert.equal(queue.bytes, 0);
});

test('isMetacomError: code and text are of Metacom', () => {
  const own = [
    ['ETIMEOUT', 'Request timeout'],
    ['ETIMEDOUT', 'Bind timed out'],
    ['EPROTECTION', 'Endpoint session unavailable'],
    ['EPROTECTION', 'Endpoint session required'],
    ['EPROTECTION', 'Unsealed packet dropped'],
    ['EUNTRUSTED', 'Endpoint key not accepted'],
    ['EHANDSHAKE', 'Endpoint handshake failed'],
    ['ERECORD', 'Endpoint record failed'],
    ['EUNENCRYPTED', 'Unencrypted connection refused'],
    ['ELIMIT', 'Record limit reached'],
    ['ECANCELED', 'Call canceled'],
    ['ECONNRESET', 'Connection closed'],
    ['ECONNRESET', 'Peer disconnected'],
    ['ECONNRESET', 'Link closed'],
  ];
  for (const entry of own) {
    const [code, message] = entry;
    const error = new metacom.MetacomError({ message, code });
    assert.equal(isMetacomError(error), true, message);
  }
  const foreign = [
    ['ETIMEOUT', 'connect ETIMEOUT 10.0.0.1:5432'],
    ['EPROTECTION', 'Request timeout'],
    [undefined, 'Request timeout'],
    [408, 'Request timeout'],
    [Symbol('code'), 'Request timeout'],
  ];
  for (const entry of foreign) {
    const [code, message] = entry;
    const error = new metacom.MetacomError({ message, code });
    assert.equal(isMetacomError(error), false, message);
  }
  const values = [null, undefined, 'ETIMEOUT', 1, {}, new Error('any')];
  for (const value of values) assert.equal(isMetacomError(value), false);
});
