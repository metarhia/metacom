import { split, jsonParse, Emitter, generateUUID, delay } from './metautil.js';

// utils.js

const CALL_TIMEOUT_MS = 7 * 1000;
const RECONNECT_TIMEOUT_MS = 2 * 1000;
// A close frame unanswered this long: the connection counts as closed
const CLOSE_TIMEOUT_MS = 1000;
const SERVICE_UNAVAILABLE = { message: 'Service Unavailable', code: 503 };
const TEXT_ENCODER = new TextEncoder();
// A text message is parsed whole while nothing else runs, so it has less
// room than a binary chunk. Both have less again while their peer has no
// session
const MAX_TEXT_BYTES = 4 * 1024 * 1024;
const MAX_INITIAL_TEXT_BYTES = 256 * 1024;
const MAX_INITIAL_BINARY_BYTES = 1024 * 1024;
const MAX_LOG_TEXT = 200;
// Control and format characters, line and paragraph separators
const LOG_UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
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

// Binary message as bytes, null for a Blob that is read first
const binaryBytes = (data) => {
  if (data instanceof Uint8Array) return data;
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return null;
};

// Bytes that wait may be a view that keeps the whole buffer they were
// received in, of which only they are counted. A view that fills most of its
// buffer is not copied, nor is what is no view: a text, a Blob
const ownBytes = (data) => {
  if (!(data instanceof Uint8Array)) return data;
  const isSmall = data.byteLength * 2 < data.buffer.byteLength;
  return isSmall ? Uint8Array.prototype.slice.call(data) : data;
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
  constructor({ message, code }) {
    super(message);
    this.code = code;
  }
}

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

// Signal reasons: the caller cancelled the call, the connection was lost
const cancelReason = () =>
  new MetacomError({ message: 'Call canceled', code: 'ECANCELED' });

const resetReason = (message = 'Connection closed') =>
  new MetacomError({ message, code: 'ECONNRESET' });

// Timers longer than this fire at once, so it is the longest valid timeout
const MAX_TIMEOUT_MS = 2147483647;

const isTimeout = (value) =>
  Number.isInteger(value) && value >= 0 && value <= MAX_TIMEOUT_MS;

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
        const message = 'Request timeout';
        stop(new MetacomError({ message, code: 'ETIMEOUT' }));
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

const escapeChar = (char) => `\\u{${char.codePointAt(0).toString(16)}}`;

// Text with parts a peer wrote, for a line of the log or of an error
const logText = (text, limit = MAX_LOG_TEXT) => {
  const isLong = text.length > limit;
  const shown = isLong ? `${text.slice(0, limit)}...` : text;
  return shown.replace(LOG_UNSAFE, escapeChar);
};

// Bytes a message of a peer may have
class MessageLimits {
  #text = MAX_TEXT_BYTES;
  #initialText = MAX_INITIAL_TEXT_BYTES;
  #initialBinary = MAX_INITIAL_BINARY_BYTES;

  constructor(options = {}) {
    const { maxTextSize, maxInitialTextSize, maxInitialBinarySize } = options;
    if (maxTextSize) this.#text = maxTextSize;
    if (maxInitialTextSize) this.#initialText = maxInitialTextSize;
    if (maxInitialBinarySize) this.#initialBinary = maxInitialBinarySize;
  }

  // In a session the transport alone limits binary
  bytes(isBinary, hasSession) {
    if (isBinary) return hasSession ? Infinity : this.#initialBinary;
    return hasSession ? this.#text : Math.min(this.#initialText, this.#text);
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

// chunks-browser.js

const ID_LENGTH_BYTES = 1;
const MAX_ID_LENGTH = 255;
const TEXT_DECODER = new TextDecoder();

const chunkEncode = (id, payload) => {
  const idBuffer = TEXT_ENCODER.encode(id);
  const idLength = idBuffer.length;
  if (idLength > MAX_ID_LENGTH) {
    const limit = `maximum of ${MAX_ID_LENGTH} bytes`;
    throw new Error(`ID length ${idLength} exceeds ${limit}`);
  }
  const chunk = new Uint8Array(ID_LENGTH_BYTES + idLength + payload.length);
  chunk[0] = idLength;
  chunk.set(idBuffer, ID_LENGTH_BYTES);
  chunk.set(payload, ID_LENGTH_BYTES + idLength);
  return chunk;
};

const chunkDecode = (chunk) => {
  const idLength = chunk[0];
  const idBuffer = chunk.subarray(ID_LENGTH_BYTES, ID_LENGTH_BYTES + idLength);
  const id = TEXT_DECODER.decode(idBuffer);
  const payload = chunk.subarray(ID_LENGTH_BYTES + idLength);
  return { id, payload };
};

// Bytes of a text in UTF-8
const textBytes = (text) => TEXT_ENCODER.encode(text).length;

// protection.js

const PROTECTION_VERSION = 1;
const MAX_CREDENTIAL_BYTES = 64 * 1024;
const FINGERPRINT_LINE = 'a=fingerprint:';
const IPV4 =
  /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/;
const IPV6_GROUP = /^[0-9a-f]{1,4}$/i;
const FINGERPRINT = /^[a-z0-9-]+ [0-9A-F]{2}(:[0-9A-F]{2})*$/;
const SECURE_SCHEMES = ['wss:', 'https:'];
const LINKS = [
  'websocket',
  'http',
  'webrtc',
  'service-worker',
  'rtc-bridge',
  'port',
  'unknown',
];
const ENCRYPTIONS = ['none', 'tls', 'dtls'];
const AUTHENTICATIONS = ['none', 'certificate', 'fingerprint', 'verified'];
const ROUTES = ['direct', 'relay', 'unknown', ''];
const STATES = ['off', 'pending', 'established', 'unavailable', 'failed'];
const CODES = [
  '',
  'EPROTECTION',
  'EUNTRUSTED',
  'EHANDSHAKE',
  'ERECORD',
  'EUNENCRYPTED',
];
const ROLES = ['initiator', 'responder', ''];
const SEALINGS = ['selected', 'all', ''];
const ALGORITHMS = ['Ed25519', 'ECDSA-P256'];
const BINDINGS = ['dtls', 'none'];
const RTC_UNKNOWN = Object.freeze({ fingerprints: null, route: 'unknown' });

const parseIpv4 = (text) => {
  const match = IPV4.exec(text);
  if (!match) return null;
  const octets = match.slice(1).map(Number);
  return octets.every((octet) => octet <= 255) ? octets : null;
};

// Dotted tail is rewritten as two groups: 1.2.3.4 is 102:304
const expandIpv6Tail = (address) => {
  if (!address.includes('.')) return address;
  const cut = address.lastIndexOf(':') + 1;
  const octets = parseIpv4(address.slice(cut));
  if (!octets) return null;
  const high = (octets[0] * 256 + octets[1]).toString(16);
  const low = (octets[2] * 256 + octets[3]).toString(16);
  return `${address.slice(0, cut)}${high}:${low}`;
};

// Eight 16-bit groups of a textual IPv6 address, null when it is not one
const parseIpv6 = (text) => {
  const zone = text.indexOf('%');
  const address = expandIpv6Tail(zone === -1 ? text : text.slice(0, zone));
  if (!address?.includes(':')) return null;
  const halves = address.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const isCompressed = halves.length === 2;
  const tail = isCompressed && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (isCompressed ? missing < 1 : missing !== 0) return null;
  const gap = isCompressed ? new Array(missing).fill('0') : [];
  const groups = head.concat(gap, tail);
  if (!groups.every((group) => IPV6_GROUP.test(group))) return null;
  return groups.map((group) => parseInt(group, 16));
};

const isLoopbackIpv6 = (groups) => {
  const isZero = (group) => group === 0;
  if (!groups.slice(0, 5).every(isZero)) return false;
  const isLocal = groups[5] === 0 && groups[6] === 0 && groups[7] === 1;
  const isMapped = groups[5] === 0xffff && groups[6] >> 8 === 127;
  return isLocal || isMapped;
};

// Only the text of a URL or of an accepted socket address is looked at:
// localhost, *.localhost, 127.0.0.0/8, ::1 and ::ffff:127.0.0.0/104
const isLoopback = (host) => {
  if (typeof host !== 'string') return false;
  const lower = host.toLowerCase();
  const isBracketed = lower.startsWith('[') && lower.endsWith(']');
  const name = isBracketed ? lower.slice(1, -1) : lower;
  if (name === 'localhost' || name.endsWith('.localhost')) return true;
  const octets = parseIpv4(name);
  if (octets) return octets[0] === 127;
  const groups = parseIpv6(name);
  return groups !== null && isLoopbackIpv6(groups);
};

const freezeFingerprints = (fingerprints) => {
  if (!fingerprints) return null;
  const { local, remote } = fingerprints;
  return Object.freeze({ local, remote });
};

const freezeRemote = (remote) => {
  if (!remote) return null;
  const { address, port } = remote;
  return Object.freeze({ address, port });
};

// Hop facts are fixed here, each builder below knows its own link
const createHop = (fields) => {
  const { link, network, encryption = 'none', name = '' } = fields;
  const { authenticated = 'none', loopback = false, route = '' } = fields;
  const fingerprints = freezeFingerprints(fields.fingerprints);
  const remote = freezeRemote(fields.remote);
  return Object.freeze({
    link,
    network,
    encryption,
    authenticated,
    name,
    loopback,
    route,
    fingerprints,
    remote,
  });
};

const parseUrl = (url) => {
  try {
    return new URL(url, globalThis.location?.href);
  } catch {
    return null;
  }
};

// Browsers refuse a TLS connection whose certificate they did not validate.
// Node.js WebSocket and fetch hide their socket, so its `authorized` flag is
// not known and the hop stays unauthenticated
const platformCertifies = () =>
  typeof globalThis.process?.versions !== 'object';

// Client hop for the URL the application opened, nothing else is trusted.
// Certificate is reported only when the platform validated it
const urlHop = (link, url, isCertified = false) => {
  const target = parseUrl(url);
  if (!target) return createHop({ link, network: true });
  const isSecure = SECURE_SCHEMES.includes(target.protocol);
  const encryption = isSecure ? 'tls' : 'none';
  const authenticated = isSecure && isCertified ? 'certificate' : 'none';
  const { host, hostname } = target;
  const loopback = isLoopback(hostname);
  const name = host;
  const fields = { link, network: true, encryption, authenticated };
  return createHop({ ...fields, name, loopback });
};

// Server hop for an accepted socket: client certificates are not requested
const socketHop = (link, socket) => {
  const { remoteAddress, remotePort, servername } = socket;
  const hasAddress = typeof remoteAddress === 'string' && remoteAddress !== '';
  const remote = hasAddress
    ? { address: remoteAddress, port: remotePort }
    : null;
  return createHop({
    link,
    network: true,
    encryption: socket.encrypted === true ? 'tls' : 'none',
    name: typeof servername === 'string' ? servername : '',
    loopback: isLoopback(remoteAddress),
    remote,
  });
};

const portHop = () => createHop({ link: 'port', network: false });

const serviceWorkerHop = () =>
  createHop({ link: 'service-worker', network: false });

// A link nothing is known about: it may be on a network and unencrypted
const unknownHop = () => createHop({ link: 'unknown', network: true });

const bridgeHop = () => createHop({ link: 'rtc-bridge', network: false });

const webrtcHop = (name, facts = RTC_UNKNOWN) => {
  const { fingerprints, route } = facts;
  const authenticated = fingerprints ? 'fingerprint' : 'none';
  return createHop({
    link: 'webrtc',
    network: true,
    encryption: 'dtls',
    authenticated,
    name,
    route,
    fingerprints,
  });
};

const normalizeFingerprint = (line) => {
  const text = line.slice(FINGERPRINT_LINE.length).trim();
  const space = text.indexOf(' ');
  if (space === -1) return '';
  const algorithm = text.slice(0, space).toLowerCase();
  const digest = text
    .slice(space + 1)
    .trim()
    .toUpperCase();
  return `${algorithm} ${digest}`;
};

// The one distinct certificate fingerprint of a description, else null
const sdpFingerprint = (sdp) => {
  if (typeof sdp !== 'string') return null;
  const found = new Set();
  const lines = sdp.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith(FINGERPRINT_LINE)) continue;
    const fingerprint = normalizeFingerprint(line);
    if (!FINGERPRINT.test(fingerprint)) return null;
    found.add(fingerprint);
  }
  return found.size === 1 ? found.values().next().value : null;
};

const sdpFingerprints = (local, remote) => {
  const first = sdpFingerprint(local?.sdp);
  const second = sdpFingerprint(remote?.sdp);
  return first && second ? { local: first, remote: second } : null;
};

// Route of the selected ICE pair: either side relayed through TURN is relay
const routeFromStats = (stats) => {
  if (!stats || typeof stats.values !== 'function') return 'unknown';
  let selected = '';
  for (const report of stats.values()) {
    if (report.type === 'transport' && report.selectedCandidatePairId) {
      selected = report.selectedCandidatePairId;
    }
  }
  const pair = stats.get(selected);
  if (!pair) return 'unknown';
  const local = stats.get(pair.localCandidateId)?.candidateType;
  const remote = stats.get(pair.remoteCandidateId)?.candidateType;
  if (typeof local !== 'string' || typeof remote !== 'string') return 'unknown';
  return local === 'relay' || remote === 'relay' ? 'relay' : 'direct';
};

const isVerifiedDtls = (hop) =>
  hop.encryption === 'dtls' && hop.authenticated === 'verified';

const deriveOrdinary = (network, endpoint) => {
  if (network.length === 0) return 'local';
  const isSealed = endpoint.state === 'established';
  const isAll = isSealed && endpoint.sealing === 'all';
  if (isAll || network.every(isVerifiedDtls)) return 'endpoint';
  return network.some((hop) => hop.encryption === 'none') ? 'none' : 'hop';
};

const deriveSelected = (network, endpoint) => {
  if (network.length === 0) return 'local';
  return endpoint.state === 'established' ? 'endpoint' : 'refused';
};

const deriveIntermediaries = (network) => {
  if (network.length === 0) return 'none';
  if (!network.every(isVerifiedDtls)) return 'unknown';
  if (network.every((hop) => hop.route === 'direct')) return 'none';
  return network.every((hop) => hop.route !== 'unknown')
    ? 'ciphertext'
    : 'unknown';
};

// Parsed JSON is frozen in depth, so a description stays immutable
const freezeJson = (value) => {
  if (typeof value !== 'object' || value === null) return value;
  Object.freeze(value);
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i++) freezeJson(value[keys[i]]);
  return value;
};

const createPeer = (peer) => {
  if (!peer) return null;
  const { fingerprint, algorithm, verified } = peer;
  const credential = freezeJson(peer.credential ?? null);
  return Object.freeze({ fingerprint, algorithm, verified, credential });
};

// An endpoint session sets its values, any other key is dropped. Without
// them the endpoint is off
const createEndpoint = (values = {}) => {
  const { state = 'off', code = '', role = '', sealing = '' } = values;
  const { audience = '', binding = 'none', id = '' } = values;
  const peer = createPeer(values.peer);
  return Object.freeze({
    state,
    code,
    role,
    sealing,
    peer,
    audience,
    binding,
    id,
  });
};

// The one network hop of a link that a session can bind: WebRTC, else null
const boundHop = (hops) => {
  const network = hops.filter((hop) => hop.network);
  const hop = network.length === 1 ? network[0] : null;
  return hop?.link === 'webrtc' ? hop : null;
};

// Channel binding for a session role: both DTLS certificate fingerprints of
// the WebRTC hop, the initiator's first. Empty when no hop binds, null when
// a description lacks exactly one fingerprint and the hop can not be bound
const linkBinding = (hops, role) => {
  const hop = boundHop(hops);
  if (!hop) return '';
  const { fingerprints } = hop;
  if (!fingerprints) return null;
  const { local, remote } = fingerprints;
  const isInitiator = role === 'initiator';
  const first = isInitiator ? local : remote;
  const second = isInitiator ? remote : local;
  return `dtls|${first}|${second}`;
};

const hasVerifiedBinding = (endpoint) => {
  const isEstablished = endpoint.state === 'established';
  const isBound = endpoint.binding === 'dtls';
  return isEstablished && isBound && endpoint.peer?.verified === true;
};

const authenticationOf = (hop, isBound) => {
  if (hop.link !== 'webrtc') {
    return hop.authenticated === 'verified' ? 'none' : hop.authenticated;
  }
  if (!hop.fingerprints) return 'none';
  return isBound ? 'verified' : 'fingerprint';
};

// The hop's certificates in session role order are the ones bound. A
// description relayed from the side that holds the session has no binding
// and keeps verified only where that side reported it
const isBoundHop = (hop, endpoint, binding) => {
  if (binding === undefined) return hop.authenticated === 'verified';
  return linkBinding([hop], endpoint.role) === binding;
};

// Verified is never taken from the facts: it is the WebRTC hop an
// established session bound, with a peer key the application accepted
const authenticateHops = (hops, endpoint, binding) => {
  const bound = hasVerifiedBinding(endpoint) ? boundHop(hops) : null;
  return hops.map((hop) => {
    const isBound = hop === bound && isBoundHop(hop, endpoint, binding);
    const authenticated = authenticationOf(hop, isBound);
    if (authenticated === hop.authenticated) return hop;
    return createHop({ ...hop, authenticated });
  });
};

// One immutable JSON-safe description of a connection, derived fields included
// No hop at all is not a local connection, it is one nothing is known about.
// binding is the channel binding of the session, undefined when relayed
const describeProtection = (hops, endpointValues, binding) => {
  const endpoint = createEndpoint(endpointValues);
  const facts = hops.length === 0 ? [unknownHop()] : hops;
  const known = authenticateHops(facts, endpoint, binding);
  const network = known.filter((hop) => hop.network);
  return Object.freeze({
    version: PROTECTION_VERSION,
    hops: Object.freeze(known.slice()),
    endpoint,
    ordinary: deriveOrdinary(network, endpoint),
    selected: deriveSelected(network, endpoint),
    intermediaries: deriveIntermediaries(network),
  });
};

// Description of a link that is local: a MessagePort has no network behind it
const PORT_PROTECTION = describeProtection([portHop()]);

// Description of a link nothing is known about
const UNKNOWN_PROTECTION = describeProtection([unknownHop()]);

const sameProtection = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const isRecord = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isText = (value) => typeof value === 'string';

const isFingerprints = (value) => {
  if (value === null) return true;
  const { local, remote } = value ?? {};
  return FINGERPRINT.test(local) && FINGERPRINT.test(remote);
};

const isRemote = (value) => {
  if (value === null) return true;
  const { address, port } = value ?? {};
  return isText(address) && Number.isInteger(port);
};

// Hop received from another context: every field is checked, then copied
const readHop = (value) => {
  if (!isRecord(value)) return null;
  const { link, network, encryption, authenticated } = value;
  const { name, loopback, route, fingerprints, remote } = value;
  const isValid =
    LINKS.includes(link) &&
    typeof network === 'boolean' &&
    ENCRYPTIONS.includes(encryption) &&
    AUTHENTICATIONS.includes(authenticated) &&
    isText(name) &&
    typeof loopback === 'boolean' &&
    ROUTES.includes(route) &&
    isFingerprints(fingerprints) &&
    isRemote(remote);
  return isValid ? createHop(value) : null;
};

// JSON text of a value, empty when it has none
const jsonText = (value) => {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '';
  }
};

// Credential is opaque JSON of at most 64 KiB, as a handshake carries it
const isCredential = (value) => {
  if (value === null || value === undefined) return true;
  const text = jsonText(value);
  const isJson = text !== '';
  return isJson && TEXT_ENCODER.encode(text).length <= MAX_CREDENTIAL_BYTES;
};

const readPeer = (value) => {
  if (value === null) return true;
  if (!isRecord(value)) return false;
  const { fingerprint, algorithm, verified, credential } = value;
  return (
    isText(fingerprint) &&
    ALGORITHMS.includes(algorithm) &&
    typeof verified === 'boolean' &&
    isCredential(credential)
  );
};

const isEndpoint = (value) =>
  isRecord(value) &&
  STATES.includes(value.state) &&
  CODES.includes(value.code) &&
  ROLES.includes(value.role) &&
  SEALINGS.includes(value.sealing) &&
  readPeer(value.peer) &&
  isText(value.audience) &&
  BINDINGS.includes(value.binding) &&
  isText(value.id);

// Protection received from another context, null when it is not one.
// Derived fields are computed again, never taken from the sender
const readProtection = (value) => {
  if (!isRecord(value) || value.version !== PROTECTION_VERSION) return null;
  if (!Array.isArray(value.hops) || !isEndpoint(value.endpoint)) return null;
  const hops = value.hops.map(readHop);
  if (hops.includes(null)) return null;
  return describeProtection(hops, value.endpoint);
};

// policy.js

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

const toHex = (bytes) => {
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
};

// Public key fingerprint: SHA-256 of its SubjectPublicKeyInfo, hex
const keyFingerprint = async (publicKey) => {
  const { subtle } = globalThis.crypto;
  const spki = await subtle.exportKey('spki', publicKey);
  const digest = await subtle.digest('SHA-256', spki);
  return `sha-256:${toHex(new Uint8Array(digest))}`;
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

// session.js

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
// Character codes by digit and digits by character code
const BASE64URL_CODES = TEXT_ENCODER.encode(BASE64URL);
const BASE64URL_DIGITS = new Uint8Array(128);
for (let i = 0; i < BASE64URL_CODES.length; i++) {
  BASE64URL_DIGITS[BASE64URL_CODES[i]] = i;
}
const STRICT_DECODER = new TextDecoder('utf-8', { fatal: true });
const EMPTY_BYTES = new Uint8Array(0);

const webCrypto = () => globalThis.crypto.subtle;

const sessionFailure = (code) => {
  const message = FAILURE_MESSAGES[code];
  return new MetacomError({ message, code });
};

const encodeBase64url = (bytes) => {
  const codes = new Uint8Array(Math.ceil((bytes.length * 4) / 3));
  let bits = 0;
  let value = 0;
  let index = 0;
  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8) | bytes[i];
    bits += 8;
    while (bits >= 6) {
      bits -= 6;
      codes[index++] = BASE64URL_CODES[(value >> bits) & 63];
    }
    value &= (1 << bits) - 1;
  }
  if (bits > 0) codes[index] = BASE64URL_CODES[value << (6 - bits)];
  return STRICT_DECODER.decode(codes);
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
    value = (value << 6) | BASE64URL_DIGITS[text.charCodeAt(i)];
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

// Secret bytes as a non-extractable key, the bytes are erased
const importSecret = async (bytes, algorithm, usages) => {
  const subtle = webCrypto();
  const key = await subtle.importKey('raw', bytes, algorithm, false, usages);
  bytes.fill(0);
  return key;
};

const deriveCipher = async (secret, salt, label, usage) => {
  const keyLabel = `${label} key`;
  const keyBytes = await deriveBytes(secret, salt, keyLabel, AES_KEY_BYTES);
  const iv = await deriveBytes(secret, salt, `${label} iv`, AES_IV_BYTES);
  const key = await importSecret(keyBytes, 'AES-GCM', [usage]);
  return { key, iv };
};

const deriveMac = async (secret, salt, label) => {
  const bytes = await deriveBytes(secret, salt, label, HASH_BYTES);
  const params = { name: 'HMAC', hash: 'SHA-256' };
  return importSecret(bytes, params, ['sign', 'verify']);
};

