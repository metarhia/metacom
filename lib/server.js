'use strict';

const http = require('node:http');
const https = require('node:https');
const { isNativeError } = require('node:util').types;

const metautil = require('metautil');
const { Emitter, generateUUID, toLogLine, errorToLog } = metautil;

const transport = require('./transport.js');
const { isApiPath, buildHeaders, allTransports } = transport;
const { createTrustedProxies, createOrigins, isAllowedOrigin } = transport;
const { isAllowedRequest, readSource } = transport;
const streams = require('./streams.js');
const { StreamQuota, MetaReadable, MetaWritable, isStreamMeta } = streams;
const { SEALED, readUnclaimed } = streams;
const { chunkDecode } = require('./chunks-node.js');
const { parseMethod, encodeEvent, registerUnit } = require('./utils.js');
const { isId, isTimeout, cancelReason, resetReason } = require('./utils.js');
const { isProtectionRefusal } = require('./utils.js');
const { readProtectOption, codeOf, MessageLimits } = require('./utils.js');
const { readLimit } = require('./utils.js');
const { describeProtection, unknownHop } = require('./protection.js');
const { createPolicy, readIdentity, checkIdentity } = require('./policy.js');
const { sessionFailure, readExport } = require('./session.js');
const { ProtectedLink } = require('./link.js');
const { getPathname } = require('./websocket/server.js');
const { CLOSE_CODES } = require('./websocket/constants.js');

const BIND_RETRY_TIMEOUT_MS = 500;
const DEFAULT_LISTEN_RETRY = 3;
const DEFAULT_DRAIN_MS = 5000;
// A claimed reader that takes nothing for so long fails its stream
const READER_TIMEOUT_MS = 30 * 1000;
// Calls of one connection that run or wait in the queue of their procedure,
// as many as an RTC link may have
const MAX_CALLS = 1024;
// A connection that sends more packets no client of Metacom makes is closed
const MAX_MALFORMED_PACKETS = 8;

// Active sessions by token. Clients of all servers of the process share
// them: an HTTP request restores the session of a WebSocket connection
const sessions = new Map();

// A factory is sampled at startup. Each handshake still gets a fresh
// identity and verifies its signature over the actual transcript.
const prepareIdentity = async (policy) => {
  const { identity } = policy;
  if (!identity) return;
  let current = identity;
  if (typeof identity === 'function') {
    const value = await identity();
    if (value === null && policy.session !== 'required') return;
    current = readIdentity(value);
  }
  if (!current.publicKey.extractable) {
    throw new TypeError('Identity publicKey must be extractable');
  }
  await checkIdentity({ identity: current });
};

const isMetacomWebSocketPath = (url) => {
  const isRoot = getPathname(url) === '/';
  return isRoot || isApiPath(url);
};

// No packet of this protocol, whatever the state of the connection
class MalformedError extends Error {}

// No 'get' trap: reads go straight to the target at native speed,
// only writes are intercepted to persist the session state
const createProxy = (data, save) => {
  const set = (target, key, value) => {
    const success = Reflect.set(target, key, value);
    if (save) save(target);
    return success;
  };
  return new Proxy(data, { set });
};

// The reply to a call is its handler's alone: a stream that fails while a
// call with the same id runs is answered without the id, by which the link
// would seal it. The refusal of a sealed packet is sealed
const refuseStream = (client, code, id, sealed, error = null) => {
  const isCall = client.calls.has(id);
  client.streams.forget(id);
  client.refusePacket(code, isCall ? '' : id, error, sealed);
};

// An end waits for the reader. Meanwhile a sealed stream may take the place
// of a plain one: what failed is then not the stream its id names
const finishStream = async (client, stream, packet, sealed) => {
  const { id, status } = packet;
  const isCurrent = () => client.streams.get(id) === stream;
  try {
    if (status === 'end' && stream instanceof MetaReadable) {
      await stream.close();
    } else {
      stream.abort();
    }
  } catch (error) {
    if (isCurrent()) refuseStream(client, 400, id, sealed, error);
  } finally {
    client.streams.remove(id, stream);
  }
};

