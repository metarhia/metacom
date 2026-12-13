'use strict';

const { TEXT_ENCODER, MetacomError } = require('./utils.js');
const { MAX_CREDENTIAL_BYTES, freezeJson } = require('./protection.js');
const { MAX_AUDIENCE_LENGTH } = require('./policy.js');
const { SIGNATURE_PARAMS, keyFingerprint } = require('./policy.js');
const { readIdentity, trustedFingerprints } = require('./policy.js');

const HANDSHAKE_VERSION = 1;
const LABEL_PREFIX = 'metacom/1 ';
const HANDSHAKE_DOMAIN = 'metacom/1 handshake';
const SIGNING_LABELS = ['metacom/1 initiator', 'metacom/1 responder'];
const HASH_BYTES = 32;
const SHARE_BYTES = 32;
const NONCE_BYTES = 32;
const SESSION_ID_BYTES = 16;
const EXPORTER_BYTES = 32;
const EXPORT_DOMAIN = 'metacom/1 export';
const EXPORT_BYTES = 32;
const EXPORT_LABEL = /^[\x21-\x7e]{1,64}$/;
const EXPORT_RESERVED = 'metacom/';
const MAX_EXPORT_CONTEXT = 1024;
const AES_KEY_BYTES = 32;
const AES_IV_BYTES = 12;
const AES_TAG_BYTES = 16;
const SIGNATURE_BYTES = 64;
const LENGTH_BYTES = 4;
const MAX_KEY_BYTES = 91;
const SEALED_FIELD_LIMITS = [
  MAX_KEY_BYTES,
  MAX_CREDENTIAL_BYTES,
  SIGNATURE_BYTES,
  HASH_BYTES,
];
const MAX_SEALED_BYTES =
  SEALED_FIELD_LIMITS.reduce((sum, limit) => sum + LENGTH_BYTES + limit, 0) +
  AES_TAG_BYTES;
const MAX_DATA_LENGTH = Math.ceil((MAX_SEALED_BYTES * 4) / 3);
const MAX_HANDSHAKE_LENGTH = MAX_DATA_LENGTH + 512;
const SEALING_REQUESTS = ['selected', 'all'];
const HANDSHAKE_TYPES = [
  'metacom:hello',
  'metacom:accept',
  'metacom:confirm',
  'metacom:alert',
];
const HELLO_FIELDS = ['type', 'version', 'share', 'nonce', 'sealing'];
const HELLO_ALL_FIELDS = HELLO_FIELDS.concat(['audience']);
const ACCEPT_FIELDS = HELLO_FIELDS.concat(['requireKey', 'data']);
const CONFIRM_FIELDS = ['type', 'data'];
const ALERT_FIELDS = ['type', 'code'];
// Alert on the wire and the failure it reports, limit is a normal close
const ALERT_CODES = {
  unsupported: 'EPROTECTION',
  untrusted: 'EUNTRUSTED',
  handshake: 'EHANDSHAKE',
  record: 'ERECORD',
  limit: '',
};
const FAILURE_ALERTS = {
  EPROTECTION: 'unsupported',
  EUNTRUSTED: 'untrusted',
  EHANDSHAKE: 'handshake',
  ERECORD: 'record',
};
const FAILURE_MESSAGES = {
  EPROTECTION: 'Endpoint session unavailable',
  EUNTRUSTED: 'Endpoint key not accepted',
  EHANDSHAKE: 'Endpoint handshake failed',
  ERECORD: 'Endpoint record failed',
  EUNENCRYPTED: 'Unencrypted connection refused',
};
// SubjectPublicKeyInfo header and full length of each accepted key form
const SPKI_FORMS = [
  {
    algorithm: 'Ed25519',
    header: '302a300506032b6570032100',
    length: 44,
    params: { name: 'Ed25519' },
  },
  {
    algorithm: 'ECDSA-P256',
    header: '3059301306072a8648ce3d020106082a8648ce3d03010703420004',
    length: 91,
    params: { name: 'ECDSA', namedCurve: 'P-256' },
  },
];
const BASE64URL =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const BASE64URL_TEXT = /^[A-Za-z0-9_-]*$/;
const BASE64URL_DIGITS = new Map(
  Array.from(BASE64URL, (digit, index) => [digit, index]),
);
const STRICT_DECODER = new TextDecoder('utf-8', { fatal: true });
const EMPTY_BYTES = new Uint8Array(0);

