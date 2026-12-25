'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { bytesToBase64url, base64urlToBytes } = require('metautil');

const { createPolicy, keyFingerprint } = require('../lib/policy.js');
const session = require('../lib/session.js');
const { EndpointSession, signTranscript, frameFields } = session;
const { deriveBytes, readExport, exportBytes } = session;
const { readAlert, createAlert, MAX_HANDSHAKE_LENGTH } = session;

const { subtle } = globalThis.crypto;

const BINDING = 'dtls|sha-256 AA:01|sha-256 BB:02';

const ed25519 = () =>
  subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);

const p256 = () =>
  subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ]);

const identityOf = (pair, credential) => {
  const { publicKey, privateKey } = pair;
  const identity = { publicKey, privateKey };
  if (credential !== undefined) identity.credential = credential;
  return identity;
};

const setup = async (options = {}) => {
  const generated = options.serverKeys ? null : await ed25519();
  const server = options.serverKeys ?? generated;
  const fingerprint = await keyFingerprint(server.publicKey);
  const initiatorPolicy = {
    session: 'required',
    trusted: [fingerprint],
    ...options.initiator,
  };
  const responderPolicy = {
    session: 'required',
    identity: identityOf(server, options.credential),
    ...options.responder,
  };
  const initiator = new EndpointSession(
    createPolicy(initiatorPolicy, 'initiator'),
    'initiator',
  );
  const responder = new EndpointSession(
    createPolicy(responderPolicy, 'responder'),
    'responder',
  );
  return { initiator, responder, server, fingerprint };
};

const handshake = async (pair, options = {}) => {
  const { initiator, responder } = pair;
  const binding = options.binding ?? '';
  const tamper = options.tamper ?? {};
  const pass = (name, packet) => {
    const copy = JSON.parse(JSON.stringify(packet));
    return tamper[name] ? tamper[name](copy) : copy;
  };
  const hello = await initiator.start('wss://example.com', binding);
  const accept = await responder.answer(
    pass('hello', hello),
    options.responderBinding ?? binding,
  );
  const confirm = await initiator.confirm(pass('accept', accept));
  await responder.complete(pass('confirm', confirm));
  return { hello, accept, confirm };
};

const withoutField = (packet, name) =>
  JSON.parse(JSON.stringify({ ...packet, [name]: undefined }));

const rejects = (promise, code) =>
  assert.rejects(promise, (error) => {
    assert.equal(error.code, code);
    return true;
  });

const crypt = async (sender, receiver, text) => {
  const { send } = sender.result.traffic;
  const { receive } = receiver.result.traffic;
  const data = new TextEncoder().encode(text);
  const params = (iv) => ({ name: 'AES-GCM', iv });
  const sealed = await subtle.encrypt(params(send.iv), send.key, data);
  const opened = await subtle.decrypt(params(receive.iv), receive.key, sealed);
  return new TextDecoder().decode(opened);
};

test('Session: both sides agree and keys pair by direction', async () => {
  const pair = await setup({ credential: { node: 'n1' } });
  const { initiator, responder, fingerprint } = pair;
  const { hello, accept, confirm } = await handshake(pair, {
    binding: BINDING,
  });
  assert.deepEqual(Object.keys(hello), [
    'type',
    'version',
    'share',
    'nonce',
    'sealing',
    'audience',
  ]);
  assert.equal(hello.sealing, 'selected');
  assert.equal(accept.requireKey, false);
  assert.deepEqual(Object.keys(confirm), ['type', 'data']);
  const left = initiator.result;
  const right = responder.result;
  assert.equal(left.id, right.id);
  assert.equal(base64urlToBytes(left.id).length, 16);
  const input = readExport('test/label');
  const leftBytes = await exportBytes(left.exporter, input);
  assert.deepEqual(leftBytes, await exportBytes(right.exporter, input));
  assert.equal(leftBytes.length, 32);
  assert.equal(left.sealing, 'selected');
  assert.equal(left.audience, 'wss://example.com');
  assert.equal(right.audience, 'wss://example.com');
  assert.equal(left.binding, BINDING);
  assert.deepEqual(left.peer, {
    fingerprint,
    algorithm: 'Ed25519',
    verified: true,
    credential: { node: 'n1' },
  });
  assert.ok(Object.isFrozen(left.peer.credential));
  assert.equal(right.peer, null, 'initiator presented no key');
  assert.equal(await crypt(initiator, responder, 'up'), 'up');
  assert.equal(await crypt(responder, initiator, 'down'), 'down');
  const sameDirection = crypt(initiator, initiator, 'x');
  await assert.rejects(sameDirection, 'directions use different keys');
});

