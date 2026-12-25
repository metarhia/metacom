'use strict';

const { bytesToHex } = require('metautil');

const { TEXT_ENCODER, isTimeout } = require('./utils.js');
const { MAX_CREDENTIAL_BYTES, jsonText } = require('./protection.js');
const { isTooDeep } = require('./protection.js');

const POLICY_ENCRYPTIONS = ['optional', 'required'];
const POLICY_SESSIONS = ['off', 'auto', 'required'];
const POLICY_FIELDS = [
  'encryption',
  'session',
  'identity',
  'trusted',
  'verify',
  'requireKey',
  'names',
  'timeout',
  'protect',
];
const IDENTITY_FIELDS = ['publicKey', 'privateKey', 'sign', 'credential'];
const SESSION_TIMEOUT_MS = 10000;
const MAX_AUDIENCE_LENGTH = 1024;
const KEY_FINGERPRINT = /^sha-256:[0-9a-f]{64}$/;
const SELECTION_NAME = /^[^/.]+(\/[^/]+)?$/;
const PROTECT_ALL = '*';
const SIGNATURE_PARAMS = {
  Ed25519: { name: 'Ed25519' },
  'ECDSA-P256': { name: 'ECDSA', hash: 'SHA-256' },
};
const IDENTITY_PROBE = TEXT_ENCODER.encode('metacom/1 identity probe');
const POLICIES = new WeakSet();
const FINGERPRINTS = new WeakMap();
const KEY_PAIRS = new WeakSet();
const PAIR_CHECKS = new WeakMap();

const isPlainObject = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isCryptoKey = (value) => {
  const { CryptoKey } = globalThis;
  return typeof CryptoKey === 'function' && value instanceof CryptoKey;
};

// Signature algorithm of a key: Ed25519 or ECDSA over P-256, else null
const keyAlgorithm = (key) => {
  if (!isCryptoKey(key)) return null;
  const { name, namedCurve } = key.algorithm;
  if (name === 'Ed25519') return 'Ed25519';
  const isP256 = name === 'ECDSA' && namedCurve === 'P-256';
  return isP256 ? 'ECDSA-P256' : null;
};

const checkFields = (value, fields, what) => {
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    if (!fields.includes(key)) throw new TypeError(`Unknown ${what}: ${key}`);
  }
};

// Public key fingerprint: SHA-256 of its SubjectPublicKeyInfo, hex
const keyFingerprint = async (publicKey) => {
  const { subtle } = globalThis.crypto;
  const spki = await subtle.exportKey('spki', publicKey);
  const digest = await subtle.digest('SHA-256', spki);
  return `sha-256:${bytesToHex(new Uint8Array(digest))}`;
};

// Opaque JSON of an identity, sent to the peer: its exact text is signed
const credentialText = (credential) => {
  if (credential === undefined) return '';
  const text = jsonText(credential);
  if (text === '') throw new TypeError('Identity credential must be JSON');
  const sizeBytes = TEXT_ENCODER.encode(text).length;
  if (sizeBytes > MAX_CREDENTIAL_BYTES) {
    throw new TypeError('Identity credential exceeds 64 KiB');
  }
  if (isTooDeep(JSON.parse(text))) {
    throw new TypeError('Identity credential is nested too deep');
  }
  return text;
};

const keySigner = (privateKey, algorithm) => {
  const params = SIGNATURE_PARAMS[algorithm];
  return (data) => globalThis.crypto.subtle.sign(params, privateKey, data);
};

