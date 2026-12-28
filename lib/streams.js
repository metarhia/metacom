'use strict';

const { Emitter, isIntegerInRange } = require('metautil');

const { chunkEncode, textBytes } = require('./chunks-node.js');
const { emitError, ownBytes, readLimit } = require('./utils.js');

const PUSH_EVENT = Symbol();
const PULL_EVENT = Symbol();
const ABORT_EVENT = Symbol();
// Names the mark of a sealed stream, which only the library reads
const SEALED = Symbol();
const DEFAULT_HIGH_WATER_MARK = 32;
const MAX_PENDING_PUSHES = 1000;
const MAX_BUFFERED_STREAM_BYTES = 64 * 1024 * 1024;
const MAX_UNCLAIMED_STREAMS = 4096;
const MAX_UNCLAIMED_BYTES = 64 * 1024 * 1024;
const MAX_INITIAL_UNCLAIMED_BYTES = 4 * 1024 * 1024;
// An unclaimed stream counts its id and name and this, and so does each of
// its chunks besides its bytes: tiny and empty ones cost more
const UNCLAIMED_OVERHEAD_BYTES = 256;
const PLAIN_ARRIVAL = Object.freeze({ sealed: false });

const isStreamMeta = (name, size) =>
  typeof name === 'string' && isIntegerInRange(size);

// What an unclaimed stream counts before its first chunk
const metaBytes = (id, name) =>
  textBytes(id) + textBytes(name) + UNCLAIMED_OVERHEAD_BYTES;

const readUnclaimed = (options) => ({
  maxUnclaimedStreams: readLimit(options, 'maxUnclaimedStreams'),
  maxUnclaimedBytes: readLimit(options, 'maxUnclaimedBytes'),
  maxInitialUnclaimedBytes: readLimit(options, 'maxInitialUnclaimedBytes'),
});

// Inbound streams of one peer that no handler claimed yet share these
// bounds: how many of them may be open and how many bytes they hold, fewer
// while the peer is not known
class StreamQuota {
  streams = 0;
  bytes = 0;
  maxStreams = MAX_UNCLAIMED_STREAMS;
  #maxBytes = MAX_UNCLAIMED_BYTES;
  #maxInitialBytes = 0;
  #isKnown = null;

  constructor(options = {}, isKnown = () => true) {
    const limits = readUnclaimed(options);
    this.maxStreams = limits.maxUnclaimedStreams ?? MAX_UNCLAIMED_STREAMS;
    this.#maxBytes = limits.maxUnclaimedBytes ?? MAX_UNCLAIMED_BYTES;
    this.#maxInitialBytes =
      limits.maxInitialUnclaimedBytes ?? MAX_INITIAL_UNCLAIMED_BYTES;
    this.#isKnown = isKnown;
  }

