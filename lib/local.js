'use strict';

const { Emitter } = require('metautil');
const { parseMethod, codeOf, encodeEvent, isTimeout } = require('./utils.js');
const { isStreamList } = require('./utils.js');
const { registerUnit, requirePublicAccess } = require('./utils.js');
const { readProtectOption, SERVICE_UNAVAILABLE } = require('./utils.js');
const { cancelReason, emitError } = require('./utils.js');
const { MetacomError, defineError } = require('./utils.js');
const { isErrorValue, isProtectionRefusal } = require('./utils.js');
const { SESSION_REQUIRED } = require('./utils.js');
const { describeProtection } = require('./protection.js');
const { PORT_PROTECTION, UNKNOWN_PROTECTION } = require('./protection.js');

const PEER_DISCONNECTED = defineError('Peer disconnected', 'ECONNRESET');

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
  #ports = null;

  constructor(id, port, router, ports) {
    super();
    this.id = id;
    this.#port = port;
    this.#router = router;
    this.#ports = ports;
  }

  // The port is detached, no 'close' comes any more to who asks later
  get closed() {
    return this.#ports.get(this.#port)?.client !== this;
  }

  emit(name, data) {
    if (name === 'close') return super.emit(name, data);
    const isAttached = this.#router.port(this.id) === this.#port;
    if (isAttached) this.#port.postMessage(encodeEvent(name, data));
    return Promise.resolve();
  }

  // The port of an RTC peer has the description of its connection, which
  // keeps the facts of the session while its last records are read. Another
  // port that knows its link describes it, a tab port is local, any other
  // port is not known to be
  get protection() {
    const port = this.#port;
    if (typeof port.description === 'function') return port.description();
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
  static PROTECTION_REQUIRED = SESSION_REQUIRED;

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
  static post(owner, port, data, mode = '') {
    try {
      if (mode === 'sealed' && !LocalRouter.isLocalPort(port)) {
        if (!port.postSealed) return false;
        port.postSealed(data);
      } else {
        port.postMessage(data);
      }
      return true;
    } catch (error) {
      if (mode !== 'broadcast' || !isProtectionRefusal(error)) {
        emitError(owner, error);
      }
      return false;
    }
  }

  units = new Map();
  ports = new Map();
  #owner;
  #worker = null;

  // A worker router can look up a missing method upstream. It gives the
  // calls that went there, whose ids are taken, its server for handlers, and
  // how many handlers a port may run at once
  constructor(owner, worker = null) {
    this.#owner = owner;
    this.#worker = worker;
  }

  sendError(port, id, error, sealed = false) {
    const packet = { type: 'callback', id, error };
    const mode = sealed ? 'sealed' : '';
    LocalRouter.post(this.#owner, port, JSON.stringify(packet), mode);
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
      if (port !== except) {
        LocalRouter.post(this.#owner, port, packet, 'broadcast');
      }
    }
  }

  // A worker router keeps more of its own with the port
  attach(id, port, router, fields = { invocations: new Map() }) {
    const client = new RouterClient(id, port, router, this.ports);
    this.ports.set(port, { id, client, running: 0, ...fields });
  }

  detach(port) {
    const { invocations, client } = this.ports.get(port);
    this.ports.delete(port);
    const reason = new MetacomError(PEER_DISCONNECTED);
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

  // Returns the route of a call that is left to the worker router
  dispatch(port, packet, sealed) {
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
      if (this.#worker) return route;
      if (port.discover) {
        const result = this.describe(packet.args);
        const data = LocalRouter.encodeCallback(id, result);
        LocalRouter.post(this.#owner, port, data);
        return null;
      }
    }
    if (!entry) {
      if (this.#worker) return route;
      return this.sendError(port, id, SERVICE_UNAVAILABLE);
    }
    this.#invoke(port, packet, entry.handler, sealed);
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

  async #invoke(port, packet, handler, sealed) {
    const { encodeCallback, DUPLICATE_CALL } = LocalRouter;
    const { id, args } = packet;
    const entry = this.ports.get(port);
    const { invocations } = entry;
    const worker = this.#worker;
    if (invocations.has(id) || worker?.calls.has(id)) {
      return void this.sendError(port, id, DUPLICATE_CALL);
    }
    const maxCalls = worker ? worker.maxCalls(port) : port.maxCalls;
    if (entry.running >= maxCalls) {
      return void this.sendError(port, id, LocalRouter.TOO_MANY_CALLS);
    }
    const controller = new AbortController();
    const { signal } = controller;
    const invocation = { port, controller };
    invocations.set(id, invocation);
    entry.running++;
    const server = worker?.server() ?? null;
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

module.exports = { LocalRouter };