const webCrypto = () => globalThis.crypto.subtle;

const sessionFailure = (code) => {
  const message = FAILURE_MESSAGES[code];
  return new MetacomError({ message, code });
};

const encodeBase64url = (bytes) => {
  let text = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const rest = bytes.length - i;
    const second = rest > 1 ? bytes[i + 1] : 0;
    const third = rest > 2 ? bytes[i + 2] : 0;
    const chunk = (bytes[i] << 16) | (second << 8) | third;
    text += BASE64URL[(chunk >> 18) & 63] + BASE64URL[(chunk >> 12) & 63];
    if (rest > 1) text += BASE64URL[(chunk >> 6) & 63];
    if (rest > 2) text += BASE64URL[chunk & 63];
  }
  return text;
};

// Only the canonical unpadded form is accepted, else null
const decodeBase64url = (text) => {
  const isText = typeof text === 'string' && BASE64URL_TEXT.test(text);
  if (!isText || text.length % 4 === 1) return null;
  const bytes = new Uint8Array(Math.floor((text.length * 3) / 4));
  let bits = 0;
  let value = 0;
  let index = 0;
  for (let i = 0; i < text.length; i++) {
    value = (value << 6) | BASE64URL_DIGITS.get(text[i]);
    bits += 6;
    if (bits < 8) continue;
    bits -= 8;
    bytes[index++] = (value >> bits) & 255;
    value &= (1 << bits) - 1;
  }
  return value === 0 ? bytes : null;
};

const hexBytes = (hex) => {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
};

const SPKI_HEADERS = SPKI_FORMS.map((form) => hexBytes(form.header));

const toFieldBytes = (field) =>
  typeof field === 'string' ? TEXT_ENCODER.encode(field) : field;

const concatBytes = (first, second) => {
  const bytes = new Uint8Array(first.length + second.length);
  bytes.set(first, 0);
  bytes.set(second, first.length);
  return bytes;
};

// Fields of a transcript or of a sealed handshake body: each one follows
// its 4-byte big-endian length, so no two field lists encode alike
const frameFields = (fields) => {
  const parts = fields.map(toFieldBytes);
  let size = 0;
  for (let i = 0; i < parts.length; i++) size += LENGTH_BYTES + parts[i].length;
  const bytes = new Uint8Array(size);
  const view = new DataView(bytes.buffer);
  let offset = 0;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    view.setUint32(offset, part.length);
    bytes.set(part, offset + LENGTH_BYTES);
    offset += LENGTH_BYTES + part.length;
  }
  return bytes;
};

// Exactly one field per limit and nothing after them, else null
const unframeFields = (bytes, limits) => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const fields = [];
  let offset = 0;
  for (let i = 0; i < limits.length; i++) {
    if (offset + LENGTH_BYTES > bytes.length) return null;
    const size = view.getUint32(offset);
    offset += LENGTH_BYTES;
    if (size > limits[i] || offset + size > bytes.length) return null;
    fields.push(bytes.slice(offset, offset + size));
    offset += size;
  }
  return offset === bytes.length ? fields : null;
};

const transcriptHash = async (...fields) => {
  const digest = await webCrypto().digest('SHA-256', frameFields(fields));
  return new Uint8Array(digest);
};

const randomBytes = (size) =>
  globalThis.crypto.getRandomValues(new Uint8Array(size));

