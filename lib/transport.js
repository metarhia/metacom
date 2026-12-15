'use strict';

const http = require('node:http');

const metautil = require('metautil');
const { Emitter, parseCookies, parseHost, generateUUID } = metautil;
const { jsonParse, parseParams, split } = metautil;

const { WebsocketServer } = require('./websocket/ws.js');
const { getPathname } = require('./websocket/server.js');
const { socketHop, portHop, unknownHop } = require('./protection.js');
const client = require('./client.js');
const { ClientWsTransport, ClientHttpTransport } = client;
const { ClientEventTransport, TRANSPORTS } = client;

const HEADERS = {
  'X-XSS-Protection': '1; mode=block',
  'X-Content-Type-Options': 'nosniff',
  'Strict-Transport-Security': 'max-age=31536000; includeSubdomains; preload',
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Content-Type': 'application/json',
};

const TOKEN = 'token';
const EPOCH = 'Thu, 01 Jan 1970 00:00:00 GMT';
const FUTURE = 'Fri, 01 Jan 2100 00:00:00 GMT';
const LOCATION = 'Path=/; Domain';
const COOKIE_DELETE = `${TOKEN}=deleted; Expires=${EPOCH}; ${LOCATION}=`;
const COOKIE_HOST = `Expires=${FUTURE}; ${LOCATION}`;
const DEFAULT_MAX_BODY_BYTES = 10 * 1024 * 1024;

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
    const httpCode = status ? code : 500;
    this.send(packet, httpCode);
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

  constructor(req, connection) {
    const { socket } = req;
    super(socket.remoteAddress);
    this.#socket = socket;
    this.#hop = socketHop('websocket', socket);
    this.#peer = Object.freeze({
      transport: 'websocket',
      secure: socket.encrypted === true,
      localAddress: socket.localAddress ?? '',
      remoteAddress: socket.remoteAddress ?? '',
    });
    this.connection = connection;
    connection.on('close', () => void this.emit('close'));
    connection.on('error', () => void this.emit('close'));
    connection.on('message', (data, isBinary) => {
      this.emit('message', isBinary ? data : data.toString());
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
    const buffered = socket.writable && socket.writableLength > 0;
    if (!buffered || socket.writableNeedDrain) {
      return this.connection.drain();
    }
    // Pending writes below the high water mark emit no 'drain' event.
    return new Promise((resolve) => void socket.write('', () => resolve()));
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

const attachWs = (server, options, onConnection) => {
  const { path, verifyClient, maxMessageSize } = options;
  const { httpServer } = server;
  const maxBuffer = maxMessageSize;
  const wsOptions = { server: httpServer, path, verifyClient, maxBuffer };
  const wsServer = new WebsocketServer(wsOptions);
  wsServer.on('connection', (connection, req) => {
    const transport = new ServerWsTransport(req, connection);
    onConnection(transport);
  });
  return wsServer;
};

class ServerHttpTransport extends ServerTransport {
  static capabilities = { duplex: false, streams: false, events: false };

  #maxBodySize = DEFAULT_MAX_BODY_BYTES;
  #generateId = generateUUID;
  #hop;

  constructor(req, res, options = {}) {
    super(req.socket.remoteAddress);
    this.#hop = socketHop('http', req.socket);
    this.req = req;
    this.res = res;
    this.headers = options.headers ?? buildHeaders();
    const { maxBodySize, generateId } = options;
    if (maxBodySize) this.#maxBodySize = maxBodySize;
    if (generateId) this.#generateId = generateId;
    if (req.method === 'OPTIONS') this.options();
    // Request close fires once the body is read, response close ends the call
    res.on('close', () => void this.emit('close'));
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
    if (!isRpc) return void this.emit('message', this.#createCall(body));
    if (req.method !== 'POST') return void this.error(403);
    this.emit('message', body.toString());
  }

  // Responds with error itself and returns null when body is not received
  async #readBody() {
    try {
      const body = await readBody(this.req, this.#maxBodySize);
      if (body === null) this.error(413);
      return body;
    } catch (error) {
      this.error(400, { error });
      return null;
    }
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
    if (res.writableEnded) return;
    const body = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const headers = { ...this.headers, 'Content-Length': body.length };
    res.writeHead(httpCode, headers);
    res.end(body);
  }

  drain() {
    const { res } = this;
    if (!res.writableEnded || res.writableFinished || res.destroyed) {
      return Promise.resolve();
    }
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

  sendSessionCookie(token) {
    const host = parseHost(this.req.headers.host);
    const cookie = `${TOKEN}=${token}; ${COOKIE_HOST}=${host}`;
    this.res.setHeader('Set-Cookie', cookie);
  }

  removeSessionCookie() {
    const host = parseHost(this.req.headers.host);
    this.res.setHeader('Set-Cookie', `${COOKIE_DELETE}${host}`);
  }

  close() {
    this.error(503);
    this.req.socket.destroy();
  }
}

const attachHttp = (server, options, onConnection) => {
  const { headers, maxBodySize, generateId } = options;
  const transportOptions = { headers, maxBodySize, generateId };
  server.httpServer.on('request', (req, res) => {
    if (!isApiPath(req.url)) return;
    const transport = new ServerHttpTransport(req, res, transportOptions);
    if (res.writableEnded) return;
    onConnection(transport);
    transport.receive();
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
      this.emit('message', packet);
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
  registerTransport,
  getTransport,
  allTransports,
  ServerTransport,
  ServerWsTransport,
  ServerHttpTransport,
  ServerEventTransport,
};
