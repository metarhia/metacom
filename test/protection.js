'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const protection = require('../lib/protection.js');
const { isLoopback, urlHop, socketHop, portHop, webrtcHop } = protection;
const { describeProtection, readProtection, readHop } = protection;
const { sdpFingerprints, routeFromStats, createHop } = protection;
const { unknownHop, linkBinding, freezeJson } = protection;

const LOCAL = 'sha-256 AA:BB:CC';
const REMOTE = 'sha-256 11:22:33';
const FACTS = {
  fingerprints: { local: LOCAL, remote: REMOTE },
  route: 'direct',
};

const PEER = { fingerprint: 'f', algorithm: 'Ed25519', verified: true };
const BOUND = {
  state: 'established',
  role: 'initiator',
  binding: 'dtls',
  peer: PEER,
};
const BINDING = `dtls|${LOCAL}|${REMOTE}`;

const verified = (route = 'direct') => webrtcHop('peer', { ...FACTS, route });

test('isLoopback: only the listed names and ranges', () => {
  const yes = [
    'localhost',
    'LOCALHOST',
    'app.localhost',
    '127.0.0.1',
    '127.255.255.254',
    '[::1]',
    '::1',
    '0:0:0:0:0:0:0:1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '[::FFFF:127.9.9.9]',
  ];
  const no = [
    '',
    'example.com',
    'localhost.example.com',
    'notlocalhost',
    'localhost.',
    '128.0.0.1',
    '10.0.0.1',
    '127.0.0',
    '127.0.0.1.5',
    '127.0.0.256',
    '127.00.0.1',
    '::2',
    '::',
    '::ffff:128.0.0.1',
    '::ffff:10.0.0.1',
    '1::1',
    ':::1',
    '1:2:3:4:5:6:7:8:9',
    null,
    undefined,
    42,
  ];
  for (const host of yes) assert.equal(isLoopback(host), true, `${host}`);
  for (const host of no) assert.equal(isLoopback(host), false, `${host}`);
});

test('urlHop: encryption and name come from the URL', () => {
  const wss = urlHop('websocket', 'wss://Example.com:8443/api');
  assert.equal(wss.link, 'websocket');
  assert.equal(wss.network, true);
  assert.equal(wss.encryption, 'tls');
  assert.equal(wss.name, 'example.com:8443');
  assert.equal(wss.loopback, false);
  const ws = urlHop('websocket', 'ws://127.0.0.1:3000/');
  assert.equal(ws.encryption, 'none');
  assert.equal(ws.name, '127.0.0.1:3000');
  assert.equal(ws.loopback, true);
  assert.equal(urlHop('http', 'https://example.com/api').encryption, 'tls');
  assert.equal(urlHop('http', 'http://[::1]:80/api').loopback, true);
  assert.equal(urlHop('http', 'ws://localhost/').name, 'localhost');
});

test('urlHop: certificate only when the platform validated it', () => {
  const url = 'wss://example.com/';
  assert.equal(urlHop('websocket', url).authenticated, 'none');
  assert.equal(urlHop('websocket', url, false).authenticated, 'none');
  assert.equal(urlHop('websocket', url, true).authenticated, 'certificate');
  const plain = urlHop('websocket', 'ws://example.com/', true);
  assert.equal(plain.authenticated, 'none');
});

test('urlHop: an unusable URL is not described as protected', () => {
  const hop = urlHop('websocket', 'http://');
  assert.equal(hop.encryption, 'none');
  assert.equal(hop.authenticated, 'none');
  assert.equal(hop.name, '');
  assert.equal(hop.loopback, false);
});

test('socketHop: facts of the accepted socket', () => {
  const socket = {
    encrypted: true,
    servername: 'node.example',
    remoteAddress: '::ffff:127.0.0.1',
    remotePort: 5000,
    authorized: true,
  };
  const hop = socketHop('websocket', socket);
  assert.equal(hop.encryption, 'tls');
  assert.equal(hop.authenticated, 'none');
  assert.equal(hop.name, 'node.example');
  assert.equal(hop.loopback, true);
  assert.deepEqual(hop.remote, { address: '::ffff:127.0.0.1', port: 5000 });
  const plain = socketHop('http', { remoteAddress: '203.0.113.5' });
  assert.equal(plain.encryption, 'none');
  assert.equal(plain.name, '');
  assert.equal(plain.loopback, false);
  assert.equal(socketHop('http', {}).remote, null);
});

