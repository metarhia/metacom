'use strict';

const { bytesToBase64url, base64urlToBytes } = require('metautil');
const { concatBytes, hasExactKeys } = require('metautil');

const { TEXT_ENCODER, MetacomError, defineError } = require('./utils.js');
const { chunkEncode } = require('./chunks-node.js');
const { frameFields, sealBytes, openBytes } = require('./session.js');
const { sessionFailure } = require('./session.js');

// Records one key seals in one direction; the connection closes before
// the next one and a new connection derives new keys
const RECORD_LIMIT = 2 ** 24;
const RECORD_TAG_BYTES = 16;
const RECORD_ENVELOPE_BYTES = '{"type":"sealed","data":""}'.length;
// Kind byte that starts the payload of every chunk a link writes: a plain
// chunk carries the host's bytes after it, a sealed one a record
const PLAIN_CHUNK = 0;
const SEALED_CHUNK = 1;
const SEALED_KIND = Uint8Array.of(SEALED_CHUNK);
const SEALED_FIELDS = ['type', 'data'];
const TEXT_AAD = TEXT_ENCODER.encode('metacom/1 text');
const CHUNK_LABEL = TEXT_ENCODER.encode('metacom/1 chunk');
const RECORD_DECODER = new TextDecoder('utf-8', { fatal: true });
const UINT32_RANGE = 2 ** 32;
const LIMIT_REACHED = defineError('Record limit reached', 'ELIMIT');

const recordFailure = () => sessionFailure('ERECORD');

// Text carries unpadded base64url. A chunk keeps its id and gains a kind byte.
const sealedSize = (bytes, text) => {
  const encrypted = bytes + RECORD_TAG_BYTES;
  if (!text) return encrypted + 1;
  return RECORD_ENVELOPE_BYTES + Math.ceil((encrypted * 4) / 3);
};

const limitReached = () => new MetacomError(LIMIT_REACHED);

// Nonce of a record: the static IV of its direction XOR the 64-bit
// sequence number, big-endian in the last eight bytes, as in TLS 1.3
const recordNonce = (iv, sequence) => {
  const nonce = iv.slice();
  const view = new DataView(nonce.buffer);
  const high = Math.floor(sequence / UINT32_RANGE);
  const low = sequence % UINT32_RANGE;
  view.setUint32(4, (view.getUint32(4) ^ high) >>> 0);
  view.setUint32(8, (view.getUint32(8) ^ low) >>> 0);
  return nonce;
};

// Associated data of a chunk binds its stream id
const chunkAad = (id) => concatBytes(CHUNK_LABEL, frameFields([id]));

// Sealed text record: exactly a type and the base64url data
const isSealedPacket = (packet) =>
  hasExactKeys(packet, SEALED_FIELDS) && typeof packet.data === 'string';

// Offset of the kind byte of a chunk on the wire: right after its id
const kindOffset = (bytes) => 1 + bytes[0];

// Kind byte of a chunk on the wire, -1 for a chunk without one
const chunkKind = (bytes) => {
  const offset = kindOffset(bytes);
  return offset < bytes.length ? bytes[offset] : -1;
};

// Chunk of a host to a plain chunk on the wire
const wirePlainChunk = (bytes) => {
  const offset = kindOffset(bytes);
  const wire = new Uint8Array(bytes.length + 1);
  wire.set(bytes.subarray(0, offset), 0);
  wire[offset] = PLAIN_CHUNK;
  wire.set(bytes.subarray(offset), offset + 1);
  return wire;
};

// Plain chunk on the wire to the chunk a host reads
const hostPlainChunk = (bytes) => {
  const offset = kindOffset(bytes);
  const chunk = new Uint8Array(bytes.length - 1);
  chunk.set(bytes.subarray(0, offset), 0);
  chunk.set(bytes.subarray(offset + 1), offset);
  return chunk;
};

// AES-256-GCM records of one established session: one strict sequence per
// direction, shared by text and binary records. A number is taken when a
// record is sealed or opened, so records are sealed in the order they are
// written and opened in the order they arrive
class RecordLayer {
  #send = null;
  #receive = null;
  #sent = 0;
  #received = 0;
  #limit = RECORD_LIMIT;

  constructor(traffic, limit = RECORD_LIMIT) {
    this.#send = traffic.send;
    this.#receive = traffic.receive;
    this.#limit = limit;
  }

  // The key of this direction sealed all the records it may
  get exhausted() {
    return this.#sent >= this.#limit;
  }

  #sealNonce() {
    if (this.#sent >= this.#limit) throw limitReached();
    return recordNonce(this.#send.iv, this.#sent++);
  }

  // A record past the limit was never sealed by an honest peer
  #openNonce() {
    if (this.#received >= this.#limit) throw recordFailure();
    return recordNonce(this.#receive.iv, this.#received++);
  }

  #decrypt(iv, aad, sealed) {
    const { key } = this.#receive;
    return openBytes({ key, iv }, aad, sealed, 'ERECORD');
  }

  // Packet text to the text of a sealed record
  async sealText(text) {
    const iv = this.#sealNonce();
    const { key } = this.#send;
    const plaintext = TEXT_ENCODER.encode(text);
    const sealed = await sealBytes({ key, iv }, TEXT_AAD, plaintext);
    const data = bytesToBase64url(sealed);
    return JSON.stringify({ type: 'sealed', data });
  }

  // Data of a sealed text record to the packet text it carries
  async openText(data) {
    const iv = this.#openNonce();
    const sealed = base64urlToBytes(data);
    if (!sealed || sealed.length < RECORD_TAG_BYTES) throw recordFailure();
    const plaintext = await this.#decrypt(iv, TEXT_AAD, sealed);
    try {
      return RECORD_DECODER.decode(plaintext);
    } catch {
      throw recordFailure();
    }
  }

  // Chunk payload to a chunk whose payload is a sealed record; the stream
  // id stays in the clear and is bound by the associated data
  async sealChunk(id, payload) {
    const iv = this.#sealNonce();
    const { key } = this.#send;
    const sealed = await sealBytes({ key, iv }, chunkAad(id), payload);
    return concatBytes(chunkEncode(id, SEALED_KIND), sealed);
  }

  // Sealed chunk payload to the plain chunk it carries
  async openChunk(id, payload) {
    const iv = this.#openNonce();
    const sealed = payload.subarray(1);
    const plaintext = await this.#decrypt(iv, chunkAad(id), sealed);
    return chunkEncode(id, plaintext);
  }
}

module.exports = {
  RECORD_LIMIT,
  sealedSize,
  recordNonce,
  isSealedPacket,
  PLAIN_CHUNK,
  SEALED_CHUNK,
  chunkKind,
  wirePlainChunk,
  hostPlainChunk,
  RecordLayer,
};