// HKDF-SHA-256: the transcript hash is the salt, the label is the info
const deriveBytes = async (secret, salt, label, size) => {
  const info = TEXT_ENCODER.encode(LABEL_PREFIX + label);
  const params = { name: 'HKDF', hash: 'SHA-256', salt, info };
  const bits = await webCrypto().deriveBits(params, secret, size * 8);
  return new Uint8Array(bits);
};

const deriveCipher = async (secret, salt, label, usage) => {
  const keyLabel = `${label} key`;
  const keyBytes = await deriveBytes(secret, salt, keyLabel, AES_KEY_BYTES);
  const iv = await deriveBytes(secret, salt, `${label} iv`, AES_IV_BYTES);
  const usages = [usage];
  const subtle = webCrypto();
  const key = await subtle.importKey('raw', keyBytes, 'AES-GCM', false, usages);
  keyBytes.fill(0);
  return { key, iv };
};

const deriveMac = async (secret, salt, label) => {
  const bytes = await deriveBytes(secret, salt, label, HASH_BYTES);
  const params = { name: 'HMAC', hash: 'SHA-256' };
  const usages = ['sign', 'verify'];
  const key = await webCrypto().importKey('raw', bytes, params, false, usages);
  bytes.fill(0);
  return key;
};

// Exporter secret as a non-extractable HKDF key, its bytes are erased
const deriveExporter = async (secret, final) => {
  const size = EXPORTER_BYTES;
  const bytes = await deriveBytes(secret, final, 'exporter', size);
  const usages = ['deriveBits'];
  const subtle = webCrypto();
  const key = await subtle.importKey('raw', bytes, 'HKDF', false, usages);
  bytes.fill(0);
  return key;
};

// Name of a typed array from its internal slot, undefined for anything
// else: true for a Uint8Array or Buffer of any realm, a vm context
// included, and false for an object that only borrows the prototype
const TYPED_ARRAY_TAG = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype),
  Symbol.toStringTag,
).get;

const isUint8Array = (value) => TYPED_ARRAY_TAG.call(value) === 'Uint8Array';

// Label and context of an export, checked before any session is looked
// at: visible ASCII, no spaces, up to 64 bytes outside the reserved
// metacom/ prefix, and a Uint8Array up to 1024 bytes, copied first so the
// limit applies to the bytes kept and later writes do not count
const readExport = (label, context = EMPTY_BYTES) => {
  const isLabel = typeof label === 'string' && EXPORT_LABEL.test(label);
  if (!isLabel) {
    throw new TypeError('Export label must be 1 to 64 visible ASCII bytes');
  }
  if (label.startsWith(EXPORT_RESERVED)) {
    throw new TypeError('Export labels starting with metacom/ are reserved');
  }
  const bytes = isUint8Array(context) ? new Uint8Array(context) : null;
  if (bytes === null || bytes.length > MAX_EXPORT_CONTEXT) {
    throw new TypeError(
      'Export context must be a Uint8Array of at most 1024 bytes',
    );
  }
  return { label, context: bytes };
};

// HKDF-SHA-256 from the exporter key: empty salt, the export domain, label
// and context framed as info, 32 bytes
const exportBytes = async (exporter, input) => {
  const { label, context } = input;
  const info = frameFields([EXPORT_DOMAIN, label, context]);
  const salt = EMPTY_BYTES;
  const params = { name: 'HKDF', hash: 'SHA-256', salt, info };
  const bits = await webCrypto().deriveBits(params, exporter, EXPORT_BYTES * 8);
  return new Uint8Array(bits);
};

const otherRole = (role) => (role === 'initiator' ? 'responder' : 'initiator');

// Each direction has its own key, nonce and Finished key; a handshake key
// seals one message only, so its derived nonce is used once
const handshakeKeys = async (secret, salt, role) => {
  const other = otherRole(role);
  return {
    seal: await deriveCipher(secret, salt, `${role} handshake`, 'encrypt'),
    open: await deriveCipher(secret, salt, `${other} handshake`, 'decrypt'),
    finish: await deriveMac(secret, salt, `${role} finished`),
    check: await deriveMac(secret, salt, `${other} finished`),
  };
};