// Identity of this endpoint: a public key and either its private key or a
// signing hook, so the private key may stay in another context
const readIdentity = (value) => {
  if (!isPlainObject(value)) throw new TypeError('Invalid identity');
  checkFields(value, IDENTITY_FIELDS, 'identity field');
  const { publicKey, privateKey, sign } = value;
  const algorithm = keyAlgorithm(publicKey);
  if (!algorithm || publicKey.type !== 'public') {
    throw new TypeError('Identity needs an Ed25519 or ECDSA P-256 public key');
  }
  const hasPrivate = privateKey !== undefined;
  const hasSign = sign !== undefined;
  if (hasPrivate === hasSign) {
    throw new TypeError('Identity needs either privateKey or sign');
  }
  if (hasSign && typeof sign !== 'function') {
    throw new TypeError('Identity sign must be a function');
  }
  if (hasPrivate) {
    const isPrivate = privateKey?.type === 'private';
    const isSame = keyAlgorithm(privateKey) === algorithm;
    const canSign = isPrivate && privateKey.usages.includes('sign');
    if (!isSame || !canSign) {
      throw new TypeError('Identity privateKey does not match publicKey');
    }
  }
  const signer = hasSign ? sign : keySigner(privateKey, algorithm);
  const credential = credentialText(value.credential);
  const fields = { publicKey, algorithm, sign: signer, credential };
  const identity = Object.freeze(fields);
  if (hasPrivate) KEY_PAIRS.add(identity);
  return identity;
};

const probeKeyPair = async (identity) => {
  const { subtle } = globalThis.crypto;
  const params = SIGNATURE_PARAMS[identity.algorithm];
  const signature = await identity.sign(IDENTITY_PROBE);
  const { publicKey } = identity;
  const isPair = await subtle.verify(
    params,
    publicKey,
    signature,
    IDENTITY_PROBE,
  );
  if (!isPair) {
    throw new TypeError('Identity privateKey does not match publicKey');
  }
};

// WebCrypto signs asynchronously, so a private key is matched to its public
// key once, before the first connection, not when the policy is created;
// null when there is no key pair to check
const checkIdentity = (policy) => {
  const { identity } = policy;
  if (!KEY_PAIRS.has(identity)) return null;
  const known = PAIR_CHECKS.get(identity);
  if (known) return known;
  const checking = probeKeyPair(identity);
  PAIR_CHECKS.set(identity, checking);
  return checking;
};

const readTrusted = (trusted) => {
  if (!Array.isArray(trusted)) throw new TypeError('trusted must be an array');
  const result = [];
  for (let i = 0; i < trusted.length; i++) {
    const entry = trusted[i];
    if (typeof entry === 'string') {
      const fingerprint = entry.toLowerCase();
      if (!KEY_FINGERPRINT.test(fingerprint)) {
        throw new TypeError(`Invalid trusted fingerprint: ${entry}`);
      }
      result.push(fingerprint);
      continue;
    }
    const isPublic = entry?.type === 'public';
    if (!isPublic || !keyAlgorithm(entry)) {
      throw new TypeError('Trusted keys must be Ed25519 or ECDSA P-256');
    }
    result.push(entry);
  }
  return Object.freeze(result);
};

const readNames = (names) => {
  if (!Array.isArray(names)) throw new TypeError('names must be an array');
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    const isName = typeof name === 'string' && name !== '';
    if (!isName || name.length > MAX_AUDIENCE_LENGTH) {
      throw new TypeError('names must hold audience strings');
    }
  }
  return Object.freeze(names.slice());
};

const readChoice = (value, choices, name) => {
  if (choices.includes(value)) return value;
  throw new TypeError(`${name} must be one of: ${choices.join(', ')}`);
};

// Selection of protected traffic: unit or unit/name entries, '*' for all,
// and on a responder also a predicate of 'unit/name'
const readProtect = (protect, role) => {
  if (protect === PROTECT_ALL) return protect;
  const isPredicate = typeof protect === 'function';
  if (isPredicate && role === 'responder') return protect;
  if (!Array.isArray(protect)) {
    throw new TypeError('protect must be an array of names or *');
  }
  for (let i = 0; i < protect.length; i++) {
    const name = protect[i];
    if (typeof name !== 'string' || !SELECTION_NAME.test(name)) {
      throw new TypeError(`Invalid protect entry: ${name}`);
    }
  }
  return Object.freeze(protect.slice());
};

// Whether a policy selects any traffic for protection
const hasSelection = (policy) => {
  const { protect } = policy;
  return typeof protect !== 'object' || protect.length > 0;
};

// A predicate protects every name it does not exclude with false: a throw
// or any other answer keeps the traffic protected
const askPredicate = (predicate, name) => {
  try {
    return predicate(name) !== false;
  } catch {
    return true;
  }
};

