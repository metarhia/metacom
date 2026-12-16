'use strict';

const http = require('node:http');
const net = require('node:net');

const metautil = require('metautil');
const { Emitter, parseCookies, generateUUID } = metautil;
const { jsonParse, parseParams, split } = metautil;

const { WebsocketServer } = require('./websocket/ws.js');
const websocketServer = require('./websocket/server.js');
const { MESSAGE_TIMEOUT_MS } = require('./websocket/connection.js');
const { MAX_TIMEOUT_MS, readLimit } = require('./utils.js');
const { socketHop, portHop, unknownHop } = require('./protection.js');
const client = require('./client.js');
const { ClientWsTransport, ClientHttpTransport } = client;
const { ClientEventTransport, TRANSPORTS } = client;

const { getPathname, OUTPUT_PERIODS, OUTPUT_PROGRESS_BYTES } = websocketServer;

const HEADERS = {
  'X-XSS-Protection': '1; mode=block',
  'X-Content-Type-Options': 'nosniff',
  'Strict-Transport-Security': 'max-age=31536000; includeSubdomains; preload',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type': 'application/json',
};

// A call that ran out of time keeps its code 408 in the body. As a status it
// would tell a client that it may repeat the request, whose handler may still
// work
const CALL_TIMEOUT = 408;
const GATEWAY_TIMEOUT = 504;

const TOKEN = 'token';
// Without Domain the cookie goes to this host only, whatever its Host
// header; scripts can not read it, other sites send it only on navigation
const COOKIE_ATTRIBUTES = 'Path=/; HttpOnly; SameSite=Lax';
const DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_INITIAL_BODY_BYTES = 256 * 1024;
// A reply goes to the socket in pieces, the next once one has left: Node.js
// tells only that a whole write ended, not that a client reads it
const REPLY_PIECE_BYTES = 256 * 1024;

const ANY_ORIGIN = '*';
const FORWARDED_FOR = 'x-forwarded-for';
const FORWARDED_PROTO = 'x-forwarded-proto';
const PREFIX = /^\d{1,3}$/;
const PORT_SUFFIX = /:\d{1,5}$/;
const FAMILIES = new Map([
  [4, { type: 'ipv4', bits: 32 }],
  [6, { type: 'ipv6', bits: 128 }],
]);

const adapters = new Map();

// Body over the limit is not buffered, null is returned instead
const readBody = async (req, limitBytes) => {
  const length = Number(req.headers['content-length']);
  if (length > limitBytes) return null;
  const chunks = [];
  let sizeBytes = 0;
  for await (const chunk of req) {
    sizeBytes += chunk.length;
    if (sizeBytes > limitBytes) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
};

const isApiPath = (url) => {
  const pathname = getPathname(url);
  return pathname === '/api' || pathname.startsWith('/api/');
};

const buildHeaders = (cors) => {
  if (!cors?.origin) return HEADERS;
  return { ...HEADERS, 'Access-Control-Allow-Origin': cors.origin };
};

// Pages of these origins may open a WebSocket, null for any page: the browser
// sends the call of any page and CORS does not apply to it. By default the
// origin that may read HTTP replies
const createOrigins = (list, cors) => {
  const entries = list ?? [cors?.origin || ANY_ORIGIN];
  if (!Array.isArray(entries)) throw new TypeError('origins must be an array');
  const origins = new Set();
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const isOrigin = typeof entry === 'string' && entry !== '';
    if (!isOrigin) throw new TypeError(`Invalid origin: ${entry}`);
    origins.add(entry.toLowerCase());
  }
  return origins.has(ANY_ORIGIN) ? null : origins;
};

// Only a browser sends an Origin, and a page can not leave it out
const isAllowedOrigin = (origins, { headers }) => {
  const { origin } = headers;
  if (origins === null || origin === undefined) return true;
  return origins.has(origin.toLowerCase());
};

// A browser names no Origin for an image, a frame or a link of a page. It
// tells in Sec-Fetch-Site that a page of another origin asked, and that is
// refused too, except for a link the visitor followed, such as the return
// from a payment service. Programs and old browsers send neither header
const isAllowedRequest = (origins, req) => {
  const { headers } = req;
  if (origins === null) return true;
  const { origin, 'sec-fetch-site': site = 'none' } = headers;
  // A page that sends no referrer has no name for its own server either
  const isOwn = origin === 'null' && site === 'same-origin';
  if (origin !== undefined && !isOwn) return isAllowedOrigin(origins, req);
  if (site === 'none' || site === 'same-origin') return true;
  const isNavigation = headers['sec-fetch-mode'] === 'navigate';
  return isNavigation && headers['sec-fetch-dest'] === 'document';
};

