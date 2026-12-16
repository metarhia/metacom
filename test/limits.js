'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { Server, Metacom, MetacomPeer, MetacomRouter } = require('#metacom');
const { StreamQuota } = require('../lib/streams.js');
const { RecordingTransport } = require('./helpers/transport.js');

const STREAMS = [
  'maxUnclaimedStreams',
  'maxUnclaimedBytes',
  'maxInitialUnclaimedBytes',
];
const SHARED = STREAMS.concat('maxCalls', 'maxTextSize', 'maxInitialTextSize');
const SERVER = SHARED.concat(
  'maxInitialBinarySize',
  'maxMessageSize',
  'messageTimeout',
  'maxBodySize',
  'maxInitialBodySize',
  'maxMalformedPackets',
  'maxUnsentBytes',
);

const checkLimits = (names, create) => {
  for (const name of names) {
    for (const value of [0, -1, 1.5, 'many', null, Infinity, NaN, 2 ** 53]) {
      const options = { [name]: value };
      const message = `Invalid ${name}: ${value}`;
      assert.throws(() => create(options), { name: 'TypeError', message });
    }
  }
};

test('Limits: reject invalid options before accepting connections', () => {
  checkLimits(SERVER, (options) => new Server({}, options));
  checkLimits(SHARED, (options) => new MetacomPeer({ rtc: {}, ...options }));
  const transport = new RecordingTransport('test');
  checkLimits(SHARED, (options) => new Metacom('test', transport, options));
  const router = (options) => new MetacomRouter(options);
  checkLimits(STREAMS.concat('maxCalls'), router);
  checkLimits(STREAMS, (options) => new StreamQuota(options));
});
