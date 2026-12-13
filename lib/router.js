'use strict';

const { Emitter, generateUUID, jsonParse } = require('metautil');

const { Metacom } = require('./metacom.js');
const { chunkDecode } = require('./chunks-node.js');
const { MetaReadable, MetaWritable, isStreamMeta } = require('./streams.js');
const { startInterval, parseMethod } = require('./utils.js');
const { encodeEvent, emitError, isId, registerUnit } = require('./utils.js');
const { requirePublicAccess, isTimeout } = require('./utils.js');
const { CALL_TIMEOUT_MS, SERVICE_UNAVAILABLE } = require('./utils.js');
const { cancelReason, resetReason } = require('./utils.js');
const { describeProtection } = require('./protection.js');
const { PORT_PROTECTION, UNKNOWN_PROTECTION } = require('./protection.js');
const { sessionFailure } = require('./session.js');

const SWEEP_INTERVAL_MS = 10 * 1000;
const PROXY_QUEUE_SIZE = 1000;
const BAD_REQUEST = { message: 'Bad Request', code: 400 };
const DUPLICATE_CALL = { message: 'Duplicate call id', code: 409 };
const UPSTREAM_REPLACED = {
  message: 'Upstream connection replaced',
  code: 503,
};
const FINAL_STATUSES = ['end', 'terminate'];
// Streams of one port routed through the upstream at once, below what the
// upstream's connection bounds, so one port can not exhaust them
const PORT_STREAMS = 1024;
// Finished uploads a port keeps routes for, to pass server errors; past it
// the oldest is let go
const FINISHED_ROUTES = 1024;
const TOO_MANY_STREAMS = { message: 'Too many streams', code: 429 };
const PROTECTION_REQUIRED = {
  message: 'Endpoint session required',
  code: 'EPROTECTION',
};

// Router without upstream delivers nothing and keeps uploads local
const NO_UPSTREAM = {
  active: false,
  open: async () => {},
  close: () => {},
  send: () => {},
  write: () => {},
  deliver: () => false,
  relay: () => {
    throw new Error('Not connected');
  },
  cancel: () => {},
  queued: () => false,
  pending: () => false,
};

const sendError = (port, id, error) => {
  const packet = { type: 'callback', id, error };
  port.postMessage(JSON.stringify(packet));
};

const sendTerminate = (port, id) => {
  const packet = { type: 'stream', id, status: 'terminate' };
  port.postMessage(JSON.stringify(packet));
};

const encodeCallback = (id, result) => {
  const packet = { type: 'callback', id, result };
  return JSON.stringify(packet);
};

// Only a real MessagePort is known to have no network behind it
const isMessagePort = (port) => {
  const { MessagePort } = globalThis;
  return typeof MessagePort === 'function' && port instanceof MessagePort;
};

