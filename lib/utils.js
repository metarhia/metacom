'use strict';

const { split, toBytes, isIntegerInRange } = require('metautil');

const CALL_TIMEOUT_MS = 7 * 1000;
const RECONNECT_TIMEOUT_MS = 2 * 1000;
// A close frame unanswered this long: the connection counts as closed
const CLOSE_TIMEOUT_MS = 1000;
const SERVICE_UNAVAILABLE = { message: 'Service Unavailable', code: 503 };

// Texts of the errors Metacom makes itself with a code that is no number, by
// that code. Each module defines its own here as it loads
const OWN_TEXTS = new Map();

const defineError = (message, code) => {
  const texts = OWN_TEXTS.get(code) ?? new Set();
  OWN_TEXTS.set(code, texts.add(message));
  return { message, code };
};

const SESSION_REQUIRED = defineError(
  'Endpoint session required',
  'EPROTECTION',
);
const REQUEST_TIMEOUT = defineError('Request timeout', 'ETIMEOUT');
const CALL_CANCELED = defineError('Call canceled', 'ECANCELED');
const CONNECTION_CLOSED = defineError('Connection closed', 'ECONNRESET');
const TEXT_ENCODER = new TextEncoder();
// A text message is parsed whole while nothing else runs, so it has less
// room than a binary chunk. Both have less again while their peer is not
// known
const MAX_TEXT_BYTES = 4 * 1024 * 1024;
const MAX_INITIAL_TEXT_BYTES = 256 * 1024;
const MAX_INITIAL_BINARY_BYTES = 1024 * 1024;
// A queue drops the slots it took once there are more of them than this
// and than items left
const FIFO_COMPACT = 1024;

// Frozen data does not change: its event packet is serialized once
// and reused for every client the event goes to
const FROZEN_EVENTS = new WeakMap();

// Timer does not keep Node.js process alive, browsers have no unref
const startInterval = (listener, interval) => {
  const timer = setInterval(listener, interval);
  if (typeof timer.unref === 'function') timer.unref();
  return timer;
};

// Method format: unit/name or unit.version/name, version defaults to '*'
const parseMethod = (method) => {
  const route = split(method, '/');
  const target = split(route[0], '.');
  const version = target[1] || '*';
  return { unit: target[0], version, name: route[1] };
};

const encodeEvent = (name, data) => {
  const isObject = typeof data === 'object' && data !== null;
  const isFrozen = isObject && Object.isFrozen(data);
  const cached = isFrozen ? FROZEN_EVENTS.get(data) : undefined;
  if (cached?.name === name) return cached.packet;
  const packet = JSON.stringify({ type: 'event', name, data });
  if (isFrozen) FROZEN_EVENTS.set(data, { name, packet });
  return packet;
};

// Emitter throws on error event without listeners
const emitError = (emitter, error) => {
  if (emitter.listenerCount('error') > 0) emitter.emit('error', error);
};

const isSharedMemory = (data) =>
  Object.prototype.toString.call(data) === '[object SharedArrayBuffer]';

// Binary message as bytes, null for a Blob that is read first. Shared memory
// is no message: its sender could change it after it was checked
const binaryBytes = (data) => (isSharedMemory(data) ? null : toBytes(data));

// Bytes that wait may be a view that keeps the whole buffer they were
// received in, of which only they are counted. A view that fills most of its
// buffer is not copied, nor is what is no view: a text, a Blob
const ownBytes = (data) => {
  const isBytes = data !== null && toBytes(data) === data;
  if (!isBytes) return data;
  const isSmall = data.byteLength * 2 < data.buffer.byteLength;
  return isSmall ? Uint8Array.prototype.slice.call(data) : data;
};

// A limit among options: an integer above zero, absent for the default
const readLimit = (options, name, fallback) => {
  const { [name]: value = fallback } = options;
  if (value === fallback || isIntegerInRange(value, 1)) return value;
  throw new TypeError(`Invalid ${name}: ${value}`);
};

const isId = (value) => typeof value === 'string' && value !== '';

// Ids of the uploads a call reads, absent for a call without them
const isStreamList = (value) =>
  value === undefined || (Array.isArray(value) && value.every(isId));

// Router and peer hosts have no sessions, so access can only be public
const requirePublicAccess = (options = {}) => {
  const { access } = options;
  if (access === undefined || access === 'public') return;
  throw new TypeError(`Access '${access}' needs a session, host has none`);
};

const readProtectOption = (options, what) => {
  const { protect = false } = options ?? {};
  if (typeof protect === 'boolean') return protect;
  throw new TypeError(`${what} protect must be a boolean`);
};