  get maxBytes() {
    if (this.#isKnown()) return this.#maxBytes;
    return Math.min(this.#maxInitialBytes, this.#maxBytes);
  }

  // A new stream that does not fit is refused with 429
  accepts(id, name) {
    if (this.streams >= this.maxStreams) return false;
    return this.bytes + metaBytes(id, name) <= this.maxBytes;
  }
}

class MetaReadable extends Emitter {
  queue = [];
  streaming = true;
  status = 'active';
  bytesRead = 0;
  highWaterMark = DEFAULT_HIGH_WATER_MARK;
  #pending = [];
  #received = 0;
  #buffered = 0;
  #ending = false;
  #failure = null;
  #cancel = null;
  #quota = null;
  #charged = 0;
  #claimed = false;
  #timer = null;
  #arrival = PLAIN_ARRIVAL;

  // A stream given a quota counts against it until a handler claims it.
  // Whoever makes the stream keeps its arrival: whether the init came
  // sealed, which for an expected stream is known later
  constructor(id, name, size, options = {}) {
    super();
    this.id = id;
    this.name = name;
    this.size = size;
    const { highWaterMark, cancel, quota, arrival } = options;
    if (highWaterMark) this.highWaterMark = highWaterMark;
    if (arrival) this.#arrival = arrival;
    this.#cancel = cancel;
    if (!quota) return;
    this.#charged = metaBytes(id, name);
    quota.streams++;
    quota.bytes += this.#charged;
    this.#quota = quota;
    if (!options.timeout) return;
    const expire = () => {
      this.terminate().catch((error) => emitError(this, error));
    };
    this.#timer = setTimeout(expire, options.timeout);
    this.#timer.unref?.();
  }

  get claimed() {
    return this.#claimed;
  }

  // Its init arrived sealed: only a sealed call takes it, also after its
  // last packet
  get [SEALED]() {
    return this.#arrival.sealed;
  }

  // Chunks that wait for the reader to take what is queued
  get waiting() {
    return this.#pending.length;
  }

  // A handler takes the stream, it no longer counts against the quota
  claim() {
    this.#claimed = true;
    this.#leaveQuota();
  }

  #clearTimer() {
    if (this.#timer === null) return;
    clearTimeout(this.#timer);
    this.#timer = null;
  }

  #leaveQuota() {
    const quota = this.#quota;
    if (!quota) return;
    this.#clearTimer();
    this.#quota = null;
    quota.streams--;
    quota.bytes -= this.#charged;
  }

  // Chunks over highWaterMark wait in arrival order, pull moves them to queue
  async push(data) {
    if (!this.streaming || this.#ending) {
      throw new Error('Stream has ended');
    }
    const bytes = data.byteLength;
    if (bytes > this.size - this.#received) {
      const error = new Error('Stream exceeded its declared size');
      // Whoever pushed tells the sender, with this reason
      this.abort(error);
      throw error;
    }
    const buffered = this.#buffered + bytes;
    const quota = this.#quota;
    const isFull = this.#pending.length >= MAX_PENDING_PUSHES;
    const charge = bytes + UNCLAIMED_OVERHEAD_BYTES;
    const isOverQuota = quota !== null && quota.bytes + charge > quota.maxBytes;
    if (isFull || isOverQuota || buffered > MAX_BUFFERED_STREAM_BYTES) {
      throw new Error('Stream overflow occurred');
    }
    this.#buffered = buffered;
    this.#received += bytes;
    if (quota) {
      this.#clearTimer();
      this.#charged += charge;
      quota.bytes += charge;
    }
    const chunk = quota ? ownBytes(data) : data;
    if (this.queue.length <= this.highWaterMark) return this.#enqueue(chunk);
    return new Promise((resolve) => {
      this.#pending.push({ data: chunk, resolve });
    });
  }

  #enqueue(data) {
    this.queue.push(data);
    if (this.queue.length === 1) this.emit(PUSH_EVENT);
    return data;
  }

  async finalize(writable) {
    if (writable.destroyed) {
      await this.terminate();
      throw new Error('Destination closed before stream completion');
    }
    let failure = null;
    let waiting = null;
    const onError = (error) => {
      failure ??= error;
      waiting?.(failure);
      this.terminate().catch((error) => emitError(this, error));
    };
    const onClose = () => {
      if (!writable.writableFinished) {
        onError(new Error('Destination closed before stream completion'));
      }
    };
    const wait = async (event, action) => {
      let listener = null;
      try {
        await new Promise((resolve, reject) => {
          if (failure) return void reject(failure);
          waiting = reject;
          listener = resolve;
          writable.once(event, listener);
          action?.();
        });
      } finally {
        waiting = null;
        if (listener) writable.off(event, listener);
      }
    };
    writable.once('error', onError);
    writable.once('close', onClose);
    this.once(ABORT_EVENT, onError);
    try {
      for await (const chunk of this) {
        if (!writable.write(chunk)) await wait('drain');
      }
      await wait('finish', () => writable.end());
      await this.emit('end');
    } catch (error) {
      writable.destroy();
      throw failure ?? error;
    } finally {
      this.off(ABORT_EVENT, onError);
      writable.off('error', onError);
      writable.off('close', onClose);
    }
  }

  pipe(writable) {
    this.finalize(writable).catch((error) => emitError(this, error));
    return writable;
  }

  async toBlob(type = '') {
    const chunks = [];
    for await (const chunk of this) {
      chunks.push(chunk);
    }
    return new Blob(chunks, { type });
  }

  async close() {
    if (this.streaming) {
      this.#ending = true;
      const { size } = this;
      if (this.#received !== size) {
        this.abort(
          new Error(`Stream size mismatch: ${this.#received} of ${size} bytes`),
        );
      }
      await this.#waitForReads();
      if (this.streaming) this.#finish();
    }
    if (this.#failure) throw this.#failure;
  }

  async terminate(error) {
    if (!this.streaming) return;
    const cancel = this.#cancel;
    this.abort(error);
    try {
      await cancel?.(this);
    } catch (reason) {
      emitError(this, reason);
    }
  }

  abort(error = new Error('Stream terminated')) {
    if (this.streaming) this.#finish(error);
  }

  async #waitForReads() {
    while (this.streaming && this.queue.length > 0) {
      await this.toPromise(PULL_EVENT);
    }
  }

  #finish(error = null) {
    this.#leaveQuota();
    this.#failure = error;
    this.status = error ? 'terminated' : 'closed';
    this.streaming = false;
    this.queue.length = 0;
    this.#buffered = 0;
    this.#cancel = null;
    const pending = this.#pending;
    this.#pending = [];
    for (let i = 0; i < pending.length; i++) {
      const entry = pending[i];
      entry.resolve(entry.data);
    }
    if (error) this.emit(ABORT_EVENT, error);
    this.emit(PUSH_EVENT, null);
    this.emit(PULL_EVENT);
  }

