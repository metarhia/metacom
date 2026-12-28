'use strict';

const { Emitter, generateUUID, split, toLogLine } = require('metautil');

const { chunkDecode } = require('./chunks-node.js');
const { MetaReadable, MetaWritable, isStreamMeta } = require('./streams.js');
const { StreamQuota, SEALED } = require('./streams.js');
const { TRANSPORTS } = require('./client.js');
const { ClientHttpTransport, ClientRtcTransport } = require('./client.js');
const { LocalRouter } = require('./local.js');
const { isId, isStreamList, isLive } = require('./utils.js');
const { isProtectionRefusal } = require('./utils.js');
const { CALL_TIMEOUT_MS, RECONNECT_TIMEOUT_MS } = require('./utils.js');
const { MessageLimits, readLimit } = require('./utils.js');
const { SERVICE_UNAVAILABLE, MetacomError, emitError } = require('./utils.js');
const { expectCall, takeCall, parseCallOptions } = require('./utils.js');
const { binaryBytes, resetReason, readProtectOption } = require('./utils.js');
const { describeProtection, sameProtection } = require('./protection.js');
const { createPolicy, checkIdentity } = require('./policy.js');
const { sessionFailure, readExport } = require('./session.js');
const { ProtectedLink } = require('./link.js');

const MAX_RTC_CALLS = 1024;
// A blob may give all its bytes in one chunk, a server limits a message
const UPLOAD_CHUNK_BYTES = 64 * 1024;

