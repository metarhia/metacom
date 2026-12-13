'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { MessageChannel } = require('node:worker_threads');

const { MetacomPeer } = require('../lib/peer.js');
const { Metacom } = require('../lib/metacom.js');
const { until } = require('./helpers/until.js');
const helpers = require('./helpers/rtc.js');
const { RtcMockPeer, rtcSignals, rtcOptions, mockFingerprint } = helpers;

globalThis.RTCPeerConnection = RtcMockPeer;

test('Peer protection: a port link is local', async () => {
  const { port1, port2 } = new MessageChannel();
  const left = new MetacomPeer({ port: port1 });
  const right = new MetacomPeer({ port: port2 });
  await left.open();
  await right.open();
  for (const peer of [left, right]) {
    const protection = peer.protection();
    assert.deepEqual(
      protection.hops.map((hop) => hop.link),
      ['port'],
    );
    assert.equal(protection.hops[0].network, false);
    assert.equal(protection.ordinary, 'local');
    assert.equal(protection.selected, 'local');
    assert.equal(protection.intermediaries, 'none');
    assert.equal(protection.endpoint.state, 'off');
    assert.ok(Object.isFrozen(protection));
  }
  await left.close();
  await right.close();
});

test('Peer protection: RTC host describes every peer', async (t) => {
  const signaling = rtcSignals();
  const host = new MetacomPeer({ rtc: rtcOptions(signaling, 'answerer') });
  host.register('test', {
    who: (args, context) => ({
      client: context.client.protection,
      context: context.protection,
    }),
  });
  const events = [];
  host.on('protection', (event) => void events.push(event));
  const client = Metacom.create('logical-host', {
    transport: 'webrtc',
    rtc: rtcOptions(signaling),
  });
  t.after(() => {
    client.close();
    host.close();
  });
  assert.equal(host.protection('stranger'), null);
  assert.equal(host.protection('caller'), null, 'no session before open');
  await Promise.all([host.open(), client.open()]);
  await until(() => host.protection('caller')?.hops[0].route === 'direct');
  const peers = [...RtcMockPeer.peers.values()];
  const offer = peers.find((peer) => peer.localDescription.type === 'offer');
  const answer = peers.find((peer) => peer.localDescription.type === 'answer');
  const protection = host.protection('caller');
  const [hop] = protection.hops;
  assert.equal(hop.name, 'caller');
  assert.equal(hop.authenticated, 'fingerprint');
  assert.equal(hop.route, 'direct');
  assert.equal(hop.fingerprints.local, mockFingerprint(answer.id));
  assert.equal(hop.fingerprints.remote, mockFingerprint(offer.id));
  assert.equal(protection.ordinary, 'hop');
  assert.ok(events.length >= 2);
  assert.ok(events.every((event) => event.peerId === 'caller'));
  assert.deepEqual(events.at(-1).protection, protection);

  const route = events.length;
  answer.candidateTypes = ['relay', 'host'];
  answer.sctp.transport.iceTransport.dispatch('selectedcandidatepairchange');
  await until(() => events.length > route);
  assert.equal(events.length, route + 1);
  assert.equal(events.at(-1).protection.hops[0].route, 'relay');

  await client.load('test');
  const seen = await client.api.test.who();
  assert.deepEqual(seen.client, seen.context);
  assert.equal(seen.client.hops[0].link, 'webrtc');
  assert.equal(seen.client.hops[0].route, 'relay');

  const count = events.length;
  client.close();
  await until(() => events.length > count);
  const closed = events.at(-1).protection.hops[0];
  assert.equal(closed.fingerprints, null);
  assert.equal(closed.authenticated, 'none');
});