test('describeProtection: unknown links are never local', () => {
  const unknown = describeProtection([unknownHop()]);
  assert.equal(unknown.hops[0].link, 'unknown');
  assert.equal(unknown.hops[0].network, true);
  assert.equal(unknown.hops[0].encryption, 'none');
  assert.equal(unknown.hops[0].authenticated, 'none');
  assert.equal(unknown.hops[0].name, '');
  assert.equal(unknown.ordinary, 'none');
  assert.equal(unknown.selected, 'refused');
  assert.equal(unknown.intermediaries, 'unknown');
  const mixed = describeProtection([portHop(), unknownHop()]);
  assert.equal(mixed.selected, 'refused');
  const nothing = describeProtection([]);
  assert.deepEqual(nothing.hops, [unknownHop()]);
  assert.equal(nothing.ordinary, 'none');
  assert.equal(nothing.selected, 'refused');
  assert.equal(nothing.intermediaries, 'unknown');
  const established = { state: 'established' };
  assert.equal(
    describeProtection([unknownHop()], established).selected,
    'endpoint',
  );
  assert.deepEqual(
    readHop(JSON.parse(JSON.stringify(unknownHop()))),
    unknownHop(),
  );
});

test('describeProtection: no network hop is local', () => {
  const value = describeProtection([portHop()]);
  assert.equal(value.version, 1);
  assert.equal(value.ordinary, 'local');
  assert.equal(value.selected, 'local');
  assert.equal(value.intermediaries, 'none');
  assert.equal(value.endpoint.state, 'off');
  assert.equal('protect' in value, false);
});

test('describeProtection: ordinary traffic', () => {
  const tls = urlHop('websocket', 'wss://example.com/');
  const open = urlHop('websocket', 'ws://example.com/');
  const dtls = webrtcHop('peer', FACTS);
  const bound = (hops) => describeProtection(hops, BOUND, BINDING);
  const ordinary = (...hops) => bound(hops).ordinary;
  assert.equal(describeProtection([dtls]).ordinary, 'hop');
  assert.equal(ordinary(tls), 'hop');
  assert.equal(ordinary(open), 'none');
  assert.equal(ordinary(tls, open), 'none');
  assert.equal(ordinary(portHop(), tls), 'hop');
  assert.equal(ordinary(verified()), 'endpoint');
  assert.equal(ordinary(verified(), tls), 'hop');
  const sealed = { state: 'established', sealing: 'all' };
  assert.equal(describeProtection([open], sealed).ordinary, 'endpoint');
  const selected = { state: 'established', sealing: 'selected' };
  assert.equal(describeProtection([open], selected).ordinary, 'none');
  const pending = { state: 'pending', sealing: 'all' };
  assert.equal(describeProtection([open], pending).ordinary, 'none');
});

test('describeProtection: selected traffic', () => {
  const tls = urlHop('websocket', 'wss://example.com/');
  const selected = (hops, endpoint) =>
    describeProtection(hops, endpoint).selected;
  assert.equal(selected([portHop()]), 'local');
  assert.equal(selected([tls]), 'refused');
  assert.equal(selected([tls], { state: 'pending' }), 'refused');
  assert.equal(selected([tls], { state: 'failed' }), 'refused');
  assert.equal(selected([tls], { state: 'established' }), 'endpoint');
});

test('describeProtection: intermediaries', () => {
  const tls = urlHop('websocket', 'wss://example.com/');
  const unknown = (...hops) =>
    describeProtection(hops, BOUND, BINDING).intermediaries;
  assert.equal(unknown(), 'unknown');
  assert.equal(unknown(portHop()), 'none');
  assert.equal(unknown(tls), 'unknown');
  const dtls = describeProtection([webrtcHop('peer', FACTS)]);
  assert.equal(dtls.intermediaries, 'unknown');
  assert.equal(unknown(verified('direct')), 'none');
  assert.equal(unknown(verified('relay')), 'ciphertext');
  assert.equal(unknown(verified('unknown')), 'unknown');
  assert.equal(unknown(verified('direct'), tls), 'unknown');
  assert.equal(unknown(portHop(), verified('direct')), 'none');
});