test('Session: fresh shares give fresh sessions', async () => {
  const first = await setup();
  await handshake(first);
  const second = await setup({ serverKeys: first.server });
  await handshake(second);
  assert.notEqual(first.initiator.result.id, second.initiator.result.id);
  const input = readExport('test/label');
  const a = await exportBytes(first.initiator.result.exporter, input);
  const b = await exportBytes(second.initiator.result.exporter, input);
  assert.notDeepEqual(a, b);
});

test('Session: ECDSA P-256 identities on both sides', async () => {
  const serverKeys = await p256();
  const clientKeys = await p256();
  const clientFingerprint = await keyFingerprint(clientKeys.publicKey);
  const pair = await setup({
    serverKeys,
    initiator: { identity: identityOf(clientKeys, ['c']) },
    responder: { requireKey: true, trusted: [clientFingerprint] },
  });
  const { accept } = await handshake(pair);
  assert.equal(accept.requireKey, true);
  assert.equal(pair.initiator.result.peer.algorithm, 'ECDSA-P256');
  assert.deepEqual(pair.responder.result.peer, {
    fingerprint: clientFingerprint,
    algorithm: 'ECDSA-P256',
    verified: true,
    credential: ['c'],
  });
});

test('Session: responder without trust keeps a key unverified', async () => {
  const clientKeys = await ed25519();
  const pair = await setup({
    initiator: { identity: identityOf(clientKeys) },
  });
  await handshake(pair);
  const { peer } = pair.responder.result;
  assert.equal(peer.verified, false);
  assert.equal(peer.fingerprint, await keyFingerprint(clientKeys.publicKey));
});

test('Session: required initiator key is enforced', async () => {
  const clientKeys = await ed25519();
  const fingerprint = await keyFingerprint(clientKeys.publicKey);
  const anonymous = await setup({
    responder: { requireKey: true, trusted: [fingerprint] },
  });
  await rejects(handshake(anonymous), 'EUNTRUSTED');
  const stranger = await setup({
    initiator: { identity: identityOf(await ed25519()) },
    responder: { requireKey: true, trusted: [fingerprint] },
  });
  await rejects(handshake(stranger), 'EUNTRUSTED');
  const optional = await setup({
    initiator: { identity: identityOf(await ed25519()) },
    responder: { trusted: [fingerprint] },
  });
  await rejects(handshake(optional), 'EUNTRUSTED', 'a presented key is judged');
});

test('Session: untrusted responder key and fail-closed verify', async () => {
  const other = await ed25519();
  const otherFingerprint = await keyFingerprint(other.publicKey);
  const pair = await setup({ initiator: { trusted: [otherFingerprint] } });
  await rejects(handshake(pair), 'EUNTRUSTED');
  const verdicts = [false, 1, 'true', {}, null, undefined, Promise.resolve(1)];
  for (const verdict of verdicts) {
    const verify = async () => verdict;
    const refused = await setup({ initiator: { trusted: [], verify } });
    await rejects(handshake(refused), 'EUNTRUSTED');
  }
  const throwing = () => {
    throw new Error('verify failed');
  };
  const thrown = await setup({ initiator: { trusted: [], verify: throwing } });
  await rejects(handshake(thrown), 'EUNTRUSTED');
  let seen = null;
  const verify = async (peer) => {
    seen = peer;
    return true;
  };
  const both = await setup({ initiator: { verify }, credential: 'c' });
  await handshake(both, { binding: BINDING });
  assert.ok(Object.isFrozen(seen));
  assert.equal(seen.fingerprint, both.fingerprint);
  assert.equal(seen.algorithm, 'Ed25519');
  assert.equal(seen.credential, 'c');
  assert.equal(seen.audience, 'wss://example.com');
  assert.equal(seen.binding, BINDING);
  assert.equal(seen.role, 'responder');
  assert.equal(seen.key.type, 'public');
  const rejected = await setup({
    initiator: { verify: async () => false },
  });
  await rejects(handshake(rejected), 'EUNTRUSTED', 'both must accept');
});