// '10.0.0.1', '10.0.0.0/8' or 'fd00::/8'; null for a port, a zone or text
const parseSubnet = (entry) => {
  if (typeof entry !== 'string') return null;
  const parts = entry.split('/');
  const address = parts[0];
  const family = FAMILIES.get(net.isIP(address));
  const isAddress = family !== undefined && !address.includes('%');
  if (!isAddress || parts.length > 2) return null;
  const digits = parts.length === 2 ? parts[1] : `${family.bits}`;
  const prefix = Number(digits);
  if (!PREFIX.test(digits) || prefix > family.bits) return null;
  return { address, prefix, type: family.type };
};

// Option trustedProxies of Server, null when it lists nothing. An entry
// that is neither an address nor a subnet throws
const createTrustedProxies = (list) => {
  const entries = list ?? [];
  if (!Array.isArray(entries)) {
    throw new TypeError('trustedProxies must be an array');
  }
  if (entries.length === 0) return null;
  const blockList = new net.BlockList();
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const subnet = parseSubnet(entry);
    if (!subnet) throw new TypeError(`Invalid trusted proxy: ${entry}`);
    blockList.addSubnet(subnet.address, subnet.prefix, subnet.type);
  }
  return blockList;
};

// IPv4-mapped IPv6 addresses match IPv4 entries and the other way round
const isTrusted = (trustedProxies, address) => {
  if (!trustedProxies || typeof address !== 'string') return false;
  const type = net.isIP(address) === 6 ? 'ipv6' : 'ipv4';
  return trustedProxies.check(address, type);
};

// Entry of X-Forwarded-For: an address, IPv4 with a port or IPv6 in
// brackets with an optional port. Empty for anything else, like 'unknown'
const readForwarded = (entry) => {
  const text = entry.trim();
  if (net.isIP(text) !== 0) return text;
  const host = text.replace(PORT_SUFFIX, '');
  const isBracketed = host.startsWith('[') && host.endsWith(']');
  if (!isBracketed) return net.isIP(host) === 4 ? host : '';
  const address = host.slice(1, -1);
  return net.isIP(address) === 6 ? address : '';
};

// Address of the visitor. X-Forwarded-For counts only on a connection from
// a trusted proxy: walking from its end, the first address that is not a
// trusted proxy, the leftmost when all are. Proxies append, so whatever the
// visitor wrote stays to the left of it. A malformed entry stops the walk
// at the trusted proxy that wrote it
const readSource = (req, trustedProxies) => {
  const address = req.socket.remoteAddress;
  if (!isTrusted(trustedProxies, address)) return address;
  const header = req.headers[FORWARDED_FOR];
  if (typeof header !== 'string') return address;
  const entries = header.split(',');
  let source = address;
  for (let i = entries.length - 1; i >= 0; i--) {
    const forwarded = readForwarded(entries[i]);
    if (forwarded === '') break;
    source = forwarded;
    if (!isTrusted(trustedProxies, forwarded)) break;
  }
  return source;
};

// Whether the visitor's side of the connection is TLS: to this server or,
// by X-Forwarded-Proto of a trusted proxy, to the first proxy
const isSecure = ({ socket, headers }, trustedProxies = null) => {
  if (socket.encrypted === true) return true;
  if (!isTrusted(trustedProxies, socket.remoteAddress)) return false;
  const proto = headers[FORWARDED_PROTO] ?? '';
  return split(proto, ',')[0].trim().toLowerCase() === 'https';
};

const registerTransport = (name, adapter) => {
  if (typeof name !== 'string' || !name) {
    throw new TypeError('Transport name must be a non-empty string');
  }
  if (typeof adapter.Client !== 'function') {
    throw new TypeError(`Transport '${name}': Client must be a constructor`);
  }
  if (typeof adapter.Server !== 'function') {
    throw new TypeError(`Transport '${name}': Server must be a constructor`);
  }
  if (!adapter.capabilities || typeof adapter.capabilities !== 'object') {
    throw new TypeError(`Transport '${name}': capabilities must be an object`);
  }
  adapters.set(name, adapter);
  TRANSPORTS[name] = adapter.Client;
};

const getTransport = (name) => {
  const adapter = adapters.get(name);
  if (!adapter) throw new Error(`Unknown transport: '${name}'`);
  return adapter;
};

const allTransports = () => adapters.entries();

class ServerTransport extends Emitter {
  constructor(source) {
    super();
    this.source = source;
  }

  // eslint-disable-next-line class-methods-use-this
  close() {}

  // Closes after what was written, like an alert, reaches the client
  end() {
    this.close();
  }