// A stream past the quota of streams no handler claimed is refused with 429
const handleStream = async (client, packet, sealed = false) => {
  const { id, name, size, status } = packet;
  try {
    const stream = client.streams.get(id);
    if (status !== undefined) {
      if (!stream) throw new Error(`Stream ${id} is not initialized`);
      if (status !== 'end' && status !== 'terminate') {
        throw new MalformedError('Invalid stream status');
      }
      await finishStream(client, stream, packet, sealed);
      return;
    }
    const isValid = isStreamMeta(name, size);
    if (!isValid) throw new MalformedError('Stream packet structure error');
    if (!client.streaming) throw new Error('Streams need a connection');
    // A party on the path may start a plain stream with the id of a sealed
    // one: the sealed one takes its place, readers of the plain one fail
    const isReadable = stream instanceof MetaReadable;
    const isForged = sealed && isReadable && !stream[SEALED];
    if (stream && !isForged) {
      throw new Error(`Stream ${id} is already initialized`);
    }
    if (isForged) stream.abort(sessionFailure('EPROTECTION'));
    const { quota } = client;
    if (!quota.accepts(id, name)) {
      // The plain one it was to replace is over too
      client.streams.delete(id);
      return void refuseStream(client, 429, id, sealed);
    }
    const cancel = (readable) => {
      if (!client.streams.remove(id, readable)) return;
      client.send({ type: 'stream', id, status: 'terminate' });
    };
    const options = { cancel, quota, arrival: { sealed } };
    const readable = new MetaReadable(id, name, size, options);
    client.streams.set(id, readable);
  } catch (error) {
    refuseStream(client, 400, id, sealed, error);
  }
};

// The stream may have ended itself and left its id: that is told too, but
// never under the id of a stream that took its place
const failChunk = (client, stream, id, sealed, error) => {
  if (stream instanceof MetaReadable) {
    const current = client.streams.get(id);
    if (current && current !== stream) return;
    client.streams.delete(id);
    stream.abort(error);
  }
  refuseStream(client, 400, id, sealed, error);
};

const handleBinary = async (client, data, sealed) => {
  let stream = null;
  let id = '';
  const fail = (error) => failChunk(client, stream, id, sealed, error);
  try {
    const decoded = chunkDecode(data);
    id = decoded.id;
    if (id === '') throw new MalformedError('Chunk structure error');
    stream = client.streams.get(id);
    if (!(stream instanceof MetaReadable)) {
      throw new Error(`Stream ${id} is not initialized for reading`);
    }
    // Not awaited here: while it waits this would keep the received buffer
    return client.push(stream, decoded.payload).catch(fail);
  } catch (error) {
    return fail(error);
  }
};

// A protected procedure runs only for calls that arrived sealed
const createProcedure = (handler, access, protect = false) => ({
  access,
  protect,
  enter: async () => {},
  leave: () => {},
  invoke: (context, args) => handler(args, context),
});

// Protected by the procedure or by the selection of the server; a local
// link carries it as is, nothing is sealed there
const isAdmitted = (client, proc, method, sealed) => {
  if (sealed) return true;
  const isProtected = proc.protect === true || client.selects(method);
  return !isProtected || client.protection.selected === 'local';
};

// A call may wait in enter() while its session is revoked or replaced: it
// goes on without one and never takes over the new one
const keepsSession = (client, context) => {
  if (context.session !== client.session) context.session = null;
  return context.session !== null;
};

// By type, not by fields: a method may return data of a client. An error of
// another realm, such as a sandbox, is not an instance of this Error
const isError = (value) => value instanceof Error || isNativeError(value);

// Controller is registered before the first await, so a cancel packet that
// follows the call finds it even while the call waits in the queue.
// enter() and leave() get the call context, so a host can limit calls per
// client; an enter() refusal with a numeric code is answered with it.
// A protected procedure is never invoked for an unsealed call. A returned
// error keeps its text, a thrown one only when it is public
const handleRpc = async (client, packet, getMethod, sealed = false) => {
  const { id, method, args } = packet;
  if (client.calls.has(id)) return void client.error(409, { id });
  if (client.busy) return void client.error(429, { id });
  const { unit, version, name } = parseMethod(method);
  const proc = getMethod(unit, version, name);
  if (!proc) return void client.error(404, { id });
  if (!isAdmitted(client, proc, method, sealed)) {
    return void client.refuse(id, method);
  }
  if (!client.session && proc.access !== 'public') {
    return void client.error(403, { id });
  }
  const controller = new AbortController();
  const { signal } = controller;
  client.calls.set(id, controller);
  const context = client.createContext(signal, sealed);
  let admitted = false;
  try {
    await proc.enter(context);
    admitted = true;
    let result = null;
    try {
      if (signal.aborted) return;
      if (!keepsSession(client, context) && proc.access !== 'public') {
        return void client.error(403, { id });
      }
      result = await proc.invoke(context, args);
    } finally {
      proc.leave(context);
    }
    if (signal.aborted) return;
    if (isError(result)) {
      const code = result.code ?? 500;
      return void client.error(code, { id, error: result });
    }
    client.send({ type: 'callback', id, result }, { method });
  } catch (error) {
    if (signal.aborted) return;
    const refusal = typeof error?.code === 'number' ? error.code : 503;
    const code = codeOf(error, null);
    const hidden = code === null;
    const status = code ?? 500;
    client.error(admitted ? status : refusal, { id, error, hidden });
  } finally {
    client.finishCall(id);
  }
};

