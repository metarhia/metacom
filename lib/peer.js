'use strict';

const { Emitter } = require('metautil');

const { ClientRtcTransport } = require('./client.js');
const { emitError, parseMethod, registerUnit } = require('./utils.js');
const { requirePublicAccess, readLimit } = require('./utils.js');
const { expectCall, takeCall, parseCallOptions } = require('./utils.js');
const { CALL_TIMEOUT_MS, SERVICE_UNAVAILABLE } = require('./utils.js');
const { MetacomError, cancelReason, defineError } = require('./utils.js');
const { isErrorValue } = require('./utils.js');
const { Metacom } = require('./metacom.js');
const { LocalRouter } = require('./local.js');
const { readUnclaimed } = require('./streams.js');
const { sessionFailure } = require('./session.js');
const { PORT_PROTECTION } = require('./protection.js');
const { createPolicy, checkIdentity } = require('./policy.js');

const PORT_NOT_FOUND = { message: 'Not Found', code: 404 };
const LINK_CLOSED = defineError('Link closed', 'ECONNRESET');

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
    // A getter may abort while the port copies the arguments.
    const data = settings.signal ? structuredClone(args) : args;
    settings.signal?.throwIfAborted();
    const promise = expectCall(this.#calls, id, settings, this.#cancelCall);
    try {
      this.#port.postMessage({ type: 'call', id, method, args: data });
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
    const reason = new MetacomError(LINK_CLOSED);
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
    const { rtc, callTimeout, generateId, protection } = options;
    this.#peer = peer;
    this.#rtc = rtc;
    this.#policy = createPolicy(protection, 'responder');
    this.#router = new LocalRouter(peer);
    this.#options = {
      callTimeout,
      generateId,
      maxCalls: readLimit(options, 'maxCalls'),
      ...readUnclaimed(options),
      maxTextSize: readLimit(options, 'maxTextSize'),
      maxInitialTextSize: readLimit(options, 'maxInitialTextSize'),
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

module.exports = { MetacomPeer };