const deriveExporter = async (secret, final) => {
  const size = EXPORTER_BYTES;
  const bytes = await deriveBytes(secret, final, 'exporter', size);
  return importSecret(bytes, 'HKDF', ['deriveBits']);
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
    return await importSecret(shared, 'HKDF', ['deriveBits']);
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
  const bytes = binaryBytes(value);
  return bytes ? new Uint8Array(bytes) : null;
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
    const { share } = this.#ephemeral;
    const nonce = randomBytes(NONCE_BYTES);
    const { sealing } = this.#policy;
    this.#hello = { share, nonce, sealing };
    return {
      type: 'metacom:hello',
      version: HANDSHAKE_VERSION,
      share: encodeBase64url(share),
      nonce: encodeBase64url(nonce),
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

// records.js

// Records one key seals in one direction; the connection closes before
// the next one and a new connection derives new keys
const RECORD_LIMIT = 2 ** 24;
const RECORD_TAG_BYTES = 16;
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

const recordFailure = () => sessionFailure('ERECORD');

const limitReached = () =>
  new MetacomError({ message: 'Record limit reached', code: 'ELIMIT' });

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
const isSealedPacket = (packet) => {
  const keys = Object.keys(packet);
  const hasFields = SEALED_FIELDS.every((key) => Object.hasOwn(packet, key));
  return keys.length === 2 && hasFields && typeof packet.data === 'string';
};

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

  async #decrypt(iv, aad, sealed) {
    const params = { name: 'AES-GCM', iv, additionalData: aad };
    const { key } = this.#receive;
    try {
      const subtle = globalThis.crypto.subtle;
      const plaintext = await subtle.decrypt(params, key, sealed);
      return new Uint8Array(plaintext);
    } catch {
      throw recordFailure();
    }
  }

  // Packet text to the text of a sealed record
  async sealText(text) {
    const iv = this.#sealNonce();
    const { key } = this.#send;
    const plaintext = TEXT_ENCODER.encode(text);
    const sealed = await sealBytes({ key, iv }, TEXT_AAD, plaintext);
    const data = encodeBase64url(sealed);
    return JSON.stringify({ type: 'sealed', data });
  }

  // Data of a sealed text record to the packet text it carries
  async openText(data) {
    const iv = this.#openNonce();
    const sealed = decodeBase64url(data);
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

// link.js

// Few packets wait while the peer cannot be established yet: an honest
// initiator sends nothing while the responder answers, and a responder
// little while the initiator confirms. Once its confirm arrives the
// initiator has keys and sends whatever the application writes, so the
// responder completes under the limits of a session
const PRE_SESSION_PACKETS = 1024;
const PRE_SESSION_BYTES = 4 * 1024 * 1024;
// Once the peer can be established: bytes waiting for delivery, each item
// counted with an overhead, so many small records are bounded too
const MAX_WAITING_BYTES = 256 * 1024 * 1024;
const INBOUND_OVERHEAD_BYTES = 256;
// Records being opened or opened and not delivered yet; the rest wait
// unopened, so one connection does not take every crypto thread and its
// plaintext waits in a bounded window
const OPENING_RECORDS = 256;
const OPENING_BYTES = 8 * 1024 * 1024;
// Reading of a transport that can stop it pauses while this much waits
// for delivery, or by default this much to be sent, and resumes below a
// quarter of it
const PAUSE_BYTES = 16 * 1024 * 1024;
const MAX_UNSENT_BYTES = 16 * 1024 * 1024;
// Over the mark of unsent bytes a peer has to take so many of them, or a
// quarter of a smaller mark, in each such time, else the link closes with
// alert limit. Small entries taken one by one would keep all that waits, and
// a message the host stopped reading, for days. Shorter would end one that
// reads slowly: the system tells of room only after up to 2 MiB have left
const UNSENT_TIMEOUT_MS = 2 * 60 * 1000;
const UNSENT_PROGRESS_BYTES = 256 * 1024;
// A queued entry counts this besides its data: tiny replies cost more
const QUEUED_OVERHEAD_BYTES = 256;
// Inbound protected streams remembered after the host let them go
const ENDED_STREAMS = 1024;
// Inbound protected streams a connection tracks before the host lets them
// go; past it the oldest ended one is only remembered, and a peer with
// more streams still open closes the connection with alert limit
const READER_STREAMS = 4096;
// Bytes queued for sealing above which a writer is asked to wait
const OUTBOX_HIGH_WATER_BYTES = 1024 * 1024;
const SESSION_REQUIRED = {
  message: 'Endpoint session required',
  code: 'EPROTECTION',
};
// First record of a responder: it completed the handshake and holds the
// traffic keys. Only then an initiator reports the session established
const CONFIRMED_TYPE = 'metacom:confirmed';
const CONFIRMED_TEXT = JSON.stringify({ type: CONFIRMED_TYPE });
const NOT_PACKETS = HANDSHAKE_TYPES.concat(['sealed', CONFIRMED_TYPE]);
const CLOSING_STATUSES = ['end', 'terminate'];

const sizeOf = (data) => {
  if (typeof data === 'string') return textBytes(data);
  return data?.byteLength ?? data?.size ?? 0;
};

// Packet waiting in the outbound queue, sealing once there are keys
const createQueued = (data, seal, options = {}) => {
  const { id, fail } = options;
  const text = typeof data === 'string';
  const size = sizeOf(data) + QUEUED_OVERHEAD_BYTES;
  return { data, text, size, seal, fail, sealing: null, id };
};

// Whoever queued the packet learns that it will not be written
const refuseEntry = (entry, error) => {
  try {
    entry.fail?.(error);
  } catch {
    // ignore: the host learns of the refusal, its handler may not throw
  }
};

// Latest ids up to the limit, oldest forgotten first
const rememberBounded = (ids, id) => {
  ids.add(id);
  if (ids.size <= ENDED_STREAMS) return;
  const oldest = ids.values().next().value;
  ids.delete(oldest);
};

// Above its mark a cause stops reading, it lets go below a quarter of it
const isOver = (wasOver, bytes, mark) =>
  wasOver ? bytes >= mark / 4 : bytes > mark;

// Inbound data in arrival order: kind once classified (packet, chunk,
// unsealed, malformed, text or chunk record), the state of a record's
// opening
const createInbound = (data) => ({
  data: ownBytes(data),
  size: sizeOf(data),
  packet: undefined,
  kind: '',
  id: '',
  state: '',
  value: null,
  wire: false,
});

const isPlainNetwork = (hop) => hop.network && hop.encryption === 'none';

const createWaiter = () => {
  const waiter = { promise: null, resolve: null, reject: null };
  waiter.promise = new Promise((resolve, reject) => {
    waiter.resolve = resolve;
    waiter.reject = reject;
  });
  waiter.promise.catch(() => {});
  return waiter;
};

// Binary that can not be viewed synchronously
const isBlob = (data) => typeof data !== 'string' && !binaryBytes(data);

// A host's chunk as a link writes it unsealed: its kind byte says plain
const plainWire = (data) => wirePlainChunk(binaryBytes(data));

const unsealedDropped = () =>
  new MetacomError({ message: 'Unsealed packet dropped', code: 'EPROTECTION' });

const isClosing = (packet) => CLOSING_STATUSES.includes(packet.status);

// Endpoint session of one connection and everything that waits on it: the
// order of inbound packets behind a handshake step or a record being
// opened, the order of outbound packets behind a record being sealed,
// which traffic is protected and what arrives unsealed for it, refusal of
// traffic a required session does not cover yet, the timeout, alerts and
// failures. The channel is the host side: write, deliver (data, packet,
// sealed), close, hops, audience, change, established (held traffic is
// released), fail (also told of dropped packets), duplex for links that
// carry one exchange, drain where a close may drop what was written
// last, like an alert, and optional pause and resume of reading where the
// transport can stop it
class ProtectedLink {
  #policy = null;
  #role = '';
  #channel = null;
  #session = null;
  #current = null;
  #state = 'off';
  #code = '';
  #expected = '';
  #local = false;
  #busy = false;
  // Shut: what arrives while the transport drains is not handled
  #closing = false;
  #peerReady = false;
  // The peer was told that this side has no session for it
  #isDeclined = false;
  #waiting = new SizedFifo();
  // Reading stops for any of: inbound waiting, unsent bytes, the host
  #paused = false;
  #backlogged = false;
  #unsent = false;
  #throttled = false;
  #maxUnsentBytes = MAX_UNSENT_BYTES;
  #unsentTimer = null;
  // Start of the running time and what the peer took since
  #sentAt = 0;
  #sentBytes = 0;
  // What the transport had sent then, if it tells
  #sentBefore = 0;
  // Chunks of a session carry a kind byte in each direction from the
  // handshake message that proves the other end speaks it: the accept
  // from a responder, the confirm from an initiator. Before it, and on a
  // link without a session, a chunk is plain and has none
  #kindsInbound = false;
  #kindsOutbound = false;
  // The message that starts the kind byte inbound: the accept to a hello
  // this side sent, the confirm to its accept, whatever comes of them
  #kindsFrom = '';
  // Waiting items classified in arrival order, text records among them
  // still to be delivered
  #assigned = 0;
  #opening = 0;
  #openingBytes = 0;
  #reading = null;
  #timer = null;
  #waiter = null;
  #recordLimit = RECORD_LIMIT;
  #readerLimit = READER_STREAMS;
  // Inbound protected streams in the table, oldest first
  #readers = new Set();
  #records = null;
  #sealing = '';
  #generation = 0;
  #outbox = new SizedFifo();
  #pumping = false;
  #drainWaiters = new Waiters();
  // Call ids this side sent sealed and waits replies for
  #ownCalls = new Set();
  // Call ids that arrived sealed and how many replies are owed to them
  #peerCalls = new Map();
  // Protected stream ids: open (init sealed) or expected (announced
  // protected, init not yet seen), and whether this side writes it
  #streams = new Map();
  // Protected streams the host let go, the latest ENDED_STREAMS: what
  // this side still writes for them goes sealed, what comes is a record
  #ended = new Set();

  // Record and reader limits other than the defaults are for tests
  constructor(policy, channel, options = {}) {
    this.#policy = policy;
    this.#role = policy.role;
    this.#channel = channel;
    const { recordLimit, readerLimit, maxUnsentBytes } = options;
    if (recordLimit) this.#recordLimit = recordLimit;
    if (readerLimit) this.#readerLimit = readerLimit;
    if (maxUnsentBytes) this.#maxUnsentBytes = maxUnsentBytes;
  }

  get policy() {
    return this.#policy;
  }

  // The peer has shown its keys: what it writes from now on is under the
  // limits of a session, also while its confirm is still being checked
  get keyed() {
    const isEstablished = this.#state === 'established';
    return this.#peerReady || isEstablished || this.#records !== null;
  }

  // Values of the endpoint state for a description of the connection
  get endpoint() {
    const isEstablished = this.#state === 'established';
    const result = isEstablished ? this.#session.result : null;
    const role = this.#state === 'off' ? '' : this.#role;
    return createEndpoint({
      state: this.#state,
      code: this.#code,
      role,
      sealing: result?.sealing ?? '',
      peer: result?.peer ?? null,
      audience: this.#session?.audience ?? '',
      binding: this.#session?.binding ? 'dtls' : 'none',
      id: result?.id ?? '',
    });
  }

  // Channel binding of the established session, empty without one
  get binding() {
    const isEstablished = this.#state === 'established';
    return isEstablished ? this.#session.binding : '';
  }

  // Bytes for the application under its label and context, derived from
  // the exporter of the established session. Without one, once its
  // teardown began (a stop comes before the close event) and when it ends
  // before they are ready, EPROTECTION
  async exportBinding(label, context) {
    const input = readExport(label, context);
    const endpointSession = this.#session;
    if (!this.#isExporting(endpointSession)) {
      throw sessionFailure('EPROTECTION');
    }
    const generation = this.#generation;
    const { exporter } = endpointSession.result;
    const bytes = await exportBytes(exporter, input);
    const isSame = generation === this.#generation;
    if (isSame && this.#isExporting(endpointSession)) return bytes;
    bytes.fill(0);
    throw sessionFailure('EPROTECTION');
  }

  // The session is established and still the current one, not stopped
  #isExporting(endpointSession) {
    const isEstablished = this.#state === 'established';
    return isEstablished && this.#isCurrent(endpointSession);
  }

  // A required session holds all traffic of a network link until it is
  // established, a failed one for good; a local link has no path to guard
  get held() {
    if (this.#state === 'failed') return true;
    const isRequired = this.#policy.session === 'required';
    return isRequired && !this.#local && this.#state !== 'established';
  }

  // Failed sessions do not reconnect on their own, only a new open() does
  get halted() {
    return this.#state === 'failed';
  }

  // No network behind the link: protected traffic needs no sealing
  get local() {
    return this.#local;
  }

  // Protected traffic can go now, sealed or on a local link, or once the
  // running handshake gives keys
  get protectable() {
    if (this.#local || this.#records) return true;
    return this.#state === 'pending';
  }

  // Whether a method or event name is in the selection of this side
  selects(name) {
    return selects(this.#policy, name);
  }

  // Whether a stream travels sealed on this link
  protects(id) {
    if (this.#local) return false;
    return this.#streams.has(id) || this.#isAllSealed();
  }

  // The host let a stream go. A protected one is kept among the ended ids:
  // what this side still writes for it, like its terminate, goes sealed,
  // what still comes for it is a record, opened and dropped. Once even its
  // id is forgotten a sealed chunk for it is still a record, never plain
  release(id) {
    if (!this.#streams.delete(id)) return;
    this.#readers.delete(id);
    rememberBounded(this.#ended, id);
  }

  // Sizes of the tables of this connection
  get tracked() {
    const calls = this.#ownCalls.size + this.#peerCalls.size;
    const streams = this.#streams.size;
    return { calls, streams, ended: this.#ended.size };
  }

  // A readable announced protected: its init and chunks must come sealed
  expect(id) {
    if (this.#local || this.#streams.has(id)) return;
    this.#streams.set(id, { state: 'expected', own: false });
  }

  // Plain refusal of a call that needed a session; under sealing all with
  // keys it goes sealed like everything else
  refuse(id) {
    const packet = { type: 'callback', id, error: SESSION_REQUIRED };
    if (!this.#records) return void this.#reply(packet);
    this.write(JSON.stringify(packet), { packet });
  }

  // Apply the same fallback as the public protection description.
  #hops() {
    const hops = this.#channel.hops();
    return hops.length === 0 ? UNKNOWN_PROTECTION.hops : hops;
  }

  // Policy refusals known before any packet: an unencrypted network hop
  // under required encryption, a required session a link cannot carry
  refusal() {
    const hops = this.#hops();
    const isNetwork = hops.some((hop) => hop.network);
    const isPlain = hops.some(isPlainNetwork);
    const { encryption, session: mode } = this.#policy;
    if (encryption === 'required' && isPlain) {
      return this.#refuse('off', 'EUNENCRYPTED');
    }
    const isInitiator = this.#role === 'initiator';
    const isRequired = mode === 'required' && isInitiator && isNetwork;
    if (isRequired && !this.#channel.duplex) {
      return this.#refuse('unavailable', 'EPROTECTION');
    }
    return null;
  }

  #refuse(state, code) {
    this.#state = state;
    this.#code = code;
    this.#channel.change();
    return sessionFailure(code);
  }

  // The application opens again: past failures are forgotten, the same
  // policy applies to the next connection
  reset() {
    this.#stop();
    this.#discard();
    this.#closing = false;
    this.#isDeclined = false;
    this.#session = null;
    this.#state = 'off';
    this.#code = '';
  }

  // Connection is open: an initiator that needs a session says hello
  // first, a required responder starts counting. A link that carries one
  // exchange per request has no session for selected traffic. A failed
  // link stays failed until reset() by the application's open()
  open() {
    if (this.halted) return void this.#shut();
    this.reset();
    const hops = this.#hops();
    this.#local = !hops.some((hop) => hop.network);
    if (this.held) this.#waiter = createWaiter();
    if (this.#local) return;
    const policy = this.#policy;
    const isRequired = policy.session === 'required';
    const isSelected = hasSelection(policy);
    if (!this.#channel.duplex) {
      if (isSelected) this.#refuse('unavailable', 'EPROTECTION');
      return;
    }
    if (this.#role === 'responder') {
      if (isRequired) this.#arm();
      return;
    }
    const isAuto = policy.session === 'auto' && isSelected;
    if (isRequired || isAuto) this.#initiate(hops);
  }

  // Connection is closed, or is closing at the host's request: a running
  // or established session ends with it, and nothing more is received
  // until the next open() or reset()
  close() {
    const isActive = this.#isActive();
    this.#closing = true;
    this.#stop();
    this.#discard();
    if (!isActive) return;
    this.#session = null;
    this.#state = 'off';
    this.#code = '';
  }

  // Resolves when traffic may flow, rejects when the session does not come
  ready() {
    if (!this.held) return Promise.resolve();
    if (this.#waiter) return this.#waiter.promise;
    return Promise.reject(sessionFailure(this.#code || 'EPROTECTION'));
  }

  // Whoever waits for the session learns why it did not come
  #stop(error = new Error('Connection closed')) {
    clearTimeout(this.#timer);
    this.#timer = null;
    this.#current = null;
    this.#expected = '';
    this.#busy = false;
    this.#peerReady = false;
    this.#waiting = new SizedFifo();
    this.#flow();
    this.#assigned = 0;
    this.#opening = 0;
    this.#openingBytes = 0;
    this.#settle(error);
  }

  // Keys, queues and tables belong to one connection: a record started for
  // it is never written, opened or delivered after this
  #discard() {
    this.#generation++;
    this.#records = null;
    this.#sealing = '';
    this.#outbox = new SizedFifo();
    this.#flow();
    this.#pumping = false;
    this.#ownCalls.clear();
    this.#peerCalls.clear();
    this.#streams.clear();
    this.#ended.clear();
    this.#readers.clear();
    this.#kindsInbound = false;
    this.#kindsOutbound = false;
    this.#kindsFrom = '';
    this.#drainWaiters.release();
  }

  #settle(error) {
    const waiter = this.#waiter;
    this.#waiter = null;
    if (!waiter) return;
    if (error) waiter.reject(error);
    else waiter.resolve();
  }

  // A session runs or holds keys; after unavailable or failed it is over
  #isActive() {
    return this.#state === 'pending' || this.#state === 'established';
  }

  // A responder answers one hello per connection, whatever comes after it
  // is part of that session; an initiator ignores late handshake packets
  // once its session ended
  #isEngaged() {
    if (this.#role === 'responder') return this.#session !== null;
    return this.#isActive();
  }

  // A step that awaited may resume after its connection or session ended:
  // only the session that is still current may write, expect or establish
  #isCurrent(endpointSession) {
    return endpointSession !== null && this.#current === endpointSession;
  }

  #arm() {
    if (this.#timer) return;
    const expire = () => this.#expire();
    this.#timer = setTimeout(expire, this.#policy.timeout);
  }

  // A key the application is still judging when time is up is rejected
  #expire() {
    this.#timer = null;
    if (this.#state === 'established') return;
    if (this.#current?.verifying) return void this.#fail('EUNTRUSTED', true);
    this.#unavailable(false);
  }

  #begin(endpointSession) {
    this.#session = endpointSession;
    this.#current = endpointSession;
    this.#state = 'pending';
    this.#code = '';
    this.#arm();
    this.#channel.change();
  }

  #initiate(hops) {
    const endpointSession = new EndpointSession(this.#policy, 'initiator');
    const binding = linkBinding(hops, 'initiator');
    this.#begin(endpointSession);
    if (binding === null) return void this.#fail('EHANDSHAKE', true);
    const audience = this.#channel.audience();
    this.#step(endpointSession, async () => {
      const hello = await endpointSession.start(audience, binding);
      if (!this.#isCurrent(endpointSession)) return;
      this.#send(hello);
      this.#kindsFrom = 'metacom:accept';
      this.#expected = 'metacom:accept';
    });
  }

  // One handshake step at a time, inbound packets wait behind it
  async #step(endpointSession, action) {
    this.#busy = true;
    try {
      await action();
    } catch (error) {
      if (this.#isCurrent(endpointSession)) this.#abort(error);
    } finally {
      if (this.#isCurrent(endpointSession)) {
        this.#busy = false;
        this.#drain();
      }
    }
  }

  #abort(error) {
    const code = error?.code;
    if (code === 'EPROTECTION') return void this.#unavailable(true);
    const isKnown = Object.hasOwn(FAILURE_ALERTS, code);
    this.#fail(isKnown ? code : 'EHANDSHAKE', true);
  }

  // Traffic keys of the session: the current generation's only. What
  // waited for them is sealed in the order it was written, a responder's
  // confirmation first of all
  #keys(endpointSession) {
    const { traffic, sealing } = endpointSession.result;
    this.#records = new RecordLayer(traffic, this.#recordLimit);
    this.#sealing = sealing;
    if (this.#role === 'responder') {
      this.#outbox.unshift(createQueued(CONFIRMED_TEXT, true));
    }
    const sealAll = this.#isAllSealed();
    const outbox = this.#outbox;
    for (let i = 0; i < outbox.length; i++) {
      const entry = outbox.at(i);
      if (sealAll) entry.seal = true;
      if (!entry.seal || entry.sealing) continue;
      if (!this.#startSealing(entry)) return;
    }
    this.#pump();
  }

  // Established releases held traffic once; a link that never held it
  // already let it through when it opened
  #establish(endpointSession) {
    if (!this.#isCurrent(endpointSession)) return;
    const wasHeld = this.held;
    this.#state = 'established';
    clearTimeout(this.#timer);
    this.#timer = null;
    this.#settle(null);
    this.#channel.change();
    if (wasHeld) this.#channel.established();
  }

  // Failure is final for this connection: alert, close, no reconnect
  #fail(code, isAlerted) {
    const error = sessionFailure(code);
    this.#stop(error);
    this.#discard();
    this.#state = 'failed';
    this.#code = code;
    if (isAlerted) this.#send(createAlert(FAILURE_ALERTS[code]));
    this.#channel.change();
    this.#channel.fail(error);
    this.#shut();
  }

  // No session: selected traffic is refused, a required session closes.
  // An initiator that already sealed records with keys its responder never
  // confirmed closes too: nobody may open them on this connection
  #unavailable(isAlerted) {
    const isRequired = this.#policy.session === 'required';
    const hadKeys = this.#records !== null;
    const error = sessionFailure('EPROTECTION');
    this.#stop(error);
    this.#state = 'unavailable';
    this.#code = 'EPROTECTION';
    if (hadKeys) this.#discard();
    else this.#refuseQueued(error);
    if (isAlerted) this.#send(createAlert('unsupported'));
    this.#channel.change();
    this.#channel.fail(error);
    if (isRequired || hadKeys) this.#shut();
  }

  // What was written, an alert among it, goes first; a peer that does not
  // read it is closed after CLOSE_TIMEOUT_MS
  #shut(reason = '') {
    this.#closing = true;
    let isClosed = false;
    let timer = null;
    const close = () => {
      if (isClosed) return;
      isClosed = true;
      clearTimeout(timer);
      this.#channel.close(reason);
    };
    const drain = this.#channel.drain;
    if (!drain) return void close();
    timer = setTimeout(close, CLOSE_TIMEOUT_MS);
    drain().then(close, close);
  }

  // Handshake messages and alerts go before anything queued for sealing,
  // whether the peer reads or not: a connection has a few of them. What a
  // peer can ask for again and again goes through #reply
  #send(packet) {
    try {
      this.#channel.write(JSON.stringify(packet));
    } catch {
      // ignore: the connection is closing, its close ends the session
    }
  }

  // An unsealed answer of the link itself, limited like any other output
  #reply(packet) {
    try {
      this.#enqueue(JSON.stringify(packet), false);
    } catch {
      // ignore: the connection is closing, its close ends the session
    }
  }

  // One answer per connection: an honest peer says hello or confirms once
  #decline() {
    if (this.#isDeclined) return;
    this.#isDeclined = true;
    this.#send(createAlert('unsupported'));
  }

  // An unsent call can be withdrawn until sealing assigns a sequence
  // number. After that the caller must send a cancel in order.
  withdraw(id) {
    if (!id) return false;
    const outbox = this.#outbox;
    const index = outbox.findIndex((entry) => entry.id === id);
    const entry = index === -1 ? null : outbox.at(index);
    if (!entry || entry.sealing) return false;
    outbox.remove(index);
    this.#flow();
    if (entry.seal) this.#ownCalls.delete(id);
    if (index === 0) this.#pump();
    return true;
  }

  // Protected packets wait in order for the session keys. The host can
  // supply the parsed packet, a call id for withdrawal, a protection flag
  // and a callback for refusal. False asks the writer to wait for drain().
  write(data, options = {}) {
    const isText = typeof data === 'string';
    if (!isText && !binaryBytes(data)) throw new TypeError('Chunk of bytes');
    const seal = isText
      ? this.#sealsText(data, options)
      : this.#sealsChunk(data, options.protect === true);
    if (seal && !this.protectable) throw sessionFailure('EPROTECTION');
    // The tables of sealed calls end with the session, so a late reply to
    // one looks plain here: a link that closes or is held writes nothing
    if (!seal && this.#closing) return false;
    if (!seal && this.held) throw sessionFailure('EPROTECTION');
    if (isText) this.#releaseTerminated(data, options.packet);
    return this.#enqueue(data, seal, options);
  }

  // Written at once when nothing waits ahead of it
  #enqueue(data, seal, options) {
    const isText = typeof data === 'string';
    if (!seal && !this.#pumping && this.#outbox.length === 0) {
      const writable = this.#channel.write(isText ? data : this.#wire(data));
      if (writable === false) this.#pump(Math.max(sizeOf(data), 1));
      return writable;
    }
    const entry = createQueued(data, seal, options);
    this.#outbox.push(entry);
    this.#flow();
    if (seal && this.#records && !this.#startSealing(entry)) return false;
    this.#pump();
    return this.#outbox.bytes < OUTBOX_HIGH_WATER_BYTES;
  }

  // A plain chunk of the host as this direction carries it
  #wire(data) {
    return this.#kindsOutbound ? plainWire(data) : data;
  }

  // This side terminates a stream of the peer, which sends no closing for
  // it: the link lets it go as the host would, a protected one stays among
  // the ended ids
  #releaseTerminated(data, parsed) {
    if (this.#streams.size === 0) return;
    // A packet the host gave is read as is, text only after a cheap scan
    const isUnparsed = !parsed;
    if (isUnparsed && !data.includes('"terminate"')) return;
    const packet = isUnparsed ? jsonParse(data) : parsed;
    if (packet?.type !== 'stream' || packet.status !== 'terminate') return;
    const { id } = packet;
    if (this.#streams.get(id)?.own === false) this.release(id);
  }

  // What was written reached the transport and the transport drained
  async drain() {
    while (this.#pumping || this.#outbox.length > 0) {
      await this.#drainWaiters.wait();
    }
    const drain = this.#channel.drain;
    if (drain) await drain();
  }

  #isAllSealed() {
    return this.#policy.sealing === 'all' || this.#sealing === 'all';
  }

  // Traffic of a peer under sealing all arrives sealed once the peer sends
  // records: a responder after its keys, an initiator's peer once confirmed
  #isAllInbound() {
    if (this.#sealing !== 'all') return false;
    return this.#role === 'responder' || this.#state === 'established';
  }

  // Whether the host packet goes sealed; the tables learn what it starts
  #sealsText(data, options) {
    if (this.#local) return false;
    const { protect = false } = options;
    const isTracking = protect || this.#isTracking();
    if (!isTracking) return false;
    const packet = options.packet ?? jsonParse(data);
    if (!packet) return false;
    const seal = this.#isAllSealed() || this.#isProtected(packet, protect);
    if (seal && this.protectable) this.#trackOwn(packet);
    return seal;
  }

  #isTracking() {
    if (this.#records || hasSelection(this.#policy)) return true;
    const size = this.#ownCalls.size + this.#peerCalls.size;
    return size + this.#streams.size + this.#ended.size > 0;
  }

  // A protected stream, live or let go
  #knows(id) {
    return this.#streams.has(id) || this.#ended.has(id);
  }

  #isProtected(packet, protect) {
    if (protect) return true;
    const { type, id } = packet;
    const policy = this.#policy;
    if (type === 'call') return selects(policy, packet.method);
    if (type === 'event') return selects(policy, packet.name);
    if (type === 'callback') {
      return this.#peerCalls.has(id) || this.#knows(id);
    }
    if (type === 'cancel') return this.#ownCalls.has(id);
    if (type === 'stream') return this.#knows(id);
    return false;
  }

  // Tables after a sealed packet of this side
  #trackOwn(packet) {
    const { type, id } = packet;
    if (type === 'call') return void this.#ownCalls.add(id);
    if (type === 'cancel') return void this.#ownCalls.delete(id);
    if (type === 'callback') return void this.#settlePeerCall(id);
    if (type !== 'stream') return;
    if (packet.status === undefined) {
      return void this.#streams.set(id, { state: 'open', own: true });
    }
    const stream = this.#streams.get(id);
    if (!stream?.own || !isClosing(packet)) return;
    this.#streams.delete(id);
    rememberBounded(this.#ended, id);
  }

  #settlePeerCall(id) {
    const count = this.#peerCalls.get(id);
    if (count === undefined) return;
    if (count > 1) this.#peerCalls.set(id, count - 1);
    else this.#peerCalls.delete(id);
  }

  // Tables after a packet of the peer that arrived sealed; the host answers
  // one without an id as malformed and nothing settles it
  #trackPeer(packet) {
    const { type, id } = packet;
    if (!isId(id)) return;
    if (type === 'call') {
      const count = this.#peerCalls.get(id) ?? 0;
      return void this.#peerCalls.set(id, count + 1);
    }
    if (type === 'cancel') return void this.#settlePeerCall(id);
    if (type === 'callback') return void this.#ownCalls.delete(id);
    if (type !== 'stream') return;
    if (packet.status === undefined) {
      this.#streams.set(id, { state: 'open', own: false });
      this.#readers.add(id);
      return void this.#limitReaders();
    }
    const stream = this.#streams.get(id);
    if (stream && !stream.own && isClosing(packet)) stream.state = 'ended';
  }

  // Ended streams make room first: no chunk of theirs is in flight
  #limitReaders() {
    if (this.#readers.size <= this.#readerLimit) return;
    for (const id of this.#readers) {
      if (this.#streams.get(id)?.state !== 'ended') continue;
      this.#readers.delete(id);
      this.#streams.delete(id);
      rememberBounded(this.#ended, id);
      return;
    }
    this.#overflow('Too many streams at once');
  }

  // A chunk is sealed when its stream is protected; a chunk the host
  // protects belongs to a stream whose init went sealed
  #sealsChunk(data, protect) {
    if (this.#local) return false;
    if (this.#isAllSealed()) return true;
    const isTracked = this.#streams.size > 0;
    const bytes = isTracked || protect ? binaryBytes(data) : null;
    const isSealed = bytes !== null && this.#streams.has(chunkDecode(bytes).id);
    if (protect && !isSealed) throw sessionFailure('EPROTECTION');
    return isSealed;
  }

  // Sealing starts in queue order, so sequence numbers follow the order in
  // which records are written. A key at its record limit seals no more:
  // the connection closes with alert limit and the next one has new keys
  #startSealing(entry) {
    const records = this.#records;
    if (records.exhausted) {
      this.#overflow('The keys sealed as many records as they may');
      return false;
    }
    if (entry.text) {
      entry.sealing = records.sealText(entry.data);
    } else {
      const { id, payload } = chunkDecode(binaryBytes(entry.data));
      entry.sealing = records.sealChunk(id, payload);
    }
    entry.sealing.catch(() => {});
    return true;
  }

  // One writer: packets leave in the order the host wrote them, each sealed
  // one once its record is ready; a packet waits for keys at the head
  async #pump(blockedBytes = 0) {
    if (this.#pumping) return;
    // Size of the entry the transport has taken and not passed on yet
    let blocked = blockedBytes;
    this.#pumping = true;
    const generation = this.#generation;
    const isCurrent = () => generation === this.#generation;
    while (isCurrent()) {
      if (blocked > 0) {
        try {
          await this.#channel.drain?.();
        } catch (error) {
          if (isCurrent()) this.#writeFailed(error);
          return;
        }
        if (!isCurrent()) return;
        this.#sent(blocked);
        blocked = 0;
      }
      const entry = this.#outbox.at(0);
      if (!entry || (entry.seal && !entry.sealing)) break;
      let { data } = entry;
      try {
        if (entry.sealing) {
          data = await entry.sealing;
          if (!isCurrent()) return;
        }
        if (!entry.text && !entry.sealing) data = this.#wire(data);
        this.#outbox.shift();
        this.#flow();
        const isWritable = this.#channel.write(data) !== false;
        if (isWritable) this.#sent(entry.size);
        else blocked = Math.max(entry.size, 1);
      } catch (error) {
        if (!isCurrent()) return;
        // Skipping an assigned sequence number would break all later records.
        if (entry.sealing) return void this.#fail('ERECORD', true);
        // A call fails alone, its owner is told. Nobody settles a lost chunk
        // or reply, so without it the connection can not go on
        if (!entry.fail) return void this.#writeFailed(error);
        refuseEntry(entry, error);
      }
    }
    if (!isCurrent()) return;
    this.#pumping = false;
    if (this.#outbox.length === 0) this.#drainWaiters.release();
  }

  #writeFailed(error) {
    this.close();
    this.#channel.fail(error);
    this.#channel.close();
  }

  // No keys will come: protected packets still waiting fail, plain ones
  // behind them go on
  #refuseQueued(error) {
    const refused = [];
    const kept = new SizedFifo();
    const outbox = this.#outbox;
    for (let i = 0; i < outbox.length; i++) {
      const entry = outbox.at(i);
      if (entry.seal) refused.push(entry);
      else kept.push(entry);
    }
    if (refused.length === 0) return;
    this.#outbox = kept;
    this.#flow();
    this.#ownCalls.clear();
    this.#streams.clear();
    for (let i = 0; i < refused.length; i++) refuseEntry(refused[i], error);
    this.#pump();
  }

  // Inbound data waits in arrival order behind a handshake step, a Blob
  // being read or a record being opened. A record takes its sequence
  // number when it arrives and starts opening at once; what it carries is
  // delivered in arrival order
  receive(data) {
    if (this.#closing) return;
    const isIdle = !this.#busy && this.#waiting.length === 0;
    const isDirect = !this.#records && !isBlob(data);
    if (isIdle && isDirect) return void this.#handle(data);
    const item = createInbound(data);
    if (!this.#admit(item)) {
      const subject = this.keyed ? 'delivery' : 'the endpoint session';
      return void this.#overflow(`Too much waits for ${subject}`);
    }
    this.#waiting.push(item);
    this.#drain();
  }

  // A remote close can follow the last record before WebCrypto opens it.
  // Include confirmation ahead of the first reply in auto mode. A required
  // session that still holds calls has no replies to deliver.
  pendingReads() {
    if (this.held || !this.#opening) return null;
    this.#reading ??= createWaiter();
    return this.#reading.promise;
  }

  // The host stops reading while its reader can not take more
  throttle(isThrottled) {
    this.#throttled = isThrottled;
    this.#flow();
  }

  // Reading stops while much waits, as far as the transport can stop it:
  // a peer that does not read what it is sent sends no more calls
  #flow() {
    if (this.#reading && !this.#waiting.length) {
      this.#reading.resolve();
      this.#reading = null;
    }
    const waiting = this.#waiting.bytes;
    const unsent = this.#outbox.bytes;
    const wasUnsent = this.#unsent;
    this.#backlogged = isOver(this.#backlogged, waiting, PAUSE_BYTES);
    this.#unsent = isOver(wasUnsent, unsent, this.#maxUnsentBytes);
    if (this.#unsent !== wasUnsent) this.#watchUnsent();
    const isPaused = this.#backlogged || this.#unsent || this.#throttled;
    if (isPaused === this.#paused) return;
    this.#paused = isPaused;
    if (isPaused) this.#channel.pause?.();
    else this.#channel.resume?.();
  }

  // Over the mark the timer runs until enough has left. Where the transport
  // does not tell of progress within one write, a single entry the peer takes
  // longer than UNSENT_TIMEOUT_MS to read counts as none
  #watchUnsent() {
    clearTimeout(this.#unsentTimer);
    this.#unsentTimer = null;
    if (!this.#unsent) return;
    this.#restartUnsent();
    const check = () => {
      const passed = this.#transportBytes() - this.#sentBefore;
      if (passed >= this.#unsentProgress()) this.#restartUnsent();
      const idleMs = Date.now() - this.#sentAt;
      if (idleMs >= UNSENT_TIMEOUT_MS) {
        return void this.#overflow('The client does not read what waits');
      }
      this.#unsentTimer = setTimeout(check, UNSENT_TIMEOUT_MS - idleMs);
    };
    this.#unsentTimer = setTimeout(check, UNSENT_TIMEOUT_MS);
  }

  #sent(bytes) {
    if (!this.#unsent) return;
    this.#sentBytes += bytes;
    if (this.#sentBytes >= this.#unsentProgress()) this.#restartUnsent();
  }

  #restartUnsent() {
    this.#sentAt = Date.now();
    this.#sentBytes = 0;
    this.#sentBefore = this.#transportBytes();
  }

  #transportBytes() {
    return this.#channel.bytesSent?.() ?? 0;
  }

  #unsentProgress() {
    return Math.min(UNSENT_PROGRESS_BYTES, this.#maxUnsentBytes / 4);
  }

  // Few items wait before the peer can be established; after it the bound
  // is in bytes, each item counted with an overhead
  #admit(item) {
    const count = this.#waiting.length + 1;
    const bytes = this.#waiting.bytes + item.size;
    if (this.keyed) {
      const charged = bytes + count * INBOUND_OVERHEAD_BYTES;
      if (charged > MAX_WAITING_BYTES) return false;
    } else if (count > PRE_SESSION_PACKETS || bytes > PRE_SESSION_BYTES) {
      return false;
    }
    return true;
  }

  // Not a failure: the next connection starts anew. The host learns why
  #overflow(reason) {
    this.#stop();
    this.#discard();
    this.#send(createAlert('limit'));
    this.#shut(reason);
  }

  // Sequence numbers in arrival order, as far as what waits ahead allows:
  // a chunk is a record only for a protected stream, and a record ahead
  // may be the init that protects it. The next record opens when it fits the
  // window, one larger than the window alone
  #assign() {
    const waiting = this.#waiting;
    while (this.#assigned < waiting.length) {
      const item = waiting.at(this.#assigned);
      const bytes = this.#openingBytes + item.size;
      if (this.#opening >= OPENING_RECORDS) return;
      if (this.#opening > 0 && bytes > OPENING_BYTES) return;
      if (!this.#classify(item)) return;
      this.#assigned++;
    }
  }

  // False leaves the item to the head, where nothing is ahead of it
  #classify(item) {
    const records = this.#records;
    const { data } = item;
    if (typeof data === 'string') {
      // It may wait long for keys, and parsed it takes many times its size
      if (!records) return false;
      item.packet = jsonParse(data);
      const type = item.packet?.type;
      if (HANDSHAKE_TYPES.includes(type)) return false;
      if (type !== 'sealed') {
        item.kind = 'packet';
        return true;
      }
      if (!isSealedPacket(item.packet)) return false;
      this.#start(item, records.openText(item.packet.data), 'text');
      return true;
    }
    const bytes = binaryBytes(data);
    if (!bytes) return false;
    const { id, payload } = chunkDecode(bytes);
    item.id = id;
    item.wire = this.#kindsInbound;
    const kind = item.wire ? chunkKind(bytes) : PLAIN_CHUNK;
    // A record before the keys fails at the head
    if (kind === SEALED_CHUNK) {
      if (!records) return false;
      this.#start(item, records.openChunk(id, payload), 'record');
      return true;
    }
    if (kind !== PLAIN_CHUNK) {
      item.kind = 'malformed';
      return true;
    }
    if (this.#protectsInbound(id)) {
      item.kind = 'unsealed';
      return true;
    }
    // A record ahead may still protect its stream: checked again in turn
    item.kind = 'chunk';
    return true;
  }

  #start(item, opening, kind) {
    const generation = this.#generation;
    item.kind = kind;
    this.#opening++;
    this.#openingBytes += item.size;
    const settle = (isOpened, value) => {
      item.state = isOpened ? 'opened' : 'failed';
      item.value = value;
      if (generation === this.#generation) this.#drain();
    };
    opening.then(
      (value) => settle(true, value),
      () => settle(false, null),
    );
  }

  // Binary of this stream must arrive sealed. Under the id of a sealed
  // call a plain chunk is dropped like a plain packet
  #protectsInbound(id) {
    if (this.#local) return false;
    if (this.#isAllInbound() || this.#streams.has(id)) return true;
    return this.#ended.has(id) || this.#peerCalls.has(id);
  }

  #drain() {
    this.#assign();
    this.#takeReady();
    this.#flow();
  }

  // Head items whose turn came, in arrival order
  #takeReady() {
    while (!this.#busy && this.#waiting.length > 0) {
      if (this.#closing || this.#state === 'failed') return;
      const item = this.#waiting.at(0);
      if (item.state === 'reading') return;
      if (item.kind === '' && isBlob(item.data)) {
        return void this.#readBlob(item);
      }
      const isRecord = item.kind === 'text' || item.kind === 'record';
      if (isRecord && item.state === '') return;
      this.#waiting.shift();
      if (this.#assigned > 0) this.#assigned--;
      this.#take(item);
      this.#assign();
    }
  }

  // The head item, in arrival order
  #take(item) {
    const { kind } = item;
    if (kind === 'text' || kind === 'record') {
      this.#opening--;
      this.#openingBytes -= item.size;
      if (item.state === 'failed') return void this.#fail('ERECORD', true);
    }
    if (kind === 'text') return void this.#opened(item.value);
    if (kind === 'record') {
      if (!this.#streams.has(item.id)) return;
      return void this.#deliver(item.value, undefined, true);
    }
    if (kind === 'unsealed') return void this.#dropped(true);
    if (kind === 'malformed') return void this.#fail('ERECORD', true);
    if (kind === 'chunk') {
      if (this.#protectsInbound(item.id)) return void this.#dropped(true);
      const { data } = item;
      const chunk = item.wire ? hostPlainChunk(binaryBytes(data)) : data;
      return void this.#deliver(chunk, undefined, false);
    }
    this.#handle(item.data, item.packet);
  }

  #handle(data, parsed) {
    if (this.#state === 'failed' || this.#closing) return;
    if (typeof data !== 'string') return void this.#binary(data);
    const packet = parsed === undefined ? jsonParse(data) : parsed;
    const type = packet?.type;
    if (HANDSHAKE_TYPES.includes(type)) {
      return void this.#handshake(packet, data);
    }
    if (type === 'sealed') return void this.#sealed();
    if (this.held) return void this.#refusePacket(packet);
    if (this.#dropsPlain(packet)) return;
    this.#deliver(data, packet, false);
  }

  #deliver(data, packet, sealed) {
    if (this.held) return;
    try {
      this.#channel.deliver(data, packet, sealed);
    } catch (error) {
      this.#channel.fail(error);
    }
  }

  // Held traffic: an initiator drops it, a responder answers calls, and
  // every request of a link that carries one exchange, with EPROTECTION
  #refusePacket(packet) {
    if (this.#role === 'initiator') return;
    const isCall = packet?.type === 'call';
    if (!isCall && this.#channel.duplex) return;
    const id = isId(packet?.id) ? packet.id : '';
    this.#reply({ type: 'callback', id, error: SESSION_REQUIRED });
  }

  // Plain packet the session says must have come sealed: a reply to a
  // sealed call, a cancel or duplicate of one, an event of the selection,
  // a packet of a protected stream, anything under sealing all. A plain
  // init of a stream only expected protected reaches the host, which
  // refuses it. Calls reach the host with their sealed flag. The host
  // answers what it can not take under the id it came with, so nothing
  // plain reaches it under the id of a sealed call it owes a reply to
  #dropsPlain(packet) {
    if (this.#local) return false;
    if (this.#isAllInbound()) return this.#dropped(true);
    const type = packet?.type;
    const id = packet?.id;
    if (type === CONFIRMED_TYPE) return this.#channel.duplex;
    const isOwed = this.#peerCalls.has(id);
    if (type === 'call' || type === 'cancel') return isOwed;
    if (isOwed) return this.#dropped(true);
    if (type === 'callback') {
      const isOpen = this.#streams.get(id)?.state === 'open';
      return this.#dropped(isOpen || this.#ownCalls.has(id));
    }
    if (type === 'event') {
      return this.#dropped(selects(this.#policy, packet.name));
    }
    if (type !== 'stream') return false;
    const stream = this.#streams.get(id);
    if (!stream) return this.#dropped(this.#ended.has(id));
    const isInit = packet.status === undefined;
    if (stream.state !== 'expected' || !isInit) return this.#dropped(true);
    this.#streams.delete(id);
    return false;
  }

  #dropped(isDropped) {
    if (isDropped) this.#channel.fail(unsealedDropped());
    return isDropped;
  }

  // A record with nothing ahead of it that did not start opening: no keys
  // yet, or not a record
  #sealed() {
    this.#fail(this.#records ? 'ERECORD' : 'EHANDSHAKE', true);
  }

  // Binary with nothing ahead of it before the keys: a plain chunk, unless
  // its stream is protected, or a record that can not be opened yet
  #binary(data) {
    const bytes = binaryBytes(data);
    const isWire = this.#kindsInbound;
    const kind = isWire ? chunkKind(bytes) : PLAIN_CHUNK;
    if (kind === SEALED_CHUNK) return void this.#fail('EHANDSHAKE', true);
    if (kind !== PLAIN_CHUNK) return void this.#fail('ERECORD', true);
    const { id } = chunkDecode(bytes);
    if (this.#protectsInbound(id)) return void this.#dropped(true);
    this.#deliver(isWire ? hostPlainChunk(bytes) : data, undefined, false);
  }

  // A Blob at the head is read before its stream id is known: it keeps
  // its place while what arrived after it waits, then its bytes replace
  // it there, or it leaves if it can not be read
  #readBlob(item) {
    const generation = this.#generation;
    item.state = 'reading';
    const resume = (bytes) => {
      if (generation !== this.#generation) return;
      item.state = '';
      if (bytes) {
        this.#waiting.bytes += bytes.byteLength - item.size;
        item.data = bytes;
        item.size = bytes.byteLength;
      } else {
        this.#waiting.shift();
      }
      this.#drain();
    };
    item.data.arrayBuffer().then(
      (buffer) => resume(new Uint8Array(buffer)),
      () => resume(null),
    );
  }

  // Inner packet of a text record. An initiator's first one is the
  // responder's confirmation, nothing else may be
  #opened(text) {
    const packet = jsonParse(text);
    const type = packet?.type;
    const isPacket = typeof type === 'string';
    if (!isPacket) return void this.#fail('ERECORD', true);
    const isWaiting = this.#role === 'initiator' && this.#state === 'pending';
    if (type === CONFIRMED_TYPE || isWaiting) {
      if (!isWaiting || type !== CONFIRMED_TYPE) {
        return void this.#fail('EHANDSHAKE', true);
      }
      return void this.#establish(this.#current);
    }
    if (NOT_PACKETS.includes(type)) return void this.#fail('ERECORD', true);
    // A detached port owes no reply, even for a record already opening.
    if (type === 'call' && this.#channel.serves === false) return;
    this.#trackPeer(packet);
    if (this.#closing) return;
    this.#deliver(text, packet, true);
  }

  #handshake(packet, data) {
    const { type } = packet;
    const isResponder = this.#role === 'responder';
    // One exchange per request: it carries no session and waits for an answer
    if (isResponder && !this.#channel.duplex) return void this.#decline();
    const isEngaged = this.#isEngaged();
    const isOversized = data.length > MAX_HANDSHAKE_LENGTH;
    const canFail = isEngaged || isResponder;
    if (isOversized && canFail) return void this.#fail('EHANDSHAKE', true);
    if (isOversized) return;
    if (type === 'metacom:alert') return void this.#alert(packet);
    // The peer starts the kind byte as it sends this message, so this side
    // does as it reads it, also late after a timeout
    if (type === this.#kindsFrom) this.#kindsInbound = true;
    const isExpected = this.#current !== null && type === this.#expected;
    if (isExpected) {
      const isAccept = type === 'metacom:accept';
      return void (isAccept ? this.#accepted(packet) : this.#confirmed(packet));
    }
    const isHello = type === 'metacom:hello';
    if (isHello && !isEngaged && isResponder) return void this.#answer(packet);
    // A confirm after the responder gave up: the initiator, waiting for the
    // confirmation of its keys, learns it has no session from this alert
    const isConfirm = type === 'metacom:confirm';
    const isTimedOut = isResponder && this.#state === 'unavailable';
    if (isConfirm && isTimedOut) return void this.#decline();
    if (isEngaged) return void this.#fail('EHANDSHAKE', true);
    if (isHello) this.#decline();
  }

  #answer(packet) {
    const { session: mode, identity } = this.#policy;
    const canAnswer = mode !== 'off' && identity !== null;
    if (!canAnswer) return void this.#decline();
    const endpointSession = new EndpointSession(this.#policy, 'responder');
    const binding = linkBinding(this.#hops(), 'responder');
    this.#begin(endpointSession);
    if (binding === null) return void this.#fail('EHANDSHAKE', true);
    this.#step(endpointSession, async () => {
      const accept = await endpointSession.answer(packet, binding);
      if (!this.#isCurrent(endpointSession)) return;
      this.#send(accept);
      this.#kindsOutbound = true;
      this.#kindsFrom = 'metacom:confirm';
      this.#expected = 'metacom:confirm';
    });
  }

  // Initiator has keys once it confirms and may seal at once; the session
  // is established when the responder's confirmation record opens
  #accepted(packet) {
    const endpointSession = this.#current;
    this.#expected = '';
    this.#step(endpointSession, async () => {
      const confirm = await endpointSession.confirm(packet);
      if (!this.#isCurrent(endpointSession)) return;
      this.#send(confirm);
      this.#kindsOutbound = true;
      this.#keys(endpointSession);
    });
  }

  // Records behind the confirm stay unopened until it is checked, and are
  // dropped with the connection when it is not
  #confirmed(packet) {
    const endpointSession = this.#current;
    this.#expected = '';
    this.#peerReady = true;
    this.#step(endpointSession, async () => {
      await endpointSession.complete(packet);
      if (!this.#isCurrent(endpointSession)) return;
      this.#keys(endpointSession);
      this.#establish(endpointSession);
    });
  }

  // Alerts can only make this side stricter: unsupported is no session for
  // an initiator, waiting for an answer or told its confirm came too late;
  // limit is a normal close, the rest a failure
  #alert(packet) {
    if (!this.#isEngaged()) return;
    const code = readAlert(packet);
    if (code === null) return void this.#fail('EHANDSHAKE', false);
    if (code === 'limit') {
      this.#closing = true;
      this.#stop();
      this.#discard();
      return void this.#channel.close('Closed by an alert of the client');
    }
    const failureCode = ALERT_CODES[code];
    const isInitiator = this.#role === 'initiator';
    const isUnsupported = failureCode === 'EPROTECTION';
    if (isUnsupported && isInitiator) return void this.#unavailable(false);
    this.#fail(isUnsupported ? 'EHANDSHAKE' : failureCode, false);
  }
}

// rtc.js

const RTC_PROTOCOL = 'metacom:rtc';
const RTC_VERSION = 1;
const RTC_TIMEOUT_MS = 10000;
const RTC_MAX_CANDIDATES = 256;
const RTC_RETIRED_LIMIT = 256;
const SDP_MID = 'a=mid:';
// Firefox takes the name in any case, after separators and without its colon
const SDP_CANDIDATE = /^a=[ \t:]*candidate/gim;

// Finished generations are ignored, the oldest is forgotten over the limit
const retireRtcGeneration = (retired, generation) => {
  retired.add(generation);
  if (retired.size <= RTC_RETIRED_LIMIT) return;
  retired.delete(retired.values().next().value);
};

// Candidates in a description count with those sent one by one
const countCandidates = (attempt, count) => {
  attempt.received += count;
  if (attempt.received <= RTC_MAX_CANDIDATES) return;
  throw new Error('RTC ICE candidate limit exceeded');
};

const mediaError = () => {
  throw new Error('Invalid RTC media');
};

// Kinds of the sections by mid, and how many sections carry media: one
// without a mid, or with that of another, is only in the count
const sdpMedia = (sdp) => {
  const kinds = new Map();
  let count = 0;
  let section = '';
  const lines = sdp.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.startsWith('m=')) {
      section = split(line.slice(2), ' ')[0];
      if (section !== 'application') count++;
    } else if (section && line.startsWith(SDP_MID)) {
      const mid = line.slice(SDP_MID.length);
      kinds.set(mid, section);
      section = '';
    }
  }
  return { kinds, count };
};

const kindBySlot = (media) => {
  const kinds = new Map();
  for (let i = 0; i < media.length; i++) {
    const item = media[i];
    kinds.set(item.slot, item.kind);
  }
  return kinds;
};

const assertRtcMedia = (media, offered, sdp) => {
  const { kinds: remote, count } = sdpMedia(sdp);
  // Every media section belongs to a slot, a data-only link has none
  if (count !== media.length) mediaError();
  const missing = offered === undefined || offered === null;
  if (!media.length && missing) return;
  const record = !missing && typeof offered === 'object';
  const list = Array.isArray(offered);
  if (!media.length || !record || list) mediaError();
  const mids = Object.keys(offered);
  if (mids.length !== media.length) mediaError();
  const local = kindBySlot(media);
  const seen = new Set();
  for (let i = 0; i < mids.length; i++) {
    const mid = mids[i];
    const slot = offered[mid];
    const expected = local.get(slot);
    const duplicate = seen.has(slot);
    const matched = remote.get(mid) === expected;
    if (!expected || duplicate || !matched) mediaError();
    seen.add(slot);
  }
};

const readMediaOffer = (attempt, offered, sdp) => {
  assertRtcMedia(attempt.media, offered, sdp);
  if (!offered) return;
  const mids = Object.keys(offered);
  for (let i = 0; i < mids.length; i++) {
    const mid = mids[i];
    attempt.slots.set(mid, offered[mid]);
  }
};

const preferredCodecs = (kind, codecs) => {
  const names = codecs?.[kind];
  if (!names?.length) return null;
  const factory = globalThis.RTCRtpSender;
  const capabilities = factory?.getCapabilities?.(kind);
  const available = capabilities?.codecs;
  if (!available?.length) return null;
  const selected = [];
  for (let i = 0; i < names.length; i++) {
    const mime = names[i];
    for (let j = 0; j < available.length; j++) {
      const codec = available[j];
      if (codec.mimeType === mime) selected.push(codec);
    }
  }
  return selected.length ? selected : null;
};

const applyCodecs = (transceiver, kind, codecs) => {
  if (typeof transceiver.setCodecPreferences !== 'function') return;
  const selected = preferredCodecs(kind, codecs);
  if (!selected) return;
  transceiver.setCodecPreferences(selected);
};

// One negotiation generation owns all its listeners and asynchronous work.
class RtcConnection extends Emitter {
  #attempt = null;
  #retired = new Set();
  #tracks = new Map();

  get peerConnection() {
    return this.#attempt?.pc ?? null;
  }

  // Certificate fingerprints of both descriptions and the selected ICE route,
  // known once the data channel is open. 'facts' follows a route change
  get facts() {
    const attempt = this.#attempt;
    if (!attempt?.ready) return { fingerprints: null, route: 'unknown' };
    const { localDescription, remoteDescription } = attempt.pc;
    const fingerprints = sdpFingerprints(localDescription, remoteDescription);
    return { fingerprints, route: attempt.route };
  }

  async setTrack(slot, track) {
    this.#tracks.set(slot, track);
    const sender = this.#attempt?.senders.get(slot);
    if (sender) await sender.replaceTrack(track);
  }

  sender(slot) {
    return this.#attempt?.senders.get(slot) ?? null;
  }

  receiver(slot) {
    return this.#attempt?.receivers.get(slot) ?? null;
  }

  open(options) {
    if (this.#attempt) return this.#attempt.promise;
    const { RTCPeerConnection: PeerConnection } = globalThis;
    if (!PeerConnection) {
      return Promise.reject(new Error('WebRTC is unavailable in this context'));
    }
    const { localId, peerId, role, signaling } = options ?? {};
    const validRole = role === 'offerer' || role === 'answerer';
    if (!localId || !peerId || localId === peerId || !validRole) {
      return Promise.reject(new TypeError('Invalid RTC peer identity or role'));
    }
    if (!signaling?.send || !signaling?.subscribe) {
      return Promise.reject(new TypeError('RTC signaling adapter is required'));
    }
    const pc = new PeerConnection(options.configuration);
    const media = options.media ?? [];
    const codecs = options.codecs ?? null;
    const attempt = {
      pc,
      options,
      channel: null,
      listeners: [],
      candidates: [],
      // All candidates of the peer, added or waiting for its description
      received: 0,
      generation: role === 'offerer' ? generateUUID() : null,
      remote: false,
      description: false,
      ready: false,
      route: 'unknown',
      unsubscribe: null,
      timer: null,
      serial: Promise.resolve(),
      media,
      codecs,
      slots: new Map(),
      senders: new Map(),
      receivers: new Map(),
    };
    attempt.promise = new Promise((resolve, reject) => {
      attempt.resolve = resolve;
      attempt.reject = reject;
    });
    this.#attempt = attempt;
    const fail = (error) => this.#finish(attempt, error);
    const listen = (target, name, handler) => {
      target.addEventListener(name, handler);
      attempt.listeners.push(() => target.removeEventListener(name, handler));
    };
    attempt.listen = listen;
    listen(pc, 'icecandidate', ({ candidate }) => {
      if (!candidate || !attempt.generation) return;
      const value = candidate.toJSON ? candidate.toJSON() : candidate;
      this.#send(attempt, { candidate: value }).catch(fail);
    });
    const onState = () => {
      const states = [pc.connectionState, pc.iceConnectionState];
      if (states.includes('failed') || states.includes('closed')) {
        fail(new Error('RTC connection failed'));
      }
    };
    listen(pc, 'connectionstatechange', onState);
    listen(pc, 'iceconnectionstatechange', onState);
    listen(pc, 'datachannel', ({ channel }) => {
      if (role !== 'answerer' || attempt.channel) {
        channel.close();
        return void fail(new Error('Unexpected RTC data channel'));
      }
      this.#channel(attempt, channel);
    });
    listen(pc, 'track', (event) => {
      const mid = event.transceiver?.mid;
      if (typeof mid !== 'string' || !mid) return;
      const slot = attempt.slots.get(mid);
      if (!slot) return;
      const { track } = event;
      this.emit('track', { slot, track });
    });
    try {
      attempt.unsubscribe = signaling.subscribe((message) => {
        attempt.serial = attempt.serial
          .then(() => this.#receive(attempt, message))
          .catch(fail);
      });
      if (typeof attempt.unsubscribe !== 'function') {
        throw new TypeError(
          'RTC subscribe must return an unsubscribe function',
        );
      }
      attempt.timer = setTimeout(() => {
        fail(new Error('RTC handshake timeout'));
      }, options.handshakeTimeout ?? RTC_TIMEOUT_MS);
      if (role === 'offerer') {
        this.#channel(
          attempt,
          pc.createDataChannel('metacom', { ordered: true }),
        );
        const slots = attempt.media;
        for (let i = 0; i < slots.length; i++) {
          const kind = slots[i].kind;
          const transceiver = pc.addTransceiver(kind, {
            direction: 'sendrecv',
          });
          applyCodecs(transceiver, kind, attempt.codecs);
        }
        const createOffer = () => pc.createOffer();
        this.#describe(attempt, createOffer).catch(fail);
      }
    } catch (error) {
      fail(error);
    }
    return attempt.promise;
  }

  async #send(attempt, body) {
    if (this.#attempt !== attempt) return;
    const { localId: source, peerId: target, signaling } = attempt.options;
    const { generation } = attempt;
    const protocol = RTC_PROTOCOL;
    const version = RTC_VERSION;
    const envelope = { protocol, version, source, target, generation };
    await signaling.send({ ...envelope, ...body });
  }

  async #applyTrack(sender, slot) {
    const track = this.#tracks.get(slot);
    if (track) await sender.replaceTrack(track);
  }

  async #offerMedia(attempt) {
    const transceivers = attempt.pc.getTransceivers();
    const slots = attempt.media;
    const named = {};
    for (let i = 0; i < slots.length; i++) {
      const transceiver = transceivers[i];
      const { mid, sender, receiver } = transceiver;
      const slot = slots[i].slot;
      named[mid] = slot;
      attempt.slots.set(mid, slot);
      attempt.senders.set(slot, sender);
      attempt.receivers.set(slot, receiver);
      await this.#applyTrack(sender, slot);
    }
    return named;
  }

  async #answerMedia(attempt) {
    const transceivers = attempt.pc.getTransceivers();
    const kinds = kindBySlot(attempt.media);
    for (let i = 0; i < transceivers.length; i++) {
      const transceiver = transceivers[i];
      const slot = attempt.slots.get(transceiver.mid);
      if (!slot) continue;
      const kind = kinds.get(slot);
      transceiver.direction = 'sendrecv';
      applyCodecs(transceiver, kind, attempt.codecs);
      attempt.senders.set(slot, transceiver.sender);
      attempt.receivers.set(slot, transceiver.receiver);
      await this.#applyTrack(transceiver.sender, slot);
    }
  }

  // Offer or answer: the peer gets only type and sdp of local description
  async #describe(attempt, create) {
    const description = await create();
    if (this.#attempt !== attempt) return;
    const { pc } = attempt;
    await pc.setLocalDescription(description);
    if (this.#attempt !== attempt) return;
    const { type, sdp } = pc.localDescription;
    const message = { description: { type, sdp } };
    if (type === 'offer' && attempt.media.length) {
      message.media = await this.#offerMedia(attempt);
      if (this.#attempt !== attempt) return;
    }
    await this.#send(attempt, message);
  }

  async #receive(attempt, message) {
    if (this.#attempt !== attempt || !message) return;
    const { protocol, version, source, target, generation } = message;
    const { localId, peerId, role } = attempt.options;
    if (protocol !== RTC_PROTOCOL || source !== peerId || target !== localId) {
      return;
    }
    const badVersion = version !== RTC_VERSION;
    const badGeneration = !isId(generation);
    if (badVersion || badGeneration) {
      throw new Error('Invalid RTC signaling envelope');
    }
    if (this.#retired.has(generation)) return;
    if (attempt.generation && attempt.generation !== generation) return;
    const { description, candidate } = message;
    if (!!description === (candidate !== undefined)) {
      throw new Error('Invalid RTC signaling payload');
    }
    if (description) {
      const type = role === 'answerer' ? 'offer' : 'answer';
      if (description.type !== type || typeof description.sdp !== 'string') {
        throw new Error('Invalid RTC description');
      }
      if (attempt.description) return;
      attempt.description = true;
      attempt.generation = generation;
      const inside = description.sdp.match(SDP_CANDIDATE);
      if (inside) countCandidates(attempt, inside.length);
      if (role === 'answerer') {
        readMediaOffer(attempt, message.media, description.sdp);
      }
      await attempt.pc.setRemoteDescription(description);
      if (this.#attempt !== attempt) return;
      attempt.remote = true;
      const candidates = attempt.candidates;
      for (let i = 0; i < candidates.length; i++) {
        await attempt.pc.addIceCandidate(candidates[i]);
      }
      attempt.candidates = [];
      if (role === 'answerer') {
        if (attempt.media.length) await this.#answerMedia(attempt);
        if (this.#attempt !== attempt) return;
        const createAnswer = () => attempt.pc.createAnswer();
        await this.#describe(attempt, createAnswer);
      }
      return;
    }
    if (!candidate || typeof candidate.candidate !== 'string') {
      throw new Error('Invalid RTC ICE candidate');
    }
    if (!attempt.generation) attempt.generation = generation;
    countCandidates(attempt, 1);
    if (attempt.remote) await attempt.pc.addIceCandidate(candidate);
    else attempt.candidates.push(candidate);
  }

  #channel(attempt, channel) {
    const retransmits = channel.maxRetransmits !== null;
    const packetLife = channel.maxPacketLifeTime !== null;
    const unordered = !channel.ordered;
    const unreliable = retransmits || packetLife || unordered;
    if (unreliable || channel.label !== 'metacom') {
      channel.close();
      return void this.#finish(
        attempt,
        new Error('Reliable ordered RTC channel required'),
      );
    }
    attempt.channel = channel;
    channel.binaryType = 'arraybuffer';
    const ready = () => {
      if (this.#attempt !== attempt || attempt.ready) return;
      attempt.ready = true;
      clearTimeout(attempt.timer);
      this.#watchRoute(attempt);
      attempt.resolve(channel);
    };
    attempt.listen(channel, 'open', ready);
    attempt.listen(channel, 'close', () => {
      this.#finish(attempt, new Error('RTC channel closed'));
    });
    attempt.listen(channel, 'error', () => {
      this.#finish(attempt, new Error('RTC channel error'));
    });
    if (channel.readyState === 'open') ready();
  }

  // Selected pair is read from statistics, again when ICE changes it
  #watchRoute(attempt) {
    const refresh = () => {
      this.#refreshRoute(attempt).catch(() =>
        this.#setRoute(attempt, 'unknown'),
      );
    };
    const iceTransport = attempt.pc.sctp?.transport?.iceTransport;
    const change = 'selectedcandidatepairchange';
    if (iceTransport) attempt.listen(iceTransport, change, refresh);
    refresh();
  }

  async #refreshRoute(attempt) {
    const stats = await attempt.pc.getStats();
    this.#setRoute(attempt, routeFromStats(stats));
  }

  #setRoute(attempt, route) {
    const isCurrent = this.#attempt === attempt;
    if (!isCurrent || attempt.route === route) return;
    attempt.route = route;
    this.emit('facts');
  }

  #finish(attempt, error) {
    if (this.#attempt !== attempt) return;
    this.#attempt = null;
    clearTimeout(attempt.timer);
    const listeners = attempt.listeners;
    for (let i = 0; i < listeners.length; i++) listeners[i]();
    if (typeof attempt.unsubscribe === 'function') attempt.unsubscribe();
    if (attempt.generation) {
      retireRtcGeneration(this.#retired, attempt.generation);
    }
    attempt.candidates = [];
    attempt.channel?.close();
    attempt.pc.close();
    if (!attempt.ready) attempt.reject(error);
    this.emit('close', error);
  }

  close() {
    if (this.#attempt) {
      this.#finish(this.#attempt, new Error('RTC connection closed'));
    }
  }
}

// rtc-channel.js

// Header: magic 'MC', version, kind (0 text, 1 binary), then uint32
// message id, message length, and fragment offset, big-endian
const RTC_HEADER_BYTES = 16;
const RTC_FRAME_MAGIC_M = 0x4d;
const RTC_FRAME_MAGIC_C = 0x43;
const RTC_FRAME_VERSION = 1;
const RTC_FRAME_BYTES = 16384;
const RTC_MESSAGE_BYTES = 16 * 1024 * 1024;
const RTC_QUEUE_BYTES = 32 * 1024 * 1024;
const RTC_HIGH_WATER_BYTES = 256 * 1024;
const RTC_FRAGMENT_LIMIT = 4096;
const RTC_ASSEMBLY_TIMEOUT_MS = 10 * 1000;
// A message goes on while each assembly timeout brings so much of it
const RTC_PROGRESS_BYTES = 64 * 1024;
const RTC_MESSAGE_LIMIT = 'RTC message limit exceeded';
const RTC_DECODER = new TextDecoder('utf-8', { fatal: true });

const rtcBytes = (data) => {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  throw new TypeError('RTC data must be text or binary');
};

const rtcPositive = (value, name) => {
  if (Number.isSafeInteger(value) && value > 0) return;
  throw new RangeError(`Invalid RTC ${name}`);
};

// Typed array stores keep the low byte of each shifted value
const writeUint32 = (bytes, offset, value) => {
  bytes[offset] = value >>> 24;
  bytes[offset + 1] = value >>> 16;
  bytes[offset + 2] = value >>> 8;
  bytes[offset + 3] = value;
};

const readUint32 = (bytes, offset) => {
  const first = bytes[offset] * 0x1000000;
  const second = bytes[offset + 1] << 16;
  const third = bytes[offset + 2] << 8;
  return first + (second | third | bytes[offset + 3]);
};

const writeHeader = (frame, kind, id, length, offset) => {
  frame[0] = RTC_FRAME_MAGIC_M;
  frame[1] = RTC_FRAME_MAGIC_C;
  frame[2] = RTC_FRAME_VERSION;
  frame[3] = kind;
  writeUint32(frame, 4, id);
  writeUint32(frame, 8, length);
  writeUint32(frame, 12, offset);
};

// Text that surely fits one fragment is encoded right after the header
const textFrame = (text) => {
  const frame = new Uint8Array(RTC_HEADER_BYTES + text.length * 3);
  const body = frame.subarray(RTC_HEADER_BYTES);
  const { written } = TEXT_ENCODER.encodeInto(text, body);
  return frame.subarray(0, RTC_HEADER_BYTES + written);
};

const splitFrames = (payload, capacity, count) => {
  const frames = new Array(count);
  for (let index = 0; index < count; index++) {
    const offset = index * capacity;
    const part = payload.subarray(offset, offset + capacity);
    const frame = new Uint8Array(RTC_HEADER_BYTES + part.length);
    frame.set(part, RTC_HEADER_BYTES);
    frames[index] = frame;
  }
  return frames;
};

// Binary envelopes preserve message boundaries across fragmentation.
class RtcChannelEndpoint extends Emitter {
  #channel;
  #options;
  #queue = new Fifo();
  #bytes = 0;
  #sequence = 0;
  #received = 0;
  #assembly = null;
  #waiters = new Waiters();
  #listeners = [];
  #messageLimit = null;
  closed = false;

  constructor(channel, options = {}) {
    super();
    const messageBytes = options.maxMessageBytes ?? RTC_MESSAGE_BYTES;
    const queueBytes = options.maxQueueBytes ?? RTC_QUEUE_BYTES;
    const highWater = options.highWaterBytes ?? RTC_HIGH_WATER_BYTES;
    const fragments = options.maxFragments ?? RTC_FRAGMENT_LIMIT;
    const timeout = options.assemblyTimeout ?? RTC_ASSEMBLY_TIMEOUT_MS;
    const negotiated = options.maxMessageSize || RTC_FRAME_BYTES;
    const frameBytes = Math.min(negotiated, RTC_FRAME_BYTES);
    const limits = {
      messageBytes,
      queueBytes,
      highWater,
      fragments,
      timeout,
      frameBytes,
    };
    const names = Object.keys(limits);
    for (let i = 0; i < names.length; i++) {
      rtcPositive(limits[names[i]], names[i]);
    }
    if (frameBytes <= RTC_HEADER_BYTES || frameBytes > highWater) {
      throw new RangeError('RTC frame size exceeds buffer or header limit');
    }
    this.#channel = channel;
    this.#options = limits;
    channel.binaryType = 'arraybuffer';
    channel.bufferedAmountLowThreshold = Math.min(
      Math.floor(highWater / 2),
      highWater - frameBytes,
    );
    const listen = (name, listener) => {
      channel.addEventListener(name, listener);
      this.#listeners.push(() => channel.removeEventListener(name, listener));
    };
    listen('bufferedamountlow', () => this.#flush());
    listen('close', () => this.close(new Error('RTC channel closed')));
    listen('error', () => this.close(new Error('RTC channel error')));
    listen('message', ({ data }) => {
      try {
        this.#receive(data);
      } catch (error) {
        this.close(error);
      }
    });
  }

  // Bytes a message may have by whether it is binary, asked when the first
  // fragment of one arrives. maxMessageBytes applies to every message as well
  limitMessages(limit) {
    this.#messageLimit = limit;
  }

  write(data) {
    if (this.closed || this.#channel.readyState !== 'open') {
      throw new Error('RTC channel is not connected');
    }
    const capacity = this.#options.frameBytes - RTC_HEADER_BYTES;
    const isText = typeof data === 'string';
    const isShortText = isText && data.length * 3 <= capacity;
    if (isShortText) {
      const frame = textFrame(data);
      this.#checkMessage(frame.length - RTC_HEADER_BYTES, 1);
      return this.#enqueue([frame], 0);
    }
    const payload = isText ? TEXT_ENCODER.encode(data) : rtcBytes(data);
    const count = Math.max(1, Math.ceil(payload.length / capacity));
    this.#checkMessage(payload.length, count);
    const frames = splitFrames(payload, capacity, count);
    return this.#enqueue(frames, isText ? 0 : 1);
  }

  #checkMessage(length, count) {
    const { messageBytes, fragments } = this.#options;
    if (length <= messageBytes && count <= fragments) return;
    throw new RangeError(RTC_MESSAGE_LIMIT);
  }

  // Headers are written once the message gets its id
  #enqueue(frames, kind) {
    let size = 0;
    for (let i = 0; i < frames.length; i++) size += frames[i].length;
    if (this.#bytes + size > this.#options.queueBytes) {
      throw new RangeError('RTC send queue overflow');
    }
    this.#sequence = (this.#sequence % 0xffffffff) + 1;
    const id = this.#sequence;
    const length = size - frames.length * RTC_HEADER_BYTES;
    let offset = 0;
    for (let i = 0; i < frames.length; i++) {
      const frame = frames[i];
      writeHeader(frame, kind, id, length, offset);
      offset += frame.length - RTC_HEADER_BYTES;
      this.#queue.push(frame);
    }
    this.#bytes += size;
    this.#flush();
    if (this.closed) throw new Error('RTC send failed');
    return this.#writable();
  }

  #writable() {
    const idle = this.#queue.length === 0;
    const below = this.#channel.bufferedAmount < this.#options.highWater;
    return idle && below;
  }

  #flush() {
    if (this.closed) return;
    const { highWater } = this.#options;
    try {
      while (this.#queue.length > 0) {
        const frame = this.#queue.at(0);
        if (this.#channel.bufferedAmount + frame.length > highWater) break;
        this.#channel.send(frame);
        this.#queue.shift();
        this.#bytes -= frame.length;
      }
    } catch (error) {
      return void this.close(error);
    }
    if (this.#writable()) this.#waiters.release();
  }

  drain() {
    if (this.closed || this.#writable()) return Promise.resolve();
    return this.#waiters.wait();
  }

  #receive(data) {
    if (this.closed) return;
    const frame = rtcBytes(data);
    const { messageBytes, fragments, frameBytes } = this.#options;
    const tooShort = frame.length < RTC_HEADER_BYTES;
    const tooLong = frame.length > frameBytes;
    const magicM = frame[0] === RTC_FRAME_MAGIC_M;
    const magicC = frame[1] === RTC_FRAME_MAGIC_C;
    const version = frame[2] === RTC_FRAME_VERSION;
    const kind = frame[3];
    if (tooShort || tooLong || !magicM || !magicC || !version || kind > 1) {
      throw new Error('Invalid RTC frame');
    }
    const id = readUint32(frame, 4);
    const length = readUint32(frame, 8);
    const offset = readUint32(frame, 12);
    const payload = frame.subarray(RTC_HEADER_BYTES);
    const missingId = id === 0;
    const overMessage = length > messageBytes;
    const pastEnd = payload.length + offset > length;
    const emptyPayload = length > 0 && payload.length === 0;
    if (missingId || overMessage || pastEnd || emptyPayload) {
      throw new Error('Invalid RTC fragment size');
    }
    let assembly = this.#assembly;
    if (!assembly) {
      const expected = (this.#received % 0xffffffff) + 1;
      if (offset !== 0 || id !== expected) {
        throw new Error('Invalid RTC message order');
      }
      const limit = this.#messageLimit?.(kind === 1) ?? messageBytes;
      if (length > limit) throw new RangeError(RTC_MESSAGE_LIMIT);
      const isWhole = payload.length === length;
      if (isWhole) return void this.#deliver(id, kind, payload);
      const buffer = new Uint8Array(length);
      const timer = null;
      assembly = { id, length, kind, buffer, offset: 0, count: 0, timer };
      this.#assembly = assembly;
      this.#watchAssembly(0);
    }
    const idMismatch = assembly.id !== id;
    const lengthMismatch = assembly.length !== length;
    const kindMismatch = assembly.kind !== kind;
    const offsetMismatch = assembly.offset !== offset;
    const mismatch =
      idMismatch || lengthMismatch || kindMismatch || offsetMismatch;
    if (mismatch) throw new Error('Invalid RTC fragment order');
    assembly.count += 1;
    if (assembly.count > fragments) {
      throw new Error('Invalid RTC fragment order');
    }
    assembly.buffer.set(payload, offset);
    assembly.offset += payload.length;
    if (assembly.offset !== length) return;
    clearTimeout(assembly.timer);
    this.#assembly = null;
    this.#deliver(id, kind, assembly.buffer);
  }

  #watchAssembly(mark) {
    const assembly = this.#assembly;
    assembly.timer = setTimeout(() => {
      const { offset } = assembly;
      const isMoving = offset - mark >= RTC_PROGRESS_BYTES;
      if (isMoving) return void this.#watchAssembly(offset);
      this.close(new Error('RTC assembly timeout'));
    }, this.#options.timeout);
  }

  #deliver(id, kind, payload) {
    this.#received = id;
    const message = kind === 0 ? RTC_DECODER.decode(payload) : payload;
    this.emit('message', message);
  }

  close(error = null) {
    if (this.closed) return;
    this.closed = true;
    const listeners = this.#listeners;
    for (let i = 0; i < listeners.length; i++) listeners[i]();
    this.#listeners = [];
    if (this.#assembly) clearTimeout(this.#assembly.timer);
    this.#assembly = null;
    this.#queue = new Fifo();
    this.#bytes = 0;
    this.#waiters.release();
    this.#channel.close();
    this.emit('close', error);
  }
}

// client.js

const { WebSocket } = globalThis;

const PING_INTERVAL_MS = 20 * 1000;
const PONG_TIMEOUT_MS = 5 * 1000;
const HANDSHAKE_TIMEOUT_MS = 5 * 1000;
const BUFFER_HIGH_WATER_BYTES = 1024 * 1024;
const DRAIN_INTERVAL_MS = 10;

// Origin of the URL the application opened, the audience of its session
const urlOrigin = (url) => {
  try {
    const { origin } = new URL(url, globalThis.location?.href);
    return origin === 'null' ? '' : origin;
  } catch {
    return '';
  }
};

class ClientTransport extends Emitter {
  active = false;
  // False for a link that carries one exchange per request, like HTTP
  duplex = true;

  constructor(url) {
    super();
    this.url = url;
  }

  static create(url) {
    return new this(url);
  }

  send(packet) {
    this.write(JSON.stringify(packet));
  }

  // Tells the callee that nobody waits for the call any more, no reply
  cancel(id) {
    this.send({ type: 'cancel', id });
  }

  // Links this transport uses from this side outward, as far as it knows.
  // A transport that does not override it is described as unknown
  // eslint-disable-next-line class-methods-use-this
  hops() {
    return [unknownHop()];
  }

  // Endpoint a session of this connection is meant for
  audience() {
    return urlOrigin(this.url);
  }

  // Endpoint state when another context negotiates for this connection,
  // like the worker of a tab; null when the connection negotiates itself
  // eslint-disable-next-line class-methods-use-this
  endpoint() {
    return null;
  }

  // eslint-disable-next-line class-methods-use-this
  drain() {
    return Promise.resolve();
  }

  // eslint-disable-next-line class-methods-use-this
  announce() {}
  // eslint-disable-next-line class-methods-use-this
  online() {}
  // eslint-disable-next-line class-methods-use-this
  offline() {}
}

class ClientWsTransport extends ClientTransport {
  #socket = null;
  #opening = null;
  #listeners = null;
  #abandon = null;
  #closeTimer = null;

  // Every event is checked against the current socket: one that was let go,
  // which a browser can not terminate, may still report late
  open() {
    if (this.active) return Promise.resolve();
    if (this.#opening) return this.#opening;
    const opening = new Promise((resolve, reject) => {
      const socket = new WebSocket(this.url);
      socket.binaryType = 'arraybuffer';
      this.#socket = socket;
      const isCurrent = () => this.#socket === socket;
      const onMessage = ({ data }) => {
        if (isCurrent()) this.emit('message', data);
      };
      const rejectOpen = () => {
        if (!isCurrent() || !this.#opening) return;
        this.#opening = null;
        this.#abandon = null;
        this.#release();
        reject(new Error('Connection closed'));
        // Node.js 22 reports a refused handshake with error and no close.
        // close() in that turn re-enters and overflows the stack.
        if (socket.readyState !== WebSocket.CONNECTING) return;
        queueMicrotask(() => {
          if (socket.readyState === WebSocket.CONNECTING) socket.close();
        });
      };
      const onClose = (event) => {
        if (!isCurrent()) return;
        if (this.#opening) return void rejectOpen();
        this.#closed(event);
      };
      const onOpen = () => {
        if (!isCurrent() || !this.#opening) return;
        this.active = true;
        this.#opening = null;
        this.#abandon = null;
        this.emit('open');
        resolve();
      };
      const listeners = {
        open: onOpen,
        close: onClose,
        error: rejectOpen,
        message: onMessage,
      };
      this.#listeners = listeners;
      this.#abandon = rejectOpen;
      for (const [type, listener] of Object.entries(listeners)) {
        socket.addEventListener(type, listener);
      }
    });
    this.#opening = opening;
    return opening;
  }

  // The socket is gone, by its close event or by the close bound: it is let
  // go and the close is reported once
  #closed(event) {
    clearTimeout(this.#closeTimer);
    this.#closeTimer = null;
    this.#release();
    if (!this.active) return;
    this.active = false;
    this.emit('close', event);
  }

  // The socket is let go: it reaches this transport no more
  #release() {
    const socket = this.#socket;
    const listeners = this.#listeners;
    this.#socket = null;
    this.#listeners = null;
    if (!socket || !listeners) return;
    for (const [type, listener] of Object.entries(listeners)) {
      socket.removeEventListener(type, listener);
    }
  }

  hops() {
    return [urlHop('websocket', this.url, platformCertifies())];
  }

  // A connecting socket is dropped and its open rejects. An open one sends
  // its close frame; a peer that does not answer within the bound, which
  // Node.js does not time out, is let go then
  close() {
    if (this.#abandon) return void this.#abandon();
    if (!this.active || this.#closeTimer) return;
    const socket = this.#socket;
    const expire = () => {
      if (this.#socket === socket) this.#closed();
    };
    this.#closeTimer = setTimeout(expire, CLOSE_TIMEOUT_MS);
    socket.close();
  }

  write(data) {
    const socket = this.#socket;
    if (socket?.readyState !== WebSocket.OPEN) throw new Error('Not connected');
    socket.send(data);
    return socket.bufferedAmount < BUFFER_HIGH_WATER_BYTES;
  }

  // Browser WebSocket has no drain event, bufferedAmount is polled
  async drain() {
    const socket = this.#socket;
    while (socket?.readyState === WebSocket.OPEN) {
      if (socket.bufferedAmount < BUFFER_HIGH_WATER_BYTES) return;
      await delay(DRAIN_INTERVAL_MS);
    }
    throw new Error('Connection closed');
  }
}

class ClientHttpTransport extends ClientTransport {
  duplex = false;
  #requests = new Map();

  async open() {
    if (this.active) return;
    this.active = true;
    this.emit('open');
  }

  hops() {
    return [urlHop('http', this.url, platformCertifies())];
  }

  close() {
    if (!this.active) return;
    this.active = false;
    for (const controller of this.#requests.values()) controller.abort();
    this.#requests.clear();
    this.emit('close');
  }

  // One call is one request: a cancel packet aborts the request of the call
  write(data) {
    const request = jsonParse(data);
    const id = request?.id ?? '';
    if (request?.type === 'cancel') return void this.#requests.get(id)?.abort();
    this.#post(id, data);
  }

  async #post(id, data) {
    const headers = { 'Content-Type': 'application/json' };
    const controller = new AbortController();
    const { signal } = controller;
    // A redirect would post the call to a host that `protection` does not name
    const redirect = 'error';
    const options = { method: 'POST', headers, body: data, signal, redirect };
    this.#requests.set(id, controller);
    try {
      const response = await fetch(this.url, options);
      const type = response.headers.get('Content-Type') ?? '';
      if (type.startsWith('application/json')) {
        const packet = await response.text();
        return void this.emit('message', packet);
      }
      const message = response.statusText || 'Invalid response';
      const code = response.ok ? 502 : response.status;
      this.#reply(id, { message, code });
    } catch (error) {
      if (signal.aborted) return;
      this.#reply(id, { message: error.message, code: 503 });
    } finally {
      if (this.#requests.get(id) === controller) this.#requests.delete(id);
    }
  }

  #reply(id, error) {
    const packet = { type: 'callback', id, error };
    this.emit('message', JSON.stringify(packet));
  }
}

class ClientRtcTransport extends ClientTransport {
  #connection = new RtcConnection();
  #endpoint = null;
  #opening = null;
  #cycle = 0;
  #peerId = '';
  #messageLimit = null;

  constructor(url) {
    super(url);
    this.#connection.on('close', (error) => this.#release(error));
    this.#connection.on('facts', () => this.emit('protection'));
  }

  hops() {
    return [webrtcHop(this.#peerId, this.#connection.facts)];
  }

  audience() {
    return `rtc:${this.#peerId}`;
  }

  // Limit in bytes for each message, see RtcChannelEndpoint.limitMessages
  limitMessages(limit) {
    this.#messageLimit = limit;
  }

  open(options = {}) {
    if (this.active) return Promise.resolve();
    if (this.#opening) return this.#opening;
    this.#peerId = options.rtc?.peerId ?? this.#peerId;
    const cycle = ++this.#cycle;
    const connecting = this.#connection.open(options.rtc);
    this.#opening = this.#connect(connecting, options.rtc, cycle);
    return this.#opening;
  }

  // Release during the handshake starts a new cycle and drops this one
  async #connect(connecting, rtc, cycle) {
    try {
      const channel = await connecting;
      if (cycle !== this.#cycle) throw new Error('RTC connection closed');
      const { sctp } = this.#connection.peerConnection;
      const maxMessageSize = sctp?.maxMessageSize;
      const endpointOptions = { ...rtc, maxMessageSize };
      const endpoint = new RtcChannelEndpoint(channel, endpointOptions);
      this.#endpoint = endpoint;
      endpoint.limitMessages(this.#messageLimit);
      endpoint.on('message', (data) => this.emit('message', data));
      endpoint.on('close', (error) => {
        this.#release(error);
        this.#connection.close();
      });
      this.active = true;
      this.emit('open');
    } catch (error) {
      // A later open() already owns the connection
      if (cycle === this.#cycle) this.#connection.close();
      throw error;
    } finally {
      if (cycle === this.#cycle) this.#opening = null;
    }
  }

  #release(error) {
    if (!this.active && !this.#opening) return;
    this.#cycle++;
    this.#opening = null;
    this.active = false;
    const endpoint = this.#endpoint;
    this.#endpoint = null;
    endpoint?.close();
    this.emit('close', error);
  }

  close() {
    this.#connection.close();
    this.#release();
  }

  write(data) {
    if (!this.active) throw new Error('RTC transport is not connected');
    return this.#endpoint.write(data);
  }

  async drain() {
    const endpoint = this.#endpoint;
    if (!endpoint) throw new Error('RTC transport is not connected');
    await endpoint.drain();
    if (endpoint.closed) throw new Error('RTC channel closed');
  }

  announce(id) {
    this.send({ type: 'metacom:stream', id });
  }
}

class ClientEventTransport extends ClientTransport {
  static instance = null;

  #id = generateUUID();
  #port = null;
  #worker = null;
  #container = null;
  #instance = '';
  #upstream = null;
  #opening = null;
  #handshake = null;
  #pingTimer = null;
  #pongTimer = null;
  #pingInterval = PING_INTERVAL_MS;
  #pongTimeout = PONG_TIMEOUT_MS;
  #handshakeTimeout = HANDSHAKE_TIMEOUT_MS;
  #handlers = null;
  #unwatch = null;

  static getInstance(url) {
    if (ClientEventTransport.instance) {
      return ClientEventTransport.instance;
    }
    const transport = new ClientEventTransport(url);
    ClientEventTransport.instance = transport;
    return transport;
  }

  static create(url) {
    return ClientEventTransport.getInstance(url);
  }

  constructor(url) {
    super(url);
    const onMessage = ({ data }) => {
      if (data?.type === 'metacom:reset') this.#drop();
    };
    // First claim reports the worker this tab is already connected to
    const onControllerChange = () => {
      const { controller } = this.#container;
      if (!controller || controller === this.#worker) return;
      this.#worker = controller;
      this.#drop();
    };
    const onPageHide = () => {
      this.#disconnect();
      this.#drop();
    };
    this.#handlers = { onMessage, onControllerChange, onPageHide };
  }

  async open(options = {}) {
    if (this.active) return;
    if (this.#opening) {
      await this.#opening;
      return;
    }
    this.#configure(options);
    if (!this.#worker) throw new Error('Service Worker not provided');
    this.#opening = this.#connect(options.callTimeout);
    try {
      await this.#opening;
    } finally {
      this.#opening = null;
    }
  }

  #configure(options) {
    const { pingInterval, pongTimeout, handshakeTimeout } = options;
    if (pingInterval) this.#pingInterval = pingInterval;
    if (pongTimeout) this.#pongTimeout = pongTimeout;
    if (handshakeTimeout) this.#handshakeTimeout = handshakeTimeout;
    const container = options.container ?? globalThis.navigator?.serviceWorker;
    this.#container = container ?? null;
    const worker = this.#worker ?? options.worker ?? null;
    const isStale = worker !== null && worker.state === 'redundant';
    const controller = this.#container ? this.#container.controller : null;
    this.#worker = isStale && controller ? controller : worker;
  }

  // Worker answers with metacom:ready when it holds the other port
  #connect(callTimeout) {
    return new Promise((resolve, reject) => {
      const { port1, port2 } = new MessageChannel();
      this.#port = port1;
      port1.addEventListener('message', ({ data }) => {
        if (this.#port === port1) this.#receive(data);
      });
      port1.start();
      const timer = setTimeout(() => {
        this.#reject(new Error('Service Worker handshake timeout'));
        this.#release();
      }, this.#handshakeTimeout);
      this.#handshake = { resolve, reject, timer };
      const message = { type: 'metacom:connect', id: this.#id, callTimeout };
      try {
        this.#worker.postMessage(message, [port2]);
      } catch (error) {
        port2.close();
        this.#reject(error);
        this.#release();
      }
    });
  }

  #receive(data) {
    if (data === undefined) return;
    const isPacket = typeof data === 'string' || ArrayBuffer.isView(data);
    if (isPacket) return void this.emit('message', data);
    const { type } = data;
    if (type === 'metacom:ready') this.#accept(data);
    else if (type === 'metacom:pong') this.#alive(data.instance);
    else if (type === 'metacom:status') this.#status(data);
  }

  // Upstream of the worker is the rest of the path, it may change any time
  #status({ connected, replaced, protection }) {
    this.#upstream = readProtection(protection);
    this.#report(connected, replaced === true);
  }

  #accept({ instance, connected, protection }) {
    const handshake = this.#handshake;
    if (!handshake) return;
    this.#handshake = null;
    clearTimeout(handshake.timer);
    this.#instance = instance;
    this.#upstream = readProtection(protection);
    this.active = true;
    this.#unwatch = watchWorker(this.#container, this.#handlers);
    this.#pingTimer = startInterval(() => this.#ping(), this.#pingInterval);
    this.emit('open');
    handshake.resolve();
    this.#report(connected, false);
  }

  #reject(error) {
    const handshake = this.#handshake;
    this.#handshake = null;
    clearTimeout(handshake.timer);
    handshake.reject(error);
  }

  #report(connected, replaced) {
    this.emit('status', { connected, replaced });
  }

  #notify(target, message) {
    try {
      target.postMessage(message);
      return true;
    } catch (error) {
      emitError(this, error);
      return false;
    }
  }

  // Ping is posted to the worker itself to extend its lifetime
  #ping() {
    const ping = { type: 'metacom:ping', id: this.#id };
    if (!this.#notify(this.#worker, ping)) return void this.#drop();
    if (this.#pongTimer) return;
    this.#pongTimer = setTimeout(() => this.#drop(), this.#pongTimeout);
  }

  // Restarted worker has another instance id and no port of this tab
  #alive(instance) {
    clearTimeout(this.#pongTimer);
    this.#pongTimer = null;
    if (instance !== this.#instance) this.#drop();
  }

  #release() {
    clearInterval(this.#pingTimer);
    clearTimeout(this.#pongTimer);
    this.#pingTimer = null;
    this.#pongTimer = null;
    if (this.#handshake) this.#reject(new Error('Connection closed'));
    this.#unwatch?.();
    this.#unwatch = null;
    if (this.#port) this.#port.close();
    this.#port = null;
    this.#upstream = null;
    this.active = false;
  }

  // Connection to the worker is lost, Metacom reconnects on close
  #drop() {
    if (!this.active) return;
    this.#release();
    this.emit('close');
  }

  #disconnect() {
    const target = this.#port ?? this.#worker;
    this.#notify(target, { type: 'metacom:disconnect', id: this.#id });
  }

  close() {
    if (!this.#port) return;
    const wasActive = this.active;
    this.#disconnect();
    this.#release();
    if (wasActive) this.emit('close');
  }

  announce(id) {
    this.send({ type: 'metacom:stream', id });
  }

  // Worker is local to the tab, hops behind it are those of its upstream.
  // Without a valid description of it nothing is known about them
  hops() {
    const upstream = this.#upstream?.hops ?? [unknownHop()];
    return [serviceWorkerHop()].concat(upstream);
  }

  // Session belongs to the upstream connection of the worker
  endpoint() {
    return this.#upstream?.endpoint ?? createEndpoint();
  }

  online() {
    if (this.#worker) this.#notify(this.#worker, { type: 'metacom:online' });
  }

  offline() {
    if (this.#worker) this.#notify(this.#worker, { type: 'metacom:offline' });
  }

  write(data) {
    if (!this.#port) throw new Error('Not connected');
    this.#port.postMessage(data);
  }
}

const TRANSPORTS = {
  ws: ClientWsTransport,
  http: ClientHttpTransport,
  event: ClientEventTransport,
  webrtc: ClientRtcTransport,
};

// rtc-bridge.js

const RTC_BRIDGE_PROTOCOL = 'metacom:rtc-bridge';
const RTC_BRIDGE_VERSION = 2;
const RTC_BRIDGE_HANDSHAKE_MS = 15000;
const RTC_BRIDGE_PING_MS = 1000;
const RTC_BRIDGE_PONG_MS = 5000;
const RTC_BRIDGE_MAX_BYTES = 16 * 1024 * 1024;
const RTC_BRIDGE_QUEUE_BYTES = 32 * 1024 * 1024;
// Each queued message counts with this overhead, so many small ones are
// bounded by the same bytes
const RTC_BRIDGE_OVERHEAD_BYTES = 256;

const rtcBridgeSize = (data) => {
  if (typeof data === 'string') return textBytes(data);
  if (ArrayBuffer.isView(data)) return data.byteLength;
  throw new TypeError('Invalid RTC bridge packet');
};

const rtcBridgeMessage = (generation, kind, body = {}) => ({
  protocol: RTC_BRIDGE_PROTOCOL,
  version: RTC_BRIDGE_VERSION,
  generation,
  kind,
  ...body,
});

const isRtcBridgeMessage = (data, generation) => {
  const protocol = data?.protocol === RTC_BRIDGE_PROTOCOL;
  const sameGeneration = data?.generation === generation;
  return protocol && sameGeneration;
};

// One credit per direction: ACK follows delivery and downstream drain.
class RtcBridgeLink extends Emitter {
  #port;
  #generation;
  #deliver;
  #listener;
  #queue = new SizedFifo();
  #sequence = 0;
  #received = 0;
  #inflight = null;
  #receiving = false;
  #waiters = new Waiters();
  closed = false;

  constructor(port, generation, deliver) {
    super();
    this.#port = port;
    this.#generation = generation;
    this.#deliver = deliver;
    this.#listener = ({ data }) => {
      if (!isRtcBridgeMessage(data, generation)) return;
      this.#receive(data).catch((error) => this.close(error));
    };
    port.addEventListener('message', this.#listener);
    port.start();
  }

  post(kind, body = {}) {
    if (this.closed) return;
    this.#port.postMessage(rtcBridgeMessage(this.#generation, kind, body));
  }

  write(packet) {
    if (this.closed) throw new Error('RTC bridge closed');
    const bytes = rtcBridgeSize(packet);
    const size = bytes + RTC_BRIDGE_OVERHEAD_BYTES;
    const oversized = bytes > RTC_BRIDGE_MAX_BYTES;
    const unsent = this.#queue.bytes + (this.#inflight?.size ?? 0);
    if (oversized || unsent + size > RTC_BRIDGE_QUEUE_BYTES) {
      throw new RangeError('RTC bridge queue limit exceeded');
    }
    const isText = typeof packet === 'string';
    // Sender may reuse its buffer after write returns
    const copy = isText ? packet : new Uint8Array(binaryBytes(packet));
    this.#queue.push({ packet: copy, size });
    this.#flush();
    return false;
  }

  #flush() {
    if (this.closed || this.#inflight) return;
    const next = this.#queue.shift();
    if (!next) return void this.#waiters.release();
    const { packet, size } = next;
    const sequence = ++this.#sequence;
    this.#inflight = { size, sequence };
    this.post('data', { packet, sequence });
  }

  async #receive(data) {
    if (this.closed) return;
    if (data.version !== RTC_BRIDGE_VERSION) {
      throw new Error('RTC bridge version mismatch');
    }
    if (data.kind === 'close') {
      return void this.close(
        new Error(data.message ?? 'RTC bridge closed'),
        false,
      );
    }
    if (data.kind === 'ack') {
      if (data.sequence !== this.#inflight?.sequence) {
        throw new Error('Invalid RTC bridge ACK');
      }
      this.#inflight = null;
      this.#flush();
    } else if (data.kind === 'facts') {
      this.emit('facts', data.hop);
    } else if (data.kind === 'data') {
      const busy = this.#receiving;
      const outOfOrder = data.sequence !== this.#received + 1;
      const blocked = busy || outOfOrder;
      const size = blocked ? 0 : rtcBridgeSize(data.packet);
      if (blocked || size > RTC_BRIDGE_MAX_BYTES) {
        throw new Error('Invalid RTC bridge credit or packet');
      }
      this.#receiving = true;
      await this.#deliver(data.packet);
      this.#receiving = false;
      this.#received = data.sequence;
      this.post('ack', { sequence: data.sequence });
    }
  }

  drain() {
    const isIdle = !this.#inflight && this.#queue.length === 0;
    if (this.closed || isIdle) return Promise.resolve();
    return this.#waiters.wait();
  }

  close(error = null, notify = true) {
    if (this.closed) return;
    if (notify) {
      try {
        this.post('close', { message: error?.message });
      } catch (reason) {
        error ??= reason;
      }
    }
    this.closed = true;
    this.#port.removeEventListener('message', this.#listener);
    this.#port.close();
    this.#queue = new SizedFifo();
    this.#inflight = null;
    this.#waiters.release();
    this.emit('close', error);
  }
}

class ClientRtcBridgeTransport extends ClientTransport {
  #instance = generateUUID();
  #scope = null;
  #listener = null;
  #options = null;
  #link = null;
  #opening = null;
  #pending = null;
  #generation = null;
  #retired = new Set();
  #timer = null;
  #heartbeat = null;
  #lastPing = 0;
  #epoch = 0;
  #owner = null;
  #messageLimit = null;

  // Owner tab is local, the network is its WebRTC hop
  hops() {
    const peerId = this.#options?.peerId ?? '';
    return [bridgeHop(), this.#owner ?? webrtcHop(peerId)];
  }

  audience() {
    return `rtc:${this.#options?.peerId ?? ''}`;
  }

  // Limit in bytes for each message. The owner of the channel passes on what
  // it receives and does not know whether there is a session
  limitMessages(limit) {
    this.#messageLimit = limit;
  }

  #checkMessage(packet) {
    if (!this.#messageLimit) return;
    const limit = this.#messageLimit(typeof packet !== 'string');
    if (rtcBridgeSize(packet) <= limit) return;
    throw new RangeError('RTC message limit exceeded');
  }

  open(options = {}) {
    if (this.active) return Promise.resolve();
    if (this.#opening) return this.#opening;
    const scope = globalThis.self;
    const hasClients = Boolean(scope?.clients);
    const hasLocation = Boolean(scope?.location);
    const authorize = typeof options.bridge?.authorize === 'function';
    if (!hasClients || !hasLocation || !authorize) {
      return Promise.reject(
        new Error(
          'RTC bridge requires a worker and explicit client authorization',
        ),
      );
    }
    this.#options = options.bridge;
    this.#scope = scope;
    if (!this.#listener) {
      this.#listener = (event) => {
        this.#control(event).catch((error) => {
          const port = event.ports?.[0];
          const { message } = error;
          const generation = event.data?.generation;
          try {
            const reply = rtcBridgeMessage(generation, 'error', { message });
            port?.postMessage(reply);
          } catch (reason) {
            emitError(this, reason);
          }
          port?.close();
        });
      };
      scope.addEventListener('message', this.#listener);
    }
    this.#opening = new Promise((resolve, reject) => {
      this.#pending = { resolve, reject };
    });
    this.#timer = setTimeout(
      () => this.#release(new Error('RTC bridge handshake timeout')),
      options.bridge.handshakeTimeout ?? RTC_BRIDGE_HANDSHAKE_MS,
    );
    return this.#opening;
  }

  async #control(event) {
    const data = event.data;
    if (data?.protocol !== RTC_BRIDGE_PROTOCOL) return;
    const { generation } = data;
    if (data.kind === 'ping') {
      if (generation === this.#generation && this.#link) {
        this.#lastPing = Date.now();
        this.#link.post('pong', { instance: this.#instance });
      } else {
        event.source?.postMessage({
          type: 'metacom:rtc-bridge:reset',
          generation,
        });
      }
      return;
    }
    if (data.kind !== 'attach') return;
    const port = event.ports?.[0];
    if (!port) return;
    const epoch = this.#epoch;
    const source = event.source;
    const expectedOrigin = this.#scope.location.origin;
    const clients = await this.#scope.clients.matchAll({
      type: 'window',
      includeUncontrolled: false,
    });
    const controlled = clients.some((client) => client.id === source?.id);
    const wrongOrigin = event.origin && event.origin !== expectedOrigin;
    const badVersion = data.version !== RTC_BRIDGE_VERSION;
    const missingGeneration = !isId(generation);
    const retired = this.#retired.has(generation);
    const badPeer = data.peerId !== this.#options.peerId;
    const rejected =
      badVersion || missingGeneration || retired || badPeer || !controlled;
    const origin = rejected ? '' : new URL(source.url).origin;
    const badSource = !rejected && origin !== expectedOrigin;
    if (rejected || badSource || wrongOrigin) {
      throw new Error('RTC bridge attachment rejected');
    }
    const authorized = await this.#options.authorize(source, data);
    if (!authorized) throw new Error('RTC bridge attachment rejected');
    if (epoch !== this.#epoch || !this.#listener) return void port.close();
    if (this.#link) throw new Error('RTC bridge owner already attached');
    this.#generation = generation;
    const link = new RtcBridgeLink(port, generation, (packet) => {
      this.#checkMessage(packet);
      this.emit('message', packet);
    });
    this.#link = link;
    link.on('close', (error) => this.#release(error));
    link.on('facts', (hop) => this.#facts(hop));
    const handshake = ({ data: message }) => {
      const isReady = isRtcBridgeMessage(message, generation);
      if (!isReady || message.kind !== 'ready') return;
      port.removeEventListener('message', handshake);
      const badVersion = message.version !== RTC_BRIDGE_VERSION;
      const badInstance = message.instance !== this.#instance;
      const badPeer = message.peerId !== this.#options.peerId;
      if (badVersion || badInstance || badPeer) {
        return void this.#release(
          new Error('Invalid RTC bridge ready message'),
        );
      }
      clearTimeout(this.#timer);
      this.#timer = null;
      this.active = true;
      this.#lastPing = Date.now();
      const pongTimeout = this.#options.pongTimeout ?? RTC_BRIDGE_PONG_MS;
      const pingInterval = this.#options.pingInterval ?? RTC_BRIDGE_PING_MS;
      this.#heartbeat = startInterval(() => {
        if (Date.now() - this.#lastPing > pongTimeout) {
          this.#release(new Error('RTC bridge owner heartbeat timeout'));
        }
      }, pingInterval);
      link.post('ready-ack', { instance: this.#instance });
      this.#pending?.resolve();
      this.#pending = null;
      this.#opening = null;
      this.emit('open');
    };
    port.addEventListener('message', handshake);
    link.post('accepted', {
      instance: this.#instance,
      peerId: this.#options.peerId,
    });
  }

  // Only a WebRTC hop is accepted, the owner describes what it connects
  // to; a WebRTC hop is always on a network, whatever the owner says
  #facts(value) {
    const hop = readHop({ ...value, network: true });
    if (hop?.link !== 'webrtc') {
      return void this.#release(new Error('Invalid RTC bridge facts'));
    }
    this.#owner = hop;
    this.emit('protection');
  }

  #release(error = new Error('RTC bridge closed')) {
    this.#owner = null;
    this.#epoch++;
    const wasOpen = this.active || this.#pending !== null;
    this.active = false;
    clearTimeout(this.#timer);
    clearInterval(this.#heartbeat);
    const link = this.#link;
    this.#link = null;
    if (this.#generation) {
      retireRtcGeneration(this.#retired, this.#generation);
    }
    this.#generation = null;
    this.#pending?.reject(error);
    this.#pending = null;
    this.#opening = null;
    link?.close(error);
    if (wasOpen) this.emit('close', error);
  }

  close() {
    this.#scope?.removeEventListener('message', this.#listener);
    this.#listener = null;
    this.#release();
  }

  write(data) {
    if (!this.active) throw new Error('RTC bridge is not connected');
    return this.#link.write(data);
  }

  drain() {
    return this.#link?.drain() ?? Promise.resolve();
  }
  announce(id) {
    this.send({ type: 'metacom:stream', id });
  }
}

class MetacomRtcBridge {
  static attach(worker, rtcOptions) {
    return new MetacomRtcBridge(worker, rtcOptions);
  }

  #worker;
  #rtc;
  #port;
  #link = null;
  #transport = new ClientRtcTransport('rtc-bridge-owner');
  #generation = generateUUID();
  #instance = null;
  #resolve;
  #reject;
  #timer;
  #heartbeat = null;
  #lastPong = Date.now();
  #unwatch;
  #onPort;
  closed = false;

  constructor(worker, rtcOptions) {
    this.#worker = worker;
    this.#rtc = rtcOptions;
    this.ready = new Promise((resolve, reject) => {
      this.#resolve = resolve;
      this.#reject = reject;
    });
    this.ready.catch(() => {});
    const { port1, port2 } = new MessageChannel();
    this.#port = port1;
    this.#onPort = ({ data }) => {
      if (!isRtcBridgeMessage(data, this.#generation)) return;
      this.#receive(data).catch((error) => this.close(error));
    };
    port1.addEventListener('message', this.#onPort);
    port1.start();
    const container = globalThis.navigator?.serviceWorker;
    const onMessage = ({ data }) => {
      const reset = data?.type === 'metacom:rtc-bridge:reset';
      const current = reset && data.generation === this.#generation;
      if (current) this.close(new Error('RTC bridge worker restarted'));
    };
    const onControllerChange = () => {
      const { controller } = container;
      if (controller && controller !== worker) {
        this.close(new Error('RTC bridge controller replaced'));
      }
    };
    const onPageHide = () => this.close();
    const handlers = { onMessage, onControllerChange, onPageHide };
    this.#unwatch = watchWorker(container, handlers);
    const timeout = rtcOptions.handshakeTimeout ?? RTC_BRIDGE_HANDSHAKE_MS;
    const onTimeout = () => {
      this.close(new Error('RTC bridge handshake timeout'));
    };
    this.#timer = setTimeout(onTimeout, timeout);
    try {
      const { peerId, localId } = rtcOptions;
      const body = { peerId, localId };
      const message = rtcBridgeMessage(this.#generation, 'attach', body);
      worker.postMessage(message, [port2]);
    } catch (error) {
      this.close(error);
    }
  }

  async #receive(data) {
    if (this.closed) return;
    if (data.version !== RTC_BRIDGE_VERSION) {
      throw new Error('RTC bridge version mismatch');
    }
    const { kind } = data;
    if (kind === 'error') throw new Error(data.message);
    if (kind === 'accepted') await this.#accepted(data);
    else if (kind === 'ready-ack') this.#readyAck(data);
    else if (kind === 'pong') this.#pong(data);
  }

  // Worker took the port: connect the peer, then report ready
  async #accepted(data) {
    const linked = Boolean(this.#link);
    const badPeer = data.peerId !== this.#rtc.peerId;
    const badInstance = typeof data.instance !== 'string';
    if (linked || badPeer || badInstance) {
      throw new Error('Invalid RTC bridge acceptance');
    }
    this.#instance = data.instance;
    const transport = this.#transport;
    const deliver = async (packet) => {
      if (!transport.write(packet)) await transport.drain();
    };
    const link = new RtcBridgeLink(this.#port, this.#generation, deliver);
    this.#link = link;
    const onDisconnect = () => {
      this.close(new Error('RTC bridge peer disconnected'));
    };
    // A message the bridge can not queue closes it, nothing is lost unseen
    const forward = (packet) => {
      try {
        link.write(packet);
      } catch (error) {
        this.close(error);
      }
    };
    link.on('close', (error) => this.close(error));
    transport.on('message', forward);
    transport.on('close', onDisconnect);
    transport.on('protection', () => this.#announce());
    await transport.open({ rtc: this.#rtc });
    if (this.closed) return;
    const { peerId } = this.#rtc;
    this.#announce();
    link.post('ready', { instance: this.#instance, peerId });
  }

  // Facts go before ready, so the worker has them when its connection opens
  #announce() {
    const hop = this.#transport.hops()[0];
    this.#link?.post('facts', { hop });
  }

  #readyAck(data) {
    this.#checkInstance(data);
    clearTimeout(this.#timer);
    this.#lastPong = Date.now();
    this.#resolve();
    const pongTimeout = this.#rtc.pongTimeout ?? RTC_BRIDGE_PONG_MS;
    const pingInterval = this.#rtc.pingInterval ?? RTC_BRIDGE_PING_MS;
    const ping = rtcBridgeMessage(this.#generation, 'ping');
    const beat = () => {
      if (Date.now() - this.#lastPong > pongTimeout) {
        const error = new Error('RTC bridge worker heartbeat timeout');
        return void this.close(error);
      }
      try {
        this.#worker.postMessage(ping);
      } catch (error) {
        this.close(error);
      }
    };
    this.#heartbeat = startInterval(beat, pingInterval);
  }

  #pong(data) {
    this.#checkInstance(data);
    this.#lastPong = Date.now();
  }

  #checkInstance(data) {
    if (data.instance === this.#instance) return;
    throw new Error('RTC bridge worker changed');
  }

  close(error = new Error('RTC bridge owner closed')) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.#timer);
    clearInterval(this.#heartbeat);
    this.#unwatch();
    this.#port.removeEventListener('message', this.#onPort);
    this.#link?.close(error);
    this.#transport.close();
    this.#port.close();
    this.#reject(error);
  }
}

TRANSPORTS['rtc-bridge'] = ClientRtcBridgeTransport;

// streams.js

const PUSH_EVENT = Symbol();
const PULL_EVENT = Symbol();
const ABORT_EVENT = Symbol();
const DEFAULT_HIGH_WATER_MARK = 32;
const MAX_PENDING_PUSHES = 1000;
const MAX_BUFFERED_STREAM_BYTES = 64 * 1024 * 1024;
const MAX_UNCLAIMED_STREAMS = 4096;
const MAX_UNCLAIMED_BYTES = 64 * 1024 * 1024;
// An unclaimed stream counts its id and name and this besides its chunks
const UNCLAIMED_OVERHEAD_BYTES = 256;

const isStreamMeta = (name, size) => {
  const isSize = Number.isSafeInteger(size) && size >= 0;
  return typeof name === 'string' && isSize;
};

// What an unclaimed stream counts before its first chunk
const metaBytes = (id, name) =>
  textBytes(id) + textBytes(name) + UNCLAIMED_OVERHEAD_BYTES;

// Inbound streams of one peer that no handler claimed yet share these
// bounds: how many of them may be open and how many bytes they hold
class StreamQuota {
  streams = 0;
  bytes = 0;
  maxStreams = MAX_UNCLAIMED_STREAMS;
  maxBytes = MAX_UNCLAIMED_BYTES;

  constructor(options = {}) {
    const { maxUnclaimedStreams, maxUnclaimedBytes } = options;
    if (maxUnclaimedStreams) this.maxStreams = maxUnclaimedStreams;
    if (maxUnclaimedBytes) this.maxBytes = maxUnclaimedBytes;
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

  // A stream given a quota counts against it until a handler claims it
  constructor(id, name, size, options = {}) {
    super();
    this.id = id;
    this.name = name;
    this.size = size;
    const { highWaterMark, cancel, quota } = options;
    if (highWaterMark) this.highWaterMark = highWaterMark;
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
    const isOverQuota = quota !== null && quota.bytes + bytes > quota.maxBytes;
    if (isFull || isOverQuota || buffered > MAX_BUFFERED_STREAM_BYTES) {
      throw new Error('Stream overflow occurred');
    }
    this.#buffered = buffered;
    this.#received += bytes;
    if (quota) {
      this.#clearTimer();
      this.#charged += bytes;
      quota.bytes += bytes;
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

  async stop(force = false) {
    this.#ending = true;
    if (!force) await this.#waitForReads();
    if (this.streaming) this.#finish();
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

  constructor(id, name, size, transport, onClose) {
    super();
    this.id = id;
    this.name = name;
    this.size = size;
    this.transport = transport;
    this.#onClose = onClose;
    this.init();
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
      this.abort(error);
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
    if (this.#closed) return;
    try {
      this.transport.send({ type: 'stream', id: this.id, status: 'terminate' });
    } catch (error) {
      return void this.abort(error);
    }
    this.abort();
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

// local.js

// Only a real MessagePort is known to have no network behind it
const isMessagePort = (port) => {
  const { MessagePort } = globalThis;
  return typeof MessagePort === 'function' && port instanceof MessagePort;
};

// Attached port seen by handlers, like server Client: events to this port,
// its streams, and `close` when the port is detached
class RouterClient extends Emitter {
  #port = null;
  #router = null;

  constructor(id, port, router) {
    super();
    this.id = id;
    this.#port = port;
    this.#router = router;
  }

  emit(name, data) {
    if (name === 'close') return super.emit(name, data);
    const isAttached = this.#router.port(this.id) === this.#port;
    if (isAttached) this.#port.postMessage(encodeEvent(name, data));
    return Promise.resolve();
  }

  // A port that knows its link, like an RTC session, describes it with its
  // endpoint session, a tab port is local, any other port is not known to be
  get protection() {
    const port = this.#port;
    const hops = port.hops?.();
    const fallback = isMessagePort(port) ? PORT_PROTECTION : UNKNOWN_PROTECTION;
    if (!hops) return fallback;
    return describeProtection(hops, port.endpoint?.(), port.binding?.());
  }

  getStream(id, sealed) {
    return this.#router.getStream(this.#port, id, sealed);
  }

  createStream(name, size, id, options) {
    return this.#router.createStream(this.#port, name, size, id, options);
  }
}

class ProxyContext {
  #port = null;
  #local = null;
  #sealed = false;

  constructor(server, port, local, signal, sealed) {
    const { client } = local.ports.get(port);
    this.server = server;
    this.client = client;
    this.signal = signal;
    this.peerId = client.id;
    this.#port = port;
    this.#local = local;
    this.#sealed = sealed;
  }

  get protection() {
    return this.client.protection;
  }

  // The call arrived sealed in the session of its port
  get sealed() {
    return this.#sealed;
  }

  // A sealed call reads only a stream that arrived sealed, an unsealed one
  // only one that did not
  getStream(id) {
    return this.client.getStream(id, this.#sealed);
  }

  // A stream of a sealed call is sealed too
  createStream(name, size, id) {
    const protect = this.#sealed;
    return this.client.createStream(name, size, id, { protect });
  }

  emit(name, data) {
    this.client.emit(name, data);
  }

  // Ports that can not carry an event of their selection are skipped
  broadcast(name, data) {
    this.#local.broadcast(name, data, this.#port);
  }
}

// Registered handlers shared by the peers of a host. Worker ports share
// their invocation ids too, as they may use the same upstream.
class LocalRouter {
  static BAD_REQUEST = { message: 'Bad Request', code: 400 };
  static DUPLICATE_CALL = { message: 'Duplicate call id', code: 409 };
  static TOO_MANY_CALLS = { message: 'Too many calls', code: 429 };
  static TOO_MANY_STREAMS = { message: 'Too many streams', code: 429 };
  static PROTECTION_REQUIRED = {
    message: 'Endpoint session required',
    code: 'EPROTECTION',
  };

  static encodeCallback(id, result) {
    const packet = { type: 'callback', id, result };
    return JSON.stringify(packet);
  }

  // A port with no network behind it carries protected traffic as is: a
  // MessagePort, or a port that describes a local link
  static isLocalPort(port) {
    if (isMessagePort(port)) return true;
    const hops = port.hops?.();
    return (
      Array.isArray(hops) && hops.length > 0 && !hops.some((hop) => hop.network)
    );
  }

  // A failed write cannot be answered on the same port.
  static post(owner, port, data, broadcast = false) {
    try {
      port.postMessage(data);
      return true;
    } catch (error) {
      if (!broadcast || error?.code !== 'EPROTECTION') emitError(owner, error);
      return false;
    }
  }

  units = new Map();
  ports = new Map();
  #owner;

  constructor(owner) {
    this.#owner = owner;
  }

  sendError(port, id, error) {
    const packet = { type: 'callback', id, error };
    LocalRouter.post(this.#owner, port, JSON.stringify(packet));
    return null;
  }

  // Local method shadows server method with the same name,
  // returns function that removes the methods registered by this call.
  // A protected method runs only for calls that arrived sealed, or from a
  // local port
  register(unit, methods, options = {}) {
    requirePublicAccess(options);
    const protect = readProtectOption(options, 'Register');
    const create = (handler) => ({ handler, protect });
    return registerUnit(this.units, unit, methods, create);
  }

  // A port that can not carry an event of its selection is skipped
  broadcast(name, data, except = null) {
    const packet = encodeEvent(name, data);
    for (const port of this.ports.keys()) {
      if (port !== except) LocalRouter.post(this.#owner, port, packet, true);
    }
  }

  attach(id, port, router, invocations = new Map()) {
    const client = new RouterClient(id, port, router);
    const entry = { id, client, invocations, running: 0 };
    this.ports.set(port, entry);
    return entry;
  }

  detach(port) {
    const { invocations, client } = this.ports.get(port);
    this.ports.delete(port);
    const reason = resetReason('Peer disconnected');
    for (const invocation of invocations.values()) {
      if (invocation.port === port) invocation.controller.abort(reason);
    }
    return client;
  }

  cancel(port, id) {
    const invocation = this.ports.get(port).invocations.get(id);
    if (invocation?.port !== port) return false;
    invocation.controller.abort(cancelReason());
    return true;
  }

  // Only the worker router can look up a missing method upstream.
  dispatch(port, packet, sealed, worker = null) {
    const { BAD_REQUEST, PROTECTION_REQUIRED } = LocalRouter;
    const { id, method, timeout, streams } = packet;
    const isLimited = timeout === undefined || isTimeout(timeout);
    const isValid = isLimited && isStreamList(streams);
    if (typeof method !== 'string' || !isValid) {
      return this.sendError(port, id, BAD_REQUEST);
    }
    const route = parseMethod(method);
    const { unit, name } = route;
    const entry = this.units.get(unit)?.get(name);
    const needsSeal = !sealed && (entry?.protect || port.selects?.(method));
    if (needsSeal && !LocalRouter.isLocalPort(port)) {
      return this.sendError(port, id, PROTECTION_REQUIRED);
    }
    if (unit === 'system' && name === 'introspect') {
      if (worker) return route;
      if (port.discover) {
        const result = this.describe(packet.args);
        const data = LocalRouter.encodeCallback(id, result);
        LocalRouter.post(this.#owner, port, data);
        return null;
      }
    }
    if (!entry) {
      if (worker) return route;
      return this.sendError(port, id, SERVICE_UNAVAILABLE);
    }
    this.#invoke(port, packet, entry.handler, sealed, worker);
    return null;
  }

  describe(units, remote = null) {
    const result = {};
    if (!Array.isArray(units)) return result;
    for (let i = 0; i < units.length; i++) {
      const unit = units[i];
      const methods = remote?.(unit);
      const local = this.units.get(unit);
      if (!methods && !local) continue;
      const list = { ...methods };
      if (local) for (const name of local.keys()) list[name] = {};
      result[unit] = list;
    }
    return result;
  }

  async #invoke(port, packet, handler, sealed, worker) {
    const { encodeCallback, DUPLICATE_CALL } = LocalRouter;
    const { id, args } = packet;
    const entry = this.ports.get(port);
    const { invocations } = entry;
    if (invocations.has(id) || worker?.calls.has(id)) {
      return void this.sendError(port, id, DUPLICATE_CALL);
    }
    const { maxCalls } = worker ?? port;
    if (entry.running >= maxCalls) {
      return void this.sendError(port, id, LocalRouter.TOO_MANY_CALLS);
    }
    const controller = new AbortController();
    const { signal } = controller;
    const invocation = { port, controller };
    invocations.set(id, invocation);
    entry.running++;
    const server = worker?.server ?? null;
    const context = new ProxyContext(server, port, this, signal, sealed);
    try {
      const result = await handler(args, context);
      if (signal.aborted) return;
      if (isErrorValue(result)) {
        const code = result.code ?? 500;
        return void this.sendError(port, id, { message: result.message, code });
      }
      LocalRouter.post(this.#owner, port, encodeCallback(id, result));
    } catch (error) {
      if (signal.aborted) return;
      const code = codeOf(error, null);
      const hidden = code === null && !LocalRouter.isLocalPort(port);
      const message = hidden ? 'Internal Server Error' : error?.message;
      if (hidden) emitError(this.#owner, error);
      this.sendError(port, id, { message, code: code ?? 500 });
    } finally {
      invocations.delete(id);
      entry.running--;
    }
  }
}

// metacom.js

const MAX_RTC_CALLS = 1024;
// A blob may give all its bytes in one chunk, a server limits a message
const UPLOAD_CHUNK_BYTES = 64 * 1024;

const selectTransport = (url, options) => {
  if (options.transport) return options.transport;
  if (options.worker) return 'event';
  return url.startsWith('http') ? 'http' : 'ws';
};

// A transport that tells the other end of readables it expects, so a
// router behind it can route their streams
const announces = (transport) =>
  transport.announce !== ClientTransport.prototype.announce;

const isRefusal = (error) => error?.code === 'EPROTECTION';

// Queue entry with zero expiry never expires
const isLive = (entry, now) => entry.expires === 0 || entry.expires > now;

const readsStreams = ([, { packet }]) => packet?.streams !== undefined;

class Metacom extends Emitter {
  static connections = new Set();
  static isOnline = true;
  static transport = TRANSPORTS;
  static #shared = new WeakMap();

  // A failed session waits for the application to open it again
  static online() {
    Metacom.isOnline = true;
    for (const connection of Metacom.connections) {
      connection.#transport.online();
      const isIdle = !connection.active && !connection.#link.halted;
      if (isIdle) {
        connection.open().catch((error) => connection.#report(error));
      }
    }
  }

  static offline() {
    Metacom.isOnline = false;
    for (const connection of Metacom.connections) {
      connection.#transport.offline();
    }
  }

  // Page and worker both expose their global scope as self
  static initialize() {
    const scope = globalThis.self;
    if (!scope) return;
    scope.addEventListener('online', Metacom.online);
    scope.addEventListener('offline', Metacom.offline);
  }

  api = {};
  #transport = null;
  #calls = new Map();
  #streams = new Map();
  #expected = new Set();
  // Loaded units: names of the methods made for each and the number of the
  // introspection that described it last
  #units = new Map();
  #introspections = 0;
  // The worker of a tab reached the server, so it describes units in full
  #isReached = false;
  // Packets waiting for a connection in order, by call id
  #outbox = new Map();
  #queueSize = 0;
  #restore = null;
  // The restore run of the current connection, null once it ended; a run
  // of an earlier connection leaves the queue alone
  #restoring = null;
  #generateId = null;
  #callTimeout = 0;
  #reconnectTimeout = 0;
  #reconnectTimer = null;
  #proxy = null;
  #router = null;
  #port = null;
  #host = false;
  #quota = null;
  #options = {};
  #protection = null;
  #link = null;
  #isRelayed = false;
  #protected = new Set();
  // Readables whose init arrived unsealed
  #unsealed = new WeakSet();
  // Waiting for the transport to close or the last received records to open
  #closing = null;
  // Calls of close(): an open() one overtakes rejects
  #closes = 0;

  // Open and usable: a required endpoint session is established
  get active() {
    const isClosing = this.#closing !== null;
    return this.#transport.active && !this.#link.held && !isClosing;
  }

  // Facts about the path of this connection, replaced when they change
  get protection() {
    return this.#protection;
  }

  constructor(url, transport, options = {}, host = null) {
    super();
    this.#callTimeout = options.callTimeout || CALL_TIMEOUT_MS;
    this.#reconnectTimeout = options.reconnectTimeout || RECONNECT_TIMEOUT_MS;
    this.#queueSize = options.queueSize || 0;
    this.#restore = options.restore || null;
    this.#generateId = options.generateId || generateUUID;
    this.url = url;
    this.#transport = transport;
    this.#options = options;
    if (transport instanceof ClientRtcTransport) {
      this.#host = host !== null;
      if (host && options.reconnectTimeout === 0) this.#reconnectTimeout = 0;
      this.#router = host ?? new LocalRouter(this);
    }
    this.#quota = new StreamQuota(options);
    this.#link = this.#createLink(options.protection);
    this.#limitTexts();
    this.#protection = describeProtection(transport.hops());
    this.#bindTransport();
  }

  // Connection that another context negotiates for has no policy of its own
  #createLink(protection) {
    const transport = this.#transport;
    this.#isRelayed = transport.endpoint() !== null;
    if (this.#isRelayed && protection !== undefined) {
      throw new TypeError('Protection policy belongs to the upstream');
    }
    const role = this.#host ? 'responder' : 'initiator';
    const policy = createPolicy(protection, role);
    const connection = this;
    return new ProtectedLink(policy, {
      duplex: transport.duplex,
      get serves() {
        return connection.#port !== null;
      },
      write: (text) => transport.write(text),
      deliver: (data, packet, sealed) => this.#dispatch(data, packet, sealed),
      close: () => transport.close(),
      drain: () => transport.drain(),
      pause: () => transport.pause?.(),
      resume: () => transport.resume?.(),
      hops: () => transport.hops(),
      audience: () => transport.audience(),
      change: () => this.#describe(false),
      established: () => this.#release(),
      fail: (error) => this.#report(error),
    });
  }

  // A peer over WebRTC writes what it likes, as a client of a server does.
  // Binary is not parsed, the channel alone limits it
  #limitTexts() {
    const limits = new MessageLimits(this.#options);
    this.#transport.limitMessages?.((isBinary) =>
      isBinary ? Infinity : limits.bytes(false, this.#link.keyed),
    );
  }

  // Shared transport, like tab connection to worker, gets one Metacom
  static create(url, options = {}) {
    const name = selectTransport(url, options);
    const Transport = Metacom.transport[name];
    if (!Transport) throw new Error(`Unknown transport: '${name}'`);
    const transport = Transport.create(url);
    const shared = Metacom.#shared.get(transport);
    if (shared) return shared;
    const metacom = new Metacom(url, transport, options);
    Metacom.#shared.set(transport, metacom);
    return metacom;
  }

  static async connect(url, options = {}) {
    const metacom = Metacom.create(url, options);
    try {
      await metacom.open();
    } catch (error) {
      metacom.close();
      throw error;
    }
    return metacom;
  }

  #bindTransport() {
    const report = (error) => this.#report(error);

    // Session hello goes first, a required session holds everything else
    this.#transport.on('open', () => {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
      this.#describe(true);
      this.#link.open();
      if (!this.#link.held) this.#release();
    });

    this.#transport.on('close', async () => {
      this.#restoring = null;
      this.#isReached = false;
      // The last records may answer our calls, but cannot start new ones.
      this.#closing = this.#link.pendingReads();
      this.#detach();
      if (this.#closing) {
        await this.#closing;
        this.#closing = null;
      }
      this.#link.close();
      this.#rejectCalls(true);
      this.#refuseStreamCalls();
      this.#terminateStreams();
      this.#describe(true);
      this.emit('close');
      this.#scheduleReconnect();
    });

    this.#transport.on('error', report);

    this.#transport.on('protection', () => this.#describe(false));

    // Units are described again when the worker reaches the server or
    // another one, not when only the protection changed
    this.#transport.on('status', ({ connected, replaced }) => {
      const isChanged = replaced || !this.#isReached;
      this.#isReached = connected;
      this.#describe(false);
      this.emit('status', { connected, protection: this.#protection });
      if (connected && isChanged) this.#refresh().catch(report);
    });

    this.#transport.on('message', (data) => this.#link.receive(data));
  }

  #release() {
    if (this.#router) this.#attach();
    const run = {};
    this.#restoring = run;
    this.emit('open');
    this.#resume(run).catch((error) => this.#report(error));
  }

  register(unit, methods, options) {
    if (!this.#router) throw new TypeError('Registration requires WebRTC');
    return this.#router.register(unit, methods, options);
  }

  // One port per connection. A handler from a previous connection cannot
  // open or claim a stream on its replacement.
  #attach() {
    const link = this.#link;
    const { rtc, maxCalls = MAX_RTC_CALLS } = this.#options;
    const port = {
      maxCalls,
      discover: this.#host,
      postMessage: (data) => link.write(data),
      selects: (name) => link.selects(name),
      hops: () => this.#transport.hops(),
      endpoint: () => link.endpoint,
      binding: () => link.binding,
    };
    const check = () => {
      if (this.#port !== port || !this.active) throw resetReason();
    };
    const streams = {
      port: () => this.#port,
      getStream: (_, id, sealed) => {
        check();
        return this.#claimStream(id, sealed);
      },
      createStream: (_, name, size, id, options) => {
        check();
        return this.#createStream(name, size, options, id);
      },
    };
    this.#port = port;
    this.#router.attach(rtc?.peerId ?? this.url, port, streams);
  }

  #detach() {
    if (!this.#port) return;
    const port = this.#port;
    this.#port = null;
    const client = this.#router.detach(port);
    client.emit('close').catch((error) => this.#report(error));
  }

  #dispatch(data, packet, sealed) {
    const report = (error) => this.#report(error);
    if (typeof data !== 'string') {
      return void this.#handleBinary(data, sealed).catch(report);
    }
    try {
      this.#handlePacket(data, packet, sealed);
    } catch (error) {
      report(error);
    }
  }

  // Opening and closing are always announced, other changes only when real
  #describe(isForced) {
    const relayed = this.#transport.endpoint();
    const endpoint = relayed ?? this.#link.endpoint;
    const binding = relayed ? undefined : this.#link.binding;
    const hops = this.#transport.hops();
    const protection = describeProtection(hops, endpoint, binding);
    const isChanged = !sameProtection(this.#protection, protection);
    if (!isChanged && !isForced) return;
    this.#protection = protection;
    this.emit('protection', protection);
  }

  // Server forgets streams on disconnect, expected ones wait for a call
  #terminateStreams() {
    for (const entry of this.#streams) {
      const id = entry[0];
      if (!this.#router && this.#expected.has(id)) continue;
      this.#removeStream(id, entry[1]);
      entry[1].abort(new Error('Connection closed'));
    }
  }

  // Written calls are lost with the connection, queued ones wait for it
  #rejectCalls(onlySent) {
    const error = resetReason();
    for (const [id, call] of this.#calls) {
      if (onlySent && !call.sent) continue;
      takeCall(this.#calls, id).reject(error);
    }
  }

  #report(error) {
    emitError(this, error);
  }

  // A failed session does not reconnect until the application opens it
  #scheduleReconnect() {
    if (this.#transport.active || this.#link.halted) return;
    if (!Metacom.connections.has(this)) return;
    if (this.#reconnectTimer) return;
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      this.open().catch((error) => this.#report(error));
    }, this.#reconnectTimeout);
  }

  // Applies the policy again: past failures are cleared, a refusal by
  // policy is final for this URL and does not reconnect. close() meanwhile
  // rejects it with 'Connection closed', as while the transport connects
  async open() {
    const closes = this.#closes;
    // A transport still closing would report open: wait, then connect anew
    while (this.#closing) await this.#closing;
    if (!this.#transport.active) this.#link.reset();
    const refusal = this.#link.refusal();
    if (refusal) throw refusal;
    const checking = this.#host ? null : checkIdentity(this.#link.policy);
    if (checking) await checking;
    if (this.#closes !== closes) throw new Error('Connection closed');
    Metacom.connections.add(this);
    try {
      await this.#transport.open(this.#options);
    } catch (error) {
      this.#scheduleReconnect();
      throw error;
    }
    if (!this.#host) await this.#link.ready();
  }

  // The session ends here, before the transport reports its close: what
  // arrives meanwhile is dropped and the description has no session
  close() {
    this.#closes++;
    clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = null;
    this.#restoring = null;
    this.#refuseQueued(resetReason());
    Metacom.connections.delete(this);
    this.#detach();
    this.#expected.clear();
    this.#rejectCalls(false);
    this.#terminateStreams();
    this.#link.close();
    this.#describe(false);
    if (this.#transport.active && !this.#closing) this.#awaitClose();
    this.#transport.close();
  }

  // Settles when the transport reports the close, also within close()
  #awaitClose() {
    const closing = this.#transport.toPromise('close').then(() => {
      if (this.#closing === closing) this.#closing = null;
    });
    this.#closing = closing;
  }

  // Bytes bound to the endpoint session of this connection (see the
  // link). A connection another context negotiates for, like a tab behind
  // the proxy, holds no session of its own: EPROTECTION
  async exportBinding(label, context) {
    if (!this.#isRelayed) return this.#link.exportBinding(label, context);
    readExport(label, context);
    throw sessionFailure('EPROTECTION');
  }

  // Nothing is written while a required session is not established; what
  // the selection or a protected call or stream covers is sealed
  write(data) {
    return this.#write(data);
  }

  #write(data, options) {
    if (this.#link.held) throw new Error('Not connected');
    return this.#link.write(data, options);
  }

  drain() {
    return this.#link.drain();
  }

  send(packet) {
    this.#writePacket(packet);
  }

  #writePacket(packet, options = {}) {
    const data = JSON.stringify(packet);
    return this.#write(data, { ...options, packet });
  }

  setProxy(proxy) {
    if (proxy && this.#proxy && this.#proxy !== proxy) {
      throw new Error('Metacom already has a packet router');
    }
    this.#proxy = proxy;
  }

  // Timeout in ms, 0 keeps the packet queued until the connection is back.
  // Queued entry carries the id of its call, `cancel(id)` withdraws it
  deliver(data, timeout = this.#callTimeout, id = '') {
    return this.#enqueue({ data, packet: null, protect: false, id }, timeout);
  }

  // Id belongs to a call of this connection that has no answer yet
  pending(id) {
    return this.#calls.has(id);
  }

  // Packet of the call waits in the queue: it was not written and it may
  // still run after reconnect, for example when it came during restore
  queued(id) {
    return this.#outbox.has(id);
  }

  // Callee is told to stop the call, a call still queued is withdrawn
  // instead; a cancel of a sealed call is sealed
  cancel(id) {
    if (this.#outbox.delete(id)) return;
    if (this.#link.withdraw(id)) return;
    if (this.active) this.#writePacket({ type: 'cancel', id });
  }

  // Worker traffic follows this connection's policy. A local port can
  // additionally request protection for a stream. Calls wait offline as
  // deliver() does. False is a refusal by the policy, a packet not taken
  // for another reason throws. A refusal after queueing goes to the proxy.
  relay(packet, data, protect = false, timeout = this.#callTimeout) {
    if (typeof protect !== 'boolean') {
      throw new TypeError('Relay protect must be a boolean');
    }
    const type = packet?.type;
    if (type === 'cancel') {
      this.cancel(packet.id);
      return true;
    }
    // Download announcements belong to the worker's routing table.
    if (type === 'metacom:stream') return true;
    try {
      if (type === 'call') {
        const entry = { data, packet, protect, id: packet.id };
        const isTaken = this.#enqueue(entry, timeout);
        if (!isTaken) throw new MetacomError(SERVICE_UNAVAILABLE);
      } else {
        // A protected chunk goes only sealed or over a local link
        this.#write(data, { packet, protect });
      }
      return true;
    } catch (error) {
      if (isRefusal(error)) return false;
      throw error;
    }
  }

  // A packet that will not be written after all has its owner told: the
  // own call is rejected, the router answers a call of its port
  #refuse(id, error) {
    if (this.#calls.has(id)) return void this.#fail(id, error);
    const isCall = id !== '' && this.#proxy !== null;
    if (!isCall) return void this.#report(error);
    const isPublic = error instanceof MetacomError;
    const { message, code } = isPublic ? error : SERVICE_UNAVAILABLE;
    this.#proxy.refuse(id, { message, code });
  }

  #refuseQueued(error, entries = Array.from(this.#outbox)) {
    for (const [key, { id }] of entries) {
      this.#outbox.delete(key);
      this.#refuse(id, error);
    }
  }

  // Uploads end with their connection, so does a queued call that reads them
  #refuseStreamCalls() {
    const entries = Array.from(this.#outbox).filter(readsStreams);
    this.#refuseQueued(new MetacomError(SERVICE_UNAVAILABLE), entries);
  }

  // False when the packet is not taken: there is no connection and no place
  // to wait for it, or it is a call for uploads, which can not wait
  #enqueue(entry, timeout) {
    if (this.active && this.#restoring === null) {
      this.#writeQueued(entry);
      return true;
    }
    if (this.#queueSize === 0) return false;
    if (!this.active && entry.packet?.streams) return false;
    const key = entry.id || Symbol('packet');
    if (this.#outbox.has(key)) return false;
    if (this.#outbox.size >= this.#queueSize) this.#compact();
    if (this.#outbox.size >= this.#queueSize) return false;
    const expires = timeout === 0 ? 0 : Date.now() + timeout;
    this.#outbox.set(key, { ...entry, expires });
    return true;
  }

  // Written now, or sealed once the session gives keys; refused when it
  // never does
  #writeQueued(entry) {
    const { data, packet, protect, id } = entry;
    const fail = (error) => this.#refuse(id, error);
    this.#write(data, { id, packet, protect, fail });
    const call = this.#calls.get(id);
    if (call) call.sent = true;
  }

  #compact() {
    const now = Date.now();
    for (const [key, entry] of this.#outbox) {
      if (!isLive(entry, now)) this.#outbox.delete(key);
    }
  }

  // Session is restored before queued packets reach the server. When that
  // fails they are refused: they must not run under another identity
  async #resume(run) {
    const isCurrent = () => this.#restoring === run;
    if (!isCurrent()) return;
    try {
      if (this.#restore) await this.#restore(this);
    } catch (error) {
      if (isCurrent()) {
        this.#restoring = null;
        this.#refuseQueued(new MetacomError(SERVICE_UNAVAILABLE));
      }
      throw error;
    }
    if (!isCurrent()) return;
    this.#restoring = null;
    this.#flush();
  }

  // An entry leaves the queue as it is written, what a lost connection
  // leaves in it waits for the next one. Entries are sealed here with the
  // keys of the new session; one that can not be written fails alone
  #flush() {
    const now = Date.now();
    for (const [key, entry] of this.#outbox) {
      if (!this.active) return;
      this.#outbox.delete(key);
      if (!isLive(entry, now)) continue;
      try {
        this.#writeQueued(entry);
      } catch (error) {
        this.#refuse(entry.id, error);
      }
    }
  }

  getStream(id) {
    return this.#claimStream(id);
  }

  // A sealed call reads only a stream that arrived sealed, an unsealed one
  // only one that did not
  #claimStream(id, sealed) {
    const stream = this.#streams.get(id);
    if (!(stream instanceof MetaReadable)) {
      throw new Error('Stream is not initialized');
    }
    const isSealed = !this.#expected.has(id) && !this.#unsealed.has(stream);
    const isRefused = sealed !== undefined && sealed !== isSealed;
    if (isRefused) throw sessionFailure('EPROTECTION');
    stream.claim();
    return stream;
  }

  // Call ids are directional. A stream id names the same transfer on
  // both ends, including when the receiver picks it before the call.
  #streamId() {
    const id = this.#generateId();
    if (!this.#router) return id;
    return this.#host ? `h:${id}` : `c:${id}`;
  }

  // A protected stream goes sealed, or EPROTECTION when no session can
  // carry it; a tab marks it protected for the router of its worker
  createStream(name, size, options = {}) {
    return this.#createStream(name, size, options);
  }

  #createStream(name, size, options, id = this.#streamId()) {
    if (!isStreamMeta(name, size)) {
      throw new TypeError('Invalid stream metadata');
    }
    const protect = readProtectOption(options, 'Stream');
    if (this.#streams.has(id)) throw new Error('Stream id already in use');
    const onClose = (stream) => this.#removeStream(id, stream);
    const transport = this.#streamTransport(protect);
    const writable = new MetaWritable(id, name, size, transport, onClose);
    this.#streams.set(id, writable);
    if (protect) this.#protected.add(id);
    return writable;
  }

  // Writes of one stream: its init carries the protection, the link seals
  // the rest by its stream table, a chunk never goes plain when protected
  #streamTransport(protect) {
    const isRelayed = this.#isRelayed;
    const send = (packet) => {
      const isInit = packet.status === undefined;
      if (!protect || !isInit) return void this.#writePacket(packet);
      if (!isRelayed) return void this.#writePacket(packet, { protect });
      this.#writePacket({ ...packet, protect: true });
    };
    const write = (chunk) =>
      this.#write(chunk, { protect: protect && !isRelayed });
    const drain = () => this.drain();
    return { send, write, drain };
  }

  // Stream id is created by the receiver and passed to the server in args;
  // a protected one accepts only a sealed stream
  createReadable(options = {}) {
    const protect = readProtectOption(options, 'Stream');
    const id = this.#streamId();
    if (this.#streams.has(id)) throw new Error('Stream id already in use');
    const readable = this.#openReadable(id, '', 0);
    this.#expected.add(id);
    if (protect) this.#protected.add(id);
    try {
      if (this.#link.held) throw new Error('Not connected');
      this.#announce(id, protect);
    } catch (error) {
      this.#removeStream(id, readable);
      readable.abort(error);
      throw error;
    }
    return readable;
  }

  // Routers learn of the readable, a tab's worker also of its protection
  #announce(id, protect) {
    const isRelayed = this.#isRelayed;
    if (protect && !isRelayed) {
      if (!this.#link.protectable) throw sessionFailure('EPROTECTION');
      this.#link.expect(id);
    }
    if (this.#host || !announces(this.#transport)) return;
    const packet = { type: 'metacom:stream', id };
    if (protect && isRelayed) packet.protect = true;
    this.#writePacket(packet);
  }

  #removeStream(id, stream) {
    if (this.#streams.get(id) !== stream) return;
    this.#expected.delete(id);
    this.#protected.delete(id);
    this.#streams.delete(id);
    this.#link.release(id);
  }

  #openReadable(id, name, size, quota = null) {
    const cancel = (readable) => {
      this.#removeStream(id, readable);
      const packet = { type: 'stream', id, status: 'terminate' };
      if (this.active) this.#writePacket(packet);
    };
    const timeout = this.#callTimeout;
    const readable = new MetaReadable(id, name, size, {
      cancel,
      quota,
      timeout,
    });
    this.#streams.set(id, readable);
    return readable;
  }

  createBlobUploader(blob, options = {}) {
    const { name = 'blob', size } = blob;
    const consumer = this.createStream(name, size, options);
    const { id } = consumer;
    const upload = async () => {
      try {
        for await (const chunk of blob.stream()) {
          const bytes = binaryBytes(chunk);
          for (let i = 0; i < bytes.length; i += UPLOAD_CHUNK_BYTES) {
            const part = bytes.subarray(i, i + UPLOAD_CHUNK_BYTES);
            if (!consumer.write(part)) await consumer.drain();
          }
        }
        consumer.end();
      } catch (error) {
        consumer.terminate();
        throw error;
      }
    };
    return { id, upload };
  }

  // Synchronous for events and callbacks, only stream packets await.
  // A router gets each packet with whether it arrived sealed
  #handlePacket(data, packet, sealed) {
    if (!packet) throw new Error('Invalid JSON packet');
    const { type, id } = packet;
    const proxy = this.#proxy;
    if (type === 'event') {
      this.#handleEvent(packet);
      if (proxy) proxy.packet(packet, data, sealed);
      return;
    }
    if (!isId(id)) throw new Error('Packet structure error');
    if (type === 'call' || type === 'cancel') {
      if (!this.#port) return;
      if (type === 'cancel') return void this.#router.cancel(this.#port, id);
      return void this.#router.dispatch(this.#port, packet, sealed);
    }
    if (type === 'callback') {
      if (this.#calls.has(id)) return void this.#handleCallback(packet);
      const stream = this.#streams.get(id);
      if (stream && packet.error) {
        this.#removeStream(id, stream);
        return void stream.abort(new MetacomError(packet.error));
      }
      // Reply to a call that was cancelled, timed out, or already answered
      if (proxy) proxy.packet(packet, data, sealed);
      return;
    }
    if (type !== 'stream') return;
    const isForeign = proxy !== null && !this.#streams.has(id);
    if (isForeign) return void proxy.packet(packet, data, sealed);
    this.#handleStream(packet, sealed).catch((error) => this.#report(error));
  }

  #handleEvent(packet) {
    const route = split(packet.name, '/');
    const unit = route[0];
    const eventName = route[1];
    if (!Object.hasOwn(this.api, unit)) return;
    const emitted = this.api[unit].emit(eventName, packet.data);
    emitted.catch((error) => this.#report(error));
  }

  #handleCallback(packet) {
    const { id } = packet;
    const pending = takeCall(this.#calls, id);
    if (!pending) throw new Error(`Callback ${logText(id)} not found`);
    const { error, result } = packet;
    if (error) return void pending.reject(new MetacomError(error));
    pending.resolve(result);
  }

  async #handleStream(packet, sealed) {
    const { id, name, size, status } = packet;
    const stream = this.#streams.get(id);
    if (status === undefined) {
      if (!isStreamMeta(name, size)) {
        throw new TypeError('Invalid stream metadata');
      }
      if (this.#isUnsealedInit(id, sealed)) return void this.#refuseStream(id);
      if (this.#expected.delete(id)) {
        stream.name = name;
        stream.size = size;
        if (!sealed) this.#unsealed.add(stream);
        return;
      }
      // A party on the path may start a plain stream with the id of a sealed
      // one: the sealed one takes its place, readers of the plain one fail
      const isForged = sealed && this.#unsealed.has(stream);
      if (stream && !isForged) {
        throw new Error(`Stream ${logText(name)} is already initialized`);
      }
      if (isForged) {
        this.#streams.delete(id);
        stream.abort(sessionFailure('EPROTECTION'));
      }
      if (!this.#quota.accepts(id, name)) {
        return void this.#endInbound(id, LocalRouter.TOO_MANY_STREAMS);
      }
      const readable = this.#openReadable(id, name, size, this.#quota);
      if (!sealed) this.#unsealed.add(readable);
      return;
    }
    if (!stream) throw new Error(`Stream ${logText(id)} is not initialized`);
    const isEnd = status === 'end';
    if (!isEnd && status !== 'terminate') return;
    try {
      if (isEnd && stream instanceof MetaReadable) await stream.close();
      else stream.abort();
    } finally {
      this.#removeStream(id, stream);
    }
  }

  // A protected readable refuses a stream that did not arrive sealed and
  // tells the sender to stop it
  #isUnsealedInit(id, sealed) {
    if (sealed || !this.#protected.has(id)) return false;
    return !this.#isRelayed && !this.#link.local;
  }

  #refuseStream(id) {
    const stream = this.#streams.get(id);
    this.#removeStream(id, stream);
    stream.abort(sessionFailure('EPROTECTION'));
    const packet = { type: 'stream', id, status: 'terminate' };
    if (this.active) this.#writePacket(packet);
  }

  // Tells the sender of a stream that it ended: a peer that serves answers
  // with the reason, a client of a server has no replies
  #endInbound(id, error) {
    this.#link.release(id);
    if (this.#port) {
      return void this.#router.sendError(this.#port, id, error);
    }
    const packet = { type: 'stream', id, status: 'terminate' };
    if (this.active) this.#writePacket(packet);
  }

  async #handleBinary(input, sealed) {
    const byteView = binaryBytes(input);
    const { id, payload } = chunkDecode(byteView);
    const stream = this.#streams.get(id);
    if (!stream) {
      if (!this.#proxy) {
        throw new Error(`Stream ${logText(id)} is not initialized`);
      }
      return void this.#proxy.binary(id, byteView, sealed);
    }
    if (!(stream instanceof MetaReadable)) {
      throw new Error(`Stream ${logText(id)} is not readable`);
    }
    try {
      await stream.push(payload);
    } catch (error) {
      stream.abort(error);
      if (this.#streams.get(id) === stream) {
        this.#removeStream(id, stream);
        this.#endInbound(id, { message: error.message, code: 400 });
      }
      throw error;
    }
  }

  async load(...units) {
    if (!this.active) throw new Error('Not connected');
    await this.#introspect(units);
  }

  // Server methods appear in loaded units after proxy reaches the server
  async #refresh() {
    if (this.#units.size === 0) return;
    await this.#introspect(Array.from(this.#units.keys()));
  }

  // A worker that did not reach the server knows only a part of a unit, so
  // methods it does not list stay. An answer late after a newer one is old
  async #introspect(units) {
    const order = ++this.#introspections;
    const introspection = await this.call('system', 'introspect', units);
    const isComplete = !this.#isRelayed || this.#isReached;
    for (let i = 0; i < units.length; i++) {
      const unit = units[i];
      const loaded = this.#units.get(unit) ?? { names: new Set(), order: 0 };
      this.#units.set(unit, loaded);
      if (order < loaded.order) continue;
      loaded.order = order;
      const isListed = Object.hasOwn(introspection, unit);
      const names = isListed ? Object.keys(introspection[unit]) : [];
      if (isListed) this.#addMethods(unit, names, loaded.names);
      if (isComplete) this.#removeMethods(unit, names, loaded.names);
    }
  }

  // Unit emitter is reused to keep event listeners. Names of its own members
  // are not installed, nor `then`, which would make the unit a promise
  #addMethods(unit, names, made) {
    const methods = this.api[unit] ?? new Emitter();
    this.api[unit] = methods;
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      if (name in methods || name === 'then') continue;
      methods[name] = (args, options) => this.call(unit, name, args, options);
      made.add(name);
    }
  }

  // Only methods made here are removed, the unit stays with its listeners
  #removeMethods(unit, names, made) {
    for (const name of made) {
      if (names.includes(name)) continue;
      delete this.api[unit][name];
      made.delete(name);
    }
  }

  // A call the selection protects is sealed, waits for the session while
  // it is negotiated, or fails with EPROTECTION before anything is written
  async call(unit, name, args = {}, options = {}) {
    const method = `${unit}/${name}`;
    const settings = parseCallOptions(options, this.#callTimeout);
    if (!isStreamList(options?.streams)) {
      throw new TypeError('Call streams must be an array of stream ids');
    }
    settings.signal?.throwIfAborted();
    const id = this.#generateId();
    if (this.#calls.has(id)) throw new MetacomError(LocalRouter.DUPLICATE_CALL);
    const packet = { type: 'call', id, method, args };
    if (options?.timeout !== undefined) packet.timeout = options.timeout;
    if (options?.streams?.length > 0) packet.streams = options.streams;
    const data = JSON.stringify(packet);
    const promise = expectCall(this.#calls, id, settings, this.#cancelCall);
    try {
      const isAccepted = this.#post(id, data, settings.timeout, packet);
      if (!isAccepted) this.#fail(id, new MetacomError(SERVICE_UNAVAILABLE));
    } catch (error) {
      this.#fail(id, error);
    }
    return promise;
  }

  // Own calls skip the queue while the session is being restored
  #post(id, data, timeout, packet) {
    const entry = { data, packet, protect: false, id };
    if (!this.active) return this.#enqueue(entry, timeout);
    this.#writeQueued(entry);
    return true;
  }

  #fail(id, error) {
    takeCall(this.#calls, id)?.reject(error);
  }

  // The call is already rejected, nobody waits for it any more
  #cancelCall = (id) => {
    try {
      this.cancel(id);
    } catch (error) {
      this.#report(error);
    }
  };
}

Metacom.initialize();

// router.js

const { BAD_REQUEST, DUPLICATE_CALL, PROTECTION_REQUIRED } = LocalRouter;
const { encodeCallback, isLocalPort } = LocalRouter;

const SWEEP_INTERVAL_MS = 10 * 1000;
const PROXY_QUEUE_SIZE = 1000;
const UPSTREAM_REPLACED = {
  message: 'Upstream connection replaced',
  code: 503,
};
const STREAM_UNAVAILABLE = { message: 'Stream is not available', code: 503 };
const FINAL_STATUSES = ['end', 'terminate'];
// Streams of one port routed through the upstream at once, below what the
// upstream's connection bounds, so one port can not exhaust them
const PORT_STREAMS = 1024;
// Handlers a port with a network behind it may run at once
const PORT_CALLS = 1024;
// Finished uploads a port keeps routes for, to pass server errors; past it
// the oldest is let go
const FINISHED_ROUTES = 1024;

// Routes by stream id: a port with a session learns when one is let go,
// and routes that may go through an upstream are counted by port
class RouteTable extends Map {
  #counts = new Map();
  #finished = new Map();

  set(id, route) {
    const previous = this.get(id);
    this.uncount(previous);
    this.#unfinish(id, previous);
    super.set(id, route);
    if (route.upstream && !route.local) {
      const { port } = route;
      route.counted = true;
      this.#counts.set(port, this.upstreamRoutes(port) + 1);
    }
    return this;
  }

  delete(id) {
    const route = this.get(id);
    const isDeleted = super.delete(id);
    if (!isDeleted) return false;
    this.uncount(route);
    this.#unfinish(id, route);
    route.port.release?.(id);
    return true;
  }

  clear() {
    super.clear();
    this.#counts.clear();
    this.#finished.clear();
  }

  // A finished upload keeps its route only to pass server errors: it
  // takes no more chunks, does not count toward its port's share, and is
  // let go once its port has more finished than the bound
  finish(id, route) {
    route.finished = true;
    this.uncount(route);
    const { port } = route;
    const ids = this.#finished.get(port) ?? new Set();
    this.#finished.set(port, ids);
    ids.add(id);
    if (ids.size <= FINISHED_ROUTES) return;
    const [oldest] = ids;
    this.delete(oldest);
  }

  #unfinish(id, route) {
    if (!route?.finished) return;
    const ids = this.#finished.get(route.port);
    if (!ids?.delete(id)) return;
    if (ids.size === 0) this.#finished.delete(route.port);
  }

  upstreamRoutes(port) {
    return this.#counts.get(port) ?? 0;
  }

  // A new stream of a port past its share is refused
  isFull(port) {
    return this.upstreamRoutes(port) >= PORT_STREAMS;
  }

  // A route a local handler took, or of a finished upload, does not count
  uncount(route) {
    if (!route?.counted) return;
    route.counted = false;
    const count = this.upstreamRoutes(route.port) - 1;
    if (count > 0) this.#counts.set(route.port, count);
    else this.#counts.delete(route.port);
  }
}

// A protected route carries its stream sealed or not at all
const createRoute = (port, upload, expires, upstream = null) => ({
  port,
  upload,
  expires,
  upstream,
  packet: null,
  init: null,
  readable: null,
  writable: null,
  local: false,
  counted: false,
  finished: false,
  forwarded: false,
  sealed: false,
  protect: false,
});

const isOpenUpload = (route) => route?.upload === true && !route.finished;

// An upload that waits in the worker for a local handler or its call
const isHeld = (route) => route.readable !== null && !route.local;

// Anyone on the path of a port may start a plain stream with the id of a
// sealed one: the sealed one takes its place, readers of the plain one fail
const isPlainUpload = (route, port) => {
  const isUpload = route?.port === port && route.readable !== null;
  return isUpload && !route.sealed;
};

const isProtectionRefusal = (error) => error?.code === 'EPROTECTION';

// A route's init arrived sealed only when the port's session says so; a
// tab, and only a tab, may also ask for its stream to be protected
const protectRoute = (route, port, packet, sealed) => {
  route.sealed = sealed === true;
  const isAsked = packet.protect === true && isLocalPort(port);
  route.protect = route.sealed || isAsked;
};

// Protection never decreases on the way to a port: a local port carries
// the packet as is, a port with a session seals it, any other refuses it
const postTo = (port, data, protect = false) => {
  if (!protect || isLocalPort(port)) {
    port.postMessage(data);
    return true;
  }
  if (typeof port.protect !== 'function') return false;
  try {
    port.protect(data);
    return true;
  } catch (error) {
    if (isProtectionRefusal(error)) return false;
    throw error;
  }
};

// Only a trusted worker port may share a connection. A network peer
// terminates its calls and streams at its host.
const requireLocalPort = (port) => {
  if (!isLocalPort(port)) {
    throw new TypeError('An upstream requires local ports');
  }
};

// A given upstream already has its own protection policy
const createUpstream = (options) => {
  const { url, upstream, queueSize = PROXY_QUEUE_SIZE } = options;
  if (upstream && options.protection !== undefined) {
    throw new TypeError('Protection policy belongs to the upstream');
  }
  if (!url && !upstream) return null;
  return upstream ?? Metacom.create(url, { ...options, queueSize });
};

// Upstream refused by its policy waits for the application to open it
const isHalted = (upstream) => {
  const endpoint = upstream.protection?.endpoint;
  if (!endpoint) return false;
  return endpoint.state === 'failed' || endpoint.code === 'EUNENCRYPTED';
};

class MetacomRouter extends Emitter {
  #instance = generateUUID();
  #getClients = null;
  #localStreams = false;
  #localIntrospection = false;
  #forwards = null;
  #local = new LocalRouter(this);
  #ports = this.#local.ports;
  #peers = new Map();
  #calls = new Map();
  #invocations = new Map();
  #streams = new RouteTable();
  // Methods of units on the server. The worker keeps them while offline
  #interfaces = new Map();
  // Units this upstream connection described, with the number of the
  // introspection: an answer late after a newer one is old
  #described = new Map();
  #introspections = 0;
  #upstream = null;
  #unlisten = null;
  #retired = new WeakSet();
  #connecting = false;
  #attempted = false;
  #callTimeout = CALL_TIMEOUT_MS;
  #maxCalls = PORT_CALLS;
  #sweepInterval = SWEEP_INTERVAL_MS;
  #sweepTimer = null;
  // Bounds of the streams of each port that no handler took yet
  #unclaimed = null;

  get instance() {
    return this.#instance;
  }

  get server() {
    return this.#upstream;
  }

  get active() {
    return this.#upstream?.active ?? false;
  }

  constructor(options = {}) {
    super();
    const { callTimeout, sweepInterval } = options;
    const { maxUnclaimedStreams, maxUnclaimedBytes } = options;
    if (callTimeout) this.#callTimeout = callTimeout;
    if (options.maxCalls) this.#maxCalls = options.maxCalls;
    if (sweepInterval) this.#sweepInterval = sweepInterval;
    this.#unclaimed = { maxUnclaimedStreams, maxUnclaimedBytes };
    this.#localStreams = options.localStreams ?? false;
    this.#localIntrospection = options.localIntrospection ?? false;
    this.#forwards = options.forwards ?? null;
    this.#getClients = options.getClients ?? null;
    this.#upstream = createUpstream(options);
    if (this.#upstream) this.#unlisten = this.#listen(this.#upstream);
  }

  #listen(server) {
    const current = () => this.#upstream === server;
    const proxy = {
      packet: (packet, data, sealed = false) => {
        if (current()) this.#route(packet, data, sealed);
      },
      binary: (id, data) => {
        if (current()) this.#routeBinary(id, data);
      },
      refuse: (id, error) => {
        if (current()) this.#refuseCall(id, error);
      },
    };
    const open = () => {
      if (current()) this.#publishUpstream(true, false);
    };
    const close = () => {
      if (!current()) return;
      this.#described.clear();
      this.#abortStreams();
      this.#failSentCalls();
      this.#publishUpstream(false, false);
    };
    const error = (reason) => {
      if (current()) this.#escalate(reason);
    };
    const protection = (value) => {
      if (!current()) return;
      this.emit('protection', value).catch((reason) => this.#escalate(reason));
    };
    const unlisten = () => {
      server.off('open', open);
      server.off('close', close);
      server.off('error', error);
      server.off('protection', protection);
      server.setProxy(null);
    };
    server.setProxy(proxy);
    try {
      server.on('open', open);
      server.on('close', close);
      server.on('error', error);
      server.on('protection', protection);
    } catch (reason) {
      unlisten();
      throw reason;
    }
    return unlisten;
  }

  #publishUpstream(connected, replaced) {
    const server = this.#upstream;
    const status = { server, connected, replaced };
    this.emit('upstream', status).catch((error) => this.#escalate(error));
  }

  replaceUpstream(server) {
    if (!(server instanceof Metacom) || !server.active) {
      throw new TypeError('An active Metacom connection is required');
    }
    const previous = this.#upstream;
    if (server === previous) return;
    if (this.#retired.has(server)) throw new Error('Upstream is retired');
    if (!previous) {
      for (const port of this.#ports.keys()) requireLocalPort(port);
    }
    const unlisten = this.#listen(server);
    this.#unlisten?.();
    this.#upstream = server;
    this.#unlisten = unlisten;
    this.#connecting = false;
    this.#attempted = true;
    this.#interfaces.clear();
    this.#described.clear();
    this.#retireForwarding();
    if (previous) {
      this.#retired.add(previous);
      this.#closeRetired(previous);
    }
    if (this.#upstream === server) this.#publishUpstream(server.active, true);
  }

  #closeRetired(server) {
    const close = () => {
      try {
        server.close();
      } catch (error) {
        this.#escalate(error);
      }
    };
    // A connection attempt may still reach open after close on a transport.
    if (!server.active) server.once('open', close);
    close();
  }

  #retireForwarding() {
    for (const id of this.#calls.keys()) this.#endCall(id, UPSTREAM_REPLACED);
    for (const [id, stream] of this.#streams) {
      const { port, upload, expires, local, forwarded } = stream;
      if (local || (!forwarded && this.#localStreams)) continue;
      this.#streams.delete(id);
      if (!upload) {
        this.#sendTerminate(port, id);
      } else if (expires === 0) {
        this.#local.sendError(port, id, UPSTREAM_REPLACED);
      }
    }
  }

  // Server aborts the calls of a lost connection, queued ones still wait
  #failSentCalls() {
    for (const id of this.#calls.keys()) {
      if (!this.#upstream.queued(id)) this.#endCall(id, SERVICE_UNAVAILABLE);
    }
  }

  // Without its server a call fails, an introspection gets what is known
  #endCall(id, error) {
    const { port, units } = this.#calls.get(id);
    if (!units) return void this.#refuseCall(id, error);
    this.#calls.delete(id);
    this.#sendInterface(port, id, units);
  }

  async open() {
    if (!this.#upstream || this.#upstream.active) return;
    const upstream = this.#upstream;
    this.#connecting = !this.#attempted;
    try {
      await upstream.open();
    } catch (error) {
      if (this.#upstream === upstream) throw error;
    } finally {
      if (this.#upstream === upstream) {
        this.#connecting = false;
        this.#attempted = true;
        if (!upstream.active) this.#describePending();
      }
    }
  }

  close() {
    // A port attached with an empty id is not in the peers map
    const ports = Array.from(this.#ports.keys());
    for (let i = 0; i < ports.length; i++) this.#removePort(ports[i]);
    clearInterval(this.#sweepTimer);
    this.#sweepTimer = null;
    this.#calls.clear();
    this.#streams.clear();
    this.#upstream?.close();
  }

  register(unit, methods, options) {
    return this.#local.register(unit, methods, options);
  }

  broadcast(name, data) {
    this.#local.broadcast(name, data);
  }

  #escalate(error) {
    emitError(this, error);
  }

  port(id) {
    return this.#peers.get(id);
  }

  attach(port, options = {}) {
    if (!port) return;
    if (this.#upstream) requireLocalPort(port);
    const id = options.id ?? generateUUID();
    const clientId = options.clientId ?? '';
    const callTimeout = options.callTimeout ?? this.#callTimeout;
    this.detach(id);
    const entry = this.#local.attach(id, port, this, this.#invocations);
    const units = new Set();
    // Only a port with a session marks what arrived sealed
    const onMessage = ({ data, sealed }) => {
      this.receive(port, data, sealed === true);
    };
    const onClose = () => this.#removePort(port);
    const listeners = { onMessage, onClose };
    const quota = new StreamQuota(this.#unclaimed);
    Object.assign(entry, {
      clientId,
      callTimeout,
      units,
      listeners,
      quota,
    });
    if (id) this.#peers.set(id, port);
    port.addEventListener('message', onMessage);
    port.addEventListener('close', onClose);
    port.start();
    this.#startSweep();
    this.emit('connect', id);
    if (!this.#upstream || this.active || isHalted(this.#upstream)) return;
    this.open().catch((error) => this.#escalate(error));
  }

  detach(id) {
    const port = this.#peers.get(id);
    if (port) this.#removePort(port);
  }

  #removePort(port) {
    if (!this.#ports.has(port)) return;
    const { id, client, listeners } = this.#ports.get(port);
    this.#peers.delete(id);
    port.removeEventListener?.('message', listeners.onMessage);
    port.removeEventListener?.('close', listeners.onClose);
    this.#local.detach(port);
    for (const [callId, call] of this.#calls) {
      if (call.port !== port) continue;
      this.#calls.delete(callId);
      this.#cancelUpstream(callId);
    }
    for (const entry of this.#streams) {
      const streamId = entry[0];
      const stream = entry[1];
      if (stream.port !== port) continue;
      this.#streams.delete(streamId);
      const error = new Error('Peer disconnected');
      stream.readable?.abort(error);
      stream.writable?.abort(error);
      if (stream.forwarded && stream.expires === 0) {
        this.#terminateUpstream(streamId);
      }
    }
    port.close();
    client.emit('close').catch((error) => this.#escalate(error));
    this.emit('disconnect', id);
  }

  // Server stops the call, a call still queued upstream is withdrawn
  #cancelUpstream(id) {
    try {
      this.#upstream.cancel(id);
    } catch (error) {
      this.#escalate(error);
    }
  }

  #terminateUpstream(id) {
    if (!this.active) return;
    try {
      this.#upstream.send({ type: 'stream', id, status: 'terminate' });
    } catch (error) {
      this.#escalate(error);
    }
  }

  #startSweep() {
    if (this.#sweepTimer) return;
    const sweep = () => this.#sweep();
    this.#sweepTimer = startInterval(sweep, this.#sweepInterval);
  }

  #sweep() {
    const now = Date.now();
    for (const [id, { expires, units }] of this.#calls) {
      if (expires === 0 || expires > now) continue;
      this.#calls.delete(id);
      if (!units) this.#cancelUpstream(id);
    }
    for (const entry of this.#streams) {
      const [id, stream] = entry;
      const { expires, port, upload } = stream;
      const isExpired = expires !== 0 && expires <= now;
      if (!isExpired) continue;
      this.#streams.delete(id);
      stream.readable?.abort(new Error('Stream expired'));
      if (!upload) this.#sendTerminate(port, id);
    }
    this.#sweepClients().catch((error) => this.#escalate(error));
  }

  // Closed tab is not listed by the browser, its port gives no signal
  async #sweepClients() {
    if (!this.#getClients) return;
    const list = await this.#getClients();
    if (!list) return;
    const alive = new Set();
    for (let i = 0; i < list.length; i++) alive.add(list[i].id);
    for (const entry of this.#ports) {
      const { clientId } = entry[1];
      const isClosed = clientId !== '' && !alive.has(clientId);
      if (isClosed) this.#removePort(entry[0]);
    }
  }

  // A worker publishes an event to the tabs listening to its unit.
  #publish(name, data) {
    if (typeof name !== 'string') return;
    const { unit } = parseMethod(name);
    for (const [port, { units }] of this.#ports) {
      if (units.has(unit)) LocalRouter.post(this, port, data, true);
    }
  }

  // Data of a port, sealed when it arrived in the port's session, with its
  // packet when the session has parsed it
  receive(port, data, sealed = false, packet = null) {
    if (!this.#ports.has(port)) return;
    if (typeof data === 'string') {
      const parsed = packet ?? jsonParse(data);
      return void this.#receivePacket(port, parsed, data, sealed);
    }
    if (ArrayBuffer.isView(data)) this.#forwardChunk(port, data);
  }

  #receivePacket(port, packet, data, sealed) {
    if (!packet) return void this.#local.sendError(port, '', BAD_REQUEST);
    const { type, id } = packet;
    if (!isId(id)) return void this.#local.sendError(port, '', BAD_REQUEST);
    if (type === 'call') {
      return void this.#dispatchCall(port, packet, data, sealed);
    }
    if (type === 'cancel') return void this.#cancel(port, id);
    if (type === 'stream') {
      return void this.#forwardStream(port, packet, data, sealed);
    }
    if (type === 'metacom:stream') {
      const protect = packet.protect === true && isLocalPort(port);
      return void this.#expectStream(port, id, protect);
    }
    this.#local.sendError(port, id, BAD_REQUEST);
  }

  // Cancel stops the call of the same port only, other ids are ignored
  #cancel(port, id) {
    if (this.#local.cancel(port, id)) return;
    if (this.#calls.get(id)?.port !== port) return;
    this.#calls.delete(id);
    this.#cancelUpstream(id);
  }

  // A peer serves local methods only. Workers may forward a missing method
  // that forwards allows
  #dispatchCall(port, packet, data, sealed) {
    const maxCalls = isLocalPort(port) ? Infinity : this.#maxCalls;
    const worker = { server: this.server, calls: this.#calls, maxCalls };
    const route = this.#local.dispatch(port, packet, sealed, worker);
    if (!route) return;
    const { unit, name } = route;
    if (unit === 'system' && name === 'introspect') {
      return void this.#introspect(port, packet, data);
    }
    const { id, streams = [] } = packet;
    if (this.#isTaken(id)) {
      return void this.#local.sendError(port, id, DUPLICATE_CALL);
    }
    const call = this.#createCall(port, packet);
    call.uploads = this.#heldUploads(port, streams);
    const isForwarded = this.#upstream && this.#isForwarded(unit, name);
    if (!isForwarded) return void this.#refuseCall(id, SERVICE_UNAVAILABLE);
    const error = this.#forwardHeld(port, streams);
    if (error) return void this.#refuseCall(id, error);
    this.#forwardCall(id, call, packet, data);
  }

  // Without a name: whether some method of the unit may go
  #isForwarded(unit, name) {
    return this.#forwards === null || this.#forwards(unit, name) === true;
  }

  // The id space of the upstream is shared with its own calls, for example
  // `context.server` ones: the server would answer 409 to either of them
  #isTaken(id) {
    if (this.#calls.has(id) || this.#invocations.has(id)) return true;
    return this.#upstream?.pending(id) === true;
  }

  // Call packet timeout (ms) overrides the route lifetime of the port,
  // 0 keeps the route until the reply, a cancel, or the port is gone
  #createCall(port, packet, units = null) {
    const { id, timeout } = packet;
    const lifetime = timeout ?? this.#ports.get(port).callTimeout;
    const expires = lifetime === 0 ? 0 : Date.now() + lifetime;
    const call = { port, lifetime, expires, units, order: 0, uploads: [] };
    this.#calls.set(id, call);
    return call;
  }

  // The route may be gone after a write that closed the connection
  #forwardCall(id, call, packet, data) {
    const error = this.#relay(packet, data, false, call.lifetime);
    if (error && this.#calls.get(id) === call) this.#refuseCall(id, error);
  }

  // A call that does not go to the server ends the uploads it was to take
  // there. An introspection of local units is answered here instead
  #refuseCall(id, error) {
    const call = this.#calls.get(id);
    if (!call) return;
    const { port, units, uploads } = call;
    this.#calls.delete(id);
    for (const [streamId, stream] of uploads) {
      this.#failUpload(streamId, stream, error);
    }
    const isLocal = units !== null && this.#servesUnits(units);
    if (isLocal) this.#sendInterface(port, id, units);
    else this.#local.sendError(port, id, error);
  }

  // The reply to a call is its handler's alone: a stream refused while a
  // call of the port with the same id runs is answered without the id
  #refuseUpload(port, id, error) {
    if (!this.#ports.has(port)) return;
    const isLocal = this.#invocations.get(id)?.port === port;
    const isCall = isLocal || this.#calls.get(id)?.port === port;
    this.#local.sendError(port, isCall ? '' : id, error);
  }

  // With localIntrospection units that all have local methods are answered
  // without the server, once their methods there are known
  #servesUnits(units) {
    if (!this.#localIntrospection) return false;
    return units.every((unit) => this.#local.units.has(unit));
  }

  // A local unit that forwards lets go may have methods on the server too,
  // which it was not asked about yet. Without forwards nobody says so and a
  // local unit is answered at once
  #isUndescribed(unit) {
    if (this.#forwards === null || this.#described.has(unit)) return false;
    return this.#isForwarded(parseMethod(unit).unit);
  }

  // Offline tab gets local and cached methods, the rest after reconnect
  #introspect(port, packet, data) {
    const { id, args } = packet;
    const units = Array.isArray(args) ? args : [];
    const loaded = this.#ports.get(port).units;
    for (let i = 0; i < units.length; i++) loaded.add(units[i]);
    const isLocal = this.#servesUnits(units);
    const isReachable = this.active || (this.#connecting && !isLocal);
    const isKnown = isLocal && !units.some((unit) => this.#isUndescribed(unit));
    if (isKnown || !isReachable) {
      return void this.#sendInterface(port, id, units);
    }
    if (this.#isTaken(id)) {
      return void this.#local.sendError(port, id, DUPLICATE_CALL);
    }
    const call = this.#createCall(port, packet, units);
    call.order = ++this.#introspections;
    this.#forwardCall(id, call, packet, data);
  }

  #sendInterface(port, id, units) {
    const result = this.#describe(units);
    LocalRouter.post(this, port, encodeCallback(id, result));
  }

  // Introspection waits for the first connection attempt only
  #describePending() {
    for (const entry of this.#calls) {
      const id = entry[0];
      const { port, units } = entry[1];
      if (!units) continue;
      this.#calls.delete(id);
      this.#cancelUpstream(id);
      this.#sendInterface(port, id, units);
    }
  }

  #describe(units) {
    return this.#local.describe(units, (unit) => this.#remoteMethods(unit));
  }

  // Upstream methods of a unit that calls may go to, null for none
  #remoteMethods(unit) {
    const remote = this.#interfaces.get(unit) ?? null;
    if (!remote || this.#forwards === null) return remote;
    const target = parseMethod(unit).unit;
    const isForwarded = (name) => this.#isForwarded(target, name);
    const names = Object.keys(remote).filter(isForwarded);
    if (names.length === 0) return null;
    const methods = {};
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      methods[name] = remote[name];
    }
    return methods;
  }

  #mergeInterfaces({ units, order }, packet, data) {
    const { id, result } = packet;
    if (!result) {
      const isLocal = this.#servesUnits(units);
      return isLocal ? encodeCallback(id, this.#describe(units)) : data;
    }
    for (let i = 0; i < units.length; i++) {
      const unit = units[i];
      if (order < (this.#described.get(unit) ?? 0)) continue;
      this.#described.set(unit, order);
      if (Object.hasOwn(result, unit)) this.#interfaces.set(unit, result[unit]);
      else this.#interfaces.delete(unit);
    }
    return encodeCallback(id, this.#describe(units));
  }

  #sendTerminate(port, id) {
    const packet = { type: 'stream', id, status: 'terminate' };
    LocalRouter.post(this, port, JSON.stringify(packet));
  }

  // A stream past the share of its port: the port lets it go at once
  #refuseStream(port, id) {
    this.#refuseUpload(port, id, LocalRouter.TOO_MANY_STREAMS);
    port.release?.(id);
  }

  // Null once the upstream took the packet, else the error for the port
  #relay(packet, data, protect, timeout) {
    try {
      const isTaken = this.#upstream.relay(packet, data, protect, timeout);
      return isTaken ? null : PROTECTION_REQUIRED;
    } catch (error) {
      // A refusal answers the port, any other failure is of the connection
      if (!(error instanceof MetacomError)) this.#escalate(error);
      return SERVICE_UNAVAILABLE;
    }
  }

  // A failed upload gives back its route even if the upstream stays open
  #failUpload(id, stream, error) {
    if (this.#streams.get(id) !== stream) return;
    this.#streams.delete(id);
    stream.readable?.abort();
    this.#local.sendError(stream.port, id, error);
    const isOpen = stream.forwarded && stream.upstream === this.#upstream;
    if (isOpen) this.#terminateUpstream(id);
  }

  // A packet or a chunk of an upload, its init goes first
  #relayUpload(id, stream, packet, data) {
    const failure = stream.forwarded ? null : this.#forwardInit(stream);
    const error = failure ?? this.#relay(packet, data, stream.protect);
    if (error) this.#failUpload(id, stream, error);
    return error === null;
  }

  // Finished upload keeps its route for a while to pass server errors. A
  // stream whose init arrived sealed, or that a tab marked protected, is
  // protected on the upstream too
  #forwardStream(port, packet, data, sealed) {
    const { id, status } = packet;
    const existing = this.#streams.get(id);
    if (existing && existing.port !== port) {
      return void this.#refuseUpload(port, id, BAD_REQUEST);
    }
    if (status === 'terminate' && existing && !existing.upload) {
      this.#streams.delete(id);
      if (existing.writable) existing.writable.abort();
      if (existing.forwarded) this.#terminateUpstream(id);
      return;
    }
    if (this.#localStreams) {
      return void this.#localStream(port, packet, data, sealed);
    }
    if (!this.active) {
      this.#streams.delete(id);
      return void this.#refuseUpload(port, id, SERVICE_UNAVAILABLE);
    }
    const isInit = status === undefined;
    const invalidInit =
      isInit && (existing || !isStreamMeta(packet.name, packet.size));
    const isOpen = isOpenUpload(existing);
    const invalidEnd = !isInit && (!isOpen || !FINAL_STATUSES.includes(status));
    if (invalidInit || invalidEnd) {
      return void this.#refuseUpload(port, id, BAD_REQUEST);
    }
    if (isInit && this.#streams.isFull(port)) {
      return void this.#refuseStream(port, id);
    }
    if (isInit) {
      const stream = this.#createUpload(port, packet, data, sealed);
      const error = this.#forwardInit(stream);
      if (error) this.#failUpload(id, stream, error);
    } else if (this.#relayUpload(id, existing, packet, data)) {
      this.#finishUpload(id, existing);
    }
  }

  #createUpload(port, packet, data, sealed) {
    const stream = createRoute(port, true, 0, this.#upstream);
    stream.packet = packet;
    stream.init = data;
    protectRoute(stream, port, packet, sealed);
    this.#streams.set(packet.id, stream);
    return stream;
  }

  #finishUpload(id, stream) {
    const { callTimeout } = this.#ports.get(stream.port);
    stream.expires = Date.now() + callTimeout;
    this.#streams.finish(id, stream);
  }

  // A local handler takes an upload of its port: it no longer goes
  // upstream, expires or counts as unclaimed. A sealed call takes only a
  // stream that arrived sealed, an unsealed one only one that did not,
  // others stay as they are
  getStream(port, id, sealed) {
    const stream = this.#streams.get(id);
    const isOwned = stream?.port === port && stream.readable !== null;
    if (!isOwned) throw new Error('Local stream is not available');
    const isRefused = sealed !== undefined && sealed !== stream.sealed;
    if (isRefused) throw sessionFailure('EPROTECTION');
    stream.local = true;
    stream.expires = 0;
    this.#streams.uncount(stream);
    stream.readable.claim();
    return stream.readable;
  }

  // A protected stream goes only sealed or to a local port
  createStream(port, name, size, id = generateUUID(), options = {}) {
    if (!this.#ports.has(port)) throw new Error('Peer disconnected');
    const protect = readProtectOption(options, 'Stream');
    const existing = this.#streams.get(id);
    if (
      existing &&
      (existing.port !== port || existing.upload || existing.writable)
    ) {
      throw new Error('Stream id already in use');
    }
    if (!isStreamMeta(name, size)) {
      throw new TypeError('Invalid stream metadata');
    }
    const stream = createRoute(port, false, 0);
    stream.local = true;
    stream.protect = protect;
    this.#streams.set(id, stream);
    const mustSeal = protect && !isLocalPort(port);
    const transport = {
      send: (packet) => {
        if (!this.#ports.has(port)) return;
        const isInit = packet.status === undefined;
        const data = JSON.stringify(packet);
        const isPosted = postTo(port, data, protect && isInit);
        if (!isPosted) throw sessionFailure('EPROTECTION');
      },
      write: (data) => {
        if (!this.#ports.has(port)) throw new Error('Peer disconnected');
        const isRefused = mustSeal && port.protects?.(id) !== true;
        if (isRefused) throw sessionFailure('EPROTECTION');
        return port.postMessage(data);
      },
      drain: () => port.drain?.() ?? Promise.resolve(),
    };
    const onClose = () => {
      if (this.#streams.get(id) === stream) this.#streams.delete(id);
    };
    try {
      stream.writable = new MetaWritable(id, name, size, transport, onClose);
      return stream.writable;
    } catch (error) {
      // The download a tab expects still waits for its stream
      const isExpected = existing && this.#streams.get(id) === stream;
      if (isExpected) this.#streams.set(id, existing);
      else onClose();
      throw error;
    }
  }

  // An init waits with its readable for a local handler or, behind an
  // upstream, for its first chunk or a call that lists it to go there;
  // with forwards only for that call.
  // Past the streams of its port that no handler took it is refused
  #localStream(port, packet, data, sealed) {
    const { id, name, size, status } = packet;
    let stream = this.#streams.get(id);
    if (status === undefined) {
      const isForged = sealed && isPlainUpload(stream, port);
      const isTaken = stream !== undefined && !isForged;
      if (isTaken || !isStreamMeta(name, size)) {
        return void this.#refuseUpload(port, id, BAD_REQUEST);
      }
      if (isForged) {
        this.#streams.delete(id);
        stream.readable.abort(sessionFailure('EPROTECTION'));
      }
      const { quota } = this.#ports.get(port);
      if (!quota.accepts(id, name) || this.#streams.isFull(port)) {
        return void this.#refuseStream(port, id);
      }
      stream = this.#createUpload(port, packet, data, sealed);
      stream.expires = Date.now() + this.#callTimeout;
      stream.readable = this.#createReadable(port, id, stream, quota);
      return;
    }
    if (!isOpenUpload(stream) || !FINAL_STATUSES.includes(status)) {
      return void this.#refuseUpload(port, id, BAD_REQUEST);
    }
    if (this.#holdsUpload(stream)) {
      const { readable } = stream;
      const isEnd = status === 'end';
      if (!isEnd) {
        this.#streams.delete(id);
        readable.abort();
        return;
      }
      // A sealed upload may take the place of this one while it waits
      const isCurrent = () => this.#streams.get(id) === stream;
      const fail = (error) => {
        const { message } = error;
        if (isCurrent()) this.#refuseUpload(port, id, { message, code: 400 });
      };
      const finish = () => {
        if (isCurrent()) this.#streams.delete(id);
      };
      readable.close().catch(fail).finally(finish);
      return;
    }
    const isRelayed = this.#relayUpload(id, stream, packet, data);
    if (isRelayed) this.#finishUpload(id, stream);
  }

  #createReadable(port, id, stream, quota) {
    const { name, size } = stream.packet;
    const cancel = () => {
      if (this.#streams.get(id) !== stream) return;
      this.#streams.delete(id);
      this.#sendTerminate(port, id);
    };
    return new MetaReadable(id, name, size, { cancel, quota });
  }

  // The init goes upstream once, with the protection of its route. Its
  // readable is let go: no local handler takes the stream after this
  #forwardInit(stream) {
    stream.readable?.abort();
    stream.readable = null;
    if (stream.upstream !== this.#upstream) return UPSTREAM_REPLACED;
    if (!this.active) return SERVICE_UNAVAILABLE;
    const error = this.#relay(stream.packet, stream.init, stream.protect);
    if (error) return error;
    stream.forwarded = true;
    stream.packet = null;
    stream.init = null;
    return null;
  }

  #heldUploads(port, ids) {
    const uploads = [];
    for (let i = 0; i < ids.length; i++) {
      const stream = this.#streams.get(ids[i]);
      const isOwned = stream?.port === port && isHeld(stream);
      if (isOwned) uploads.push([ids[i], stream]);
    }
    return uploads;
  }

  // Uploads a call lists go upstream before it, as the call may read them
  // there: all of them are checked first. Their routes then live as
  // forwarded ones do, until the end of the stream
  #forwardHeld(port, ids) {
    if (ids.length === 0) return null;
    const isReady = (id) => this.#isForwardable(port, this.#streams.get(id));
    if (!this.active || !ids.every(isReady)) return STREAM_UNAVAILABLE;
    for (let i = 0; i < ids.length; i++) {
      const stream = this.#streams.get(ids[i]);
      if (!stream) return STREAM_UNAVAILABLE;
      if (stream.forwarded) continue;
      const error = this.#forwardInit(stream);
      if (error) return error;
      stream.expires = 0;
    }
    return null;
  }

  // An upload of the port the server has or can still get whole: chunks
  // held here, which end the deadline of an upload, do not follow its init
  #isForwardable(port, stream) {
    const isUpload = stream?.port === port && stream.upload && !stream.local;
    if (!isUpload || stream.upstream !== this.#upstream) return false;
    return stream.forwarded || stream.expires !== 0;
  }

  // An upload stays in the worker until a local handler takes it or, when
  // forwards limits the calls, until a call that goes upstream lists it
  #holdsUpload(stream) {
    if (stream.local || !this.#upstream) return true;
    return this.#forwards !== null && !stream.forwarded;
  }

  #localChunk(port, data) {
    const { id, payload } = chunkDecode(data);
    const stream = this.#streams.get(id);
    if (!isOpenUpload(stream) || stream.port !== port) {
      return void this.#refuseUpload(port, id, BAD_REQUEST);
    }
    stream.expires = 0;
    if (this.#holdsUpload(stream)) {
      const { readable } = stream;
      readable.push(payload).catch((error) => {
        // One past its size has left its id already, another may have it
        const current = this.#streams.get(id);
        if (current && current !== stream) return;
        this.#streams.delete(id);
        readable.abort(error);
        this.#refuseUpload(port, id, { message: error.message, code: 400 });
      });
      return;
    }
    this.#relayUpload(id, stream, null, data);
  }

  #forwardChunk(port, data) {
    if (this.#localStreams) return void this.#localChunk(port, data);
    if (!this.active) return;
    const { id } = chunkDecode(data);
    const stream = this.#streams.get(id);
    if (!isOpenUpload(stream) || stream.port !== port) {
      return void this.#refuseUpload(port, id, BAD_REQUEST);
    }
    this.#relayUpload(id, stream, null, data);
  }

  // Tab creates download stream id before the call that fills the stream;
  // one it marks protected accepts only a sealed stream from upstream
  #expectStream(port, id, protect) {
    if (this.#streams.has(id)) return;
    if (this.#streams.isFull(port)) {
      return void this.#refuseStream(port, id);
    }
    const { callTimeout } = this.#ports.get(port);
    const expires = Date.now() + 2 * callTimeout;
    const route = createRoute(port, false, expires, this.#upstream);
    route.protect = protect;
    this.#streams.set(id, route);
  }

  // The worker owns the expectation until init. The link starts tracking
  // the protected stream when it receives the first sealed packet.
  #route(packet, data, sealed) {
    const { type, id } = packet;
    if (type === 'event') return void this.#publish(packet.name, data);
    if (type === 'callback') {
      return void this.#routeCallback(packet, data);
    }
    const stream = this.#streams.get(id);
    if (!stream || stream.local || stream.upstream !== this.#upstream) {
      if (packet.status === undefined) this.#terminateUpstream(id);
      return;
    }
    const isInit = packet.status === undefined;
    if (stream.protect && !sealed && !this.#isLocalUpstream()) {
      // A protected download that arrived plain is ended on both sides
      this.#streams.delete(id);
      this.#local.sendError(stream.port, id, PROTECTION_REQUIRED);
      return void this.#terminateUpstream(id);
    }
    if (isInit) {
      stream.expires = 0;
      stream.forwarded = true;
    } else {
      this.#streams.delete(id);
    }
    LocalRouter.post(this, stream.port, data);
  }

  #isLocalUpstream() {
    return this.#upstream.protection?.selected === 'local';
  }

  // Server reports stream errors as callbacks with stream id
  #routeCallback(packet, data) {
    const { id } = packet;
    const call = this.#calls.get(id);
    if (call) {
      this.#calls.delete(id);
      const { port, units } = call;
      const reply = units ? this.#mergeInterfaces(call, packet, data) : data;
      LocalRouter.post(this, port, reply);
      return;
    }
    const stream = this.#streams.get(id);
    if (stream && !stream.local && stream.upstream === this.#upstream) {
      if (packet.error) this.#streams.delete(id);
      LocalRouter.post(this, stream.port, data);
    }
  }

  #routeBinary(id, data) {
    const stream = this.#streams.get(id);
    if (!stream?.forwarded || stream.upload) return;
    LocalRouter.post(this, stream.port, data);
  }

  // Server forgets streams on reconnect, expected downloads stay routed
  #abortStreams() {
    for (const entry of this.#streams) {
      const id = entry[0];
      const { port, expires, upload, forwarded } = entry[1];
      if (expires !== 0 || !forwarded) continue;
      if (upload) this.#local.sendError(port, id, SERVICE_UNAVAILABLE);
      else this.#sendTerminate(port, id);
      this.#streams.delete(id);
    }
  }
}

// peer.js

const PORT_NOT_FOUND = { message: 'Not Found', code: 404 };

const failurePacket = (id, error) => {
  const message = error?.message ?? `${error}`;
  const code = error?.code;
  const isCode = typeof code === 'number' || typeof code === 'string';
  const failure = { message, code: isCode ? code : 500 };
  return { type: 'callback', id, error: failure };
};

// Peer modes share one surface, each overrides what it supports
class PeerMode {
  // eslint-disable-next-line class-methods-use-this
  connection() {
    throw new TypeError('Streams require WebRTC');
  }

  // eslint-disable-next-line class-methods-use-this
  send() {}

  // eslint-disable-next-line class-methods-use-this
  subscribe() {}

  // eslint-disable-next-line class-methods-use-this
  unsubscribe() {}

  // eslint-disable-next-line class-methods-use-this
  broadcast() {}

  // eslint-disable-next-line class-methods-use-this
  protection() {
    return null;
  }
}

// Symmetric link on one MessagePort: packets are posted as objects,
// so structured clone keeps Date, Map, Set, undefined, and typed arrays
class PortLink extends PeerMode {
  #peer;
  #port;
  #callTimeout;
  #units = new Map();
  #calls = new Map();
  #serving = new Map();
  #subscribers = new Map();
  #sequence = 0;
  #closed = true;
  #onMessage = null;
  #onClose = null;

  // Both ends of a port are local, there is no session to negotiate
  constructor(peer, options) {
    super();
    if (options.protection !== undefined) {
      throw new TypeError('A port link has no endpoint session');
    }
    this.#peer = peer;
    this.#port = options.port;
    this.#callTimeout = options.callTimeout || CALL_TIMEOUT_MS;
    this.#onMessage = (event) => this.#receive(event.data);
    this.#onClose = () => this.#lost();
  }

  get active() {
    return !this.#closed;
  }

  // The other end of a MessagePort is in this process or its page
  // eslint-disable-next-line class-methods-use-this
  protection() {
    return PORT_PROTECTION;
  }

  register(unit, methods, options = {}) {
    requirePublicAccess(options);
    return registerUnit(this.#units, unit, methods);
  }

  async open() {
    if (!this.#closed) return;
    this.#closed = false;
    this.#port.addEventListener('message', this.#onMessage);
    this.#port.addEventListener('close', this.#onClose);
    this.#port.start?.();
  }

  async call(unit, name, args, options = {}) {
    if (this.#closed) throw new Error('Link closed');
    const settings = parseCallOptions(options, this.#callTimeout);
    settings.signal?.throwIfAborted();
    const id = `${++this.#sequence}`;
    const method = `${unit}/${name}`;
    const promise = expectCall(this.#calls, id, settings, this.#cancelCall);
    try {
      this.#port.postMessage({ type: 'call', id, method, args });
    } catch (error) {
      takeCall(this.#calls, id)?.reject(error);
    }
    return promise;
  }

  // The call is already rejected, the other end is told to stop it
  #cancelCall = (id) => {
    if (this.#closed) return;
    try {
      this.#port.postMessage({ type: 'cancel', id });
    } catch (error) {
      emitError(this.#peer, error);
    }
  };

  send(unit, event, data) {
    if (this.#closed) return;
    const name = `${unit}/${event}`;
    this.#port.postMessage({ type: 'event', name, data });
  }

  subscribe(unit, event, handler) {
    const name = `${unit}/${event}`;
    const found = this.#subscribers.get(name);
    const handlers = found ?? [];
    if (handlers.includes(handler)) return;
    handlers.push(handler);
    if (!found) this.#subscribers.set(name, handlers);
  }

  unsubscribe(unit, event, handler) {
    const name = `${unit}/${event}`;
    const handlers = this.#subscribers.get(name);
    if (!handlers) return;
    const index = handlers.indexOf(handler);
    if (index === -1) return;
    handlers.splice(index, 1);
    if (handlers.length === 0) this.#subscribers.delete(name);
  }

  close() {
    if (this.#closed) return;
    this.#shutdown();
    this.#port.close?.();
  }

  #shutdown() {
    this.#closed = true;
    this.#port.removeEventListener('message', this.#onMessage);
    this.#port.removeEventListener('close', this.#onClose);
    const reason = resetReason('Link closed');
    for (const id of Array.from(this.#calls.keys())) {
      takeCall(this.#calls, id).reject(reason);
    }
    for (const controller of this.#serving.values()) controller.abort(reason);
    this.#serving.clear();
    this.#subscribers.clear();
    this.#peer.emit('close');
  }

  #lost() {
    if (!this.#closed) this.#shutdown();
  }

  #receive(data) {
    if (this.#closed || typeof data !== 'object' || data === null) return;
    const { type } = data;
    if (type === 'call') this.#serve(data);
    else if (type === 'cancel') this.#cancelServing(data.id);
    else if (type === 'callback') this.#settleCall(data);
    else if (type === 'event') this.#publish(data);
  }

  // Only the call of this link can be cancelled, unknown ids are ignored
  #cancelServing(id) {
    this.#serving.get(id)?.abort(cancelReason());
  }

  #settleCall(packet) {
    const pending = takeCall(this.#calls, packet.id);
    if (!pending) return;
    if (packet.error) pending.reject(new MetacomError(packet.error));
    else pending.resolve(packet.result);
  }

  #publish(packet) {
    const handlers = this.#subscribers.get(packet.name);
    if (!handlers) return;
    const snapshot = handlers.slice();
    for (let i = 0; i < snapshot.length; i++) {
      const handler = snapshot[i];
      try {
        handler(packet.data);
      } catch (error) {
        emitError(this.#peer, error);
      }
    }
  }

  async #serve(packet) {
    const { id, method, args } = packet;
    const route = typeof method === 'string' ? parseMethod(method) : {};
    const handler = this.#units.get(route.unit)?.get(route.name)?.handler;
    if (!handler) {
      return void this.#reply(failurePacket(id, PORT_NOT_FOUND));
    }
    if (this.#serving.has(id)) {
      return void this.#reply(failurePacket(id, LocalRouter.DUPLICATE_CALL));
    }
    const controller = new AbortController();
    const { signal } = controller;
    this.#serving.set(id, controller);
    try {
      const context = { peer: this.#peer, signal };
      const result = await handler(args, context);
      if (signal.aborted) return;
      const isFailure = isErrorValue(result);
      if (isFailure) return void this.#reply(failurePacket(id, result));
      this.#reply({ type: 'callback', id, result });
    } catch (error) {
      if (!signal.aborted) this.#reply(failurePacket(id, error));
    } finally {
      if (this.#serving.get(id) === controller) this.#serving.delete(id);
    }
  }

  // Result structured clone can not copy is reported as a failure
  #reply(packet) {
    if (this.#closed) return;
    try {
      this.#port.postMessage(packet);
    } catch (error) {
      if (error?.name === 'DataCloneError' && !packet.error) {
        return void this.#reply(failurePacket(packet.id, error));
      }
      emitError(this.#peer, error);
    }
  }
}

// RTC peers share local handlers. Each link has its own responder session.
class RtcHost extends PeerMode {
  #peer;
  #rtc;
  #router;
  #policy;
  #options;
  #sessions = new Map();
  #closed = true;

  constructor(peer, options) {
    super();
    if (options.upstream !== undefined || options.url !== undefined) {
      throw new TypeError('An RTC host cannot have an upstream');
    }
    const { rtc, callTimeout, generateId, maxCalls, protection } = options;
    const { maxUnclaimedStreams, maxUnclaimedBytes } = options;
    const { maxTextSize, maxInitialTextSize } = options;
    this.#peer = peer;
    this.#rtc = rtc;
    this.#policy = createPolicy(protection, 'responder');
    this.#router = new LocalRouter(peer);
    this.#options = {
      callTimeout,
      generateId,
      maxCalls,
      maxUnclaimedStreams,
      maxUnclaimedBytes,
      maxTextSize,
      maxInitialTextSize,
      reconnectTimeout: options.reconnectTimeout,
      protection: this.#policy,
    };
  }

  get active() {
    for (const session of this.#sessions.values()) {
      if (session.active) return true;
    }
    return false;
  }

  connection(options) {
    const { peerId } = options ?? {};
    const id = peerId ?? this.#rtc.peerId;
    const connection = this.#sessions.get(id);
    if (connection?.active) return connection;
    const required = this.#policy.session === 'required';
    const state = connection?.protection.endpoint.state;
    if (state === 'failed' || (connection && required)) {
      throw sessionFailure('EPROTECTION');
    }
    throw new MetacomError(SERVICE_UNAVAILABLE);
  }

  async call(unit, name, args, options) {
    return this.connection(options).call(unit, name, args, options);
  }

  register(unit, methods, options) {
    return this.#router.register(unit, methods, options);
  }

  broadcast(name, data) {
    this.#router.broadcast(name, data);
  }

  // Description of the link to one RTC peer, null for a peer not listed
  protection(peerId) {
    return this.#sessions.get(peerId)?.protection ?? null;
  }

  // Opening again restarts peers whose session failed. Peers listen for
  // offers at once, the identity is checked meanwhile and closes the host
  // when its keys do not match
  async open() {
    if (!this.#closed) return void this.#restart();
    const rtc = this.#rtc;
    const peers = Array.isArray(rtc) ? rtc : [rtc];
    const ids = new Set();
    for (let i = 0; i < peers.length; i++) {
      const target = peers[i];
      if (!target || ids.has(target.peerId)) {
        throw new Error('Unique RTC peers required');
      }
      ids.add(target.peerId);
    }
    const checking = checkIdentity(this.#policy);
    this.#closed = false;
    for (let i = 0; i < peers.length; i++) {
      this.#connect(peers[i]);
    }
    if (!checking) return;
    try {
      await checking;
    } catch (error) {
      this.close();
      throw error;
    }
  }

  #restart() {
    for (const session of this.#sessions.values()) {
      if (session.protection.endpoint.state !== 'failed') continue;
      session.open().catch((error) => this.#report(error));
    }
  }

  #connect(rtc) {
    const { peerId } = rtc;
    const transport = new ClientRtcTransport(peerId);
    const options = { ...this.#options, rtc };
    const session = new Metacom(peerId, transport, options, this.#router);
    this.#sessions.set(peerId, session);
    session.on('protection', (protection) => {
      this.#peer.emit('protection', { peerId, protection });
    });
    session.on('open', () => this.#peer.emit('connect', peerId));
    session.on('close', () => {
      if (!this.#closed) this.#peer.emit('disconnect', peerId);
    });
    session.on('error', (error) => this.#report(error));
    session.open().catch((error) => this.#report(error));
  }

  #report(error) {
    emitError(this.#peer, error);
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    for (const session of this.#sessions.values()) session.close();
    this.#sessions.clear();
  }
}

class MetacomPeer extends Emitter {
  #mode = null;

  constructor(options) {
    super();
    const Mode = options.port ? PortLink : RtcHost;
    this.#mode = new Mode(this, options);
  }

  get active() {
    return this.#mode.active;
  }

  register(unit, methods, options) {
    return this.#mode.register(unit, methods, options);
  }

  call(unit, name, args, options) {
    return this.#mode.call(unit, name, args, options);
  }

  createStream(name, size, options) {
    return this.#mode.connection(options).createStream(name, size, options);
  }

  createReadable(options) {
    return this.#mode.connection(options).createReadable(options);
  }

  getStream(id, options) {
    return this.#mode.connection(options).getStream(id);
  }

  send(unit, event, data) {
    this.#mode.send(unit, event, data);
  }

  subscribe(unit, event, handler) {
    this.#mode.subscribe(unit, event, handler);
  }

  unsubscribe(unit, event, handler) {
    this.#mode.unsubscribe(unit, event, handler);
  }

  broadcast(name, data) {
    this.#mode.broadcast(name, data);
  }

  // Facts about the link to a peer: the RTC peer by id, a port link ignores it
  protection(peerId) {
    return this.#mode.protection(peerId);
  }

  open() {
    return this.#mode.open();
  }

  close() {
    this.#mode.close();
  }
}

// proxy.js

// Service Worker control messages, the tab port carries metacom packets
const CONTROL = {
  'metacom:connect': (proxy, event) => {
    const clientId = event.source?.id ?? '';
    proxy.attach(event.ports[0], { ...event.data, clientId });
  },
  'metacom:ping': (proxy, event) => {
    const port = proxy.port(event.data.id);
    const target = port ?? event.source;
    if (!target) return;
    const message = port
      ? { type: 'metacom:pong', instance: proxy.instance }
      : { type: 'metacom:reset' };
    LocalRouter.post(proxy, target, message);
  },
  'metacom:disconnect': (proxy, event) => {
    proxy.detach(event.data.id);
  },
  'metacom:online': () => {
    Metacom.online();
  },
  'metacom:offline': () => {
    Metacom.offline();
  },
};

const getWorkerUrl = () => {
  const { protocol, host } = self.location;
  const scheme = protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${host}`;
};

class MetacomProxy extends MetacomRouter {
  #scope;
  #ready;
  #listener;
  #tabs = new Set();
  #connected = false;

  constructor(options = {}) {
    const scope = globalThis.self;
    if (!scope) {
      throw new Error('MetacomProxy must run in ServiceWorker context');
    }
    const getClients = async () => {
      if (!scope.clients) return null;
      return scope.clients.matchAll({ includeUncontrolled: true, type: 'all' });
    };
    super({ ...options, url: options.url ?? getWorkerUrl(), getClients });
    this.#connected = this.active;
    this.#scope = scope;
    this.#ready = options.ready;
    this.#listener = (event) => this.#control(event);
    scope.addEventListener('message', this.#listener);
    this.on('connect', (id) => this.#tabs.add(id));
    this.on('disconnect', (id) => this.#tabs.delete(id));
    this.on('upstream', ({ server, connected, replaced }) => {
      if (server !== this.server) return;
      // Failed reconnect attempts close the transport again and again
      if (replaced || connected !== this.#connected) {
        this.#notify(connected, replaced);
      }
    });
    this.on('protection', () => this.#notify(this.active, false));
  }

  #control(event) {
    const type = event.data?.type;
    const handler = Object.hasOwn(CONTROL, type) ? CONTROL[type] : null;
    if (!handler) return;
    if (type !== 'metacom:connect' || !this.#ready) {
      handler(this, event);
      return;
    }
    const connect = async () => {
      try {
        await this.#ready();
        handler(this, event);
      } catch (error) {
        event.ports[0]?.close();
        if (event.source) {
          LocalRouter.post(this, event.source, { type: 'metacom:reset' });
        }
        throw error;
      }
    };
    event.waitUntil(connect());
  }

  // Tab waits for ready before it treats the port as connected
  attach(port, options = {}) {
    if (!port) return;
    const { instance, active: connected } = this;
    const protection = this.server?.protection ?? null;
    const ready = { type: 'metacom:ready', instance, connected, protection };
    if (!LocalRouter.post(this, port, ready)) return void port.close();
    super.attach(port, options);
  }

  #notify(connected, replaced) {
    this.#connected = connected;
    const protection = this.server?.protection ?? null;
    const type = 'metacom:status';
    const message = { type, connected, replaced, protection };
    for (const id of this.#tabs) {
      const port = this.port(id);
      if (port) LocalRouter.post(this, port, message);
    }
  }

  // Disconnect goes through the port to follow packets sent before it
  receive(port, data) {
    if (data?.type !== 'metacom:disconnect') {
      return void super.receive(port, data);
    }
    if (this.port(data.id) === port) this.detach(data.id);
  }

  close() {
    this.#scope.removeEventListener?.('message', this.#listener);
    super.close();
  }
}

export {
  CALL_TIMEOUT_MS,
  RECONNECT_TIMEOUT_MS,
  CLOSE_TIMEOUT_MS,
  SERVICE_UNAVAILABLE,
  TEXT_ENCODER,
  startInterval,
  parseMethod,
  encodeEvent,
  emitError,
  binaryBytes,
  ownBytes,
  isId,
  isStreamList,
  requirePublicAccess,
  readProtectOption,
  registerUnit,
  MetacomError,
  isErrorValue,
  codeOf,
  cancelReason,
  resetReason,
  isTimeout,
  parseCallOptions,
  expectCall,
  takeCall,
  watchWorker,
  logText,
  MessageLimits,
  Waiters,
  Fifo,
  SizedFifo,
  chunkEncode,
  chunkDecode,
  textBytes,
  PROTECTION_VERSION,
  MAX_CREDENTIAL_BYTES,
  isLoopback,
  platformCertifies,
  createHop,
  urlHop,
  socketHop,
  portHop,
  serviceWorkerHop,
  unknownHop,
  bridgeHop,
  webrtcHop,
  sdpFingerprints,
  routeFromStats,
  freezeJson,
  jsonText,
  createEndpoint,
  linkBinding,
  describeProtection,
  PORT_PROTECTION,
  UNKNOWN_PROTECTION,
  sameProtection,
  readHop,
  readProtection,
  MAX_AUDIENCE_LENGTH,
  SIGNATURE_PARAMS,
  keyFingerprint,
  readIdentity,
  createPolicy,
  hasSelection,
  selects,
  checkIdentity,
  trustedFingerprints,
  HANDSHAKE_TYPES,
  MAX_HANDSHAKE_LENGTH,
  ALERT_CODES,
  FAILURE_ALERTS,
  sessionFailure,
  encodeBase64url,
  decodeBase64url,
  concatBytes,
  sealBytes,
  frameFields,
  deriveBytes,
  readExport,
  exportBytes,
  signTranscript,
  readAlert,
  createAlert,
  EndpointSession,
  RECORD_LIMIT,
  recordNonce,
  isSealedPacket,
  PLAIN_CHUNK,
  SEALED_CHUNK,
  chunkKind,
  wirePlainChunk,
  hostPlainChunk,
  RecordLayer,
  ProtectedLink,
  RtcConnection,
  retireRtcGeneration,
  RtcChannelEndpoint,
  ClientTransport,
  ClientWsTransport,
  ClientHttpTransport,
  ClientEventTransport,
  ClientRtcTransport,
  TRANSPORTS,
  ClientRtcBridgeTransport,
  MetacomRtcBridge,
  StreamQuota,
  MetaReadable,
  MetaWritable,
  isStreamMeta,
  LocalRouter,
  Metacom,
  MetacomRouter,
  MetacomPeer,
  MetacomProxy,
};