test('describeProtection: result is frozen and JSON-safe', () => {
  const hops = [portHop(), webrtcHop('peer', FACTS)];
  const value = describeProtection(hops);
  assert.ok(Object.isFrozen(value));
  assert.ok(Object.isFrozen(value.hops));
  assert.ok(Object.isFrozen(value.hops[1]));
  assert.ok(Object.isFrozen(value.hops[1].fingerprints));
  assert.ok(Object.isFrozen(value.endpoint));
  hops.pop();
  assert.equal(value.hops.length, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(value)), value);
  const peer = { fingerprint: 'f', algorithm: 'Ed25519', verified: true };
  const endpoint = describeProtection([], { state: 'established', peer });
  assert.ok(Object.isFrozen(endpoint.endpoint.peer));
  assert.deepEqual(Object.keys(endpoint.endpoint), [
    'state',
    'code',
    'role',
    'sealing',
    'peer',
    'audience',
    'binding',
    'id',
  ]);
});

test('describeProtection: verified only from an established binding', () => {
  const hop = webrtcHop('peer', FACTS);
  const authenticated = (hops, endpoint, binding = BINDING) => {
    const description = describeProtection(hops, endpoint, binding);
    return description.hops.map((item) => item.authenticated);
  };
  assert.deepEqual(authenticated([hop], BOUND), ['verified']);
  const local = authenticated([portHop(), hop], BOUND);
  assert.deepEqual(local, ['none', 'verified']);
  assert.deepEqual(authenticated([hop]), ['fingerprint']);
  const unverified = { ...PEER, verified: false };
  const notBound = [
    { ...BOUND, state: 'pending' },
    { ...BOUND, state: 'failed' },
    { ...BOUND, binding: 'none' },
    { ...BOUND, peer: null },
    { ...BOUND, peer: unverified },
  ];
  for (const endpoint of notBound) {
    assert.deepEqual(authenticated([hop], endpoint), ['fingerprint']);
  }
  const tls = urlHop('websocket', 'wss://example.com/');
  assert.deepEqual(authenticated([hop, tls], BOUND), ['fingerprint', 'none']);
  const bare = webrtcHop('peer');
  assert.deepEqual(authenticated([bare], BOUND), ['none']);
  const claimed = createHop({ ...hop, authenticated: 'verified' });
  assert.deepEqual(authenticated([claimed]), ['fingerprint']);
  const lying = createHop({ link: 'port', network: false });
  const port = createHop({ ...lying, authenticated: 'verified' });
  assert.deepEqual(authenticated([port], BOUND), ['none']);
});

test('describeProtection: verified only for the bound certificates', () => {
  const hop = webrtcHop('peer', FACTS);
  const authenticated = (hops, endpoint, binding) => {
    const description = describeProtection(hops, endpoint, binding);
    return description.hops.map((item) => item.authenticated);
  };
  assert.deepEqual(authenticated([hop], BOUND, BINDING), ['verified']);
  const renewed = { ...FACTS, fingerprints: { local: LOCAL, remote: 'x' } };
  const other = webrtcHop('peer', renewed);
  assert.deepEqual(authenticated([other], BOUND, BINDING), ['fingerprint']);
  const swapped = `dtls|${REMOTE}|${LOCAL}`;
  assert.deepEqual(authenticated([hop], BOUND, swapped), ['fingerprint']);
  const responder = { ...BOUND, role: 'responder' };
  assert.deepEqual(authenticated([hop], responder, swapped), ['verified']);
  assert.deepEqual(authenticated([hop], BOUND, ''), ['fingerprint']);
  const relayed = createHop({ ...hop, authenticated: 'verified' });
  assert.deepEqual(authenticated([relayed], BOUND), ['verified']);
  assert.deepEqual(authenticated([hop], BOUND), ['fingerprint']);
  const pending = { ...BOUND, state: 'pending' };
  assert.deepEqual(authenticated([relayed], pending), ['fingerprint']);
});

test('linkBinding: both certificates in session role order', () => {
  const hop = webrtcHop('peer', FACTS);
  assert.equal(linkBinding([hop], 'initiator'), `dtls|${LOCAL}|${REMOTE}`);
  assert.equal(linkBinding([hop], 'responder'), `dtls|${REMOTE}|${LOCAL}`);
  const bridge = [createHop({ link: 'rtc-bridge', network: false }), hop];
  assert.equal(linkBinding(bridge, 'initiator'), `dtls|${LOCAL}|${REMOTE}`);
  assert.equal(linkBinding([webrtcHop('peer')], 'initiator'), null);
  const tls = urlHop('websocket', 'wss://example.com/');
  assert.equal(linkBinding([tls], 'initiator'), '');
  assert.equal(linkBinding([portHop()], 'initiator'), '');
  assert.equal(linkBinding([hop, tls], 'initiator'), '');
});