const sealBytes = async (cipher, aad, plaintext) => {
  const { key, iv } = cipher;
  const params = { name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 };
  const sealed = await webCrypto().encrypt(params, key, plaintext);
  return new Uint8Array(sealed);
};

const openBytes = async (cipher, aad, sealed) => {
  const { key, iv } = cipher;
  const params = { name: 'AES-GCM', iv, additionalData: aad, tagLength: 128 };
  try {
    const plaintext = await webCrypto().decrypt(params, key, sealed);
    return new Uint8Array(plaintext);
  } catch {
    throw sessionFailure('EHANDSHAKE');
  }
};

const finishedMac = async (key, hash) => {
  const mac = await webCrypto().sign('HMAC', key, hash);
  return new Uint8Array(mac);
};

const checkFinished = async (key, mac, hash) => {
  const isValid = await webCrypto().verify('HMAC', key, mac, hash);
  if (!isValid) throw sessionFailure('EHANDSHAKE');
};

const createShare = async () => {
  try {
    const params = { name: 'X25519' };
    const pair = await webCrypto().generateKey(params, false, ['deriveBits']);
    const raw = await webCrypto().exportKey('raw', pair.publicKey);
    return { privateKey: pair.privateKey, share: new Uint8Array(raw) };
  } catch {
    throw sessionFailure('EPROTECTION');
  }
};

const isZero = (bytes) => bytes.every((byte) => byte === 0);

// X25519 shared secret as an HKDF key, a low order share is refused
const agreeSecret = async (privateKey, share) => {
  try {
    const params = { name: 'X25519' };
    const peer = await webCrypto().importKey('raw', share, params, true, []);
    const agreement = { name: 'X25519', public: peer };
    const bits = await webCrypto().deriveBits(agreement, privateKey, 256);
    const shared = new Uint8Array(bits);
    if (isZero(shared)) throw sessionFailure('EHANDSHAKE');
    const usages = ['deriveBits'];
    const subtle = webCrypto();
    const secret = await subtle.importKey('raw', shared, 'HKDF', false, usages);
    shared.fill(0);
    return secret;
  } catch {
    throw sessionFailure('EHANDSHAKE');
  }
};

const hasHeader = (bytes, header) => {
  for (let i = 0; i < header.length; i++) {
    if (bytes[i] !== header[i]) return false;
  }
  return true;
};

const spkiForm = (spki) => {
  for (let i = 0; i < SPKI_FORMS.length; i++) {
    const form = SPKI_FORMS[i];
    const isLength = spki.length === form.length;
    if (isLength && hasHeader(spki, SPKI_HEADERS[i])) return form;
  }
  return null;
};

const importPeerKey = async (spki) => {
  const form = spkiForm(spki);
  if (!form) throw sessionFailure('EHANDSHAKE');
  try {
    const usages = ['verify'];
    const { params } = form;
    const subtle = webCrypto();
    const key = await subtle.importKey('spki', spki, params, true, usages);
    return { key, algorithm: form.algorithm };
  } catch {
    throw sessionFailure('EHANDSHAKE');
  }
};

const exportSpki = async (publicKey) => {
  const spki = await webCrypto().exportKey('spki', publicKey);
  return new Uint8Array(spki);
};

const toOwnBytes = (value) => {
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
  if (!ArrayBuffer.isView(value)) return null;
  const { buffer, byteOffset, byteLength } = value;
  return new Uint8Array(buffer, byteOffset, byteLength).slice();
};

const signedData = (label, hash) =>
  concatBytes(TEXT_ENCODER.encode(label), hash);