class Session {
  #data = null;
  #context = null;
  #isSaveScheduled = false;
  // Clients that hold the session, it is active while there are any
  #holders = new Set();

  constructor(token, data, context) {
    this.token = token;
    this.#data = data;
    this.#context = context;
    this.state = createProxy(data, () => this.#scheduleSave());
  }

  get active() {
    return this.#holders.size > 0;
  }

  hold(client) {
    this.#holders.add(client);
  }

  release(client) {
    this.#holders.delete(client);
    if (!this.active) this.#forget();
  }

  // Every client loses the session at once
  revoke() {
    for (const client of this.#holders) client.session = null;
    this.#holders.clear();
    this.#forget();
  }

  // A newer session may have taken the token meanwhile
  #forget() {
    if (sessions.get(this.token) === this) sessions.delete(this.token);
  }

  // Writes made in one tick are saved together
  #scheduleSave() {
    if (this.#isSaveScheduled) return;
    this.#isSaveScheduled = true;
    queueMicrotask(() => this.#save());
  }

  #save() {
    this.#isSaveScheduled = false;
    const { console, auth } = this.#context;
    auth.saveSession(this.token, this.#data).catch((error) => {
      console.error(errorToLog(error));
    });
  }
}

class Context {
  #sealed = false;

  constructor(client, signal = new AbortController().signal, sealed = false) {
    this.client = client;
    this.signal = signal;
    this.uuid = generateUUID();
    this.state = {};
    this.session = client?.session ?? null;
    this.#sealed = sealed === true;
  }

  get protection() {
    return this.client?.protection ?? null;
  }

  // Bytes bound to the endpoint session of the call's connection; a
  // context without a client of its own has none: EPROTECTION
  async exportBinding(label, context) {
    const { client } = this;
    const isOwner = typeof client?.exportBinding === 'function';
    if (isOwner) return client.exportBinding(label, context);
    readExport(label, context);
    throw sessionFailure('EPROTECTION');
  }

  // The call arrived sealed in the endpoint session of its connection: the
  // peer key of that session made it. False on a local link, where
  // protection.selected is 'local'
  get sealed() {
    return this.#sealed;
  }

  // A stream of a sealed call is sealed too
  createStream(name, size, id) {
    const protect = this.#sealed;
    return this.client.createStream(name, size, id, { protect });
  }

  // A sealed call reads only sealed streams, an unsealed one none of them
  getStream(id) {
    return this.client.getStream(id, this.#sealed);
  }
}

// Streams of a client: the link learns when one is let go
class ClientStreams extends Map {
  #release = null;

  constructor(release) {
    super();
    this.#release = release;
  }

  delete(id) {
    const isDeleted = super.delete(id);
    if (isDeleted) this.#release(id);
    return isDeleted;
  }

  // Only while the id is still of this stream: another may have taken it
  remove(id, stream) {
    return this.get(id) === stream && this.delete(id);
  }

  // The link tracks a sealed stream from its init: one refused here has no
  // entry that would let its id go later
  forget(id) {
    if (!this.has(id)) this.#release(id);
  }
}

class Client extends Emitter {
  #transport = null;
  #capabilities = null;
  #context = null;
  #generateId = generateUUID;
  #protection = null;
  #hop = null;
  #link = null;
  #dispatch = null;
  #drains = null;
  #quota = null;
  // Chunks that wait for a claimed reader
  #stalled = 0;
  #limits = null;
  #maxCalls = MAX_CALLS;
  #malformed = 0;
  #maxMalformedPackets = MAX_MALFORMED_PACKETS;
  #closed = false;

