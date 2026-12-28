'use strict';

const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');

const { startInterval } = require('../utils.js');
const { Connection } = require('./connection.js');
const { MESSAGE_TIMEOUT_MS } = require('./connection.js');
const { MESSAGE_PROGRESS_BYTES } = require('./connection.js');
const { CLOSE_CODES } = require('./constants.js');

// Output that waits has to move by so much in so many message timeouts, or
// all of it if less: the rate asked of a message that arrives
const OUTPUT_PERIODS = 16;
const OUTPUT_PROGRESS_BYTES = OUTPUT_PERIODS * MESSAGE_PROGRESS_BYTES;

const MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const PING_INTERVAL_MS = 10000;
const SERVER_REQUIRED = 'options.server (instance of http.Server) is required';
const EOL = '\r\n';
const EOL2 = '\r\n\r\n';
const UPGRADE = [
  'HTTP/1.1 101 Switching Protocols',
  'Upgrade: websocket',
  'Connection: Upgrade',
  'Sec-WebSocket-Accept: ',
].join(EOL);

const hasToken = (value, token) => {
  if (!value) return false;
  return value.toLowerCase().includes(token);
};

const writeResponse = (socket, headerLines) => {
  socket.cork();
  socket.write(headerLines.join(EOL));
  socket.write(EOL2);
  socket.uncork();
};

const abort = (socket, code, message, { extraHeaders = [] } = {}) => {
  const status = `HTTP/1.1 ${code} ${message}`;
  const lines = [status, 'Connection: close'].concat(extraHeaders);
  writeResponse(socket, lines);
  socket.destroy();
};

const isValidSecWebSocketKey = (key) => {
  if (typeof key !== 'string' || key.length !== 24) return false;
  const decoded = Buffer.from(key, 'base64');
  return decoded.length === 16;
};

const getPathname = (url) => {
  if (!url) return '/';
  const index = url.indexOf('?');
  return index === -1 ? url : url.slice(0, index);
};

// What a peer shows: bytes it sent and output it took. The system holds up to
// some MiB of output itself and tells of room only after a large part has
// left, so what it took says little about a moment, much about minutes
class Heartbeat {
  #connection;
  #messageTimeout;
  #updatedAt = Date.now();
  #received = 0;
  #sent = 0;
  #isWaiting = false;
  // Bytes the system took lately and the peer may still have to read
  #unread = 0;
  // Bytes ahead of the last ping, and how long its pong may take
  #ahead = 0;
  #deadline = 0;
  // Of the running period: its start, what was sent then, what is due
  #startedAt = 0;
  #mark = 0;
  #due = 0;
  isPinged = false;

  constructor(connection, messageTimeout) {
    this.#connection = connection;
    this.#messageTimeout = messageTimeout;
    this.#sent = connection.bytesSent;
    connection.on('pong', () => {
      this.#unread = Math.max(this.#unread - this.#ahead, 0);
      this.#ahead = 0;
    });
  }