test('Session: audience outside names is refused', async () => {
  const pair = await setup({ responder: { names: ['wss://other.com'] } });
  await rejects(handshake(pair), 'EUNTRUSTED');
  const listed = await setup({ responder: { names: ['wss://example.com'] } });
  await handshake(listed);
  assert.equal(listed.responder.result.audience, 'wss://example.com');
});

test('Session: stripping and tampering fail the transcript', async () => {
  const flip = (name, change) => async () => {
    const pair = await setup();
    const tamper = { [name]: change };
    await rejects(handshake(pair, { tamper }), 'EHANDSHAKE');
  };
  const cases = [
    flip('hello', (packet) => ({ ...packet, sealing: 'all' })),
    flip('hello', (packet) => ({ ...packet, audience: 'wss://evil.com' })),
    flip('hello', (packet) => {
      const nonce = base64urlToBytes(packet.nonce);
      nonce[0] ^= 1;
      return { ...packet, nonce: bytesToBase64url(nonce) };
    }),
    flip('accept', (packet) => ({ ...packet, requireKey: true })),
    flip('accept', (packet) => ({ ...packet, sealing: 'all' })),
    flip('accept', (packet) => {
      const nonce = base64urlToBytes(packet.nonce);
      nonce[31] ^= 128;
      return { ...packet, nonce: bytesToBase64url(nonce) };
    }),
    flip('confirm', (packet) => ({
      ...packet,
      data: packet.data.slice(0, 40),
    })),
    flip('confirm', (packet) => {
      const data = base64urlToBytes(packet.data);
      data[data.length - 1] ^= 1;
      return { ...packet, data: bytesToBase64url(data) };
    }),
  ];
  for (const run of cases) await run();
  const required = await setup({
    responder: { requireKey: true, verify: () => true },
  });
  const tamper = { accept: (packet) => ({ ...packet, requireKey: false }) };
  await rejects(handshake(required, { tamper }), 'EHANDSHAKE');
});

test('Session: channel bindings must match', async () => {
  const pair = await setup();
  const options = { binding: BINDING, responderBinding: 'dtls|x|y' };
  await rejects(handshake(pair, options), 'EHANDSHAKE');
  const empty = await setup();
  await rejects(handshake(empty, { responderBinding: BINDING }), 'EHANDSHAKE');
});

test('Session: an accept replayed from another session fails', async () => {
  const first = await setup();
  const recorded = await handshake(first);
  const second = await setup({ serverKeys: first.server });
  await second.initiator.start('wss://example.com', '');
  const replay = JSON.parse(JSON.stringify(recorded.accept));
  await rejects(second.initiator.confirm(replay), 'EHANDSHAKE');
  const third = await setup({ serverKeys: first.server });
  await third.responder.answer(JSON.parse(JSON.stringify(recorded.hello)), '');
  const confirm = JSON.parse(JSON.stringify(recorded.confirm));
  await rejects(third.responder.complete(confirm), 'EHANDSHAKE');
});

test('Session: strict message schema', async () => {
  const malformed = [
    ['hello', (packet) => ({ ...packet, version: 2 })],
    ['hello', (packet) => ({ ...packet, extra: 1 })],
    ['hello', (packet) => ({ ...packet, sealing: 'none' })],
    ['hello', (packet) => ({ ...packet, share: `${packet.share}A` })],
    ['hello', (packet) => ({ ...packet, share: packet.share.slice(1) })],
    ['hello', (packet) => ({ ...packet, nonce: 42 })],
    ['hello', (packet) => ({ ...packet, audience: 'x'.repeat(1025) })],
    ['hello', (packet) => withoutField(packet, 'audience')],
    ['hello', (packet) => ({ ...packet, share: 'A'.repeat(43) })],
    ['accept', (packet) => ({ ...packet, version: '1' })],
    ['accept', (packet) => ({ ...packet, requireKey: 'false' })],
    ['accept', (packet) => ({ ...packet, data: `${packet.data}=` })],
    ['accept', (packet) => ({ ...packet, data: 'x'.repeat(200000) })],
    ['accept', (packet) => ({ ...packet, audience: 'a' })],
    ['confirm', (packet) => ({ ...packet, version: 1 })],
    ['confirm', (packet) => ({ ...packet, data: '' })],
  ];
  for (const entry of malformed) {
    const pair = await setup();
    const tamper = { [entry[0]]: entry[1] };
    await rejects(handshake(pair, { tamper }), 'EHANDSHAKE');
  }
});

