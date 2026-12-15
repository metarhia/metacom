'use strict';

const { Emitter } = require('metautil');

const { ClientRtcTransport } = require('./client.js');
const { emitError, parseMethod, registerUnit } = require('./utils.js');
const { requirePublicAccess } = require('./utils.js');
const { expectCall, takeCall, parseCallOptions } = require('./utils.js');
const { CALL_TIMEOUT_MS, RECONNECT_TIMEOUT_MS } = require('./utils.js');
const { MetacomError, cancelReason, resetReason } = require('./utils.js');
const { MetacomRouter } = require('./router.js');
const { describeProtection } = require('./protection.js');
const { PORT_PROTECTION } = require('./protection.js');
const { createPolicy, checkIdentity } = require('./policy.js');
const { ProtectedLink } = require('./link.js');

const PORT_NOT_FOUND = { message: 'Not Found', code: 404 };
const PORT_DUPLICATE = { message: 'Duplicate call id', code: 409 };

const encodeFailure = (error) => {
  const message = error?.message ?? `${error}`;
  const code = error?.code;
  const isCode = typeof code === 'number' || typeof code === 'string';
  return { message, code: isCode ? code : 500 };
};

const failurePacket = (id, error) => {
  const failure = encodeFailure(error);
  return { type: 'callback', id, error: failure };
};

// Peer modes share one surface, each overrides what it supports
class PeerMode {
  // eslint-disable-next-line class-methods-use-this
  call() {
    return Promise.reject(new Error('Port mode only'));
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
      const notFound = { type: 'callback', id, error: PORT_NOT_FOUND };
      return void this.#reply(notFound);
    }
    if (this.#serving.has(id)) {
      const duplicate = { type: 'callback', id, error: PORT_DUPLICATE };
      return void this.#reply(duplicate);
    }
    const controller = new AbortController();
    const { signal } = controller;
    this.#serving.set(id, controller);
    try {
      const context = { peer: this.#peer, signal };
      const result = await handler(args, context);
      if (signal.aborted) return;
      const isFailure = result instanceof Error;
      if (isFailure) return void this.#reply(failurePacket(id, result));
      this.#reply({ type: 'callback', id, result });
    } catch (error) {
      if (!signal.aborted) this.#reply(failurePacket(id, error));
    } finally {
      this.#serving.delete(id);
    }
  }

  // Result structured clone can not copy is reported as a failure
  #reply(packet) {
    if (this.#closed) return;
    try {
      this.#port.postMessage(packet);
    } catch (error) {
      this.#port.postMessage(failurePacket(packet.id, error));
    }
  }
}

// RTC peers share local handlers. Each link has its own responder session.
class RtcHost extends PeerMode {
  #peer;
  #rtc;
  #router;
  #policy;
  #reconnectTimeout;
  #sessions = new Map();
  #closed = true;

  constructor(peer, options) {
    super();
    if (options.upstream !== undefined || options.url !== undefined) {
      throw new TypeError('An RTC host cannot have an upstream');
    }
    const { rtc, callTimeout, protection } = options;
    this.#peer = peer;
    this.#rtc = rtc;
    this.#policy = createPolicy(protection, 'responder');
    this.#reconnectTimeout = options.reconnectTimeout ?? RECONNECT_TIMEOUT_MS;
    this.#router = new MetacomRouter({ callTimeout, localStreams: true });
    this.#router.on('error', (error) => this.#report(error));
  }

  get active() {
    for (const session of this.#sessions.values()) {
      if (session.transport.active) return true;
    }
    return false;
  }

  register(unit, methods, options) {
    return this.#router.register(unit, methods, options);
  }

  broadcast(name, data) {
    this.#router.broadcast(name, data);
  }

  // Description of the link to one RTC peer, null for a peer not listed
  protection(peerId) {
    const session = this.#sessions.get(peerId);
    if (!session) return null;
    const hops = session.transport.hops();
    const { endpoint, binding } = session.link;
    return describeProtection(hops, endpoint, binding);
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
      this.#connect(peers[i]).catch((error) => this.#report(error));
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
      const { transport, link, rtc } = session;
      if (!link.halted || transport.active) continue;
      clearTimeout(session.timer);
      session.timer = null;
      link.reset();
      transport.open({ rtc }).catch((error) => this.#report(error));
    }
  }

  // The router sees the peer only once its session lets traffic through
  async #connect(rtc) {
    const transport = new ClientRtcTransport(rtc.peerId);
    const listeners = new Set();
    const session = { transport, link: null, timer: null, rtc };
    const announce = () => {
      const protection = this.protection(rtc.peerId);
      this.#peer.emit('protection', { peerId: rtc.peerId, protection });
    };
    // The router writes through the link: what the session protects goes
    // sealed, protect() seals or throws EPROTECTION
    const write = (data, protect) => {
      if (session.link.held) throw new Error('Not connected');
      return session.link.write(data, { protect });
    };
    const port = {
      postMessage: (data) => write(data, false),
      protect: (data) => write(data, true),
      protects: (id) => session.link.protects(id),
      release: (id) => session.link.release(id),
      selects: (name) => session.link.selects(name),
      hops: () => transport.hops(),
      endpoint: () => session.link.endpoint,
      binding: () => session.link.binding,
      drain: () => session.link.drain(),
      addEventListener: (name, listener) => {
        if (name === 'message') listeners.add(listener);
      },
      removeEventListener: (name, listener) => {
        if (name === 'message') listeners.delete(listener);
      },
      start: () => {},
      close: () => {
        listeners.clear();
        transport.close();
      },
    };
    const attach = () => {
      this.#router.attach(port, { id: rtc.peerId });
      this.#peer.emit('connect', rtc.peerId);
    };
    const link = new ProtectedLink(this.#policy, {
      duplex: true,
      write: (text) => transport.write(text),
      deliver: (data, packet, sealed) => {
        for (const listener of listeners) listener({ data, sealed });
      },
      close: () => transport.close(),
      drain: () => transport.drain(),
      hops: () => transport.hops(),
      audience: () => '',
      change: announce,
      established: attach,
      fail: (error) => this.#report(error),
    });
    session.link = link;
    this.#sessions.set(rtc.peerId, session);
    const reconnect = () => {
      session.timer = null;
      transport.open({ rtc }).catch((error) => this.#report(error));
    };
    transport.on('protection', announce);
    transport.on('message', (data) => link.receive(data));
    transport.on('open', () => {
      link.open();
      announce();
      if (!link.held) attach();
    });
    // A failed session does not reconnect until the application opens it
    transport.on('close', () => {
      link.close();
      this.#router.detach(rtc.peerId);
      if (this.#closed || session.timer) return;
      if (!link.halted) {
        session.timer = setTimeout(reconnect, this.#reconnectTimeout);
      }
      announce();
      this.#peer.emit('disconnect', rtc.peerId);
    });
    await transport.open({ rtc });
  }

  #report(error) {
    emitError(this.#peer, error);
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    for (const { transport, timer } of this.#sessions.values()) {
      clearTimeout(timer);
      transport.close();
    }
    this.#sessions.clear();
    this.#router.close();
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

module.exports = { MetacomPeer };