// Every registration stores its own entry, so removal can tell it apart
const createEntry = (handler) => ({ handler });

// Units map: unit name to Map of method entries, later methods win.
// Returns remover: it takes out only entries that are still its own,
// so a newer registration survives the removal of an older one
const registerUnit = (units, unit, methods, create = createEntry) => {
  const installed = new Map();
  const names = Object.keys(methods);
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    const handler = methods[name];
    if (typeof handler !== 'function') {
      throw new TypeError(`Method "${name}" must be a function`);
    }
    installed.set(name, create(handler, name));
  }
  // A getter or factory may throw. Publish only the complete group.
  const entries = units.get(unit) ?? new Map();
  for (const [name, entry] of installed) entries.set(name, entry);
  units.set(unit, entries);
  return () => {
    for (const [name, entry] of installed) {
      if (entries.get(name) === entry) entries.delete(name);
    }
    installed.clear();
    if (entries.size === 0 && units.get(unit) === entries) units.delete(unit);
  };
};

// Error with a numeric (HTTP like) or string code, as sent in packets
class MetacomError extends Error {
  constructor({ message, code }, options) {
    super(message, options);
    this.code = code;
  }
}

// An error whose code and text are ones of Metacom: the text holds nothing
// of the host, also when another thread or server sent it. The class does not
// tell that, an error a peer sent has it too
const isMetacomError = (error) =>
  OWN_TEXTS.get(error?.code)?.has(error.message) === true;

// A returned error, also one of another realm: a sandbox of node:vm, a frame.
// Names in data do not make one
const isErrorValue = (value) =>
  value instanceof Error ||
  Object.prototype.toString.call(value) === '[object Error]';

// Code of a call whose handler threw: its own numeric code, 408 for a
// timeout, EPROTECTION as it is. Pass null to distinguish a private error
// from a public 500. An error of a system call, such as a timeout of the
// resolver, speaks of the host and is private.
const codeOf = (error, fallback = 500) => {
  const code = error?.code;
  if (typeof code === 'number') return code;
  const isSystem = error?.syscall !== undefined;
  if (code === 'ETIMEOUT' && !isSystem) return 408;
  return code === 'EPROTECTION' ? code : fallback;
};

const isProtectionRefusal = (error) => error?.code === 'EPROTECTION';

// An entry with zero expiry never expires
const isLive = (entry, now) => entry.expires === 0 || entry.expires > now;

// Signal reasons: the caller cancelled the call, the connection was lost
const cancelReason = () => new MetacomError(CALL_CANCELED);

const resetReason = (cause) => {
  const options = cause instanceof Error ? { cause } : undefined;
  return new MetacomError(CONNECTION_CLOSED, options);
};

// Timers longer than this fire at once, so it is the longest valid timeout
const MAX_TIMEOUT_MS = 2147483647;

const isTimeout = (value) => isIntegerInRange(value, 0, MAX_TIMEOUT_MS);

// Timeout in ms, 0 means no timer and then the caller must hold a signal
const parseCallOptions = (options, defaultTimeout) => {
  const { signal, timeout = defaultTimeout } = options ?? {};
  if (!isTimeout(timeout)) {
    throw new TypeError(
      `Call timeout must be an integer, 0..${MAX_TIMEOUT_MS}`,
    );
  }
  if (signal !== undefined && !(signal instanceof AbortSignal)) {
    throw new TypeError('Call signal must be an AbortSignal');
  }
  if (timeout === 0 && signal === undefined) {
    throw new TypeError('Call without a timeout needs a signal');
  }
  return { signal, timeout };
};

const takeCall = (calls, id) => {
  const pending = calls.get(id);
  if (!pending) return null;
  calls.delete(id);
  clearTimeout(pending.timer);
  pending.signal?.removeEventListener('abort', pending.onAbort);
  return pending;
};

// Pending call settles on a reply, a timeout, or an abort of its signal.
// Timeout and abort reject the call and report it to `cancel(id)`.
// Kept apart from the caller so the pending timer does not retain args
const expectCall = (calls, id, settings, cancel) =>
  new Promise((resolve, reject) => {
    const { signal, timeout } = settings;
    const call = {
      resolve,
      reject,
      timer: null,
      signal,
      onAbort: null,
      sent: false,
    };
    const stop = (error) => {
      if (calls.get(id) !== call) return;
      takeCall(calls, id);
      reject(error);
      cancel(id);
    };
    if (timeout > 0) {
      const onTimeout = () => {
        stop(new MetacomError(REQUEST_TIMEOUT));
      };
      call.timer = setTimeout(onTimeout, timeout);
    }
    if (signal) {
      call.onAbort = () => stop(signal.reason);
      signal.addEventListener('abort', call.onAbort, { once: true });
    }
    calls.set(id, call);
  });