  async read() {
    while (this.streaming) {
      if (this.queue.length > 0) return this.pull();
      await this.toPromise(PUSH_EVENT);
    }
    if (this.#failure) throw this.#failure;
    return null;
  }

  pull() {
    const data = this.queue.shift();
    if (!data) return data;
    this.bytesRead += data.byteLength;
    this.#buffered -= data.byteLength;
    const next = this.#pending.shift();
    if (next) next.resolve(this.#enqueue(next.data));
    this.emit(PULL_EVENT);
    return data;
  }

  async *[Symbol.asyncIterator]() {
    try {
      while (true) {
        const chunk = await this.read();
        if (chunk === null) return;
        yield chunk;
      }
    } finally {
      if (this.streaming) await this.terminate();
    }
  }
}

class MetaWritable extends Emitter {
  #draining = null;
  #rejectDrain = null;
  #failure = null;
  #closed = false;
  #onClose = null;
  #sealed = false;

  constructor(id, name, size, transport, onClose, sealed = false) {
    super();
    this.id = id;
    this.name = name;
    this.size = size;
    this.transport = transport;
    this.#onClose = onClose;
    this.#sealed = sealed;
    this.init();
  }

  // Created protected
  get [SEALED]() {
    return this.#sealed;
  }

  init() {
    const { id, name, size } = this;
    const packet = { type: 'stream', id, name, size };
    this.transport.send(packet);
  }

  // Transport returns false when its buffer is full, undefined is writable
  write(data) {
    if (this.#failure) throw this.#failure;
    if (this.#closed) throw new Error('Stream has ended');
    try {
      if (data.byteLength > MAX_BUFFERED_STREAM_BYTES) {
        throw new RangeError('Stream chunk exceeds the size limit');
      }
      const bytes = new Uint8Array(
        data.buffer,
        data.byteOffset,
        data.byteLength,
      );
      const chunk = chunkEncode(this.id, bytes);
      const isWritable = this.transport.write(chunk) !== false;
      if (!isWritable) this.#waitDrain();
      return isWritable;
    } catch (error) {
      // A refused chunk leaves the connection and the remote reader open.
      if (error instanceof RangeError) this.#terminate(error);
      else this.abort(error);
      throw error;
    }
  }

  #waitDrain() {
    if (this.#draining) return;
    this.#draining = new Promise((resolve, reject) => {
      this.#rejectDrain = reject;
      const wait = this.transport.drain?.() ?? Promise.resolve();
      wait.then(resolve, reject);
    });
    this.#draining.then(
      () => {
        this.#clearDrain();
        if (!this.#closed) this.emit('drain');
      },
      (error) => {
        this.#clearDrain();
        this.abort(error);
      },
    );
  }

  #clearDrain() {
    this.#draining = null;
    this.#rejectDrain = null;
  }

  async drain() {
    if (this.#failure) throw this.#failure;
    await this.#draining;
    if (this.#failure) throw this.#failure;
  }

  toPromise(event) {
    if (event === 'drain') return this.drain();
    return super.toPromise(event);
  }

  removeListener(event, listener) {
    this.off(event, listener);
    return this;
  }

  end() {
    if (this.#closed) return;
    try {
      this.transport.send({ type: 'stream', id: this.id, status: 'end' });
    } catch (error) {
      this.abort(error);
      throw error;
    }
    this.#finish();
  }

  terminate() {
    this.#terminate();
  }

  #terminate(reason) {
    if (this.#closed) return;
    try {
      this.transport.send({ type: 'stream', id: this.id, status: 'terminate' });
    } catch (error) {
      return void this.abort(reason ?? error);
    }
    this.abort(reason);
  }

  abort(error = new Error('Stream terminated')) {
    if (this.#closed) return;
    this.#failure = error;
    this.#rejectDrain?.(error);
    this.#finish();
    emitError(this, error);
  }

  #finish() {
    this.#closed = true;
    this.#onClose?.(this);
    this.#onClose = null;
    this.emit('close').catch((error) => emitError(this, error));
  }
}

module.exports = {
  SEALED,
  readUnclaimed,
  StreamQuota,
  MetaReadable,
  MetaWritable,
  isStreamMeta,
};