  // Link of this client to the server, unknown when the transport does not say
  // eslint-disable-next-line class-methods-use-this
  hop() {
    return unknownHop();
  }

  // eslint-disable-next-line class-methods-use-this
  getCookies() {
    return {};
  }

  // eslint-disable-next-line class-methods-use-this
  sendSessionCookie() {}

  // eslint-disable-next-line class-methods-use-this
  removeSessionCookie() {}

  // eslint-disable-next-line class-methods-use-this
  drain() {
    return Promise.resolve();
  }

  // Application codes (string or out of range) go as 500 to HTTP status
  error(code = 500, { id = '', error = null } = {}) {
    const status = http.STATUS_CODES[code];
    const message = error ? error.message : status || 'Unknown error';
    const packet = { type: 'callback', id, error: { message, code } };
    const known = status ? code : 500;
    this.send(packet, known === CALL_TIMEOUT ? GATEWAY_TIMEOUT : known);
  }

  send(packet, code = 200) {
    this.write(JSON.stringify(packet), code);
  }
}

class ServerWsTransport extends ServerTransport {
  static capabilities = { duplex: true, streams: true, events: true };
  #peer;
  #hop;
  #socket;

  // The peer keeps the address of the TCP connection, source may come from
  // a trusted proxy
  constructor(req, connection, options = {}) {
    const { socket } = req;
    super(readSource(req, options.trustedProxies));
    this.#socket = socket;
    this.#hop = socketHop('websocket', socket);
    this.#peer = Object.freeze({
      transport: 'websocket',
      secure: socket.encrypted === true,
      localAddress: socket.localAddress ?? '',
      remoteAddress: socket.remoteAddress ?? '',
      origin: req.headers.origin ?? '',
    });
    this.connection = connection;
    connection.on('close', () => void this.emit('close'));
    connection.on('error', () => void this.emit('close'));
    connection.on('refuse', (refusal) => void this.emit('refuse', refusal));
    connection.on('message', (data, isBinary) => {
      const packet = isBinary ? data : data.toString();
      this.emit('message', packet).catch(() => this.close());
    });
  }

  get peer() {
    return this.#peer;
  }

  hop() {
    return this.#hop;
  }

  write(data) {
    return this.connection.send(data);
  }

  drain() {
    const socket = this.#socket;
    const { unsentBytes, isFull } = this.connection;
    const isBuffered = socket.writable && unsentBytes > 0;
    if (!isBuffered || isFull) return this.connection.drain();
    // Pending writes below the high water mark emit no 'drain' event.
    return new Promise((resolve) => void socket.write('', () => resolve()));
  }

  // What the client was sent and the system has taken
  bytesSent() {
    return this.connection.bytesSent;
  }

  // Limit in bytes for each message, see Connection.limitMessages
  limitMessages(limit) {
    this.connection.limitMessages(limit);
  }

  // Stops reading the socket while the client's data waits to be handled,
  // so the client's writes wait for drain
  pause() {
    this.#socket.pause();
  }

  resume() {
    this.#socket.resume();
  }

  close() {
    this.connection.terminate();
  }

  end() {
    this.connection.sendClose('Policy violation');
  }
}

// API requests of each HTTP/1 connection that still wait for their end.
// After an upgrade or CONNECT Node.js tells no reply behind the first one
// that the connection closed, so its socket tells them. One listener for all
// of a connection: a client may send as many requests ahead as it likes
const PENDING = new WeakMap();

const pendingOf = (socket) => {
  const known = PENDING.get(socket);
  if (known) return known;
  const pending = new Set();
  PENDING.set(socket, pending);
  socket.once('close', () => {
    for (const finish of pending) finish();
  });
  return pending;
};

// A reply outside /api, which the host writes, waits like the others
const trackReply = (req, res) => {
  if (req.stream) return;
  const pending = pendingOf(req.socket);
  const finish = () => void pending.delete(finish);
  pending.add(finish);
  res.on('close', finish);
};

// A connection becomes a WebSocket only once its requests are answered:
// a reply that still waits would be written between the frames
const isAnswered = (socket) => (PENDING.get(socket)?.size ?? 0) === 0;

const attachWs = (server, options, onConnection) => {
  const { path, trustedProxies } = options;
  const { maxMessageSize: maxBuffer, messageTimeout } = options;
  const limits = { maxBuffer, messageTimeout };
  const { httpServer } = server;
  const isAllowed = options.verifyClient ?? (() => true);
  const verifyClient = (info) => isAnswered(info.req.socket) && isAllowed(info);
  const wsOptions = { server: httpServer, path, verifyClient, ...limits };
  const wsServer = new WebsocketServer(wsOptions);
  const transportOptions = { trustedProxies };
  wsServer.on('connection', (connection, req) => {
    const transport = new ServerWsTransport(req, connection, transportOptions);
    onConnection(transport);
  });
  return wsServer;
};