test('freezeJson: parsed values are frozen in depth', () => {
  const value = freezeJson({ a: [{ b: 1 }], c: 'x' });
  assert.ok(Object.isFrozen(value));
  assert.ok(Object.isFrozen(value.a));
  assert.ok(Object.isFrozen(value.a[0]));
  assert.equal(freezeJson(null), null);
  assert.equal(freezeJson('text'), 'text');
});

test('webrtcHop: fingerprints authenticate the DTLS hop', () => {
  const hop = webrtcHop('peer', FACTS);
  assert.equal(hop.link, 'webrtc');
  assert.equal(hop.encryption, 'dtls');
  assert.equal(hop.authenticated, 'fingerprint');
  assert.equal(hop.route, 'direct');
  assert.equal(hop.name, 'peer');
  const unknown = webrtcHop('peer');
  assert.equal(unknown.authenticated, 'none');
  assert.equal(unknown.route, 'unknown');
  assert.equal(unknown.fingerprints, null);
});

test('readProtection: round trip and derived fields are recomputed', () => {
  const hops = [portHop(), webrtcHop('peer', FACTS)];
  const value = describeProtection(hops);
  const wire = JSON.parse(JSON.stringify(value));
  assert.deepEqual(readProtection(wire), value);
  const lie = { ...wire, ordinary: 'endpoint', selected: 'endpoint' };
  assert.deepEqual(readProtection(lie), value);
  assert.ok(Object.isFrozen(readProtection(wire)));
});

test('readProtection: a description carries only known fields', () => {
  const peer = { fingerprint: 'f', algorithm: 'Ed25519', verified: true };
  const endpoint = { state: 'established', peer, audience: 'a' };
  const value = describeProtection([portHop()], endpoint);
  const wire = JSON.parse(JSON.stringify(value));
  wire.extra = 1;
  wire.hops[0].extra = 1;
  wire.endpoint.extra = { nested: true };
  wire.endpoint.peer.extra = 'x';
  wire.endpoint.peer.verified = true;
  const read = readProtection(wire);
  assert.deepEqual(read, value);
  assert.deepEqual(Object.keys(read), Object.keys(value));
  assert.deepEqual(Object.keys(read.endpoint), Object.keys(value.endpoint));
  assert.deepEqual(Object.keys(read.endpoint.peer), [
    'fingerprint',
    'algorithm',
    'verified',
    'credential',
  ]);
  assert.equal(read.endpoint.extra, undefined);
  assert.equal(read.endpoint.peer.extra, undefined);
  assert.equal(read.endpoint.peer.credential, null);
});

test('createEndpoint: values of an endpoint session only', () => {
  const peer = { fingerprint: 'f', algorithm: 'Ed25519', verified: false };
  const values = { state: 'pending', extra: 1, peer: { ...peer, extra: 2 } };
  const endpoint = describeProtection([], values).endpoint;
  assert.equal(endpoint.state, 'pending');
  assert.equal('extra' in endpoint, false);
  assert.equal('extra' in endpoint.peer, false);
  assert.deepEqual(endpoint.peer, { ...peer, credential: null });
});

