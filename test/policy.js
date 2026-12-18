'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');

const { createPolicy, readIdentity } = require('../lib/policy.js');
const { keyFingerprint, trustedFingerprints } = require('../lib/policy.js');
const { checkIdentity, selects, hasSelection } = require('../lib/policy.js');
const { Server } = require('../lib/server.js');
const { Metacom } = require('../lib/metacom.js');
const { MetacomPeer } = require('../lib/peer.js');

const { subtle } = globalThis.crypto;

const ed25519 = () =>
  subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);

const p256 = () =>
  subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ]);

test('Policy: defaults for both roles', () => {
  for (const role of ['initiator', 'responder']) {
    const policy = createPolicy(undefined, role);
    assert.equal(policy.role, role);
    assert.equal(policy.encryption, 'optional');
    assert.equal(policy.session, 'auto');
    assert.equal(policy.sealing, 'selected');
    assert.equal(policy.identity, null);
    assert.deepEqual(policy.trusted, []);
    assert.equal(policy.verify, null);
    assert.equal(policy.requireKey, false);
    assert.deepEqual(policy.names, []);
    assert.equal(policy.timeout, 10000);
    assert.deepEqual(policy.protect, []);
    assert.equal(hasSelection(policy), false);
    assert.ok(Object.isFrozen(policy));
    assert.equal(createPolicy(policy, role), policy, 'checked once');
  }
  const initiator = createPolicy({}, 'initiator');
  assert.throws(() => createPolicy(initiator, 'responder'), TypeError);
});

test('Policy: invalid fields are TypeError before any traffic', () => {
  const fingerprint = `sha-256:${'a'.repeat(64)}`;
  const bad = [
    'auto',
    [],
    { protect: ['unit'] },
    { encryption: 'yes' },
    { session: 'on' },
    { session: 'required' },
    { timeout: 0 },
    { timeout: -1 },
    { timeout: 1.5 },
    { verify: true },
    { requireKey: 'yes' },
    { trusted: 'key' },
    { trusted: ['sha-256:00'] },
    { trusted: [`sha-1:${'a'.repeat(40)}`] },
    { trusted: [{}] },
    { names: ['a'] },
    { requireKey: true, trusted: [fingerprint] },
    { identity: {} },
    { identity: 'key' },
    { protect: 'unit', trusted: [fingerprint] },
    { protect: [''], trusted: [fingerprint] },
    { protect: ['a/b/c'], trusted: [fingerprint] },
    { protect: ['unit.1'], trusted: [fingerprint] },
    { protect: [1], trusted: [fingerprint] },
    { protect: () => true, trusted: [fingerprint] },
  ];
  for (const options of bad) {
    assert.throws(
      () => createPolicy(options, 'initiator'),
      TypeError,
      JSON.stringify(options),
    );
  }
  const responder = [
    { session: 'required' },
    { requireKey: true },
    { names: [''] },
    { names: ['x'.repeat(1025)] },
    { names: 'rtc:me' },
    { protect: 'all' },
    { protect: ['/name'] },
  ];
  for (const options of responder) {
    assert.throws(
      () => createPolicy(options, 'responder'),
      TypeError,
      JSON.stringify(options),
    );
  }
});

test('Policy: a required session has what it needs', async () => {
  const pair = await ed25519();
  const fingerprint = await keyFingerprint(pair.publicKey);
  const required = { session: 'required' };
  const trusting = { ...required, trusted: [fingerprint.toUpperCase()] };
  const initiator = createPolicy(trusting, 'initiator');
  assert.deepEqual(initiator.trusted, [fingerprint]);
  const verify = () => true;
  assert.equal(
    createPolicy({ ...required, verify }, 'initiator').verify,
    verify,
  );
  const identity = { publicKey: pair.publicKey, privateKey: pair.privateKey };
  const responder = createPolicy({ ...required, identity }, 'responder');
  assert.equal(responder.identity.algorithm, 'Ed25519');
  const strict = { requireKey: true, names: ['rtc:me'], verify };
  const checked = createPolicy({ ...strict, identity }, 'responder');
  assert.equal(checked.requireKey, true);
  assert.deepEqual(checked.names, ['rtc:me']);
  const later = async () => identity;
  assert.equal(
    createPolicy({ ...required, identity: later }, 'responder').identity,
    later,
  );
});

test('Policy: identity holds a key pair or a signing hook', async () => {
  const pair = await ed25519();
  const ecdsa = await p256();
  const { publicKey, privateKey } = pair;
  const sign = async () => new Uint8Array(64);
  const withKey = readIdentity({ publicKey, privateKey });
  assert.equal(withKey.algorithm, 'Ed25519');
  assert.equal(withKey.credential, '');
  assert.equal(typeof withKey.sign, 'function');
  const hooked = readIdentity({ publicKey, sign, credential: { a: [1] } });
  assert.equal(hooked.sign, sign);
  assert.equal(hooked.credential, '{"a":[1]}');
  const p = readIdentity({ ...ecdsa, credential: null });
  assert.equal(p.algorithm, 'ECDSA-P256');
  assert.equal(p.credential, 'null');
  const ecdh = await subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits'],
  );
  const p384 = await subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-384' },
    true,
    ['sign', 'verify'],
  );
  const verifyOnly = await subtle.importKey(
    'pkcs8',
    await subtle.exportKey('pkcs8', privateKey),
    { name: 'Ed25519' },
    false,
    ['sign'],
  );
  assert.ok(readIdentity({ publicKey, privateKey: verifyOnly }));
  const bad = [
    {},
    { publicKey },
    { publicKey, privateKey, sign },
    { publicKey: privateKey, privateKey },
    { publicKey, privateKey: ecdsa.privateKey },
    { publicKey, privateKey: publicKey },
    { publicKey, sign: 'sign' },
    { publicKey: ecdh.publicKey, sign },
    { publicKey: p384.publicKey, sign },
    { publicKey, sign, extra: 1 },
    { publicKey, sign, credential: () => {} },
    { publicKey, sign, credential: 1n },
    { publicKey, sign, credential: 'x'.repeat(64 * 1024) },
  ];
  for (const identity of bad) {
    assert.throws(() => readIdentity(identity), TypeError);
  }
  const limit = 'x'.repeat(64 * 1024 - 2);
  assert.ok(readIdentity({ publicKey, sign, credential: limit }));
});