// Whether a method or event name ('unit/name', the unit may carry a
// version after a dot) is protected by the policy
const selects = (policy, name) => {
  const { protect } = policy;
  if (protect === PROTECT_ALL) return true;
  if (typeof name !== 'string') return false;
  if (typeof protect === 'function') return askPredicate(protect, name);
  if (protect.length === 0) return false;
  const slash = name.indexOf('/');
  const target = slash === -1 ? name : name.slice(0, slash);
  const dot = target.indexOf('.');
  const unit = dot === -1 ? target : target.slice(0, dot);
  if (protect.includes(unit)) return true;
  const rest = slash === -1 ? '' : name.slice(slash + 1);
  return protect.includes(`${unit}/${rest}`);
};

// Identity is resolved again for every handshake when it is a function
const readIdentityOption = (identity) => {
  if (identity === null || typeof identity === 'function') return identity;
  return readIdentity(identity);
};

const checkInitiator = (policy) => {
  const { requireKey, names, session, trusted, verify } = policy;
  if (requireKey || names.length > 0) {
    throw new TypeError('requireKey and names apply to a responder');
  }
  const canTrust = trusted.length > 0 || verify !== null;
  const isAuto = session === 'auto' && hasSelection(policy);
  if ((session === 'required' || isAuto) && !canTrust) {
    throw new TypeError('An initiator session needs trusted keys or verify');
  }
};

const checkResponder = (policy) => {
  const { identity, requireKey, session, trusted, verify } = policy;
  if (session === 'required' && identity === null) {
    throw new TypeError('A responder session needs an identity');
  }
  const canTrust = trusted.length > 0 || verify !== null;
  if (requireKey && !canTrust) {
    throw new TypeError('requireKey needs trusted keys or verify');
  }
};

// Protection policy of one side, checked before any traffic. Only `protect`
// '*' asks for sealing 'all', any other selection for 'selected'
const createPolicy = (options, role) => {
  if (POLICIES.has(options)) {
    if (options.role === role) return options;
    throw new TypeError(`Protection policy is for the ${options.role}`);
  }
  const value = options ?? {};
  if (!isPlainObject(value)) throw new TypeError('Invalid protection policy');
  checkFields(value, POLICY_FIELDS, 'protection field');
  const { encryption = 'optional', session = 'auto' } = value;
  const { identity = null, trusted = [], verify = null } = value;
  const { requireKey = false, names = [] } = value;
  const { timeout = SESSION_TIMEOUT_MS, protect = [] } = value;
  if (verify !== null && typeof verify !== 'function') {
    throw new TypeError('verify must be a function');
  }
  if (typeof requireKey !== 'boolean') {
    throw new TypeError('requireKey must be a boolean');
  }
  if (!isTimeout(timeout) || timeout === 0) {
    throw new TypeError('Handshake timeout must be a positive integer');
  }
  const policy = Object.freeze({
    role,
    encryption: readChoice(encryption, POLICY_ENCRYPTIONS, 'encryption'),
    session: readChoice(session, POLICY_SESSIONS, 'session'),
    protect: readProtect(protect, role),
    sealing: protect === PROTECT_ALL ? 'all' : 'selected',
    identity: readIdentityOption(identity),
    trusted: readTrusted(trusted),
    verify,
    requireKey,
    names: readNames(names),
    timeout,
  });
  if (role === 'initiator') checkInitiator(policy);
  else checkResponder(policy);
  POLICIES.add(policy);
  return policy;
};

// Fingerprints of the trusted keys, computed once per policy
const trustedFingerprints = (policy) => {
  const cached = FINGERPRINTS.get(policy);
  if (cached) return cached;
  const toFingerprint = (entry) =>
    typeof entry === 'string' ? entry : keyFingerprint(entry);
  const all = Promise.all(policy.trusted.map(toFingerprint));
  const set = all.then((list) => new Set(list));
  FINGERPRINTS.set(policy, set);
  return set;
};

module.exports = {
  MAX_AUDIENCE_LENGTH,
  SIGNATURE_PARAMS,
  keyFingerprint,
  readIdentity,
  createPolicy,
  hasSelection,
  selects,
  checkIdentity,
  trustedFingerprints,
};