// Tab side of a Service Worker link, returns a function to stop watching
const watchWorker = (container, handlers) => {
  const { onMessage, onControllerChange, onPageHide } = handlers;
  const page = globalThis.window;
  container?.addEventListener('message', onMessage);
  container?.addEventListener('controllerchange', onControllerChange);
  page?.addEventListener('pagehide', onPageHide);
  return () => {
    container?.removeEventListener('message', onMessage);
    container?.removeEventListener('controllerchange', onControllerChange);
    page?.removeEventListener('pagehide', onPageHide);
  };
};

// Bytes a message of a peer may have
class MessageLimits {
  #text = MAX_TEXT_BYTES;
  #initialText = MAX_INITIAL_TEXT_BYTES;
  #initialBinary = MAX_INITIAL_BINARY_BYTES;

  constructor(options = {}) {
    this.#text = readLimit(options, 'maxTextSize', this.#text);
    const text = readLimit(options, 'maxInitialTextSize');
    const binary = readLimit(options, 'maxInitialBinarySize');
    this.#initialText = text ?? MAX_INITIAL_TEXT_BYTES;
    this.#initialBinary = binary ?? MAX_INITIAL_BINARY_BYTES;
  }

  // The transport alone limits binary of a known peer
  bytes(isBinary, isKnown) {
    if (isBinary) return isKnown ? Infinity : this.#initialBinary;
    return isKnown ? this.#text : Math.min(this.#initialText, this.#text);
  }
}

// Writers waiting for a send queue to flush
class Waiters {
  #list = [];

  wait() {
    return new Promise((resolve) => {
      this.#list.push(resolve);
    });
  }

  release() {
    const list = this.#list;
    this.#list = [];
    for (let i = 0; i < list.length; i++) list[i]();
  }
}

// Queue that takes from its head without moving what stays, so a long one
// costs no more per item than a short one
class Fifo {
  #items = [];
  #head = 0;

  get length() {
    return this.#items.length - this.#head;
  }

  // Item at the index counted from the head
  at(index) {
    return this.#items[this.#head + index];
  }

  push(item) {
    this.#items.push(item);
  }

  unshift(item) {
    if (this.#head === 0) return void this.#items.unshift(item);
    this.#head--;
    this.#items[this.#head] = item;
  }

  shift() {
    const items = this.#items;
    if (this.#head === items.length) return null;
    const item = items[this.#head];
    items[this.#head] = null;
    this.#head++;
    if (this.#head === items.length) {
      items.length = 0;
      this.#head = 0;
    } else if (this.#head > FIFO_COMPACT && this.#head * 2 > items.length) {
      this.#items = items.slice(this.#head);
      this.#head = 0;
    }
    return item;
  }

  findIndex(predicate) {
    const items = this.#items;
    for (let i = this.#head; i < items.length; i++) {
      if (predicate(items[i])) return i - this.#head;
    }
    return -1;
  }

  // Takes out the item at the index counted from the head
  remove(index) {
    return this.#items.splice(this.#head + index, 1)[0];
  }
}

// Queue of items with a size that knows how many bytes wait in it
class SizedFifo extends Fifo {
  bytes = 0;

  push(item) {
    super.push(item);
    this.bytes += item.size;
  }

  unshift(item) {
    super.unshift(item);
    this.bytes += item.size;
  }

  shift() {
    const item = super.shift();
    if (item) this.bytes -= item.size;
    return item;
  }

  remove(index) {
    const item = super.remove(index);
    this.bytes -= item.size;
    return item;
  }
}

module.exports = {
  CALL_TIMEOUT_MS,
  RECONNECT_TIMEOUT_MS,
  CLOSE_TIMEOUT_MS,
  SERVICE_UNAVAILABLE,
  defineError,
  SESSION_REQUIRED,
  TEXT_ENCODER,
  startInterval,
  parseMethod,
  encodeEvent,
  emitError,
  binaryBytes,
  ownBytes,
  readLimit,
  isId,
  isStreamList,
  requirePublicAccess,
  readProtectOption,
  registerUnit,
  MetacomError,
  isMetacomError,
  isErrorValue,
  codeOf,
  isProtectionRefusal,
  isLive,
  cancelReason,
  resetReason,
  MAX_TIMEOUT_MS,
  isTimeout,
  parseCallOptions,
  expectCall,
  takeCall,
  watchWorker,
  MessageLimits,
  Waiters,
  Fifo,
  SizedFifo,
};