const selectTransport = (url, options) => {
  if (options.transport) return options.transport;
  if (options.worker) return 'event';
  return url.startsWith('http') ? 'http' : 'ws';
};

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
  // Readables made here whose init did not come yet: the arrival of each,
  // which its init fills in
  #expected = new Map();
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
  #maxCalls = MAX_RTC_CALLS;
  #quota = null;
  #limits = null;
  #options = {};
  #protection = null;
  #link = null;
  #isRelayed = false;
  #protected = new Set();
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
    this.#maxCalls = readLimit(options, 'maxCalls', MAX_RTC_CALLS);
    if (transport instanceof ClientRtcTransport) {
      this.#host = host !== null;
      if (host && options.reconnectTimeout === 0) this.#reconnectTimeout = 0;
      this.#router = host ?? new LocalRouter(this);
    }
    this.#limits = new MessageLimits(options);
    // A server is the choice of the application, another end that a transport
    // measures is a peer, as a client is to a server
    const isPeer = typeof transport.limitMessages === 'function';
    const isKnown = () => !isPeer || this.#link.known;
    this.#quota = new StreamQuota(options, isKnown);
    this.#link = this.#createLink(options.protection);
    transport.limitMessages?.((isBinary) => this.#textLimit(isBinary));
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
    // One call is one request: the transport reads the packet it was made
    // of. The transport of an application gets the text alone
    const isRequest = transport instanceof ClientHttpTransport;
    return new ProtectedLink(policy, {
      duplex: transport.duplex,
      get serves() {
        return connection.#port !== null;
      },
      get maxMessageBytes() {
        return transport.maxMessageBytes;
      },
      write: (text, packet) =>
        isRequest ? transport.write(text, packet) : transport.write(text),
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
  #textLimit(isBinary) {
    return isBinary ? Infinity : this.#limits.bytes(false, this.#link.known);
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

    this.#transport.on('close', async (reason) => {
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
      this.#rejectCalls(true, reason);
      this.#refuseStreamCalls();
      this.#terminateStreams();
      this.#describe(true);
      this.emit('close', reason instanceof Error ? reason : undefined);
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
  // open or claim a stream on its replacement, and reads the description of
  // its own one, the last before the port was detached
  #attach() {
    const link = this.#link;
    const { rtc } = this.#options;
    const port = {
      maxCalls: this.#maxCalls,
      discover: this.#host,
      postMessage: (data) => link.write(data),
      selects: (name) => link.selects(name),
      hops: () => this.#transport.hops(),
      described: this.#protection,
      description: () => port.described,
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
    if (this.#port) this.#port.described = protection;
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
  #rejectCalls(onlySent, reason) {
    const error = resetReason(reason);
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
      if (isProtectionRefusal(error)) return false;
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
    const isRefused = sealed !== undefined && sealed !== stream[SEALED];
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
    const arrival = { sealed: false };
    const readable = this.#openReadable(id, '', 0, arrival);
    this.#expected.set(id, arrival);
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
    if (this.#host || !this.#transport.announces) return;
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

  // Tells the sender of a stream to stop it
  #sendTerminate(id) {
    const packet = { type: 'stream', id, status: 'terminate' };
    if (this.active) this.#writePacket(packet);
  }

  #openReadable(id, name, size, arrival, quota = null) {
    const cancel = (readable) => {
      this.#removeStream(id, readable);
      this.#sendTerminate(id);
    };
    const timeout = this.#callTimeout;
    const readable = new MetaReadable(id, name, size, {
      cancel,
      quota,
      timeout,
      arrival,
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
    if (!pending) throw new Error(`Callback ${toLogLine(id)} not found`);
    const { error, result } = packet;
    if (error) return void pending.reject(new MetacomError(error));
    pending.resolve(result);
  }

  async #handleStream(packet, sealed) {
    const { id, name, size, status } = packet;
    const stream = this.#streams.get(id);
    if (status === undefined) {
      if (!isStreamMeta(name, size)) {
        // The link tracks a sealed stream from its init
        if (!stream) this.#link.release(id);
        throw new TypeError('Invalid stream metadata');
      }
      if (this.#isUnsealedInit(id, sealed)) return void this.#refuseStream(id);
      const expected = this.#expected.get(id);
      if (expected) {
        this.#expected.delete(id);
        stream.name = name;
        stream.size = size;
        expected.sealed = sealed;
        return;
      }
      // A party on the path may start a plain stream with the id of a sealed
      // one: the sealed one takes its place, readers of the plain one fail
      const isReadable = stream instanceof MetaReadable;
      const isForged = sealed && isReadable && !stream[SEALED];
      if (stream && !isForged) {
        throw new Error(`Stream ${toLogLine(name)} is already initialized`);
      }
      if (isForged) {
        this.#streams.delete(id);
        stream.abort(sessionFailure('EPROTECTION'));
      }
      if (!this.#quota.accepts(id, name)) {
        return void this.#endInbound(id, LocalRouter.TOO_MANY_STREAMS, sealed);
      }
      return void this.#openReadable(id, name, size, { sealed }, this.#quota);
    }
    if (!stream) throw new Error(`Stream ${toLogLine(id)} is not initialized`);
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
    this.#sendTerminate(id);
  }

  // Tells the sender of a stream that it ended: a peer that serves answers
  // with the reason, a client of a server has no replies. The reply to a
  // call is its handler's alone: while a call of the peer with the same id
  // runs the reason goes without the id, by which the link would seal it
  #endInbound(id, error, protect) {
    this.#link.release(id);
    const port = this.#port;
    if (!port) return void this.#sendTerminate(id);
    const isCall = this.#router.ports.get(port).invocations.has(id);
    if (!isCall) return void this.#router.sendError(port, id, error);
    this.#writePacket({ type: 'callback', id: '', error }, { protect });
  }

  async #handleBinary(input, sealed) {
    const byteView = binaryBytes(input);
    const { id, payload } = chunkDecode(byteView);
    const stream = this.#streams.get(id);
    if (!stream) {
      if (!this.#proxy) {
        throw new Error(`Stream ${toLogLine(id)} is not initialized`);
      }
      return void this.#proxy.binary(id, byteView, sealed);
    }
    if (!(stream instanceof MetaReadable)) {
      throw new Error(`Stream ${toLogLine(id)} is not readable`);
    }
    try {
      await stream.push(payload);
    } catch (error) {
      stream.abort(error);
      if (this.#streams.get(id) === stream) {
        this.#removeStream(id, stream);
        const reason = { message: error.message, code: 400 };
        this.#endInbound(id, reason, stream[SEALED]);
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
    const listed = new Set(names);
    for (const name of made) {
      if (listed.has(name)) continue;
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
    settings.signal?.throwIfAborted();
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

module.exports = { Metacom };