  // Responder session of the connection starts with it; an unencrypted
  // network link that the policy forbids is refused before any packet
  constructor(transport, context, options = {}) {
    super();
    const { generateId, dispatch } = options;
    this.#maxCalls = readLimit(options, 'maxCalls', MAX_CALLS);
    this.#maxMalformedPackets = readLimit(
      options,
      'maxMalformedPackets',
      MAX_MALFORMED_PACKETS,
    );
    if (generateId) this.#generateId = generateId;
    this.#limits = new MessageLimits(options);
    this.#transport = transport;
    this.#capabilities = transport.constructor.capabilities;
    this.#context = context;
    this.#dispatch = dispatch ?? null;
    this.#hop = transport.hop?.() ?? unknownHop();
    this.#link = this.#createLink(options);
    this.#protection = describeProtection([this.#hop]);
    this.#quota = new StreamQuota(options, () => this.#isKnown);
    this.source = transport.source;
    this.session = null;
    this.streams = new ClientStreams((id) => this.#link.release(id));
    this.calls = new Map();
    transport.limitMessages?.((isBinary) => this.#messageLimit(isBinary));
    transport.on('refuse', ({ code, reason }) => this.#log(code, reason));
    if (!this.#link.refusal()) this.#link.open();
  }

  #createLink(options) {
    const transport = this.#transport;
    const policy = createPolicy(options.protection, 'responder');
    const { maxUnsentBytes } = options;
    const channel = {
      duplex: this.#isDuplex,
      write: (text) => transport.write(text),
      deliver: (data, packet, sealed) =>
        this.#dispatch?.(this, data, packet, sealed),
      close: (reason) => {
        if (reason) this.#log(CLOSE_CODES['Policy violation'], reason);
        transport.end();
      },
      drain: () => transport.drain(),
      bytesSent: () => transport.bytesSent?.() ?? 0,
      pause: () => transport.pause?.(),
      resume: () => transport.resume?.(),
      hops: () => [this.#hop],
      audience: () => '',
      change: () => this.#describe(),
      established: () => {},
      fail: (error) => this.#fail(error),
    };
    return new ProtectedLink(policy, channel, { maxUnsentBytes });
  }

  #describe() {
    const { endpoint, binding } = this.#link;
    this.#protection = describeProtection([this.#hop], endpoint, binding);
    super.emit('protection', this.#protection);
  }

  #fail(error) {
    const { message, code } = error;
    this.#log(code, toLogLine(String(message)));
  }

  // One entry for a failure, a refusal, or a connection closed for a limit:
  // a failed session has left its own already. Whoever calls escapes what a
  // peer wrote
  #log(code, text) {
    this.#context.console.error(`${this.source}\t${code}\t${text}`);
  }

  // Packet from the transport, handled after the session allows it
  receive(data) {
    this.#link.receive(data);
  }

  // The application started a session for this client, or its key was
  // accepted through trusted or verify. Keys alone tell nothing of who it
  // is, anyone makes them
  get #isKnown() {
    return this.session !== null || this.#link.known;
  }

  #messageLimit(isBinary) {
    return this.#limits.bytes(isBinary, this.#isKnown);
  }

