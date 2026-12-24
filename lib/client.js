'use strict';

const { Emitter, generateUUID, delay, jsonParse } = require('metautil');
const { emitError, startInterval, watchWorker } = require('./utils.js');
const { CLOSE_TIMEOUT_MS } = require('./utils.js');
const { RtcConnection } = require('./rtc.js');
const { RtcChannelEndpoint } = require('./rtc-channel.js');
const { urlHop, webrtcHop, serviceWorkerHop } = require('./protection.js');
const { unknownHop } = require('./protection.js');
const { readProtection, platformCertifies } = require('./protection.js');
const { createEndpoint, parseUrl } = require('./protection.js');

const { WebSocket } = globalThis;

const PING_INTERVAL_MS = 20 * 1000;
const PONG_TIMEOUT_MS = 5 * 1000;
const HANDSHAKE_TIMEOUT_MS = 5 * 1000;
const BUFFER_HIGH_WATER_BYTES = 1024 * 1024;
const DRAIN_INTERVAL_MS = 10;

// Origin of the URL the application opened, the audience of its session:
// empty for one that is not valid or has none
const urlOrigin = (url) => {
  const origin = parseUrl(url)?.origin ?? 'null';
  return origin === 'null' ? '' : origin;
};

class ClientTransport extends Emitter {
  active = false;
  // False for a link that carries one exchange per request, like HTTP
  duplex = true;
  // True for a link with a router at its other end, which routes a download
  // only when it was told of its readable: Metacom sends it the packet
  // `metacom:stream`
  announces = false;

  constructor(url) {
    super();
    this.url = url;
  }

  static create(url) {
    return new this(url);
  }

  send(packet) {
    this.write(JSON.stringify(packet));
  }

  // Tells the callee that nobody waits for the call any more, no reply
  cancel(id) {
    this.send({ type: 'cancel', id });
  }

  // Links this transport uses from this side outward, as far as it knows.
  // A transport that does not override it is described as unknown
  // eslint-disable-next-line class-methods-use-this
  hops() {
    return [unknownHop()];
  }

  // Endpoint a session of this connection is meant for
  audience() {
    return urlOrigin(this.url);
  }

  // Endpoint state when another context negotiates for this connection,
  // like the worker of a tab; null when the connection negotiates itself
  // eslint-disable-next-line class-methods-use-this
  endpoint() {
    return null;
  }

  // eslint-disable-next-line class-methods-use-this
  drain() {
    return Promise.resolve();
  }

  // eslint-disable-next-line class-methods-use-this
  online() {}
  // eslint-disable-next-line class-methods-use-this
  offline() {}
}

class ClientWsTransport extends ClientTransport {
  #socket = null;
  #opening = null;
  #listeners = null;
  #abandon = null;
  #closeTimer = null;

