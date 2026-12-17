'use strict';

const { Emitter, generateUUID, jsonParse } = require('metautil');

const { Metacom } = require('./metacom.js');
const { chunkDecode } = require('./chunks-node.js');
const { MetaReadable, MetaWritable, isStreamMeta } = require('./streams.js');
const { StreamQuota } = require('./streams.js');
const { startInterval, parseMethod, codeOf } = require('./utils.js');
const { encodeEvent, emitError, isId, registerUnit } = require('./utils.js');
const { requirePublicAccess, isTimeout } = require('./utils.js');
const { CALL_TIMEOUT_MS, SERVICE_UNAVAILABLE } = require('./utils.js');
const { cancelReason, resetReason, readProtectOption } = require('./utils.js');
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

const postSkipping = (port, data) => {
  try {
    port.postMessage(data);
  } catch (error) {
    if (!isProtectionRefusal(error)) throw error;
  }
};

// Only a trusted worker port may share a connection. A network peer
// terminates its calls and streams at its host.
const requireLocalPort = (port) => {
  if (!isLocalPort(port)) {
    throw new TypeError('An upstream requires local ports');
  }
};

// Whether a call to a port must have arrived sealed: protected by its
// registration or by the selection of the port's session
const needsSeal = (port, method, entry, sealed) => {
  if (sealed) return false;
  const isProtected =
    entry?.protect === true || port.selects?.(method) === true;
  return isProtected && !isLocalPort(port);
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
  #forwards = null;
  #ports = new Map();
  #peers = new Map();
  #calls = new Map();
  #invocations = new Map();
  #streams = new RouteTable();
  #units = new Map();
  #interfaces = new Map();
  #upstream = null;
  #unlisten = null;
  #retired = new WeakSet();
  #connecting = false;
  #attempted = false;
  #callTimeout = CALL_TIMEOUT_MS;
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

  // Local method shadows server method with the same name,
  // returns function that removes the methods registered by this call.
  // A protected method runs only for calls that arrived sealed, or from a
  // local port
  register(unit, methods, options = {}) {
    requirePublicAccess(options);
    const protect = readProtectOption(options, 'Register');
    const create = (handler) => ({ handler, protect });
    return registerUnit(this.#units, unit, methods, create);
  }

  // A port that can not carry an event of its selection is skipped
  broadcast(name, data) {
    const packet = encodeEvent(name, data);
    for (const port of this.#ports.keys()) postSkipping(port, packet);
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
    const client = new RouterClient(id, port, this);
    const units = new Set();
    // Only a port with a session marks what arrived sealed
    const onMessage = ({ data, sealed }) => {
      this.receive(port, data, sealed === true);
    };
    const onClose = () => this.#removePort(port);
    const listeners = { onMessage, onClose };
    const quota = new StreamQuota(this.#unclaimed);
    this.#ports.set(port, {
      id,
      clientId,
      callTimeout,
      client,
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

  // A worker publishes an event to the tabs listening to its unit.
  #publish(name, data) {
    if (typeof name !== 'string') return;
    const { unit } = parseMethod(name);
    for (const [port, { units }] of this.#ports) {
      if (units.has(unit)) port.postMessage(data);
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
      const protect = packet.protect === true && isLocalPort(port);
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

  // A peer serves local methods only. Workers may forward a missing method
  // that forwards allows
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
    if (isIntrospect) return void this.#introspect(port, packet, data);
    if (entry) return void this.#invoke(port, packet, entry.handler, sealed);
    if (!this.#upstream) return void sendError(port, id, SERVICE_UNAVAILABLE);
    if (!this.#isForwarded(unit, name)) {
      return void this.#refuseCall(port, id, data);
    }
    if (this.#localStreams) this.#forwardNamedInits(port, data);
    this.#forwardCall(port, packet, data, null);
  }

  #isForwarded(unit, name) {
    return this.#forwards === null || this.#forwards(unit, name) === true;
  }

  // A call that may not go upstream ends the held uploads it names
  #refuseCall(port, id, data) {
    if (this.#localStreams) this.#endNamedInits(port, data);
    sendError(port, id, SERVICE_UNAVAILABLE);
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
      if (result instanceof Error) {
        const code = result.code ?? 500;
        return void this.#replyError(port, id, result.message, code);
      }
      if (this.#ports.has(port)) port.postMessage(encodeCallback(id, result));
    } catch (error) {
      if (signal.aborted) return;
      this.#replyError(port, id, error?.message, codeOf(error));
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
  #introspect(port, packet, data) {
    const { id, args } = packet;
    const units = Array.isArray(args) ? args : [];
    const loaded = this.#ports.get(port).units;
    for (let i = 0; i < units.length; i++) loaded.add(units[i]);
    const allLocal =
      this.#localIntrospection && units.every((unit) => this.#units.has(unit));
    const isReachable = this.active || this.#connecting;
    if (allLocal) return void this.#sendInterface(port, id, units);
    if (isReachable) {
      return void this.#forwardCall(port, packet, data, units);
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
      const remote = this.#remoteMethods(unit);
      const local = this.#units.get(unit);
      if (!remote && !local) continue;
      const methods = { ...remote };
      if (local) for (const name of local.keys()) methods[name] = {};
      result[unit] = methods;
    }
    return result;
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
  #forwardCall(port, packet, data, units) {
    const { id, timeout } = packet;
    const isTaken = this.#isActive(id) || this.#upstream.pending(id);
    if (isTaken) return void sendError(port, id, DUPLICATE_CALL);
    const lifetime = timeout ?? this.#ports.get(port).callTimeout;
    const expires = lifetime === 0 ? 0 : Date.now() + lifetime;
    this.#calls.set(id, { port, expires, units });
    const isRelayed = this.#upstream.relay(packet, data, false, lifetime);
    if (isRelayed || this.#calls.get(id)?.port !== port) return;
    this.#calls.delete(id);
    sendError(port, id, PROTECTION_REQUIRED);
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
    if (!this.active) {
      this.#streams.delete(id);
      return void sendError(port, id, SERVICE_UNAVAILABLE);
    }
    const isInit = status === undefined;
    const invalidInit =
      isInit && (existing || !isStreamMeta(packet.name, packet.size));
    const isOpen = isOpenUpload(existing);
    const invalidEnd = !isInit && (!isOpen || !FINAL_STATUSES.includes(status));
    if (invalidInit || invalidEnd) return void sendError(port, id, BAD_REQUEST);
    if (isInit && this.#streams.isFull(port)) {
      return void refuseStream(port, id);
    }
    const stream = existing ?? createRoute(port, true, 0, this.#upstream);
    if (isInit) {
      stream.forwarded = true;
      protectRoute(stream, port, packet, sealed);
      this.#streams.set(id, stream);
    } else {
      stream.expires = Date.now() + this.#ports.get(port).callTimeout;
      this.#streams.finish(id, stream);
    }
    if (!this.#upstream.relay(packet, data, stream.protect)) {
      this.#refuseUpload(port, id, stream);
    }
  }

  // A local handler takes an upload of its port: it no longer goes
  // upstream and no longer counts as unclaimed
  getStream(port, id) {
    const stream = this.#streams.get(id);
    const isOwned = stream?.port === port && stream.readable !== null;
    if (!isOwned || stream.forwarded) {
      throw new Error('Local stream is not available');
    }
    stream.local = true;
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
      onClose();
      throw error;
    }
  }

  // An init waits with its readable for a local handler or, behind an
  // upstream, for its first chunk or a call that names it to go there;
  // with forwards only for that call.
  // Past the streams of its port that no handler took it is refused
  #localStream(port, packet, data, sealed) {
    const { id, name, size, status } = packet;
    let stream = this.#streams.get(id);
    if (status === undefined) {
      if (stream || !isStreamMeta(name, size)) {
        return void sendError(port, id, BAD_REQUEST);
      }
      const { quota } = this.#ports.get(port);
      if (quota.isFull || this.#streams.isFull(port)) {
        return void refuseStream(port, id);
      }
      const expires = Date.now() + this.#callTimeout;
      stream = createRoute(port, true, expires, this.#upstream);
      stream.packet = packet;
      stream.init = data;
      stream.readable = this.#createReadable(port, id, stream, quota);
      protectRoute(stream, port, packet, sealed);
      this.#streams.set(id, stream);
      return;
    }
    if (!isOpenUpload(stream) || !FINAL_STATUSES.includes(status)) {
      return void sendError(port, id, BAD_REQUEST);
    }
    if (this.#holdsUpload(stream)) {
      const { readable } = stream;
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

  #createReadable(port, id, stream, quota) {
    const { name, size } = stream.packet;
    const cancel = () => {
      if (this.#streams.get(id) !== stream) return;
      this.#streams.delete(id);
      sendTerminate(port, id);
    };
    return new MetaReadable(id, name, size, { cancel, quota });
  }

  // Upload not claimed by a local handler goes upstream, its init first,
  // with the protection of its route
  #forwardUpload(port, id, stream, data, packet = null) {
    if (!this.#forwardInit(port, id, stream)) return false;
    if (this.#upstream.relay(packet, data, stream.protect)) return true;
    this.#refuseUpload(port, id, stream);
    return false;
  }

  // The init goes upstream once, its readable is let go: no local handler
  // takes the stream after this
  #forwardInit(port, id, stream) {
    stream.readable?.abort();
    stream.readable = null;
    const isCurrent = stream.upstream === this.#upstream;
    if (!isCurrent || !this.active) {
      this.#streams.delete(id);
      sendError(port, id, isCurrent ? SERVICE_UNAVAILABLE : UPSTREAM_REPLACED);
      return false;
    }
    const { packet, init, protect } = stream;
    stream.forwarded ||= this.#upstream.relay(packet, init, protect);
    if (stream.forwarded) return true;
    this.#refuseUpload(port, id, stream);
    return false;
  }

  // Inits of the port held for a local handler go before a call that goes
  // upstream and names them, as the call may read them there. Their routes
  // then live as forwarded ones do, until the end of the stream
  #forwardNamedInits(port, data) {
    const named = this.#namedInits(port, data);
    for (let i = 0; i < named.length; i++) {
      const id = named[i][0];
      const stream = named[i][1];
      if (this.#forwardInit(port, id, stream)) stream.expires = 0;
    }
  }

  #endNamedInits(port, data) {
    const named = this.#namedInits(port, data);
    for (let i = 0; i < named.length; i++) {
      const id = named[i][0];
      this.#streams.delete(id);
      named[i][1].readable.abort();
      sendTerminate(port, id);
    }
  }

  // Inits of the port held for a local handler that the call data names
  #namedInits(port, data) {
    const named = [];
    for (const entry of this.#streams) {
      const stream = entry[1];
      const isHeld = stream.port === port && stream.readable !== null;
      if (!isHeld || stream.local) continue;
      if (data.includes(JSON.stringify(entry[0]))) named.push(entry);
    }
    return named;
  }

  // An upload stays in the worker until a local handler takes it or, when
  // forwards limits the calls, until a call that goes upstream names it
  #holdsUpload(stream) {
    if (stream.local || !this.#upstream) return true;
    return this.#forwards !== null && !stream.forwarded;
  }

  #localChunk(port, data) {
    const { id, payload } = chunkDecode(data);
    const stream = this.#streams.get(id);
    if (!isOpenUpload(stream) || stream.port !== port) {
      return void sendError(port, id, BAD_REQUEST);
    }
    stream.expires = 0;
    if (this.#holdsUpload(stream)) {
      const { readable } = stream;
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

  #forwardChunk(port, data) {
    if (this.#localStreams) return void this.#localChunk(port, data);
    if (!this.active) return;
    const { id } = chunkDecode(data);
    const stream = this.#streams.get(id);
    if (!isOpenUpload(stream) || stream.port !== port) {
      return void sendError(port, id, BAD_REQUEST);
    }
    if (!this.#upstream.relay(null, data, stream.protect)) {
      this.#refuseUpload(port, id, stream);
    }
  }

  // Tab creates download stream id before the call that fills the stream;
  // one it marks protected accepts only a sealed stream from upstream
  #expectStream(port, id, protect) {
    if (this.#streams.has(id)) return;
    if (this.#streams.isFull(port)) {
      return void refuseStream(port, id);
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
      sendError(stream.port, id, PROTECTION_REQUIRED);
      return void this.#terminateUpstream(id);
    }
    if (isInit) {
      stream.expires = 0;
      stream.forwarded = true;
    } else {
      this.#streams.delete(id);
    }
    stream.port.postMessage(data);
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
      const reply = units ? this.#mergeInterfaces(units, packet, data) : data;
      port.postMessage(reply);
      return;
    }
    const stream = this.#streams.get(id);
    if (stream && !stream.local && stream.upstream === this.#upstream) {
      if (packet.error) this.#streams.delete(id);
      stream.port.postMessage(data);
    }
  }

  #routeBinary(id, data) {
    const stream = this.#streams.get(id);
    if (stream?.forwarded && !stream.upload) stream.port.postMessage(data);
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