// The only way an identity signs: the label of one role followed by a
// 32-byte transcript hash. A hook that throws or returns anything but a
// valid signature of exactly that input fails the handshake
const signTranscript = async (identity, label, hash) => {
  if (!SIGNING_LABELS.includes(label)) {
    throw new TypeError('Signing label refused');
  }
  const isHash = hash instanceof Uint8Array && hash.length === HASH_BYTES;
  if (!isHash) throw new TypeError('Signing input refused');
  const data = signedData(label, hash);
  const signature = toOwnBytes(await identity.sign(data.slice()));
  if (signature?.length !== SIGNATURE_BYTES) {
    throw new Error('Identity signature is invalid');
  }
  const params = SIGNATURE_PARAMS[identity.algorithm];
  const { publicKey } = identity;
  const verifying = webCrypto().verify(params, publicKey, signature, data);
  const isValid = await verifying;
  if (!isValid) throw new Error('Identity signature is invalid');
  return signature;
};

const checkSignature = async (peerKey, label, hash, signature) => {
  if (signature.length !== SIGNATURE_BYTES) throw sessionFailure('EHANDSHAKE');
  const params = SIGNATURE_PARAMS[peerKey.algorithm];
  const data = signedData(label, hash);
  const verifying = webCrypto().verify(params, peerKey.key, signature, data);
  const isValid = await verifying;
  if (!isValid) throw sessionFailure('EHANDSHAKE');
};

const readCredential = (bytes) => {
  if (bytes.length === 0) return null;
  try {
    return freezeJson(JSON.parse(STRICT_DECODER.decode(bytes)));
  } catch {
    throw sessionFailure('EHANDSHAKE');
  }
};

const hasExactFields = (packet, fields) => {
  const keys = Object.keys(packet);
  const isKnown = (key) => fields.includes(key);
  return keys.length === fields.length && keys.every(isKnown);
};

const readFixed = (text, size) => {
  const isLength = typeof text === 'string' && text.length <= size * 2;
  const bytes = isLength ? decodeBase64url(text) : null;
  return bytes?.length === size ? bytes : null;
};

const readSealed = (text) => {
  const isLength = typeof text === 'string' && text.length <= MAX_DATA_LENGTH;
  return isLength ? decodeBase64url(text) : null;
};

const readHello = (packet) => {
  const { version, sealing, audience } = packet;
  const share = readFixed(packet.share, SHARE_BYTES);
  const nonce = readFixed(packet.nonce, NONCE_BYTES);
  const isAudience =
    typeof audience === 'string' && audience.length <= MAX_AUDIENCE_LENGTH;
  const isValid =
    hasExactFields(packet, HELLO_ALL_FIELDS) &&
    version === HANDSHAKE_VERSION &&
    share !== null &&
    nonce !== null &&
    SEALING_REQUESTS.includes(sealing) &&
    isAudience;
  if (!isValid) throw sessionFailure('EHANDSHAKE');
  return { share, nonce, sealing, audience };
};

const readAccept = (packet) => {
  const { version, sealing, requireKey } = packet;
  const share = readFixed(packet.share, SHARE_BYTES);
  const nonce = readFixed(packet.nonce, NONCE_BYTES);
  const data = readSealed(packet.data);
  const isValid =
    hasExactFields(packet, ACCEPT_FIELDS) &&
    version === HANDSHAKE_VERSION &&
    share !== null &&
    nonce !== null &&
    SEALING_REQUESTS.includes(sealing) &&
    typeof requireKey === 'boolean' &&
    data !== null;
  if (!isValid) throw sessionFailure('EHANDSHAKE');
  return { share, nonce, sealing, requireKey, data };
};

const readConfirm = (packet) => {
  const data = readSealed(packet.data);
  const isValid = hasExactFields(packet, CONFIRM_FIELDS) && data !== null;
  if (!isValid) throw sessionFailure('EHANDSHAKE');
  return data;
};

// Code of a well-formed alert, null for anything else
const readAlert = (packet) => {
  const { code } = packet;
  const isCode = typeof code === 'string' && Object.hasOwn(ALERT_CODES, code);
  const isValid = isCode && hasExactFields(packet, ALERT_FIELDS);
  return isValid ? code : null;
};

