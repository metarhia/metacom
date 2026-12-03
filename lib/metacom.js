'use strict';

const { Emitter, generateUUID, jsonParse, split } = require('metautil');

const { chunkDecode } = require('./chunks-node.js');
const { MetaReadable, MetaWritable, isStreamMeta } = require('./streams.js');
const { TRANSPORTS } = require('./client.js');
const { CALL_TIMEOUT_MS, RECONNECT_TIMEOUT_MS } = require('./utils.js');
const { SERVICE_UNAVAILABLE, emitError } = require('./utils.js');
const { expectCall, takeCall } = require('./utils.js');

// Blob is the only input that can not be viewed synchronously
const toByteView = (input) => {
  if (input instanceof Uint8Array) return input;
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  if (typeof input.arrayBuffer === 'function') return null;
  return new Uint8Array(input);
};

const selectTransport = (url, options) => {
  if (options.transport) return options.transport;
  if (options.worker) return 'event';
  return url.startsWith('http') ? 'http' : 'ws';
};

const readBlob = async (blob) => {
  const arrayBuffer = await blob.arrayBuffer();
  return new Uint8Array(arrayBuffer);
};

class MetacomError extends Error {
  constructor({ message, code }) {
    super(message);
    this.code = code;
  }
}

class Metacom extends Emitter {
  static connections = new Set();
  static isOnline = true;
  static transport = TRANSPORTS;
  static #shared = new WeakMap();

  static online() {
    Metacom.isOnline = true;
    for (const connection of Metacom.connections) {
      connection.#transport.online();
      if (!connection.active) {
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
  #units = new Set();
  #outbox = [];
  #queueSize = 0;
  #restore = null;
  #restoring = false;
  #generateId = null;
  #callTimeout = 0;
  #reconnectTimeout = 0;
  #reconnectTimer = null;
  #proxy = null;
  #options = {};

  get active() {
    return this.#transport.active;
  }

  constructor(url, transport, options = {}) {
    super();
    this.#callTimeout = options.callTimeout || CALL_TIMEOUT_MS;
    this.#reconnectTimeout = options.reconnectTimeout || RECONNECT_TIMEOUT_MS;
    this.#queueSize = options.queueSize || 0;
    this.#restore = options.restore || null;
    this.#generateId = options.generateId || generateUUID;
    this.url = url;
    this.#transport = transport;
    this.#options = options;
    this.#bindTransport();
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

    this.#transport.on('open', () => {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
      this.emit('open');
      this.#resume().catch(report);
    });

    this.#transport.on('close', () => {
      this.#terminateStreams();
      this.emit('close');
      this.#scheduleReconnect();
    });

    this.#transport.on('error', report);

