'use strict';

const { Emitter } = require('metautil');
const { parseMethod, codeOf, encodeEvent, isTimeout } = require('./utils.js');
const { isStreamList } = require('./utils.js');
const { registerUnit, requirePublicAccess } = require('./utils.js');
const { readProtectOption, SERVICE_UNAVAILABLE } = require('./utils.js');
const { cancelReason, resetReason, emitError } = require('./utils.js');
const { isErrorValue } = require('./utils.js');
const { describeProtection } = require('./protection.js');
const { PORT_PROTECTION, UNKNOWN_PROTECTION } = require('./protection.js');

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

module.exports = { LocalRouter };
