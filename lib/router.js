'use strict';

const { Emitter, generateUUID, jsonParse } = require('metautil');

const { Metacom } = require('./metacom.js');
const { chunkDecode } = require('./chunks-node.js');
const { MetaReadable, MetaWritable, isStreamMeta } = require('./streams.js');
const { StreamQuota } = require('./streams.js');
const { startInterval, parseMethod } = require('./utils.js');
const { emitError, isId } = require('./utils.js');
const { CALL_TIMEOUT_MS, SERVICE_UNAVAILABLE } = require('./utils.js');
const { readProtectOption, MetacomError } = require('./utils.js');
const { LocalRouter } = require('./local.js');
const { sessionFailure } = require('./session.js');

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

module.exports = { MetacomRouter };
