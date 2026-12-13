'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { MessageChannel } = require('node:worker_threads');

const { MetacomRouter } = require('../lib/router.js');
const { webrtcHop } = require('../lib/protection.js');
const { RtcTarget } = require('./helpers/rtc.js');
const { until } = require('./helpers/until.js');

class BarePort extends RtcTarget {
  packets = [];

  postMessage(data) {
    this.packets.push(data);
  }

  start() {
    this.started = true;
  }

  close() {
    this.closed = true;
  }
}

const call = { type: 'call', id: '1', method: 'probe/who', args: {} };

const createRouter = (t) => {
  const router = new MetacomRouter();
  t.after(() => router.close());
  router.register('probe', {
    who: (args, context) => context.client.protection,
  });
  return router;
};

const links = (protection) => protection.hops.map((hop) => hop.link);

test('Router protection: a port that is not known is unknown', async (t) => {
  const router = createRouter(t);
  const port = new BarePort();
  router.attach(port, { id: 'tab' });
  router.receive(port, JSON.stringify(call));
  await until(() => port.packets.length > 0);
  const { result } = JSON.parse(port.packets[0]);
  assert.deepEqual(links(result), ['unknown']);
  assert.equal(result.ordinary, 'none');
  assert.equal(result.selected, 'refused');
  assert.equal(result.intermediaries, 'unknown');
});

test('Router protection: a MessagePort is local', async (t) => {
  const router = createRouter(t);
  const { port1, port2 } = new MessageChannel();
  t.after(() => void port2.close());
  const answered = once(port2, 'message');
  router.attach(port1, { id: 'tab' });
  router.receive(port1, JSON.stringify(call));
  const [reply] = await answered;
  const { result } = JSON.parse(reply);
  assert.deepEqual(links(result), ['port']);
  assert.equal(result.ordinary, 'local');
  assert.equal(result.selected, 'local');
});

test('Router protection: a global MessagePort is local too', async (t) => {
  const router = createRouter(t);
  const { port1, port2 } = new globalThis.MessageChannel();
  t.after(() => void port2.close());
  const answered = once(port2, 'message');
  router.attach(port1, { id: 'tab' });
  router.receive(port1, JSON.stringify(call));
  const [reply] = await answered;
  assert.deepEqual(links(JSON.parse(reply).result), ['port']);
});

test('Router protection: a port that describes itself is read', async (t) => {
  const router = createRouter(t);
  const port = new BarePort();
  port.hops = () => [webrtcHop('peer')];
  router.attach(port, { id: 'peer' });
  router.receive(port, JSON.stringify(call));
  await until(() => port.packets.length > 0);
  const { result } = JSON.parse(port.packets[0]);
  assert.deepEqual(links(result), ['webrtc']);
});
