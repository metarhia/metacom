'use strict';

const { noop, readText, startServer: startLocal } = require('./server.js');
const { rtcOptions } = require('./rtc.js');
const { Metacom } = require('../../lib/metacom.js');
const { ClientTransport, ClientWsTransport } = require('../../lib/client.js');
const { keyFingerprint } = require('../../lib/policy.js');

const { subtle } = globalThis.crypto;

const USAGES = ['sign', 'verify'];

const ed25519 = () => subtle.generateKey({ name: 'Ed25519' }, true, USAGES);

const p256 = () => {
  const algorithm = { name: 'ECDSA', namedCurve: 'P-256' };
  return subtle.generateKey(algorithm, true, USAGES);
};

const createKeys = async () => {
  const keys = await ed25519();
  const fingerprint = await keyFingerprint(keys.publicKey);
  return { keys, fingerprint };
};

const identityOf = ({ publicKey, privateKey }, credential) => {
  const identity = { publicKey, privateKey };
  if (credential !== undefined) identity.credential = credential;
  return identity;
};

const hex = (bytes) => Buffer.from(bytes).toString('hex');

const createLogger = () => {
  const errors = [];
  const error = (...args) => void errors.push(args.join(' '));
  return { errors, log: noop, info: noop, warn: noop, debug: noop, error };
};

const isSealedText = (data) =>
  typeof data === 'string' && data.startsWith('{"type":"sealed"');

const textOf = (data) =>
  typeof data === 'string' ? data : Buffer.from(data).toString();

// Server with a protected unit `secure`, an open unit `open`, events of
// `secure` in its selection, and every context it ran a call with
const startServer = async (t, protection, options = {}) => {
  const logger = createLogger();
  const settings = { protection, ...options };
  const started = await startLocal(t, settings, { console: logger });
  const { server, port } = started;
  const state = { contexts: [], aborted: [], connections: 0, clients: [] };
  state.closed = 0;
  server.wsServer.on('connection', (socket) => {
    state.connections++;
    socket.on('close', () => void state.closed++);
  });
  const methods = {
    echo: (args, context) => {
      state.contexts.push(context);
      return { args, sealed: context.sealed };
    },
    wait: (args, context) =>
      new Promise((resolve) => {
        state.contexts.push(context);
        context.signal.addEventListener('abort', () => {
          state.aborted.push(context.signal.reason.code);
          resolve('aborted');
        });
      }),
    notify: ({ name, marker }, context) => {
      context.client.emit(name, marker);
      return true;
    },
    upload: ({ id }, context) => readText(context.getStream(id)),
    download: ({ id, text }, context) => {
      const payload = Buffer.from(text);
      const stream = context.createStream('d', payload.length, id);
      queueMicrotask(() => {
        stream.write(payload.subarray(0, 4));
        stream.write(payload.subarray(4));
        stream.end();
      });
      return id;
    },
    slow: ({ ms, value }, context) =>
      new Promise((resolve) => {
        state.contexts.push(context);
        setTimeout(() => resolve(value), ms);
      }),
    // Writes size bytes in 64 KiB chunks, waiting for drain
    bulk: async ({ id, size, own = false }, context) => {
      const stream = own
        ? context.client.createStream('b', size, id, { protect: false })
        : context.createStream('b', size, id);
      const chunk = new Uint8Array(64 * 1024).fill(7);
      for (let sent = 0; sent < size; sent += chunk.length) {
        const part = chunk.subarray(0, Math.min(chunk.length, size - sent));
        if (!stream.write(part)) await stream.drain();
      }
      stream.end();
      return id;
    },
    // Counts the bytes of a stream without keeping them
    count: async ({ id }, context) => {
      let total = 0;
      for await (const chunk of context.getStream(id)) total += chunk.length;
      return total;
    },
    attach: (args, context) => {
      state.clients.push(context.client);
      return true;
    },
  };
  server.register('secure', methods, { protect: true });
  server.register('open', methods);
  return { server, port, state, logger };
};

const responder = (keys, extra = {}) => ({
  identity: identityOf(keys),
  protect: ['secure'],
  ...extra,
});

const initiator = (fingerprint, extra = {}) => ({
  trusted: [fingerprint],
  protect: ['secure'],
  timeout: 2000,
  ...extra,
});

// Initiator that has a session with this key or no connection
const required = (fingerprint, extra = {}) => ({
  session: 'required',
  trusted: [fingerprint],
  timeout: 2000,
  ...extra,
});

const passThrough = (data) => data;

// In-process party on the path of a client: it sees every message both
// ways and may drop, replace, hold or inject one
class RelayTransport extends ClientTransport {
  sent = [];
  received = [];
  closes = 0;
  outbound = passThrough;
  inbound = passThrough;

  constructor(url) {
    super(url);
    this.inner = new ClientWsTransport(url);
    this.inner.on('open', () => {
      this.active = true;
      this.emit('open');
    });
    this.inner.on('close', () => {
      this.active = false;
      this.closes++;
      this.emit('close');
    });
    this.inner.on('message', (data) => {
      this.received.push(data);
      const passed = this.inbound(data);
      if (passed !== null) this.emit('message', passed);
    });
  }

  open() {
    return this.inner.open();
  }

  close() {
    this.inner.close();
  }

  hops() {
    return this.inner.hops();
  }

  drain() {
    return this.inner.drain();
  }

  // Delivered to the client as if the server sent it
  inject(data) {
    this.emit('message', data);
  }

  // Written to the server as if the client sent it
  forge(data) {
    return this.inner.write(data);
  }

  write(data) {
    this.sent.push(data);
    const passed = this.outbound(data);
    if (passed === null) return true;
    return this.inner.write(passed);
  }
}

const connectRelay = (port, protection, options = {}) => {
  const url = `ws://127.0.0.1:${port}/`;
  const relay = new RelayTransport(url);
  const settings = { protection, reconnectTimeout: 50, ...options };
  const client = new Metacom(url, relay, settings);
  const errors = [];
  client.on('error', (error) => void errors.push(error));
  return { client, relay, errors };
};

const createRtcClient = (t, signaling, protection) => {
  const client = Metacom.create('rtc-host', {
    transport: 'webrtc',
    rtc: rtcOptions(signaling),
    protection,
    reconnectTimeout: 50,
  });
  const errors = [];
  client.on('error', (error) => void errors.push(error));
  t.after(() => client.close());
  return { client, errors };
};

module.exports = {
  noop,
  ed25519,
  p256,
  createKeys,
  identityOf,
  hex,
  createLogger,
  isSealedText,
  textOf,
  startServer,
  responder,
  initiator,
  required,
  passThrough,
  RelayTransport,
  connectRelay,
  createRtcClient,
};