test('Policy: fingerprints are SHA-256 of the public key info', async () => {
  const pair = await ed25519();
  const ecdsa = await p256();
  const spki = Buffer.from(await subtle.exportKey('spki', pair.publicKey));
  const digest = createHash('sha256').update(spki).digest('hex');
  assert.equal(await keyFingerprint(pair.publicKey), `sha-256:${digest}`);
  const text = `sha-256:${'b'.repeat(64)}`;
  const policy = createPolicy(
    { trusted: [ecdsa.publicKey, text], session: 'required' },
    'initiator',
  );
  const set = await trustedFingerprints(policy);
  assert.equal(trustedFingerprints(policy), trustedFingerprints(policy));
  assert.ok(set.has(await keyFingerprint(ecdsa.publicKey)));
  assert.ok(set.has(text));
  assert.equal(set.size, 2);
});

test('Policy: a private key must belong to its public key', async () => {
  const algorithm = { name: 'Ed25519' };
  const usages = ['sign', 'verify'];
  const own = await crypto.subtle.generateKey(algorithm, true, usages);
  const other = await crypto.subtle.generateKey(algorithm, true, usages);
  const mixed = { publicKey: own.publicKey, privateKey: other.privateKey };
  const session = 'required';
  const policy = createPolicy({ session, identity: mixed }, 'responder');
  await assert.rejects(checkIdentity(policy), TypeError);
  await assert.rejects(checkIdentity(policy), /does not match/);
  const matching = { publicKey: own.publicKey, privateKey: own.privateKey };
  const good = createPolicy({ session, identity: matching }, 'responder');
  await checkIdentity(good);
  const hook = { publicKey: own.publicKey, sign: () => new Uint8Array(64) };
  const hooked = createPolicy({ identity: hook }, 'responder');
  assert.equal(checkIdentity(hooked), null, 'a hook is checked per handshake');

  const noop = () => {};
  const logger = { log: noop, info: noop, warn: noop, error: noop };
  const options = { host: '127.0.0.1', port: 0, protocol: 'http' };
  const protection = { session, identity: mixed };
  const server = new Server({ console: logger }, { ...options, protection });
  await assert.rejects(server.listen(), TypeError);
  assert.equal(server.httpServer.listening, false);
  const trusted = [`sha-256:${'0'.repeat(64)}`];
  const client = Metacom.create('ws://127.0.0.1:1/', {
    protection: { session, trusted, identity: mixed },
  });
  await assert.rejects(client.open(), /does not match/);
  assert.equal(Metacom.connections.has(client), false);
  const rtc = { localId: 'a', peerId: 'b', role: 'answerer', signaling: {} };
  const host = new MetacomPeer({ rtc, protection });
  await assert.rejects(host.open(), TypeError);
  assert.equal(host.active, false);
});

test('Policy: protect selects units, methods, events or all', () => {
  const trusted = [`sha-256:${'b'.repeat(64)}`];
  const options = { trusted, protect: ['gs', 'chat/send'] };
  const policy = createPolicy(options, 'initiator');
  assert.deepEqual(policy.protect, ['gs', 'chat/send']);
  assert.ok(Object.isFrozen(policy.protect));
  assert.equal(policy.sealing, 'selected');
  assert.equal(hasSelection(policy), true);
  assert.equal(selects(policy, 'gs/readRanges'), true);
  assert.equal(selects(policy, 'gs.2/readRanges'), true, 'any version');
  assert.equal(selects(policy, 'chat/send'), true);
  assert.equal(selects(policy, 'chat/read'), false);
  assert.equal(selects(policy, 'gsx/read'), false);
  assert.equal(selects(policy, undefined), false);
  const all = createPolicy({ trusted, protect: '*' }, 'initiator');
  assert.equal(all.sealing, 'all');
  assert.equal(selects(all, 'any/thing'), true);
  assert.throws(
    () => createPolicy({ protect: ['gs'] }, 'initiator'),
    /trusted keys or verify/,
    'an auto initiator that selects traffic starts sessions',
  );
  const off = createPolicy({ session: 'off', protect: ['gs'] }, 'initiator');
  assert.equal(off.session, 'off');
});

test('Policy: a responder predicate fails closed', () => {
  const asked = [];
  const protect = (name) => {
    asked.push(name);
    if (name === 'bad/throw') throw new Error('broken');
    if (name === 'odd/value') return 0;
    return name.startsWith('gs/');
  };
  const policy = createPolicy({ protect }, 'responder');
  assert.equal(policy.protect, protect);
  assert.equal(policy.sealing, 'selected');
  assert.equal(selects(policy, 'gs/read'), true);
  assert.equal(selects(policy, 'open/read'), false);
  assert.equal(selects(policy, 'bad/throw'), true, 'a throw protects');
  assert.equal(selects(policy, 'odd/value'), true, 'only false excludes');
  assert.deepEqual(asked, ['gs/read', 'open/read', 'bad/throw', 'odd/value']);
});