test('readProtection: malformed values are refused', () => {
  const value = describeProtection([webrtcHop('peer', FACTS)]);
  const wire = () => JSON.parse(JSON.stringify(value));
  const bad = (change) => {
    const copy = wire();
    change(copy);
    assert.equal(readProtection(copy), null);
  };
  for (const input of [null, undefined, 1, 'x', [], {}]) {
    assert.equal(readProtection(input), null);
  }
  bad((v) => void (v.version = 2));
  bad((v) => void (v.hops = {}));
  bad((v) => void (v.hops[0].link = 'carrier-pigeon'));
  bad((v) => void (v.hops[0].network = 'yes'));
  bad((v) => void (v.hops[0].encryption = 'rot13'));
  bad((v) => void (v.hops[0].authenticated = 'trusted'));
  bad((v) => void (v.hops[0].route = 'fast'));
  bad((v) => void (v.hops[0].name = 5));
  bad((v) => void (v.hops[0].fingerprints = { local: 'x', remote: 'y' }));
  bad((v) => void (v.hops[0].remote = { address: 1, port: 'x' }));
  bad((v) => void (v.hops[0] = null));
  bad((v) => void (v.endpoint = null));
  bad((v) => void (v.endpoint.state = 'trusted'));
  bad((v) => void (v.endpoint.code = 'EOTHER'));
  bad((v) => void (v.endpoint.peer = { fingerprint: 1 }));
  const peer = { ...PEER, credential: 'x'.repeat(64 * 1024) };
  bad((v) => void (v.endpoint.peer = peer));
  bad((v) => void (v.endpoint.peer = { ...PEER, credential: () => {} }));
});

test('readProtection: a peer credential is kept and frozen', () => {
  const credential = { device: 'd', proof: [1, 2] };
  const peer = { ...PEER, credential };
  const value = describeProtection([portHop()], { state: 'established', peer });
  const read = readProtection(JSON.parse(JSON.stringify(value)));
  assert.deepEqual(read.endpoint.peer.credential, credential);
  assert.ok(Object.isFrozen(read.endpoint.peer.credential.proof));
});

test('readHop: keeps what a hop holds, nothing else', () => {
  const hop = createHop({ link: 'port', network: false });
  const extra = { ...hop, injected: true };
  assert.deepEqual(readHop(extra), hop);
  assert.equal(readHop(null), null);
});

const sdpOf = (...fingerprints) =>
  [
    'v=0',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    ...fingerprints.map((value) => `a=fingerprint:${value}`),
    'a=setup:actpass',
  ].join('\r\n');

test('sdpFingerprints: exactly one distinct fingerprint per side', () => {
  const local = { type: 'offer', sdp: sdpOf('SHA-256 aa:bb:cc') };
  const remote = { type: 'answer', sdp: sdpOf('sha-256 11:22:33') };
  assert.deepEqual(sdpFingerprints(local, remote), {
    local: LOCAL,
    remote: REMOTE,
  });
  const twice = { sdp: sdpOf('sha-256 AA:BB:CC', 'SHA-256 aa:bb:cc') };
  assert.deepEqual(sdpFingerprints(twice, remote).local, LOCAL);
  const two = { sdp: sdpOf('sha-256 AA:BB:CC', 'sha-256 DD:EE:FF') };
  assert.equal(sdpFingerprints(two, remote), null);
  assert.equal(sdpFingerprints(local, { sdp: sdpOf() }), null);
  assert.equal(sdpFingerprints(local, { sdp: sdpOf('sha-256') }), null);
  assert.equal(sdpFingerprints(local, { sdp: sdpOf('sha-256 zz') }), null);
  assert.equal(sdpFingerprints(null, remote), null);
  assert.equal(sdpFingerprints(local, { sdp: 5 }), null);
});

const statsOf = (local, remote, selected = 'pair') => {
  const entries = [
    ['transport', { type: 'transport', selectedCandidatePairId: selected }],
    [
      'pair',
      { type: 'candidate-pair', localCandidateId: 'l', remoteCandidateId: 'r' },
    ],
    ['l', { type: 'local-candidate', candidateType: local }],
    ['r', { type: 'remote-candidate', candidateType: remote }],
  ];
  return new Map(entries);
};

test('routeFromStats: direct, relay and unknown', () => {
  assert.equal(routeFromStats(statsOf('host', 'host')), 'direct');
  assert.equal(routeFromStats(statsOf('srflx', 'prflx')), 'direct');
  assert.equal(routeFromStats(statsOf('relay', 'host')), 'relay');
  assert.equal(routeFromStats(statsOf('host', 'relay')), 'relay');
  assert.equal(routeFromStats(statsOf('host', 'host', 'other')), 'unknown');
  assert.equal(routeFromStats(statsOf(undefined, 'host')), 'unknown');
  assert.equal(routeFromStats(new Map()), 'unknown');
  assert.equal(routeFromStats(null), 'unknown');
  const noTransport = new Map(statsOf('host', 'host'));
  noTransport.delete('transport');
  assert.equal(routeFromStats(noTransport), 'unknown');
});