  // Every event is checked against the current socket: one that was let go,
  // which a browser can not terminate, may still report late
  open() {
    if (this.active) return Promise.resolve();
    if (this.#opening) return this.#opening;
    const opening = new Promise((resolve, reject) => {
      const socket = new WebSocket(this.url);
      socket.binaryType = 'arraybuffer';
      this.#socket = socket;
      const isCurrent = () => this.#socket === socket;
      const onMessage = ({ data }) => {
        if (isCurrent()) this.emit('message', data);
      };
      const rejectOpen = () => {
        if (!isCurrent() || !this.#opening) return;
        this.#opening = null;
        this.#abandon = null;
        this.#release();
        reject(new Error('Connection closed'));
        // Node.js 22 reports a refused handshake with error and no close.
        // close() in that turn re-enters and overflows the stack.
        if (socket.readyState !== WebSocket.CONNECTING) return;
        queueMicrotask(() => {
          if (socket.readyState === WebSocket.CONNECTING) socket.close();
        });
      };
      const onClose = (event) => {
        if (!isCurrent()) return;
        if (this.#opening) return void rejectOpen();
        this.#closed(event);
      };
      const onOpen = () => {
        if (!isCurrent() || !this.#opening) return;
        this.active = true;
        this.#opening = null;
        this.#abandon = null;
        this.emit('open');
        resolve();
      };
      const listeners = {
        open: onOpen,
        close: onClose,
        error: rejectOpen,
        message: onMessage,
      };
      this.#listeners = listeners;
      this.#abandon = rejectOpen;
      for (const [type, listener] of Object.entries(listeners)) {
        socket.addEventListener(type, listener);
      }
    });
    this.#opening = opening;
    return opening;
  }

  // The socket is gone, by its close event or by the close bound: it is let
  // go and the close is reported once
  #closed(event) {
    clearTimeout(this.#closeTimer);
    this.#closeTimer = null;
    this.#release();
    if (!this.active) return;
    this.active = false;
    this.emit('close', event);
  }

  // The socket is let go: it reaches this transport no more
  #release() {
    const socket = this.#socket;
    const listeners = this.#listeners;
    this.#socket = null;
    this.#listeners = null;
    if (!socket || !listeners) return;
    for (const [type, listener] of Object.entries(listeners)) {
      socket.removeEventListener(type, listener);
    }
  }

  hops() {
    return [urlHop('websocket', this.url, platformCertifies())];
  }

  // A connecting socket is dropped and its open rejects. An open one sends
  // its close frame; a peer that does not answer within the bound, which
  // Node.js does not time out, is let go then
  close() {
    if (this.#abandon) return void this.#abandon();
    if (!this.active || this.#closeTimer) return;
    const socket = this.#socket;
    const expire = () => {
      if (this.#socket === socket) this.#closed();
    };
    this.#closeTimer = setTimeout(expire, CLOSE_TIMEOUT_MS);
    socket.close();
  }

  write(data) {
    const socket = this.#socket;
    if (socket?.readyState !== WebSocket.OPEN) throw new Error('Not connected');
    socket.send(data);
    return socket.bufferedAmount < BUFFER_HIGH_WATER_BYTES;
  }

  // Browser WebSocket has no drain event, bufferedAmount is polled
  async drain() {
    const socket = this.#socket;
    while (socket?.readyState === WebSocket.OPEN) {
      if (socket.bufferedAmount < BUFFER_HIGH_WATER_BYTES) return;
      await delay(DRAIN_INTERVAL_MS);
    }
    throw new Error('Connection closed');
  }
}

class ClientHttpTransport extends ClientTransport {
  duplex = false;
  #requests = new Map();

  async open() {
    if (this.active) return;
    this.active = true;
    this.emit('open');
  }

  hops() {
    return [urlHop('http', this.url, platformCertifies())];
  }

  close() {
    if (!this.active) return;
    this.active = false;
    for (const controller of this.#requests.values()) controller.abort();
    this.#requests.clear();
    this.emit('close');
  }

  // One call is one request: a cancel packet aborts the request of the call.
  // Whoever made the text of a packet gives the packet too
  write(data, packet = null) {
    const request = packet ?? jsonParse(data);
    const id = request?.id ?? '';
    if (request?.type === 'cancel') return void this.#requests.get(id)?.abort();
    this.#post(id, data);
  }

  async #post(id, data) {
    const headers = { 'Content-Type': 'application/json' };
    const controller = new AbortController();
    const { signal } = controller;
    // A redirect would post the call to a host that `protection` does not name
    const redirect = 'error';
    const options = { method: 'POST', headers, body: data, signal, redirect };
    this.#requests.set(id, controller);
    try {
      const response = await fetch(this.url, options);
      const type = response.headers.get('Content-Type') ?? '';
      if (type.startsWith('application/json')) {
        const text = await response.text();
        const refusal = response.ok ? null : jsonParse(text);
        const isAnswer = response.ok || refusal?.id === id;
        if (isAnswer) return void this.emit('message', text);
        // A refusal of the request itself, such as 413, does not name its call
        if (refusal?.error) return void this.#reply(id, refusal.error);
      }
      const message = response.statusText || 'Invalid response';
      const code = response.ok ? 502 : response.status;
      this.#reply(id, { message, code });
    } catch (error) {
      if (signal.aborted) return;
      this.#reply(id, { message: error.message, code: 503 });
    } finally {
      if (this.#requests.get(id) === controller) this.#requests.delete(id);
    }
  }

  #reply(id, error) {
    const packet = { type: 'callback', id, error };
    this.emit('message', JSON.stringify(packet));
  }
}

class ClientRtcTransport extends ClientTransport {
  announces = true;
  #connection = new RtcConnection();
  #endpoint = null;
  #opening = null;
  #cycle = 0;
  #peerId = '';
  #messageLimit = null;

  get maxMessageBytes() {
    return this.#endpoint?.maxMessageBytes;
  }

  constructor(url) {
    super(url);
    this.#connection.on('close', (error) => this.#release(error));
    this.#connection.on('facts', () => this.emit('protection'));
  }

  hops() {
    return [webrtcHop(this.#peerId, this.#connection.facts)];
  }

  audience() {
    return `rtc:${this.#peerId}`;
  }

  // Limit in bytes for each message, see RtcChannelEndpoint.limitMessages
  limitMessages(limit) {
    this.#messageLimit = limit;
  }

  open(options = {}) {
    if (this.active) return Promise.resolve();
    if (this.#opening) return this.#opening;
    this.#peerId = options.rtc?.peerId ?? this.#peerId;
    const cycle = ++this.#cycle;
    const connecting = this.#connection.open(options.rtc);
    this.#opening = this.#connect(connecting, options.rtc, cycle);
    return this.#opening;
  }

  // Release during the handshake starts a new cycle and drops this one
  async #connect(connecting, rtc, cycle) {
    try {
      const channel = await connecting;
      if (cycle !== this.#cycle) throw new Error('RTC connection closed');
      const { sctp } = this.#connection.peerConnection;
      const maxMessageSize = sctp?.maxMessageSize;
      const endpointOptions = { ...rtc, maxMessageSize };
      const endpoint = new RtcChannelEndpoint(channel, endpointOptions);
      this.#endpoint = endpoint;
      endpoint.limitMessages(this.#messageLimit);
      endpoint.on('message', (data) => this.emit('message', data));
      endpoint.on('close', (error) => {
        this.#release(error);
        this.#connection.close();
      });
      this.active = true;
      this.emit('open');
    } catch (error) {
      // A later open() already owns the connection
      if (cycle === this.#cycle) this.#connection.close();
      throw error;
    } finally {
      if (cycle === this.#cycle) this.#opening = null;
    }
  }

  #release(error) {
    if (!this.active && !this.#opening) return;
    this.#cycle++;
    this.#opening = null;
    this.active = false;
    const endpoint = this.#endpoint;
    this.#endpoint = null;
    endpoint?.close();
    this.emit('close', error);
  }

  close() {
    this.#connection.close();
    this.#release();
  }

  write(data) {
    if (!this.active) throw new Error('RTC transport is not connected');
    return this.#endpoint.write(data);
  }

  async drain() {
    const endpoint = this.#endpoint;
    if (!endpoint) throw new Error('RTC transport is not connected');
    await endpoint.drain();
    if (endpoint.closed) throw new Error('RTC channel closed');
  }
}

class ClientEventTransport extends ClientTransport {
  static instance = null;

  announces = true;
  #id = generateUUID();
  #port = null;
  #worker = null;
  #container = null;
  #instance = '';
  #upstream = null;
  #opening = null;
  #handshake = null;
  #pingTimer = null;
  #pongTimer = null;
  #pingInterval = PING_INTERVAL_MS;
  #pongTimeout = PONG_TIMEOUT_MS;
  #handshakeTimeout = HANDSHAKE_TIMEOUT_MS;
  #handlers = null;
  #unwatch = null;

  static getInstance(url) {
    if (ClientEventTransport.instance) {
      return ClientEventTransport.instance;
    }
    const transport = new ClientEventTransport(url);
    ClientEventTransport.instance = transport;
    return transport;
  }

  static create(url) {
    return ClientEventTransport.getInstance(url);
  }

  constructor(url) {
    super(url);
    const onMessage = ({ data }) => {
      if (data?.type === 'metacom:reset') this.#drop();
    };
    // First claim reports the worker this tab is already connected to
    const onControllerChange = () => {
      const { controller } = this.#container;
      if (!controller || controller === this.#worker) return;
      this.#worker = controller;
      this.#drop();
    };
    const onPageHide = () => {
      this.#disconnect();
      this.#drop();
    };
    this.#handlers = { onMessage, onControllerChange, onPageHide };
  }

  async open(options = {}) {
    if (this.active) return;
    if (this.#opening) {
      await this.#opening;
      return;
    }
    this.#configure(options);
    if (!this.#worker) throw new Error('Service Worker not provided');
    this.#opening = this.#connect(options.callTimeout);
    try {
      await this.#opening;
    } finally {
      this.#opening = null;
    }
  }

  #configure(options) {
    const { pingInterval, pongTimeout, handshakeTimeout } = options;
    if (pingInterval) this.#pingInterval = pingInterval;
    if (pongTimeout) this.#pongTimeout = pongTimeout;
    if (handshakeTimeout) this.#handshakeTimeout = handshakeTimeout;
    const container = options.container ?? globalThis.navigator?.serviceWorker;
    this.#container = container ?? null;
    const worker = this.#worker ?? options.worker ?? null;
    const isStale = worker !== null && worker.state === 'redundant';
    const controller = this.#container ? this.#container.controller : null;
    this.#worker = isStale && controller ? controller : worker;
  }

  // Worker answers with metacom:ready when it holds the other port
  #connect(callTimeout) {
    return new Promise((resolve, reject) => {
      const { port1, port2 } = new MessageChannel();
      this.#port = port1;
      port1.addEventListener('message', ({ data }) => {
        if (this.#port === port1) this.#receive(data);
      });
      port1.start();
      const timer = setTimeout(() => {
        this.#reject(new Error('Service Worker handshake timeout'));
        this.#release();
      }, this.#handshakeTimeout);
      this.#handshake = { resolve, reject, timer };
      const message = { type: 'metacom:connect', id: this.#id, callTimeout };
      try {
        this.#worker.postMessage(message, [port2]);
      } catch (error) {
        port2.close();
        this.#reject(error);
        this.#release();
      }
    });
  }

  #receive(data) {
    if (data === undefined) return;
    const isPacket = typeof data === 'string' || ArrayBuffer.isView(data);
    if (isPacket) return void this.emit('message', data);
    const { type } = data;
    if (type === 'metacom:ready') this.#accept(data);
    else if (type === 'metacom:pong') this.#alive(data.instance);
    else if (type === 'metacom:status') this.#status(data);
  }

  // Upstream of the worker is the rest of the path, it may change any time
  #status({ connected, replaced, protection }) {
    this.#upstream = readProtection(protection);
    this.#report(connected, replaced === true);
  }

  #accept({ instance, connected, protection }) {
    const handshake = this.#handshake;
    if (!handshake) return;
    this.#handshake = null;
    clearTimeout(handshake.timer);
    this.#instance = instance;
    this.#upstream = readProtection(protection);
    this.active = true;
    this.#unwatch = watchWorker(this.#container, this.#handlers);
    this.#pingTimer = startInterval(() => this.#ping(), this.#pingInterval);
    this.emit('open');
    handshake.resolve();
    this.#report(connected, false);
  }

  #reject(error) {
    const handshake = this.#handshake;
    this.#handshake = null;
    clearTimeout(handshake.timer);
    handshake.reject(error);
  }

  #report(connected, replaced) {
    this.emit('status', { connected, replaced });
  }

  #notify(target, message) {
    try {
      target.postMessage(message);
      return true;
    } catch (error) {
      emitError(this, error);
      return false;
    }
  }

  // Ping is posted to the worker itself to extend its lifetime
  #ping() {
    const ping = { type: 'metacom:ping', id: this.#id };
    if (!this.#notify(this.#worker, ping)) return void this.#drop();
    if (this.#pongTimer) return;
    this.#pongTimer = setTimeout(() => this.#drop(), this.#pongTimeout);
  }

  // Restarted worker has another instance id and no port of this tab
  #alive(instance) {
    clearTimeout(this.#pongTimer);
    this.#pongTimer = null;
    if (instance !== this.#instance) this.#drop();
  }

  #release() {
    clearInterval(this.#pingTimer);
    clearTimeout(this.#pongTimer);
    this.#pingTimer = null;
    this.#pongTimer = null;
    if (this.#handshake) this.#reject(new Error('Connection closed'));
    this.#unwatch?.();
    this.#unwatch = null;
    if (this.#port) this.#port.close();
    this.#port = null;
    this.#upstream = null;
    this.active = false;
  }

  // Connection to the worker is lost, Metacom reconnects on close
  #drop() {
    if (!this.active) return;
    this.#release();
    this.emit('close');
  }

  #disconnect() {
    const target = this.#port ?? this.#worker;
    this.#notify(target, { type: 'metacom:disconnect', id: this.#id });
  }

  close() {
    if (!this.#port) return;
    const wasActive = this.active;
    this.#disconnect();
    this.#release();
    if (wasActive) this.emit('close');
  }

  // Worker is local to the tab, hops behind it are those of its upstream.
  // Without a valid description of it nothing is known about them
  hops() {
    const upstream = this.#upstream?.hops ?? [unknownHop()];
    return [serviceWorkerHop()].concat(upstream);
  }

  // Session belongs to the upstream connection of the worker
  endpoint() {
    return this.#upstream?.endpoint ?? createEndpoint();
  }

  online() {
    if (this.#worker) this.#notify(this.#worker, { type: 'metacom:online' });
  }

  offline() {
    if (this.#worker) this.#notify(this.#worker, { type: 'metacom:offline' });
  }

  write(data) {
    if (!this.#port) throw new Error('Not connected');
    this.#port.postMessage(data);
  }
}

const TRANSPORTS = {
  ws: ClientWsTransport,
  http: ClientHttpTransport,
  event: ClientEventTransport,
  webrtc: ClientRtcTransport,
};

module.exports = {
  ClientTransport,
  ClientWsTransport,
  ClientHttpTransport,
  ClientEventTransport,
  ClientRtcTransport,
  TRANSPORTS,
};