const createAlert = (code) => ({ type: 'metacom:alert', code });

// Sealed handshake body: key, credential, signature, Finished
const readBody = (plaintext) => {
  const fields = unframeFields(plaintext, SEALED_FIELD_LIMITS);
  if (!fields) throw sessionFailure('EHANDSHAKE');
  const key = fields[0];
  const credential = fields[1];
  const signature = fields[2];
  const finished = fields[3];
  if (finished.length !== HASH_BYTES) throw sessionFailure('EHANDSHAKE');
  const isAnonymous = key.length === 0;
  const isEmpty = credential.length === 0 && signature.length === 0;
  if (isAnonymous && !isEmpty) throw sessionFailure('EHANDSHAKE');
  return { key, credential, signature, finished };
};

// Identity of this side: a function is asked again for every handshake.
// Anything but a valid identity, or null for none, fails the handshake
const resolveIdentity = async (identity) => {
  if (typeof identity !== 'function') return identity;
  try {
    const value = await identity();
    return value === null ? null : readIdentity(value);
  } catch {
    throw sessionFailure('EHANDSHAKE');
  }
};

const identityFields = async (identity) => {
  if (!identity) return { key: EMPTY_BYTES, credential: EMPTY_BYTES };
  const key = await exportSpki(identity.publicKey);
  const credential = TEXT_ENCODER.encode(identity.credential);
  return { key, credential };
};

const signAs = async (identity, label, hash) => {
  if (!identity) return EMPTY_BYTES;
  try {
    return await signTranscript(identity, label, hash);
  } catch {
    throw sessionFailure('EHANDSHAKE');
  }
};

// One SIGMA-I handshake in the TLS 1.3 shape: signed ephemeral X25519,
// encrypted identities, HMAC Finished, keys from HKDF over the transcript
class EndpointSession {
  #policy = null;
  #role = '';
  #audience = '';
  #binding = '';
  #ephemeral = null;
  #nonce = null;
  #hello = null;
  #sealing = '';
  #secret = null;
  #keys = null;
  #transcript = null;
  #verifying = false;
  result = null;

  constructor(policy, role) {
    this.#policy = policy;
    this.#role = role;
  }

  get role() {
    return this.#role;
  }

  get audience() {
    return this.#audience;
  }

  get binding() {
    return this.#binding;
  }

  // A key the application is still judging: a timeout then rejects it
  get verifying() {
    return this.#verifying;
  }