  // Time in which a peer has to take so many bytes
  #timeOf(bytes) {
    const counted = Math.min(bytes, OUTPUT_PROGRESS_BYTES);
    return (counted / MESSAGE_PROGRESS_BYTES) * this.#messageTimeout;
  }

  // Tells whether the peer showed life since the last call. Part of a frame
  // counts, its pong has to wait behind the rest. Output counts only if it
  // had to wait: the first bytes go to the system at once
  update() {
    const now = Date.now();
    const { bytesReceived, bytesSent, unsentBytes } = this.#connection;
    const isHeard = bytesReceived !== this.#received;
    const passed = bytesSent - this.#sent;
    const isTaken = this.#isWaiting && passed > 0;
    const elapsed = now - this.#updatedAt;
    const read = (elapsed / this.#messageTimeout) * MESSAGE_PROGRESS_BYTES;
    const unread = Math.max(this.#unread - read, 0) + passed;
    this.#unread = Math.min(unread, OUTPUT_PROGRESS_BYTES);
    this.#updatedAt = now;
    this.#received = bytesReceived;
    this.#sent = bytesSent;
    this.#isWaiting = unsentBytes > 0;
    if (bytesSent - this.#mark >= this.#due) {
      this.#startedAt = now;
      this.#mark = bytesSent;
      this.#due = Math.min(unsentBytes, OUTPUT_PROGRESS_BYTES);
    }
    return isHeard || isTaken;
  }

  // Output waits and too little of it was taken for too long
  get isStuck() {
    if (this.#due === 0) return false;
    const time = this.#timeOf(OUTPUT_PROGRESS_BYTES);
    return Date.now() - this.#startedAt > time;
  }

  // The pong comes only after all output before the ping was read
  ping() {
    this.isPinged = true;
    this.#ahead = this.#unread + this.#connection.unsentBytes;
    this.#deadline = Date.now() + this.#timeOf(this.#ahead);
    this.#connection.sendPing();
  }

  get isOverdue() {
    return this.isPinged && Date.now() >= this.#deadline;
  }
}

class WebsocketServer extends EventEmitter {
  #options = null;
  #heartbeats = new Map();
  #pingTimer = null;

  constructor({ server, ...options } = {}) {
    super();
    if (!server || typeof server.on !== 'function') {
      throw new TypeError(`WebsocketServer: ${SERVER_REQUIRED}`);
    }
    this.#options = { pingInterval: PING_INTERVAL_MS, ...options };
    this.#init(server);
  }

  #init(server) {
    const { pingInterval } = this.#options;
    this.#pingTimer = startInterval(() => {
      for (const entry of this.#heartbeats) {
        const connection = entry[0];
        const heartbeat = entry[1];
        const isAlive = heartbeat.update();
        const { isStuck, isPinged, isOverdue } = heartbeat;
        // A peer that sends and never reads would hold its output for good
        if (isStuck || (isOverdue && !isAlive && !connection.isPaused)) {
          connection.terminate();
          this.#heartbeats.delete(connection);
          continue;
        }
        // Nothing can arrive while the owner stopped reading, it limits how
        // long it stops
        if (isAlive || connection.isPaused) heartbeat.isPinged = false;
        else if (!isPinged) heartbeat.ping();
      }
    }, pingInterval);
    server.on('upgrade', (req, socket, head) => {
      socket.on('error', () => {
        socket.destroy();
      });
      try {
        this.#handleUpgrade(req, socket, head);
      } catch (error) {
        this.emit('error', error);
        abort(socket, 500, 'Internal Server Error');
      }
    });
    server.on('error', (error) => {
      const wsHasListeners = this.listenerCount('error') > 0;
      const httpHasOtherListeners = server.listenerCount('error') > 1;
      if (wsHasListeners || !httpHasOtherListeners) {
        this.emit('error', error);
      }
    });
    server.on('close', () => {
      clearInterval(this.#pingTimer);
      for (const connection of this.#heartbeats.keys()) {
        connection.sendClose('Server is closing', CLOSE_CODES['Going away']);
      }
      this.#heartbeats.clear();
      this.emit('close');
    });
  }

  #handleUpgrade(req, socket, head) {
    const { path, verifyClient } = this.#options;
    const { host, upgrade, connection } = req.headers;
    const pathname = getPathname(req.url);
    if (path !== undefined && pathname !== path) {
      return void abort(socket, 404, 'Not Found');
    }
    if (verifyClient) {
      const accepted = verifyClient({ req, socket, head });
      if (!accepted) return void abort(socket, 403, 'Forbidden');
    }
    // Enforce HTTP/1.1 per RFC 6455
    if (req.httpVersion !== '1.1') {
      return void abort(socket, 505, 'HTTP Version Not Supported');
    }
    // HTTP/1.1 requires Host header (RFC 7230 / RFC 9110)
    if (!host) {
      return void abort(socket, 400, 'Missing Host header');
    }
    if (req.method !== 'GET') {
      return void abort(socket, 405, 'Method Not Allowed');
    }
    if (!upgrade || upgrade.toLowerCase() !== 'websocket') {
      return void abort(socket, 400, 'Invalid Upgrade header');
    }
    if (!hasToken(connection, 'upgrade')) {
      return void abort(socket, 400, 'Invalid Connection header');
    }
    const version = req.headers['sec-websocket-version'];
    if (version !== '13') {
      const extraHeaders = ['Sec-WebSocket-Version: 13'];
      return void abort(socket, 426, 'Upgrade Required', { extraHeaders });
    }
    const key = req.headers['sec-websocket-key'];
    if (!key) return void abort(socket, 400, 'Missing Sec-WebSocket-Key');
    if (!isValidSecWebSocketKey(key)) {
      return void abort(socket, 400, 'Invalid Sec-WebSocket-Key');
    }
    const hash = crypto.createHash('sha1').update(key).update(MAGIC);
    const accept = hash.digest('base64');
    writeResponse(socket, [UPGRADE + accept]);

    const options = { ...this.#options, isClient: false };
    const client = new Connection(socket, null, options);
    this.#setupHeartbeat(client);
    this.emit('connection', client, req);
    // Frames sent with the upgrade request are read only now: an error in
    // them goes to listeners and none of their messages are lost
    if (head.length > 0 && !socket.destroyed) socket.unshift(head);
  }

  #setupHeartbeat(connection) {
    const { messageTimeout = MESSAGE_TIMEOUT_MS } = this.#options;
    const heartbeat = new Heartbeat(connection, messageTimeout);
    this.#heartbeats.set(connection, heartbeat);
    connection.on('error', () => void this.#heartbeats.delete(connection));
    connection.on('close', () => void this.#heartbeats.delete(connection));
  }
}

module.exports = {
  OUTPUT_PERIODS,
  OUTPUT_PROGRESS_BYTES,
  WebsocketServer,
  MAGIC,
  getPathname,
};