    this.#transport.on('status', (status) => {
      this.emit('status', status);
      if (status.connected) this.#refresh().catch(report);
    });

    this.#transport.on('message', (data) => {
      if (typeof data !== 'string') {
        return void this.#handleBinary(data).catch(report);
      }
      try {
        this.#handlePacket(data);
      } catch (error) {
        report(error);
      }
    });
  }

  // Server forgets streams on disconnect, expected ones wait for a call
  #terminateStreams() {
    for (const entry of this.#streams) {
      const id = entry[0];
      if (this.#expected.has(id)) continue;
      this.#streams.delete(id);
      entry[1].abort(new Error('Connection closed'));
    }
  }

  #report(error) {
    emitError(this, error);
  }

  #scheduleReconnect() {
    if (this.active) return;
    if (!Metacom.connections.has(this)) return;
    if (this.#reconnectTimer) return;
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      this.open().catch((error) => this.#report(error));
    }, this.#reconnectTimeout);
  }

  async open() {
    Metacom.connections.add(this);
    try {
      await this.#transport.open(this.#options);
    } catch (error) {
      this.#scheduleReconnect();
      throw error;
    }
  }

  close() {
    clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = null;
    this.#outbox = [];
    Metacom.connections.delete(this);
    this.#expected.clear();
    this.#terminateStreams();
    this.#transport.close();
  }

  write(data) {
    return this.#transport.write(data);
  }

  drain() {
    return this.#transport.drain();
  }

  send(data) {
    this.#transport.send(data);
  }

  setProxy(proxy) {
    if (proxy && this.#proxy && this.#proxy !== proxy) {
      throw new Error('Metacom already has a packet router');
    }
    this.#proxy = proxy;
  }

  deliver(data, timeout = this.#callTimeout) {
    const isReady = this.active && !this.#restoring;
    const isDirect = isReady || this.#queueSize === 0;
    if (isDirect) {
      this.#transport.write(data);
      return true;
    }
    if (this.#outbox.length >= this.#queueSize) this.#compact();
    if (this.#outbox.length >= this.#queueSize) return false;
    const expires = Date.now() + timeout;
    this.#outbox.push({ data, expires });
    return true;
  }

  #compact() {
    const now = Date.now();
    this.#outbox = this.#outbox.filter((entry) => entry.expires > now);
  }

  // Session is restored before queued packets reach the server
  async #resume() {
    this.#restoring = true;
    try {
      if (this.#restore) await this.#restore(this);
    } finally {
      this.#restoring = false;
      this.#flush();
    }
  }

  #flush() {
    const outbox = this.#outbox;
    if (outbox.length === 0) return;
    this.#outbox = [];
    const now = Date.now();
    for (let i = 0; i < outbox.length; i++) {
      const entry = outbox[i];
      if (entry.expires <= now) continue;
      if (this.active) this.#transport.write(entry.data);
      else this.#outbox.push(entry);
    }
  }

  getStream(id) {
    const stream = this.#streams.get(id);
    if (stream instanceof MetaReadable) return stream;
    throw new Error(`Stream ${id} is not initialized`);
  }

  createStream(name, size) {
    if (!isStreamMeta(name, size)) {
      throw new TypeError('Invalid stream metadata');
    }
    const id = this.#generateId();
    if (this.#streams.has(id)) throw new Error('Stream id already in use');
    const onClose = (stream) => this.#removeStream(id, stream);
    const writable = new MetaWritable(id, name, size, this, onClose);
    this.#streams.set(id, writable);
    return writable;
  }

  // Stream id is created by the receiver and passed to the server in args
  createReadable() {
    const id = this.#generateId();
    if (this.#streams.has(id)) throw new Error('Stream id already in use');
    const readable = this.#openReadable(id, '', 0);
    this.#expected.add(id);
    try {
      this.#transport.announce(id);
    } catch (error) {
      this.#removeStream(id, readable);
      readable.abort(error);
      throw error;
    }
    return readable;
  }

  #removeStream(id, stream) {
    if (this.#streams.get(id) !== stream) return;
    this.#expected.delete(id);
    this.#streams.delete(id);
  }

  #openReadable(id, name, size) {
    const cancel = (readable) => {
      this.#removeStream(id, readable);
      if (this.active) this.send({ type: 'stream', id, status: 'terminate' });
    };
    const readable = new MetaReadable(id, name, size, { cancel });
    this.#streams.set(id, readable);
    return readable;
  }

  createBlobUploader(blob) {
    const { name = 'blob', size } = blob;
    const consumer = this.createStream(name, size);
    const { id } = consumer;
    const upload = async () => {
      try {
        for await (const chunk of blob.stream()) {
          const isWritable = consumer.write(chunk);
          if (!isWritable) await consumer.drain();
        }
        consumer.end();
      } catch (error) {
        consumer.terminate();
        throw error;
      }
    };
    return { id, upload };
  }

  // Synchronous for events and callbacks, only stream packets await
  #handlePacket(data) {
    const packet = jsonParse(data);
    if (!packet) throw new Error('Invalid JSON packet');
    const { type, id } = packet;
    const proxy = this.#proxy;
    if (type === 'event') {
      this.#handleEvent(packet);
      if (proxy) proxy.packet(packet, data);
      return;
    }
    if (!id) throw new Error('Packet structure error');
    if (type === 'callback') {
      if (this.#calls.has(id)) return void this.#handleCallback(packet);
      const stream = this.#streams.get(id);
      if (stream && packet.error) {
        this.#removeStream(id, stream);
        return void stream.abort(new MetacomError(packet.error));
      }
      if (proxy) return void proxy.packet(packet, data);
      throw new Error(`Callback ${id} not found`);
    }
    if (type !== 'stream') return;
    const isForeign = proxy !== null && !this.#streams.has(id);
    if (isForeign) return void proxy.packet(packet, data);
    this.#handleStream(packet).catch((error) => this.#report(error));
  }

  #handleEvent(packet) {
    const route = split(packet.name, '/');
    const unit = route[0];
    const eventName = route[1];
    const metacomUnit = this.api[unit];
    if (metacomUnit) metacomUnit.emit(eventName, packet.data);
  }

  #handleCallback(packet) {
    const { id } = packet;
    const pending = takeCall(this.#calls, id);
    if (!pending) throw new Error(`Callback ${id} not found`);
    const { error, result } = packet;
    if (error) return void pending.reject(new MetacomError(error));
    pending.resolve(result);
  }

  async #handleStream(packet) {
    const { id, name, size, status } = packet;
    const stream = this.#streams.get(id);
    if (status === undefined) {
      if (!isStreamMeta(name, size)) {
        throw new TypeError('Invalid stream metadata');
      }
      if (this.#expected.delete(id)) {
        stream.name = name;
        stream.size = size;
        return;
      }
      if (stream) {
        throw new Error(`Stream ${name} is already initialized`);
      }
      this.#openReadable(id, name, size);
      return;
    }
    if (!stream) throw new Error(`Stream ${id} is not initialized`);
    const isEnd = status === 'end';
    if (!isEnd && status !== 'terminate') return;
    try {
      if (isEnd && stream instanceof MetaReadable) await stream.close();
      else stream.abort();
    } finally {
      this.#removeStream(id, stream);
    }
  }

  async #handleBinary(input) {
    let byteView = toByteView(input);
    if (!byteView) byteView = await readBlob(input);
    const { id, payload } = chunkDecode(byteView);
    const stream = this.#streams.get(id);
    if (!stream) {
      if (!this.#proxy) throw new Error(`Stream ${id} is not initialized`);
      return void this.#proxy.binary(id, byteView);
    }
    if (!(stream instanceof MetaReadable)) {
      throw new Error(`Stream ${id} is not readable`);
    }
    try {
      await stream.push(payload);
    } catch (error) {
      await stream.terminate(error);
      throw error;
    }
  }

  async load(...units) {
    if (!this.active) throw new Error('Not connected');
    const introspection = await this.#introspect(units);
    for (let i = 0; i < units.length; i++) this.#units.add(units[i]);
    this.#extend(introspection, units);
  }

  #introspect(units) {
    return this.#request('system/introspect', units);
  }

  // Server methods appear in loaded units after proxy reaches the server
  async #refresh() {
    if (this.#units.size === 0) return;
    const units = Array.from(this.#units);
    const introspection = await this.#introspect(units);
    this.#extend(introspection, units);
  }

  // Unit emitter is reused to keep event listeners
  #extend(introspection, units) {
    for (let i = 0; i < units.length; i++) {
      const unit = units[i];
      if (!Object.hasOwn(introspection, unit)) continue;
      const methods = this.api[unit] ?? new Emitter();
      const methodNames = Object.keys(introspection[unit]);
      for (let j = 0; j < methodNames.length; j++) {
        const methodName = methodNames[j];
        if (Object.hasOwn(methods, methodName)) continue;
        const method = `${unit}/${methodName}`;
        methods[methodName] = async (args = {}) => this.#request(method, args);
      }
      this.api[unit] = methods;
    }
  }

  #request(method, args) {
    const id = this.#generateId();
    const packet = { type: 'call', id, method, args };
    const data = JSON.stringify(packet);
    const promise = expectCall(this.#calls, id, this.#callTimeout);
    try {
      const isAccepted = this.#post(data);
      if (!isAccepted) this.#fail(id, new MetacomError(SERVICE_UNAVAILABLE));
    } catch (error) {
      this.#fail(id, error);
    }
    return promise;
  }

  #fail(id, error) {
    takeCall(this.#calls, id).reject(error);
  }

  // Own calls skip the queue while the session is being restored
  #post(data) {
    if (!this.active) return this.deliver(data);
    this.#transport.write(data);
    return true;
  }
}

Metacom.initialize();

module.exports = { Metacom, MetacomError };