test('Session: X25519 refuses a low order share', async () => {
  const pair = await setup();
  const hello = await pair.initiator.start('wss://example.com', '');
  const zero = bytesToBase64url(new Uint8Array(32));
  await rejects(
    pair.responder.answer({ ...hello, share: zero }, ''),
    'EHANDSHAKE',
  );
});

test('Session: identity signs only a role label and a hash', async () => {
  const keys = await ed25519();
  const calls = [];
  const sign = async (data) => {
    calls.push(data);
    return subtle.sign({ name: 'Ed25519' }, keys.privateKey, data);
  };
  const identity = { publicKey: keys.publicKey, sign };
  const algorithm = 'Ed25519';
  const signer = { ...identity, algorithm };
  const hash = new Uint8Array(32).fill(7);
  const refusals = [
    ['metacom/1 server', hash],
    ['xxii/v1/peer', hash],
    ['metacom/1 initiator ', hash],
    ['metacom/1 responder', new Uint8Array(31)],
    ['metacom/1 responder', new Uint8Array(33)],
    ['metacom/1 responder', Array.from(hash)],
    ['metacom/1 responder', hash.buffer],
  ];
  for (const entry of refusals) {
    const signing = signTranscript(signer, entry[0], entry[1]);
    await assert.rejects(signing, TypeError);
  }
  assert.equal(calls.length, 0, 'the hook never sees a refused input');
  await signTranscript(signer, 'metacom/1 initiator', hash);
  assert.equal(calls.length, 1);
  const label = new TextEncoder().encode('metacom/1 initiator');
  assert.equal(calls[0].length, label.length + 32);
  assert.deepEqual(calls[0].slice(0, label.length), label);
  assert.deepEqual(calls[0].slice(label.length), hash);

  calls.length = 0;
  const pair = await setup({
    serverKeys: keys,
    responder: { identity: { publicKey: keys.publicKey, sign } },
    initiator: { identity },
  });
  await handshake(pair);
  assert.equal(calls.length, 2);
  const prefixes = calls.map((data) =>
    new TextDecoder().decode(data.slice(0, 19)),
  );
  assert.deepEqual(prefixes, ['metacom/1 responder', 'metacom/1 initiator']);
  assert.ok(calls.every((data) => data.length === 51));
});

test('Session: a signing hook that fails fails closed', async () => {
  const keys = await ed25519();
  const other = await ed25519();
  const { publicKey } = keys;
  const valid = (data) =>
    subtle.sign({ name: 'Ed25519' }, keys.privateKey, data);
  const hooks = [
    () => {
      throw new Error('locked');
    },
    async () => {
      throw new Error('locked');
    },
    async () => 'signature',
    async () => null,
    async () => new Uint8Array(63),
    async () => new Uint8Array(64),
    async () => globalThis.crypto.getRandomValues(new Uint8Array(64)),
    (data) => subtle.sign({ name: 'Ed25519' }, other.privateKey, data),
    async (data) => valid(data.slice(1)),
    async (data) => {
      data[0] ^= 1;
      return valid(data);
    },
  ];
  for (const sign of hooks) {
    const pair = await setup({
      serverKeys: keys,
      responder: { identity: { publicKey, sign } },
    });
    const hello = await pair.initiator.start('wss://example.com', '');
    await rejects(pair.responder.answer(hello, ''), 'EHANDSHAKE');
    const client = await setup({
      initiator: { identity: { publicKey, sign } },
    });
    await rejects(handshake(client), 'EHANDSHAKE');
  }
  const changed = async (data) => {
    const signature = new Uint8Array(await valid(data));
    return signature;
  };
  const pair = await setup({
    serverKeys: keys,
    responder: { identity: { publicKey, sign: changed } },
  });
  await handshake(pair);
});

