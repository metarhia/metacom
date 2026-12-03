'use strict';

const ID_LENGTH_BYTES = 1;
const MAX_ID_LENGTH = 255;

const chunkEncode = (id, payload) => {
  const idLength = Buffer.byteLength(id, 'utf8');
  if (idLength > MAX_ID_LENGTH) {
    const limit = `maximum of ${MAX_ID_LENGTH} bytes`;
    throw new Error(`ID length ${idLength} exceeds ${limit}`);
  }
  const chunk = new Uint8Array(ID_LENGTH_BYTES + idLength + payload.length);
  const view = Buffer.from(chunk.buffer);
  chunk[0] = idLength;
  view.write(id, ID_LENGTH_BYTES, 'utf8');
  chunk.set(payload, ID_LENGTH_BYTES + idLength);
  return chunk;
};

const chunkDecode = (chunk) => {
  const idLength = chunk[0];
  const view = Buffer.isBuffer(chunk)
    ? chunk
    : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.length);
  const idEnd = ID_LENGTH_BYTES + idLength;
  const id = view.toString('utf8', ID_LENGTH_BYTES, idEnd);
  const payload = chunk.subarray(idEnd);
  return { id, payload };
};

// Bytes of a text in UTF-8
const textBytes = (text) => Buffer.byteLength(text, 'utf8');

module.exports = { chunkEncode, chunkDecode, textBytes };