class ServerHttpTransport extends ServerTransport {
  static capabilities = { duplex: false, streams: false, events: false };

  #maxBodySize = DEFAULT_MAX_BODY_BYTES;
  #maxInitialBodySize = DEFAULT_MAX_INITIAL_BODY_BYTES;
  #hasSession = null;
  #generateId = generateUUID;
  #hop;
  #secure = false;
  #isClosed = false;
  #isAnswered = false;
  // Time in which the client has to take a part of the reply, what it took
  // since, and whether the reply still waited behind another then
  #replyTimeout = 0;
  #replyTimer = null;
  #taken = 0;
  #isBehind = false;

  constructor(req, res, options = {}) {
    super(readSource(req, options.trustedProxies));
    this.#secure = isSecure(req, options.trustedProxies);
    this.#hop = socketHop('http', req.socket);
    this.req = req;
    this.res = res;
    this.headers = options.headers ?? buildHeaders();
    const { hasSession } = options;
    const { generateId, messageTimeout = MESSAGE_TIMEOUT_MS } = options;
    const body = readLimit(options, 'maxBodySize');
    const initial = readLimit(options, 'maxInitialBodySize');
    this.#maxBodySize = body ?? DEFAULT_MAX_BODY_BYTES;
    this.#maxInitialBodySize = initial ?? DEFAULT_MAX_INITIAL_BODY_BYTES;
    if (hasSession) this.#hasSession = hasSession;
    if (generateId) this.#generateId = generateId;
    const replyTimeout = OUTPUT_PERIODS * messageTimeout;
    this.#replyTimeout = Math.min(replyTimeout, MAX_TIMEOUT_MS);
    // Request close fires once the body is read, response close ends the call
    // or the socket does. Only a request of HTTP/2 has a stream, which always
    // closes its reply. The version is what the client wrote: HTTP/1 takes 2.0
    const pending = req.stream ? null : pendingOf(req.socket);
    const finish = () => {
      if (this.#isClosed) return;
      this.#isClosed = true;
      clearTimeout(this.#replyTimer);
      pending?.delete(finish);
      this.emit('close');
    };
    pending?.add(finish);
    res.on('close', finish);
  }

  hop() {
    return this.#hop;
  }

  // Request is emitted as one packet: /api carries it in POST body,
  // /api/unit/method?args is a call made from URL and JSON body
  async receive() {
    const body = await this.#readBody();
    if (body === null) return;
    const { req } = this;
    const isRpc = getPathname(req.url) === '/api';
    if (isRpc && req.method !== 'POST') return void this.error(403);
    try {
      const packet = isRpc ? body.toString() : this.#createCall(body);
      await this.emit('message', packet);
    } catch {
      this.error(400);
    }
  }

  // Responds with error itself and returns null when body is not received
  async #readBody() {
    try {
      const body = await readBody(this.req, this.#bodyLimit());
      if (body === null) this.error(413);
      return body;
    } catch {
      this.error(400);
      return null;
    }
  }

  // Nothing is known of a client but its cookie before the body is read
  #bodyLimit() {
    const token = this.getCookies()[TOKEN];
    const isKnown = token !== undefined && this.#hasSession?.(token) === true;
    if (isKnown) return this.#maxBodySize;
    return Math.min(this.#maxInitialBodySize, this.#maxBodySize);
  }

  #createCall(body) {
    const { url } = this.req;
    const urlParts = split(url.slice('/api/'.length), '?');
    const parameters = parseParams(urlParts[1]);
    const pathParts = split(urlParts[0], '/');
    const method = `${pathParts[0]}/${pathParts[1]}`;
    const data = jsonParse(body);
    const args = data ? { ...parameters, ...data } : parameters;
    const id = this.#generateId();
    const packet = { type: 'call', id, method, args };
    return JSON.stringify(packet);
  }

  write(data, httpCode = 200) {
    const { res } = this;
    if (this.#isAnswered) return;
    this.#isAnswered = true;
    const body = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const headers = { ...this.headers, 'Content-Length': body.length };
    res.writeHead(httpCode, headers);
    if (!this.#isClosed) {
      this.#isBehind = this.#isWaiting();
      this.#watchReader();
    }
    this.#writePiece(body, 0);
  }

  #writePiece(body, offset) {
    const { res } = this;
    const end = offset + REPLY_PIECE_BYTES;
    const piece = body.subarray(offset, end);
    if (end >= body.length) return void res.end(piece);
    res.write(piece, (error) => {
      if (error || this.#isClosed) return;
      this.#progress(piece.length);
      this.#writePiece(body, end);
    });
  }

  // The client has to take 1 MiB or the rest of its reply in each period, as
  // one of a WebSocket has to, else the connection is closed
  #watchReader() {
    this.#replyTimer = setTimeout(() => this.#expire(), this.#replyTimeout);
    this.#replyTimer.unref();
  }

  #progress(bytes) {
    this.#taken += bytes;
    if (this.#taken < OUTPUT_PROGRESS_BYTES) return;
    this.#taken = 0;
    this.#isBehind = false;
    this.#replyTimer.refresh();
  }

  // A reply of HTTP/1 has no socket while it waits behind an earlier one
  #isWaiting() {
    return !this.req.stream && this.res.socket === null;
  }