  // Initiator: the first message, before anything else on the link
  async start(audience, binding) {
    this.#audience = audience;
    this.#binding = binding;
    this.#ephemeral = await createShare();
    this.#nonce = randomBytes(NONCE_BYTES);
    const { sealing } = this.#policy;
    this.#hello = { share: this.#ephemeral.share, nonce: this.#nonce, sealing };
    return {
      type: 'metacom:hello',
      version: HANDSHAKE_VERSION,
      share: encodeBase64url(this.#ephemeral.share),
      nonce: encodeBase64url(this.#nonce),
      sealing,
      audience,
    };
  }

  // Every negotiated field and the channel binding, in a fixed order
  #handshakeHash(hello, accept) {
    const requireKey = accept.requireKey ? 'true' : 'false';
    const version = `${HANDSHAKE_VERSION}`;
    const fields = [HANDSHAKE_DOMAIN, 'hello', version];
    const helloFields = [hello.share, hello.nonce, hello.sealing];
    const helloEnd = [this.#audience, 'accept', version];
    const acceptFields = [accept.share, accept.nonce, accept.sealing];
    const acceptEnd = [requireKey, this.#binding];
    const all = fields.concat(helloFields, helloEnd, acceptFields, acceptEnd);
    return transcriptHash(...all);
  }

  // Responder: checks the hello and answers with its signed identity
  async answer(packet, binding) {
    const hello = readHello(packet);
    const policy = this.#policy;
    const { names } = policy;
    this.#audience = hello.audience;
    this.#binding = binding;
    if (names.length > 0 && !names.includes(hello.audience)) {
      throw sessionFailure('EUNTRUSTED');
    }
    const identity = await resolveIdentity(policy.identity);
    if (!identity) throw sessionFailure('EHANDSHAKE');
    const ephemeral = await createShare();
    const nonce = randomBytes(NONCE_BYTES);
    const isAll = hello.sealing === 'all' || policy.sealing === 'all';
    const sealing = isAll ? 'all' : 'selected';
    const { requireKey } = policy;
    const share = ephemeral.share;
    const accept = { share, nonce, sealing, requireKey };
    const handshake = await this.#handshakeHash(hello, accept);
    const secret = await agreeSecret(ephemeral.privateKey, hello.share);
    const keys = await handshakeKeys(secret, handshake, 'responder');
    const own = await identityFields(identity);
    const label = 'responder identity';
    const ownFields = [handshake, label, own.key, own.credential];
    const signing = await transcriptHash(...ownFields);
    const signature = await signAs(identity, SIGNING_LABELS[1], signing);
    const signed = await transcriptHash(signing, signature);
    const finished = await finishedMac(keys.finish, signed);
    const body = frameFields([own.key, own.credential, signature, finished]);
    const data = await sealBytes(keys.seal, handshake, body);
    this.#sealing = sealing;
    this.#secret = secret;
    this.#keys = keys;
    this.#transcript = await transcriptHash(signed, finished);
    return {
      type: 'metacom:accept',
      version: HANDSHAKE_VERSION,
      share: encodeBase64url(share),
      nonce: encodeBase64url(nonce),
      sealing,
      requireKey,
      data: encodeBase64url(data),
    };
  }

  // Initiator: checks the responder, then proves its own key if it has one
  async confirm(packet) {
    const accept = readAccept(packet);
    const policy = this.#policy;
    if (policy.sealing === 'all' && accept.sealing !== 'all') {
      throw sessionFailure('EHANDSHAKE');
    }
    const handshake = await this.#handshakeHash(this.#hello, accept);
    const secret = await agreeSecret(this.#ephemeral.privateKey, accept.share);
    const keys = await handshakeKeys(secret, handshake, 'initiator');
    const plaintext = await openBytes(keys.open, handshake, accept.data);
    const body = readBody(plaintext);
    if (body.key.length === 0) throw sessionFailure('EHANDSHAKE');
    const label = 'responder identity';
    const { key, credential } = body;
    const signing = await transcriptHash(handshake, label, key, credential);
    const peerKey = await importPeerKey(key);
    const { signature, finished } = body;
    await checkSignature(peerKey, SIGNING_LABELS[1], signing, signature);
    const signed = await transcriptHash(signing, signature);
    await checkFinished(keys.check, finished, signed);
    const accepted = await transcriptHash(signed, finished);
    const peerCredential = readCredential(credential);
    const peer = await this.#trust(peerKey, peerCredential, 'responder');
    const identity = await resolveIdentity(policy.identity);
    if (accept.requireKey && !identity) throw sessionFailure('EUNTRUSTED');
    const own = await identityFields(identity);
    const ownLabel = 'initiator identity';
    const fields = [accepted, ownLabel, own.key, own.credential];
    const proving = await transcriptHash(...fields);
    const ownSignature = await signAs(identity, SIGNING_LABELS[0], proving);
    const proved = await transcriptHash(proving, ownSignature);
    const ownFinished = await finishedMac(keys.finish, proved);
    const parts = [own.key, own.credential, ownSignature, ownFinished];
    const data = await sealBytes(keys.seal, accepted, frameFields(parts));
    const final = await transcriptHash(proved, ownFinished);
    this.result = await this.#finish(secret, final, accept.sealing, peer);
    return { type: 'metacom:confirm', data: encodeBase64url(data) };
  }

  // Responder: checks the initiator's proof and, if required, its key
  async complete(packet) {
    const sealed = readConfirm(packet);
    const keys = this.#keys;
    const accepted = this.#transcript;
    const plaintext = await openBytes(keys.open, accepted, sealed);
    const body = readBody(plaintext);
    const { key, credential, signature, finished } = body;
    const label = 'initiator identity';
    const proving = await transcriptHash(accepted, label, key, credential);
    const hasKey = key.length > 0;
    const peerKey = hasKey ? await importPeerKey(key) : null;
    if (peerKey) {
      await checkSignature(peerKey, SIGNING_LABELS[0], proving, signature);
    }
    const proved = await transcriptHash(proving, signature);
    await checkFinished(keys.check, finished, proved);
    const final = await transcriptHash(proved, finished);
    const peerCredential = readCredential(credential);
    if (this.#policy.requireKey && !hasKey) throw sessionFailure('EUNTRUSTED');
    const trust = () => this.#trust(peerKey, peerCredential, 'initiator');
    const peer = hasKey ? await trust() : null;
    this.result = await this.#finish(this.#secret, final, this.#sealing, peer);
  }

  // Trusted fingerprints and verify must both accept the key when given.
  // A responder that has neither keeps the key unverified; an initiator
  // never accepts a responder it cannot judge
  async #trust(peerKey, credential, role) {
    const { key, algorithm } = peerKey;
    const fingerprint = await keyFingerprint(key);
    const { trusted, verify } = this.#policy;
    const canJudge = trusted.length > 0 || verify !== null;
    if (!canJudge && role === 'responder') throw sessionFailure('EUNTRUSTED');
    const unverified = { fingerprint, algorithm, verified: false, credential };
    if (!canJudge) return unverified;
    if (trusted.length > 0) {
      const listing = trustedFingerprints(this.#policy);
      const accepted = await listing.catch(() => null);
      if (!accepted?.has(fingerprint)) throw sessionFailure('EUNTRUSTED');
    }
    if (verify !== null) {
      const audience = this.#audience;
      const binding = this.#binding;
      const fields = { key, fingerprint, algorithm, credential, audience };
      const peer = Object.freeze({ ...fields, binding, role });
      const isAccepted = await this.#ask(verify, peer);
      if (!isAccepted) throw sessionFailure('EUNTRUSTED');
    }
    return { fingerprint, algorithm, verified: true, credential };
  }

  // Only true accepts: false, another value or a throw rejects
  async #ask(verify, peer) {
    this.#verifying = true;
    try {
      const verdict = await verify(peer);
      return verdict === true;
    } catch {
      return false;
    } finally {
      this.#verifying = false;
    }
  }

  // Traffic keys per direction, session id and exporter, each its own label.
  // The exporter is a key that never leaves the session: exportBinding
  // derives labeled bytes from it
  async #finish(secret, final, sealing, peer) {
    const role = this.#role;
    const other = otherRole(role);
    const sending = `${role} traffic`;
    const receiving = `${other} traffic`;
    const send = await deriveCipher(secret, final, sending, 'encrypt');
    const receive = await deriveCipher(secret, final, receiving, 'decrypt');
    const traffic = Object.freeze({ send, receive });
    const idSize = SESSION_ID_BYTES;
    const idBytes = await deriveBytes(secret, final, 'session id', idSize);
    const exporter = await deriveExporter(secret, final);
    const id = encodeBase64url(idBytes);
    this.#ephemeral = null;
    this.#secret = null;
    this.#keys = null;
    const audience = this.#audience;
    const binding = this.#binding;
    const values = { sealing, peer, audience, binding, id, exporter, traffic };
    return Object.freeze(values);
  }
}

module.exports = {
  HANDSHAKE_TYPES,
  MAX_HANDSHAKE_LENGTH,
  ALERT_CODES,
  FAILURE_ALERTS,
  sessionFailure,
  encodeBase64url,
  decodeBase64url,
  frameFields,
  deriveBytes,
  readExport,
  exportBytes,
  signTranscript,
  readAlert,
  createAlert,
  EndpointSession,
};