// A stream past the share of its port: the port lets it go at once
const refuseStream = (port, id) => {
  sendError(port, id, TOO_MANY_STREAMS);
  port.release?.(id);
};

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
    const isUpstream = route.upstream && route.upstream !== NO_UPSTREAM;
    if (isUpstream && !route.local) {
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

const isProtectionRefusal = (error) => error?.code === 'EPROTECTION';

// A port with no network behind it carries protected traffic as is: a
// MessagePort, or a port that describes a local link
const isLocalPort = (port) => {
  if (isMessagePort(port)) return true;
  const hops = port.hops?.();
  return (
    Array.isArray(hops) && hops.length > 0 && !hops.some((hop) => hop.network)
  );
};

// A route's init arrived sealed only when the port's session says so; a
// tab, and only a tab, may also ask for its stream to be protected
const protectRoute = (route, port, packet, sealed) => {
  route.sealed = sealed === true;
  const isAsked = isLocalPort(port) && packet.protect === true;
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

const postSkipping = (port, data) => {
  try {
    port.postMessage(data);
  } catch (error) {
    if (!isProtectionRefusal(error)) throw error;
  }
};

// How the upstream protects a packet of a port: true seals it or refuses,
// false lets the upstream's selection decide (a local port), null refuses
// what the upstream would seal, as it arrived unsealed over a network
const relayProtection = (port, protect) => {
  if (protect) return true;
  return isLocalPort(port) ? false : null;
};

// Whether a call to a port must have arrived sealed: protected by its
// registration or by the selection of the port's session
const needsSeal = (port, method, entry, sealed) => {
  if (sealed || isLocalPort(port)) return false;
  return entry?.protect === true || port.selects?.(method) === true;
};

const readRegisterProtect = (options = {}) => {
  const { protect = false } = options;
  if (typeof protect !== 'boolean') {
    throw new TypeError('Register protect must be a boolean');
  }
  return protect;
};

// A given upstream already has its own protection policy
const createUpstream = (options) => {
  const { url, upstream, queueSize = PROXY_QUEUE_SIZE } = options;
  if (upstream && options.protection !== undefined) {
    throw new TypeError('Protection policy belongs to the upstream');
  }
  if (!url && !upstream) return NO_UPSTREAM;
  return upstream ?? Metacom.create(url, { ...options, queueSize });
};

// Upstream refused by its policy waits for the application to open it
const isHalted = (upstream) => {
  const endpoint = upstream.protection?.endpoint;
  if (!endpoint) return false;
  return endpoint.state === 'failed' || endpoint.code === 'EUNENCRYPTED';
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

  getStream(id) {
    return this.#router.getStream(this.#port, id);
  }

  createStream(name, size, id, options) {
    return this.#router.createStream(this.#port, name, size, id, options);
  }
}

class ProxyContext {
  #port = null;
  #ports = null;
  #router = null;
  #sealed = false;

  constructor(server, port, ports, signal, sealed = false, router = null) {
    const { client } = ports.get(port);
    this.server = server;
    this.client = client;
    this.signal = signal;
    this.peerId = client.id;
    this.#port = port;
    this.#ports = ports;
    this.#router = router;
    this.#sealed = sealed;
  }

  get protection() {
    return this.client.protection;
  }

  // The call arrived sealed in the session of its port
  get sealed() {
    return this.#sealed;
  }

  // A sealed call reads only a stream that arrived sealed
  getStream(id) {
    const stream = this.client.getStream(id);
    const isSealed = this.#router?.isSealedStream(id) === true;
    if (this.#sealed && !isSealed) throw sessionFailure('EPROTECTION');
    return stream;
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
    const packet = encodeEvent(name, data);
    for (const port of this.#ports.keys()) {
      if (port !== this.#port) postSkipping(port, packet);
    }
  }
}

class MetacomRouter extends Emitter {
  #instance = generateUUID();
  #getClients = null;
  #localStreams = false;
  #localIntrospection = false;
  #ports = new Map();
  #peers = new Map();
  #calls = new Map();
  #invocations = new Map();
  #streams = new RouteTable();
  #units = new Map();
  #interfaces = new Map();
  #upstream = NO_UPSTREAM;
  #unlisten = null;
  #retired = new WeakSet();
  #connecting = false;
  #attempted = false;
  #callTimeout = CALL_TIMEOUT_MS;
  #sweepInterval = SWEEP_INTERVAL_MS;
  #sweepTimer = null;

  get instance() {
    return this.#instance;
  }

  get server() {
    return this.#hasUpstream() ? this.#upstream : null;
  }

  get active() {
    return this.#upstream.active;
  }

  constructor(options = {}) {
    super();
    const { callTimeout, sweepInterval } = options;
    if (callTimeout) this.#callTimeout = callTimeout;
    if (sweepInterval) this.#sweepInterval = sweepInterval;
    this.#localStreams = options.localStreams ?? false;
    this.#localIntrospection = options.localIntrospection ?? false;
    this.#getClients = options.getClients ?? null;
    this.#upstream = createUpstream(options);
    if (this.#hasUpstream()) this.#unlisten = this.#listen(this.#upstream);
  }

  #listen(server) {
    const current = () => this.#upstream === server;
    const proxy = {
      packet: (packet, data, sealed = false) => {
        if (current()) this.#route(packet, data, sealed);
      },
      binary: (id, data, sealed = false) => {
        if (current()) this.#routeBinary(id, data, sealed);
      },
    };
    const open = () => {
      if (current()) this.#publishUpstream(true, false);
    };
    const close = () => {
      if (!current()) return;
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
    const unlisten = this.#listen(server);
    this.#unlisten?.();
    this.#upstream = server;
    this.#unlisten = unlisten;
    this.#connecting = false;
    this.#attempted = true;
    this.#interfaces.clear();
    this.#retireForwarding();
    if (previous !== NO_UPSTREAM) {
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
    for (const [id, { port, units }] of this.#calls) {
      this.#calls.delete(id);
      if (units) this.#sendInterface(port, id, units);
      else sendError(port, id, UPSTREAM_REPLACED);
    }
    for (const [id, stream] of this.#streams) {
      const { port, upload, expires, local, forwarded } = stream;
      if (local || (!forwarded && this.#localStreams)) continue;
      this.#streams.delete(id);
      if (!upload) sendTerminate(port, id);
      else if (expires === 0) sendError(port, id, UPSTREAM_REPLACED);
    }
  }

  // Server aborts the calls of a lost connection, queued ones still wait
  #failSentCalls() {
    for (const [id, { port, units }] of this.#calls) {
      if (units || this.#upstream.queued(id)) continue;
      this.#calls.delete(id);
      sendError(port, id, SERVICE_UNAVAILABLE);
    }
  }

  #hasUpstream() {
    return this.#upstream !== NO_UPSTREAM;
  }

  async open() {
    if (!this.#hasUpstream() || this.#upstream.active) return;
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
    this.#upstream.close();
  }

  // Local method shadows server method with the same name,
  // returns function that removes the methods registered by this call.
  // A protected method runs only for calls that arrived sealed, or from a
  // local port
  register(unit, methods, options = {}) {
    requirePublicAccess(options);
    const protect = readRegisterProtect(options);
    const create = (handler) => ({ handler, protect });
    return registerUnit(this.#units, unit, methods, create);
  }

  // A port that can not carry an event of its selection is skipped
  broadcast(name, data) {
    this.#post(encodeEvent(name, data));
  }

  #escalate(error) {
    emitError(this, error);
  }

  port(id) {
    return this.#peers.get(id);
  }

  attach(port, options = {}) {
    if (!port) return;
    const id = options.id ?? generateUUID();
    const clientId = options.clientId ?? '';
    const callTimeout = options.callTimeout ?? this.#callTimeout;
    this.detach(id);
    const client = new RouterClient(id, port, this);
    const units = new Set();
    // Only a port with a session marks what arrived sealed
    const onMessage = ({ data, sealed }) => {
      this.receive(port, data, sealed === true);
    };
    const onClose = () => this.#removePort(port);
    const listeners = { onMessage, onClose };
    this.#ports.set(port, {
      id,
      clientId,
      callTimeout,
      client,
      units,
      listeners,
    });
    if (id) this.#peers.set(id, port);
    port.addEventListener('message', onMessage);
    port.addEventListener('close', onClose);
    port.start();
    this.#startSweep();
    this.emit('connect', id);
    if (this.#upstream.active || isHalted(this.#upstream)) return;
    this.open().catch((error) => this.#escalate(error));
  }

  detach(id) {
    const port = this.#peers.get(id);
    if (port) this.#removePort(port);
  }

  #removePort(port) {
    if (!this.#ports.has(port)) return;
    const { id, client, listeners } = this.#ports.get(port);
    this.#ports.delete(port);
    this.#peers.delete(id);
    port.removeEventListener?.('message', listeners.onMessage);
    port.removeEventListener?.('close', listeners.onClose);
    const reason = resetReason('Peer disconnected');
    for (const [callId, call] of this.#calls) {
      if (call.port !== port) continue;
      this.#calls.delete(callId);
      this.#cancelUpstream(callId);
    }
    for (const invocation of this.#invocations.values()) {
      if (invocation.port === port) invocation.controller.abort(reason);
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
    if (!this.#upstream.active) return;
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
      if (!upload) sendTerminate(port, id);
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

  #post(data) {
    for (const port of this.#ports.keys()) postSkipping(port, data);
  }

  // An event that arrived sealed reaches only ports that keep it sealed
  #publish(name, data, sealed) {
    if (typeof name !== 'string') return;
    const { unit } = parseMethod(name);
    for (const entry of this.#ports) {
      if (!entry[1].units.has(unit)) continue;
      if (sealed) postTo(entry[0], data, true);
      else postSkipping(entry[0], data);
    }
  }

  // Data of a port, sealed when it arrived in the port's session
  receive(port, data, sealed = false) {
    if (!this.#ports.has(port)) return;
    if (typeof data === 'string') {
      return void this.#receivePacket(port, data, sealed);
    }
    if (ArrayBuffer.isView(data)) this.#forwardChunk(port, data, sealed);
  }

  #receivePacket(port, data, sealed) {
    const packet = jsonParse(data);
    if (!packet) return void sendError(port, '', BAD_REQUEST);
    const { type, id } = packet;
    if (!isId(id)) return void sendError(port, '', BAD_REQUEST);
    if (type === 'call') {
      return void this.#dispatchCall(port, packet, data, sealed);
    }
    if (type === 'cancel') return void this.#cancel(port, id);
    if (type === 'stream') {
      return void this.#forwardStream(port, packet, data, sealed);
    }
    if (type === 'metacom:stream') {
      const protect = isLocalPort(port) && packet.protect === true;
      return void this.#expectStream(port, id, protect);
    }
    sendError(port, id, BAD_REQUEST);
  }

  // Cancel stops the call of the same port only, other ids are ignored
  #cancel(port, id) {
    const invocation = this.#invocations.get(id);
    if (invocation?.port === port) {
      return void invocation.controller.abort(cancelReason());
    }
    if (this.#calls.get(id)?.port !== port) return;
    this.#calls.delete(id);
    this.#cancelUpstream(id);
  }

  // A call that had to arrive sealed and did not is never run or
  // forwarded; one that did is forwarded protected
  #dispatchCall(port, packet, data, sealed) {
    const { id, method, timeout } = packet;
    const isValid = timeout === undefined || isTimeout(timeout);
    if (typeof method !== 'string' || !isValid) {
      return void sendError(port, id, BAD_REQUEST);
    }
    const { unit, name } = parseMethod(method);
    const entry = this.#units.get(unit)?.get(name);
    if (needsSeal(port, method, entry, sealed)) {
      return void sendError(port, id, PROTECTION_REQUIRED);
    }
    const isIntrospect = unit === 'system' && name === 'introspect';
    if (isIntrospect) return void this.#introspect(port, packet, data, sealed);
    if (entry) return void this.#invoke(port, packet, entry.handler, sealed);
    this.#forwardCall(port, packet, data, null, sealed);
  }

  async #invoke(port, packet, handler, sealed) {
    const { id, args } = packet;
    if (this.#isActive(id)) return void sendError(port, id, DUPLICATE_CALL);
    const controller = new AbortController();
    const { signal } = controller;
    const invocation = { port, controller };
    this.#invocations.set(id, invocation);
    const server = this.server;
    const ports = this.#ports;
    const context = new ProxyContext(server, port, ports, signal, sealed, this);
    try {
      const result = await handler(args, context);
      if (signal.aborted) return;
      if (this.#ports.has(port)) port.postMessage(encodeCallback(id, result));
    } catch (error) {
      if (signal.aborted) return;
      const isKnown =
        typeof error.code === 'number' || isProtectionRefusal(error);
      const code = isKnown ? error.code : 500;
      this.#replyError(port, id, error.message, code);
    } finally {
      this.#invocations.delete(id);
    }
  }

  #isActive(id) {
    return this.#calls.has(id) || this.#invocations.has(id);
  }

  #replyError(port, id, message, code) {
    if (this.#ports.has(port)) sendError(port, id, { message, code });
  }

  // Offline tab gets local and cached methods, the rest after reconnect
  #introspect(port, packet, data, sealed) {
    const { id, args } = packet;
    const units = Array.isArray(args) ? args : [];
    const loaded = this.#ports.get(port).units;
    for (let i = 0; i < units.length; i++) loaded.add(units[i]);
    const allLocal =
      this.#localIntrospection && units.every((unit) => this.#units.has(unit));
    const isReachable = this.#upstream.active || this.#connecting;
    if (allLocal) return void this.#sendInterface(port, id, units);
    if (isReachable) {
      return void this.#forwardCall(port, packet, data, units, sealed);
    }
    this.#sendInterface(port, id, units);
  }

  #sendInterface(port, id, units) {
    const result = this.#describe(units);
    port.postMessage(encodeCallback(id, result));
  }

  // Introspection waits for the first connection attempt only
  #describePending() {
    for (const entry of this.#calls) {
      const id = entry[0];
      const { port, units } = entry[1];
      if (!units) continue;
      this.#calls.delete(id);
      this.#sendInterface(port, id, units);
    }
  }

  #describe(units) {
    const result = {};
    for (let i = 0; i < units.length; i++) {
      const unit = units[i];
      const remote = this.#interfaces.get(unit);
      const local = this.#units.get(unit);
      if (!remote && !local) continue;
      const methods = { ...remote };
      if (local) for (const name of local.keys()) methods[name] = {};
      result[unit] = methods;
    }
    return result;
  }

  #mergeInterfaces(units, packet, data) {
    const { id, result } = packet;
    if (!result) return data;
    for (let i = 0; i < units.length; i++) {
      const unit = units[i];
      if (Object.hasOwn(result, unit)) this.#interfaces.set(unit, result[unit]);
      else this.#interfaces.delete(unit);
    }
    return encodeCallback(id, this.#describe(units));
  }

  // Call packet timeout (ms) overrides the route lifetime of the port,
  // 0 keeps the route until the reply, a cancel, or the port is gone.
  // The id space of the upstream is shared with its own calls, for example
  // `context.server` ones: the server would answer 409 to either of them.
  // The upstream seals what its selection covers and what arrived sealed,
  // or the call is answered EPROTECTION
  #forwardCall(port, packet, data, units, sealed) {
    const { id, timeout } = packet;
    const isTaken = this.#isActive(id) || this.#upstream.pending(id);
    if (isTaken) return void sendError(port, id, DUPLICATE_CALL);
    const lifetime = timeout ?? this.#ports.get(port).callTimeout;
    const expires = lifetime === 0 ? 0 : Date.now() + lifetime;
    this.#calls.set(id, { port, expires, units });
    const protect = relayProtection(port, sealed);
    const relayed = this.#relayCall(packet, data, protect, lifetime);
    if (relayed === true) return;
    if (this.#calls.get(id)?.port !== port) return;
    this.#calls.delete(id);
    const error = relayed === false ? PROTECTION_REQUIRED : SERVICE_UNAVAILABLE;
    sendError(port, id, error);
  }

  // Upstream without a queue throws while disconnected
  #relayCall(packet, data, protect, timeout) {
    try {
      return this.#upstream.relay(packet, data, protect, timeout);
    } catch {
      return null;
    }
  }

  // Stream packet or chunk to the upstream with the protection of its
  // route; false when the upstream can not protect it
  #relay(packet, data, protect) {
    return this.#upstream.relay(packet, data, protect);
  }

  // A stream the upstream can not protect is refused and terminated there
  #refuseUpload(port, id, stream) {
    if (this.#streams.get(id) === stream) this.#streams.delete(id);
    sendError(port, id, PROTECTION_REQUIRED);
    if (stream.forwarded) this.#terminateUpstream(id);
  }

  // Whether a stream of a port arrived with a sealed init
  isSealedStream(id) {
    return this.#streams.get(id)?.sealed === true;
  }

  // Finished upload keeps its route for a while to pass server errors. A
  // stream whose init arrived sealed, or that a tab marked protected, is
  // protected on the upstream too
  #forwardStream(port, packet, data, sealed) {
    const { id, status } = packet;
    const existing = this.#streams.get(id);
    if (existing && existing.port !== port) {
      return void sendError(port, id, BAD_REQUEST);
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
    if (!this.#upstream.active) {
      this.#streams.delete(id);
      return void sendError(port, id, SERVICE_UNAVAILABLE);
    }
    const isInit = status === undefined;
    const invalidInit =
      isInit && (existing || !isStreamMeta(packet.name, packet.size));
    const isOpen = existing?.upload === true && !existing.finished;
    const invalidEnd = !isInit && (!isOpen || !FINAL_STATUSES.includes(status));
    if (invalidInit || invalidEnd) return void sendError(port, id, BAD_REQUEST);
    if (isInit && this.#streams.isFull(port)) {
      return void refuseStream(port, id);
    }
    const { callTimeout } = this.#ports.get(port);
    const expires = status === undefined ? 0 : Date.now() + callTimeout;
    const stream = createRoute(port, true, expires, this.#upstream);
    stream.forwarded = true;
    if (isInit) {
      protectRoute(stream, port, packet, sealed);
    } else {
      stream.sealed = existing.sealed;
      stream.protect = existing.protect;
    }
    this.#streams.set(id, stream);
    if (!isInit) this.#streams.finish(id, stream);
    const protect = relayProtection(port, stream.protect);
    if (!this.#relay(packet, data, protect)) {
      this.#refuseUpload(port, id, stream);
    }
  }

  getStream(port, id) {
    const stream = this.#streams.get(id);
    const isOwned = stream?.port === port && stream.upload && stream.packet;
    if (!isOwned || stream.forwarded) {
      throw new Error('Local stream is not available');
    }
    stream.local = true;
    this.#streams.uncount(stream);
    if (stream.readable) return stream.readable;
    const { name, size } = stream.packet;
    const cancel = () => {
      if (this.#streams.get(id) !== stream) return;
      this.#streams.delete(id);
      sendTerminate(port, id);
    };
    stream.readable = new MetaReadable(id, name, size, { cancel });
    return stream.readable;
  }

  // A protected stream goes only sealed or to a local port
  createStream(port, name, size, id = generateUUID(), options = {}) {
    if (!this.#ports.has(port)) throw new Error('Peer disconnected');
    const { protect = false } = options;
    if (typeof protect !== 'boolean') {
      throw new TypeError('Stream protect must be a boolean');
    }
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
    const isLocal = isLocalPort(port);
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
        const isSealed = isLocal || port.protects?.(id) === true;
        if (protect && !isSealed) throw sessionFailure('EPROTECTION');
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
      onClose();
      throw error;
    }
  }

  #localStream(port, packet, data, sealed) {
    const { id, name, size, status } = packet;
    let stream = this.#streams.get(id);
    if (stream && stream.port !== port) {
      return void sendError(port, id, BAD_REQUEST);
    }
    if (status === undefined) {
      if (stream || !isStreamMeta(name, size)) {
        return void sendError(port, id, BAD_REQUEST);
      }
      if (this.#streams.isFull(port)) {
        return void refuseStream(port, id);
      }
      const expires = Date.now() + this.#callTimeout;
      stream = createRoute(port, true, expires, this.#upstream);
      stream.packet = packet;
      stream.init = data;
      protectRoute(stream, port, packet, sealed);
      this.#streams.set(id, stream);
      return;
    }
    const isOpen = stream?.upload === true && !stream.finished;
    if (!isOpen || !FINAL_STATUSES.includes(status)) {
      return void sendError(port, id, BAD_REQUEST);
    }
    if (stream.local || !this.#hasUpstream()) {
      const readable = this.getStream(port, id);
      const isEnd = status === 'end';
      if (!isEnd) {
        this.#streams.delete(id);
        readable.abort();
        return;
      }
      readable
        .close()
        .catch((error) => this.#replyError(port, id, error.message, 400))
        .finally(() => {
          if (this.#streams.get(id) === stream) this.#streams.delete(id);
        });
      return;
    }
    if (!this.#forwardUpload(port, id, stream, data, packet)) return;
    stream.expires = Date.now() + this.#callTimeout;
    this.#streams.finish(id, stream);
  }

  // Upload not claimed by a local handler goes upstream, its init first,
  // with the protection of its route
  #forwardUpload(port, id, stream, data, packet = null) {
    if (stream.upstream !== this.#upstream) {
      this.#streams.delete(id);
      sendError(port, id, UPSTREAM_REPLACED);
      return false;
    }
    if (!this.#upstream.active) {
      if (this.#streams.get(id) === stream) this.#streams.delete(id);
      sendError(port, id, SERVICE_UNAVAILABLE);
      return false;
    }
    const protect = relayProtection(port, stream.protect);
    const isInitSent =
      stream.forwarded || this.#relay(stream.packet, stream.init, protect);
    stream.forwarded = isInitSent;
    if (isInitSent && this.#relay(packet, data, protect)) return true;
    this.#refuseUpload(port, id, stream);
    return false;
  }

  #localChunk(port, data) {
    const { id, payload } = chunkDecode(data);
    const stream = this.#streams.get(id);
    const isOpen = stream?.upload === true && !stream.finished;
    if (!isOpen || stream.port !== port) {
      return void sendError(port, id, BAD_REQUEST);
    }
    stream.expires = 0;
    if (stream.local || !this.#hasUpstream()) {
      const readable = this.getStream(port, id);
      readable.push(payload).catch((error) => {
        if (this.#streams.get(id) !== stream) return;
        this.#streams.delete(id);
        readable.abort(error);
        this.#replyError(port, id, error.message, 400);
      });
      return;
    }
    this.#forwardUpload(port, id, stream, data);
  }

  #forwardChunk(port, data, sealed) {
    if (this.#localStreams) return void this.#localChunk(port, data);
    if (!this.#upstream.active) return;
    const { id } = chunkDecode(data);
    const stream = this.#streams.get(id);
    const isOpen = stream?.upload === true && !stream.finished;
    if (stream?.port !== port || !isOpen) {
      return void sendError(port, id, BAD_REQUEST);
    }
    const protect = relayProtection(port, stream.protect || sealed);
    if (!this.#relay(null, data, protect)) {
      this.#refuseUpload(port, id, stream);
    }
  }

  // Tab creates download stream id before the call that fills the stream;
  // one it marks protected accepts only a sealed stream from upstream
  #expectStream(port, id, protect) {
    if (!isId(id)) return;
    if (this.#streams.has(id)) return;
    if (this.#streams.isFull(port)) {
      return void refuseStream(port, id);
    }
    const { callTimeout } = this.#ports.get(port);
    const expires = Date.now() + 2 * callTimeout;
    const route = createRoute(port, false, expires, this.#upstream);
    route.protect = protect;
    this.#streams.set(id, route);
    if (!protect || !this.#hasUpstream()) return;
    const packet = { type: 'metacom:stream', id };
    this.#relay(packet, '', true);
  }

  // Upstream packets go to their port with the protection they arrived
  // with or that their route needs, or the route ends
  #route(packet, data, sealed) {
    const { type, id } = packet;
    if (type === 'event') return void this.#publish(packet.name, data, sealed);
    if (type === 'callback') {
      return void this.#routeCallback(packet, data, sealed);
    }
    const stream = this.#streams.get(id);
    if (!stream || stream.local || stream.upstream !== this.#upstream) {
      if (packet.status === undefined) this.#terminateUpstream(id);
      return;
    }
    const isInit = packet.status === undefined;
    if (isInit && stream.protect && !sealed && !this.#isLocalUpstream()) {
      return void this.#refuseDownload(id, stream);
    }
    if (isInit) {
      stream.expires = 0;
      stream.forwarded = true;
      stream.protect ||= sealed;
    } else {
      this.#streams.delete(id);
    }
    if (!postTo(stream.port, data, stream.protect)) {
      this.#refuseDownload(id, stream);
    }
  }

  #isLocalUpstream() {
    return this.#upstream.protection?.selected === 'local';
  }

  // A protected download that arrived plain, or that its port can not
  // keep sealed, is terminated on both sides
  #refuseDownload(id, stream) {
    if (this.#streams.get(id) === stream) this.#streams.delete(id);
    sendError(stream.port, id, PROTECTION_REQUIRED);
    this.#terminateUpstream(id);
  }

  // Server reports stream errors as callbacks with stream id
  #routeCallback(packet, data, sealed) {
    const { id } = packet;
    const call = this.#calls.get(id);
    if (call) {
      this.#calls.delete(id);
      const { port, units } = call;
      const reply = units ? this.#mergeInterfaces(units, packet, data) : data;
      const isPosted = postTo(port, reply, sealed);
      if (!isPosted) sendError(port, id, PROTECTION_REQUIRED);
      return;
    }
    const stream = this.#streams.get(id);
    if (stream && !stream.local && stream.upstream === this.#upstream) {
      if (packet.error) this.#streams.delete(id);
      const protect = sealed || stream.protect;
      if (!postTo(stream.port, data, protect)) {
        sendError(stream.port, id, PROTECTION_REQUIRED);
      }
    }
  }

  #routeBinary(id, data, sealed) {
    const stream = this.#streams.get(id);
    if (!stream?.forwarded || stream.upload) return;
    const protect = sealed || stream.protect;
    if (!postTo(stream.port, data, protect)) this.#refuseDownload(id, stream);
  }

  // Server forgets streams on reconnect, expected downloads stay routed
  #abortStreams() {
    for (const entry of this.#streams) {
      const id = entry[0];
      const { port, expires, upload, forwarded } = entry[1];
      if (expires !== 0 || !forwarded) continue;
      if (upload) sendError(port, id, SERVICE_UNAVAILABLE);
      else sendTerminate(port, id);
      this.#streams.delete(id);
    }
  }
}

module.exports = { MetacomRouter };