  // The earlier one has a time of its own. Node.js does not tell when the turn
  // of this one comes, so its period begins with the next one after that
  #expire() {
    const wasBehind = this.#isBehind;
    this.#isBehind = this.#isWaiting();
    if (this.#isBehind || wasBehind) return void this.#watchReader();
    this.req.socket.destroy();
  }

  drain() {
    const { res } = this;
    const isOver = this.#isClosed || res.writableFinished || res.destroyed;
    if (isOver || !this.#isAnswered) return Promise.resolve();
    return this.toPromise('close');
  }

  options() {
    const { res } = this;
    if (res.headersSent) return;
    res.writeHead(200, this.headers);
    res.end();
  }

  getCookies() {
    const { cookie } = this.req.headers;
    if (!cookie) return {};
    return parseCookies(cookie);
  }

  // A session cookie: it ends with the browser session, Secure when the
  // visitor came over TLS
  sendSessionCookie(token) {
    this.#setCookie(`${TOKEN}=${token}`);
  }

  removeSessionCookie() {
    this.#setCookie(`${TOKEN}=deleted; Max-Age=0`);
  }

  #setCookie(value) {
    const secure = this.#secure ? '; Secure' : '';
    const cookie = `${value}; ${COOKIE_ATTRIBUTES}${secure}`;
    this.res.setHeader('Set-Cookie', cookie);
  }

  close() {
    this.error(503);
    this.req.socket.destroy();
  }
}

const attachHttp = (server, options, onConnection) => {
  const { verifyRequest = () => true } = options;
  server.httpServer.on('request', (req, res) => {
    if (!isApiPath(req.url)) return void trackReply(req, res);
    const transport = new ServerHttpTransport(req, res, options);
    if (!verifyRequest({ req })) return void transport.error(403);
    if (req.method === 'OPTIONS') return void transport.options();
    onConnection(transport);
    transport.receive().catch(() => transport.error(400));
  });
};

class ServerEventTransport extends ServerTransport {
  static capabilities = { duplex: true, streams: true, events: true };

  constructor(port) {
    super('event transport');
    this.port = port;
    port.on('close', () => void this.emit('close'));
    port.on('message', (data) => {
      const packet = Buffer.isBuffer(data) ? data.toString() : data;
      this.emit('message', packet).catch(() => this.close());
    });
  }

  write(data) {
    this.port.postMessage(data);
  }

  // Ports come from the process or its page, they are not on the network
  // eslint-disable-next-line class-methods-use-this
  hop() {
    return portHop();
  }

  close() {
    this.port.close();
  }
}

// Ports arrive from outside, for example a Service Worker bridge
const attachEvent = (server, options, onConnection) => {
  server.on('port', (port) => {
    const transport = new ServerEventTransport(port);
    onConnection(transport);
  });
};

registerTransport('ws', {
  Client: ClientWsTransport,
  Server: ServerWsTransport,
  capabilities: ServerWsTransport.capabilities,
  attach: attachWs,
});

registerTransport('http', {
  Client: ClientHttpTransport,
  Server: ServerHttpTransport,
  capabilities: ServerHttpTransport.capabilities,
  attach: attachHttp,
});

registerTransport('event', {
  Client: ClientEventTransport,
  Server: ServerEventTransport,
  capabilities: ServerEventTransport.capabilities,
  attach: attachEvent,
});

module.exports = {
  isApiPath,
  buildHeaders,
  createTrustedProxies,
  createOrigins,
  isAllowedOrigin,
  isAllowedRequest,
  readSource,
  registerTransport,
  getTransport,
  allTransports,
  ServerTransport,
  ServerWsTransport,
  ServerHttpTransport,
  ServerEventTransport,
};