test('Session: identity from a function is checked every time', async () => {
  const keys = await ed25519();
  let current = identityOf(keys, 'v1');
  const pair = await setup({
    serverKeys: keys,
    responder: { identity: async () => current },
  });
  await handshake(pair);
  assert.equal(pair.initiator.result.peer.credential, 'v1');
  current = { publicKey: keys.publicKey };
  const broken = await setup({
    serverKeys: keys,
    responder: { identity: async () => current },
  });
  await rejects(handshake(broken), 'EHANDSHAKE');
  const none = await setup({
    serverKeys: keys,
    responder: { identity: async () => null },
  });
  await rejects(handshake(none), 'EHANDSHAKE');
});

test('Session: oversized and limit sizes', async () => {
  assert.ok(MAX_HANDSHAKE_LENGTH < 100 * 1024);
  const keys = await ed25519();
  const big = 'x'.repeat(64 * 1024 - 2);
  const pair = await setup({ serverKeys: keys, credential: big });
  const { accept } = await handshake(pair);
  assert.ok(JSON.stringify(accept).length <= MAX_HANDSHAKE_LENGTH);
  assert.equal(pair.initiator.result.peer.credential, big);
});

const nested = (depth) => '['.repeat(depth) + ']'.repeat(depth);

test('Session: a credential has at most 1000 nested levels', async () => {
  const keys = await ed25519();
  const allowed = JSON.parse(nested(1000));
  const pair = await setup({ serverKeys: keys, credential: allowed });
  await handshake(pair);
  // By text: a deep comparison of 1000 levels can overflow the stack
  const { credential } = pair.initiator.result.peer;
  assert.equal(JSON.stringify(credential), nested(1000));
  const refused = JSON.parse(nested(1001));
  const denied = setup({ serverKeys: keys, credential: refused });
  await assert.rejects(denied, { message: /nested too deep/ });
});

test('Session: a peer credential nested too deep is refused', async (t) => {
  const { parse } = JSON;
  for (const depth of [1000, 1001, 30000]) {
    const text = nested(depth);
    const pair = await setup({ credential: 'stand-in' });
    // The sender of the credential does not check it, this side does
    const reader = (source) => parse(source === '"stand-in"' ? text : source);
    const reading = t.mock.method(JSON, 'parse', reader);
    const done = handshake(pair);
    if (depth > 1000) await rejects(done, 'EHANDSHAKE');
    else await done;
    reading.mock.restore();
  }
});

test('Session: alerts have a fixed shape', () => {
  for (const code of ['unsupported', 'untrusted', 'handshake', 'record']) {
    const alert = createAlert(code);
    assert.deepEqual(Object.keys(alert), ['type', 'code']);
    assert.equal(readAlert(alert), code);
  }
  assert.equal(readAlert({ type: 'metacom:alert', code: 'limit' }), 'limit');
  assert.equal(readAlert({ type: 'metacom:alert', code: 'other' }), null);
  assert.equal(readAlert({ type: 'metacom:alert', code: 'toString' }), null);
  const extra = { type: 'metacom:alert', code: 'record', reason: 'x' };
  assert.equal(readAlert(extra), null);
});

test('Session: framing is unambiguous', async () => {
  const ab = frameFields(['ab', 'c']);
  const bc = frameFields(['a', 'bc']);
  assert.notDeepEqual(ab, bc);
  assert.deepEqual(Array.from(frameFields(['a'])), [0, 0, 0, 1, 97]);
  const secret = await subtle.importKey(
    'raw',
    new Uint8Array(32),
    'HKDF',
    false,
    ['deriveBits'],
  );
  const salt = new Uint8Array(32);
  const labels = [
    'initiator handshake key',
    'responder handshake key',
    'initiator traffic key',
    'responder traffic key',
    'exporter',
  ];
  const outputs = new Set();
  for (const label of labels) {
    const bytes = await deriveBytes(secret, salt, label, 32);
    outputs.add(Buffer.from(bytes).toString('hex'));
  }
  assert.equal(outputs.size, labels.length);
});