  get #isDuplex() {
    return this.#capabilities?.duplex !== false;
  }

  // Replies to a sealed call or about a protected stream go sealed. A
  // hidden error is logged with its stack, the reply has the status text
  error(code, { id = '', error = null, hidden = false } = {}) {
    const status = http.STATUS_CODES[code] || 'Unknown error';
    const info = error ? errorToLog(error) : status;
    this.#log(code, info);
    this.#replyError(code, id, status, hidden ? null : error);
  }

  // An error Metacom found in a packet: the client chooses how many there
  // are, so each is one line without a stack, and a connection that keeps
  // sending malformed ones is closed. Option protect seals the answer
  refusePacket(code, id, error = null, protect = false) {
    const status = http.STATUS_CODES[code] || 'Unknown error';
    const info = error ? toLogLine(String(error.message)) : status;
    this.#log(code, info);
    this.#replyError(code, id, status, error, protect);
    if (!this.#isDuplex || !(error instanceof MalformedError)) return;
    if (++this.#malformed > this.#maxMalformedPackets) this.close();
  }

  #replyError(code, id, status, shown, protect = false) {
    if (!this.#isDuplex) {
      return void this.#transport.error(code, { id, error: shown });
    }
    const message = shown ? shown.message : status;
    const packet = { type: 'callback', id, error: { message, code } };
    try {
      this.#write(packet, protect);
    } catch (reason) {
      if (!isProtectionRefusal(reason)) throw reason;
      this.#link.refuse(id);
    }
  }

  // A call that needed a session: never invoked, answered EPROTECTION
  refuse(id, method = '') {
    const { message, code } = sessionFailure('EPROTECTION');
    this.#log(code, toLogLine(method));
    if (this.#isDuplex) return void this.#link.refuse(id);
    const packet = { type: 'callback', id, error: { message, code } };
    this.#transport.send(packet, 403);
  }

  // Sealed when the selection, a sealed call or a protected stream covers
  // it; option protect seals it in any case, or throws EPROTECTION
  send(packet, options = {}) {
    const { code, method, protect = false } = options;
    if (this.#isDuplex) this.#write(packet, protect);
    else this.#transport.send(packet, code);
    const isSuccessCallback = packet.type === 'callback' && !packet.error;
    if (!isSuccessCallback) return;
    const info = `CALL\t${toLogLine(`${method}`)}\tOK`;
    this.#context.console.log(`${this.source}\t${info}`);
  }

  #write(packet, protect = false) {
    const data = JSON.stringify(packet);
    return this.#link.write(data, { packet, protect });
  }

  // Whether a method or event name is in the server's selection
  selects(name) {
    return this.#link.selects(name);
  }

  // Whether a stream of this client travels sealed
  protects(id) {
    return this.#link.protects(id);
  }

  // Signal aborts with ECANCELED when the caller cancels the call and with
  // ECONNRESET when the connection is lost. A host may replace it in its
  // procedure with one that follows it, but must not drop the original
  createContext(signal, sealed = false) {
    return new Context(this, signal, sealed);
  }

  get connection() {
    return this.#transport.peer ?? null;
  }

  // True from close() on, or once the transport reports its close: the event
  // 'close', on which a host lets go what it keeps for the client, may be
  // over by then
  get closed() {
    return this.#closed;
  }

  // Facts about the link of this client and its endpoint session
  get protection() {
    return this.#protection;
  }

  // Bytes for the application under its label and context, derived from
  // the exporter of this connection's established session, which never
  // appears in a description. Without a session: EPROTECTION
  exportBinding(label, context) {
    return this.#link.exportBinding(label, context);
  }

  // Events 'close' and 'protection' are local, they never go to the client
  emit(name, data) {
    if (name === 'close' || name === 'protection') {
      return void super.emit(name, data);
    }
    this.sendEvent(name, data);
  }

  // An event of the selection is sealed, or EPROTECTION without a session
  sendEvent(name, data) {
    if (!this.#capabilities?.events) {
      throw new Error(`Can't send metacom event to http transport`);
    }
    const packet = { type: 'event', name };
    this.#link.write(encodeEvent(name, data), { packet });
  }

  // As many calls in flight as the connection may have, cancelled ones
  // count until their handler returns
  get busy() {
    return this.calls.size >= this.#maxCalls;
  }

  // Whether the transport carries streams, an HTTP request does not
  get streaming() {
    return Boolean(this.#capabilities?.streams);
  }

  // Inbound streams no handler claimed yet share this quota
  get quota() {
    return this.#quota;
  }

  // A handler that gets an inbound stream claims it. A call gets, by whether
  // it is sealed, only a stream that is sealed too or only one that is not;
  // others stay as they are. Without sealed the caller answers for that
  getStream(id, sealed) {
    if (!this.streaming) {
      throw new Error(`Can't receive stream from http transport`);
    }
    const stream = this.streams.get(id);
    // Thrown into the handler and logged with it: no text of the client here
    if (!stream) throw new Error('Stream is not initialized');
    const isExposed = sealed === false && stream[SEALED] && !this.#link.local;
    const isRefused = isExposed || (sealed === true && !stream[SEALED]);
    if (isRefused) throw sessionFailure('EPROTECTION');
    if (stream instanceof MetaReadable) stream.claim();
    return stream;
  }

  // A chunk that a claimed reader can not take yet stops reading of this
  // connection until it does, as far as the transport can stop it. It
  // fails its stream only when the reader took nothing for the reader
  // timeout, however many chunks wait ahead of it
  async push(stream, payload) {
    const pushing = stream.push(payload);
    if (!stream.claimed || stream.waiting === 0) return pushing;
    this.#link.throttle(++this.#stalled > 0);
    let timer = null;
    let bytesRead = stream.bytesRead;
    const expired = new Promise((resolve, reject) => {
      const check = () => {
        if (stream.bytesRead === bytesRead) {
          return void reject(new Error('Stream reader timeout'));
        }
        bytesRead = stream.bytesRead;
        timer = setTimeout(check, READER_TIMEOUT_MS);
      };
      timer = setTimeout(check, READER_TIMEOUT_MS);
    });
    try {
      return await Promise.race([pushing, expired]);
    } finally {
      clearTimeout(timer);
      this.#link.throttle(--this.#stalled > 0);
    }
  }

  // Receiver may create stream id and pass it in call args. A protected
  // stream goes sealed, or EPROTECTION when no session can carry it
  createStream(name, size, id = this.#generateId(), options = {}) {
    const protect = readProtectOption(options, 'Stream');
    if (!this.streaming) {
      throw new Error(`Can't send metacom streams to http transport`);
    }
    if (!name) throw new Error('Stream name is not provided');
    if (!isStreamMeta(name, size)) throw new Error('Invalid stream metadata');
    if (this.streams.has(id)) throw new Error('Stream is already initialized');
    const onClose = (stream) => void this.streams.remove(id, stream);
    const transport = this.#streamTransport(protect);
    const stream = new MetaWritable(
      id,
      name,
      size,
      transport,
      onClose,
      protect,
    );
    this.streams.set(id, stream);
    return stream;
  }

  // Writes of one stream: its init carries the protection, the link seals
  // the rest by its stream table, a chunk never goes plain when protected
  #streamTransport(protect) {
    const link = this.#link;
    const send = (packet) => {
      const isInit = packet.status === undefined;
      this.#write(packet, protect && isInit);
    };
    const write = (chunk) => link.write(chunk, { protect });
    const drain = () => link.drain();
    return { send, write, drain };
  }

  // A session stays in memory while a client holds it. An HTTP request is
  // one client: its session ends with the response. False when the client
  // is gone: a handler that outlives its connection holds nothing
  initializeSession(token, data = {}) {
    if (this.#closed) return false;
    const session = new Session(token, data, this.#context);
    this.#attachSession(session);
    sessions.set(token, session);
    return true;
  }

  // Ends the session for every client that holds it, none restores it
  finalizeSession() {
    const { session } = this;
    if (!session) return false;
    session.revoke();
    return true;
  }

  startSession(token, data = {}) {
    const isStarted = this.initializeSession(token, data);
    if (isStarted) this.#transport.sendSessionCookie(token);
    return isStarted;
  }

  // A session another client of this process holds
  restoreSession(token) {
    const session = sessions.get(token);
    if (!session || this.#closed) return false;
    this.#attachSession(session);
    return true;
  }

  #attachSession(session) {
    const previous = this.session;
    if (session === previous) return;
    session?.hold(this);
    this.session = session;
    previous?.release(this);
  }

  // The session ends here, before the transport reports its close: what
  // arrives meanwhile is dropped and the description has no session
  close() {
    this.#closed = true;
    this.#link.close();
    this.#describe();
    this.#transport.close();
  }

  // Aborts the call, an unknown id (late, foreign, answered) is ignored.
  // HTTP request is one call and has nothing to cancel: it is answered at once
  cancel(id) {
    if (!this.#isDuplex) return void this.error(400, { id });
    this.calls.get(id)?.abort(cancelReason());
  }

  // A reply must be queued before the last call releases a drain.
  finishCall(id) {
    this.calls.delete(id);
    if (this.#drains && !this.calls.size) this.#flush();
  }

  // Concurrent shutdown waits share the flush. Each can detach on expiry,
  // even if a handler or a transport never settles.
  waitForReplies(done) {
    this.#drains ??= new Set();
    const pending = this.#drains;
    pending.add(done);
    if (pending.size === 1 && !this.calls.size) this.#flush();
    return () => {
      pending.delete(done);
      if (!pending.size && this.#drains === pending) this.#drains = null;
    };
  }

  async #flush() {
    const pending = this.#drains;
    try {
      await this.#link.drain();
      if (this.#drains === pending) this.#finishDrains();
    } catch (error) {
      if (this.#drains === pending) this.#finishDrains(error);
    }
  }

  #finishDrains(error) {
    if (!this.#drains) return;
    for (const done of this.#drains) done(error);
    this.#drains = null;
  }

  destroy() {
    this.#closed = true;
    this.#link.close();
    const error = new Error('Connection closed');
    for (const stream of this.streams.values()) stream.abort(error);
    this.streams.clear();
    const reason = resetReason();
    for (const controller of this.calls.values()) controller.abort(reason);
    this.calls.clear();
    this.#finishDrains();
    this.emit('close');
    this.#attachSession(null);
  }
}

class Server extends Emitter {
  #clients = new Set();
  #context = null;
  #options = null;
  #units = new Map();
  #introspect = null;
  #getMethod = null;
  #clientOptions = null;
  #preparing = null;
  httpServer = null;
  wsServer = null;

  constructor(context, options) {
    super();
    const protection = createPolicy(options.protection, 'responder');
    readUnclaimed(options);
    readLimit(options, 'maxCalls');
    readLimit(options, 'maxMalformedPackets');
    readLimit(options, 'maxUnsentBytes');
    readLimit(options, 'maxTextSize');
    readLimit(options, 'maxInitialTextSize');
    readLimit(options, 'maxInitialBinarySize');
    const dispatch = (client, data, packet, sealed) =>
      this.#dispatch(client, data, packet, sealed);
    this.#context = context;
    this.#options = options;
    this.#clientOptions = { ...options, protection, dispatch };
    const describe = (units, call) => this.#describe(units, call);
    this.#introspect = createProcedure(describe, 'public');
    this.#getMethod = (unit, version, name) => {
      const procedure = this.#units.get(unit)?.get(name);
      if (procedure) return procedure;
      const method = this.#context.getMethod?.(unit, version, name) ?? null;
      if (method) return method;
      const isIntrospect = unit === 'system' && name === 'introspect';
      return isIntrospect ? this.#introspect : null;
    };
    this.#init();
  }

  // Registered method shadows application method with the same name,
  // returns function that removes the methods registered by this call
  register(unit, methods, options = {}) {
    const { access = 'public' } = options ?? {};
    const protect = readProtectOption(options, 'Register');
    const create = (handler) => createProcedure(handler, access, protect);
    return registerUnit(this.#units, unit, methods, create);
  }

  // Built-in introspection for applications without their own
  #describe(units, call) {
    const result = {};
    if (!Array.isArray(units)) return result;
    const host = this.#context;
    if (host.getMethod && typeof host.introspect === 'function') {
      return host.introspect(units, call);
    }
    for (let i = 0; i < units.length; i++) {
      const unit = units[i];
      const procedures = this.#units.get(unit);
      if (!procedures) continue;
      const methods = {};
      for (const name of procedures.keys()) methods[name] = {};
      result[unit] = methods;
    }
    return result;
  }

  #addClient(transport) {
    const options = this.#clientOptions;
    const client = new Client(transport, this.#context, options);
    this.#clients.add(client);
    transport.once('close', () => {
      client.destroy();
      this.#clients.delete(client);
    });
    return client;
  }

  // Options are checked before the HTTP server exists
  #init() {
    const options = this.#buildAttachOptions();
    const { protocol, nagle = true, key, cert, SNICallback } = this.#options;
    const httpModule = protocol === 'http' ? http : https;
    const serverOptions = { key, cert, noDelay: !nagle, SNICallback };
    this.httpServer = httpModule.createServer(serverOptions);
    this.httpServer.on('request', (req, res) => {
      if (isApiPath(req.url)) return;
      const source = readSource(req, options.trustedProxies);
      const handling = this.emit('request', { req, res, source });
      handling.catch((error) => this.#logError(error));
    });

    const onConnection = (transport) => void this.#handleConnection(transport);
    for (const entry of allTransports()) {
      const adapter = entry[1];
      if (typeof adapter.attach !== 'function') continue;
      const attached = adapter.attach(this, options, onConnection);
      // Expose the first attached server as wsServer for backwards compat
      if (attached && !this.wsServer) this.wsServer = attached;
    }
  }

  #buildAttachOptions() {
    const { websocketPath, cors, generateId } = this.#options;
    const maxMessageSize = readLimit(this.#options, 'maxMessageSize');
    const messageTimeout = readLimit(this.#options, 'messageTimeout');
    const maxBodySize = readLimit(this.#options, 'maxBodySize');
    const maxInitialBodySize = readLimit(this.#options, 'maxInitialBodySize');
    const headers = buildHeaders(cors);
    const trustedProxies = createTrustedProxies(this.#options.trustedProxies);
    const options = {
      headers,
      generateId,
      maxBodySize,
      maxInitialBodySize,
      hasSession: (token) => sessions.has(token),
      maxMessageSize,
      messageTimeout,
      trustedProxies,
    };
    const origins = createOrigins(this.#options.origins, cors);
    const isAllowed = ({ req }) => isAllowedOrigin(origins, req);
    // CORS alone tells who may read replies, a list who may call
    const isListed = (this.#options.origins ?? null) !== null;
    if (isListed && origins !== null) {
      options.verifyRequest = ({ req }) => isAllowedRequest(origins, req);
    }
    if (websocketPath !== undefined) {
      options.path = websocketPath;
      if (origins !== null) options.verifyClient = isAllowed;
    } else {
      options.verifyClient = ({ req }) =>
        isMetacomWebSocketPath(req.url) && isAllowed({ req });
    }
    return options;
  }

  // Refused link is closed before a packet is read
  #handleConnection(transport) {
    const client = this.#addClient(transport);
    const { code } = client.protection.endpoint;
    if (code === 'EUNENCRYPTED') return void transport.close();
    transport.on('message', (data) => client.receive(data));
  }

  // A packet is handled while the next ones arrive: what it throws is
  // logged here, it must not end the process
  #dispatch(client, data, packet, sealed) {
    const onError = (error) => this.#logError(error);
    if (typeof data === 'string') {
      return void this.#message(client, packet, sealed)?.catch(onError);
    }
    if (!(data instanceof Uint8Array)) return;
    handleBinary(client, data, sealed).catch(onError);
  }

  #logError(error) {
    this.#context.console.error(errorToLog(error));
  }

  prepare() {
    this.#preparing ??= prepareIdentity(this.#clientOptions.protection);
    return this.#preparing;
  }

  async listen() {
    await this.prepare();
    const { host, port, timeouts, retry } = this.#options;

    let count = retry || DEFAULT_LISTEN_RETRY;
    let listen = null;
    let onError = null;

    return new Promise((resolve, reject) => {
      const onListening = () => {
        this.httpServer.off('error', onError);
        this.httpServer.on('error', (error) => {
          this.#context.console.error(error);
        });
        this.#context.console.info(`Listen port ${port}`);
        resolve(this);
      };

      onError = (error) => {
        this.httpServer.off('listening', onListening);
        if (error.code !== 'EADDRINUSE') return void reject(error);
        count--;
        if (count === 0) return void reject(error);
        this.#context.console.warn(`Address in use: ${host}:${port}, retry...`);
        setTimeout(listen, timeouts?.bind ?? BIND_RETRY_TIMEOUT_MS);
      };

      listen = () => {
        this.httpServer.once('listening', onListening);
        this.httpServer.once('error', onError);
        this.httpServer.listen(port, host);
      };

      listen();
    });
  }

  // Returns the promise of a call or a stream packet
  #message(client, received, sealed) {
    const packet = received || {};
    const { id, type, method } = packet;
    const hasId = isId(id);
    const isCall = type === 'call' && hasId && typeof method === 'string';
    if (isCall) return handleRpc(client, packet, this.#getMethod, sealed);
    if (type === 'stream' && hasId) return handleStream(client, packet, sealed);
    if (type === 'cancel' && hasId) {
      client.cancel(id);
      return null;
    }
    const error = new MalformedError('Packet structure error');
    client.refusePacket(500, hasId ? id : '', error, sealed);
    return null;
  }

  // Stop admitting calls in the host first. Expiry leaves the server open.
  async drain(timeout = DEFAULT_DRAIN_MS) {
    if (!isTimeout(timeout)) throw new TypeError('Invalid drain timeout');
    let remaining = this.#clients.size;
    if (!remaining) return true;
    const { promise, resolve, reject } = Promise.withResolvers();
    const done = (error) => {
      if (error) reject(error);
      else if (--remaining === 0) resolve(true);
    };
    const timer = setTimeout(resolve, timeout, false);
    const watch = (client) => client.waitForReplies(done);
    const detach = Array.from(this.#clients, watch);
    try {
      return await promise;
    } finally {
      clearTimeout(timer);
      for (const stop of detach) stop();
    }
  }

  async close() {
    this.httpServer.close((error) => {
      const isIdle = error?.code === 'ERR_SERVER_NOT_RUNNING';
      if (error && !isIdle) this.#context.console.error(error);
    });
    const closing = [];
    for (const client of this.#clients) {
      closing.push(client.toPromise('close'));
      client.close();
    }
    await Promise.all(closing);
  }
}

module.exports = {
  Server,
  Client,
  Context,
  Session,
  createProxy,
  createProcedure,
};
