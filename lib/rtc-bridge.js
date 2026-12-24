'use strict';

const { Emitter, generateUUID, isIntegerInRange } = require('metautil');

const { textBytes } = require('./chunks-node.js');
const { Waiters, SizedFifo, binaryBytes, isId } = require('./utils.js');
const { emitError, startInterval, watchWorker } = require('./utils.js');
const { retireRtcGeneration } = require('./rtc.js');
const { ClientTransport, ClientRtcTransport } = require('./client.js');
const { TRANSPORTS } = require('./client.js');
const { bridgeHop, webrtcHop, readHop } = require('./protection.js');

const RTC_BRIDGE_PROTOCOL = 'metacom:rtc-bridge';
const RTC_BRIDGE_VERSION = 2;
const RTC_BRIDGE_HANDSHAKE_MS = 15000;
const RTC_BRIDGE_PING_MS = 1000;
const RTC_BRIDGE_PONG_MS = 5000;
const RTC_BRIDGE_MAX_BYTES = 16 * 1024 * 1024;
const RTC_BRIDGE_QUEUE_BYTES = 32 * 1024 * 1024;
// Each queued message counts with this overhead, so many small ones are
// bounded by the same bytes
const RTC_BRIDGE_OVERHEAD_BYTES = 256;

const rtcBridgeSize = (data) => {
  if (typeof data === 'string') return textBytes(data);
  if (ArrayBuffer.isView(data)) return data.byteLength;
  throw new TypeError('Invalid RTC bridge packet');
};

const rtcBridgeMessage = (generation, kind, body = {}) => ({
  protocol: RTC_BRIDGE_PROTOCOL,
  version: RTC_BRIDGE_VERSION,
  generation,
  kind,
  ...body,
});

const isRtcBridgeMessage = (data, generation) => {
  const protocol = data?.protocol === RTC_BRIDGE_PROTOCOL;
  const sameGeneration = data?.generation === generation;
  return protocol && sameGeneration;
};

// One credit per direction: ACK follows delivery and downstream drain.
class RtcBridgeLink extends Emitter {
  #port;
  #generation;
  #deliver;
  #listener;
  #queue = new SizedFifo();
  #sequence = 0;
  #received = 0;
  #inflight = null;
  #receiving = false;
  #waiters = new Waiters();
  closed = false;

  constructor(port, generation, deliver) {
    super();
    this.#port = port;
    this.#generation = generation;
    this.#deliver = deliver;
    this.#listener = ({ data }) => {
      if (!isRtcBridgeMessage(data, generation)) return;
      this.#receive(data).catch((error) => this.close(error));
    };
    port.addEventListener('message', this.#listener);
    port.start();
  }

  post(kind, body = {}) {
    if (this.closed) return;
    this.#port.postMessage(rtcBridgeMessage(this.#generation, kind, body));
  }

  write(packet) {
    if (this.closed) throw new Error('RTC bridge closed');
    const bytes = rtcBridgeSize(packet);
    const size = bytes + RTC_BRIDGE_OVERHEAD_BYTES;
    const oversized = bytes > RTC_BRIDGE_MAX_BYTES;
    const unsent = this.#queue.bytes + (this.#inflight?.size ?? 0);
    if (oversized || unsent + size > RTC_BRIDGE_QUEUE_BYTES) {
      throw new RangeError('RTC bridge queue limit exceeded');
    }
    const isText = typeof packet === 'string';
    // Sender may reuse its buffer after write returns
    const copy = isText ? packet : new Uint8Array(binaryBytes(packet));
    this.#queue.push({ packet: copy, size });
    this.#flush();
    return false;
  }

  #flush() {
    if (this.closed || this.#inflight) return;
    const next = this.#queue.shift();
    if (!next) return void this.#waiters.release();
    const { packet, size } = next;
    const sequence = ++this.#sequence;
    this.#inflight = { size, sequence };
    this.post('data', { packet, sequence });
  }

  async #receive(data) {
    if (this.closed) return;
    if (data.version !== RTC_BRIDGE_VERSION) {
      throw new Error('RTC bridge version mismatch');
    }
    if (data.kind === 'close') {
      return void this.close(
        new Error(data.message ?? 'RTC bridge closed'),
        false,
      );
    }
    if (data.kind === 'ack') {
      if (data.sequence !== this.#inflight?.sequence) {
        throw new Error('Invalid RTC bridge ACK');
      }
      this.#inflight = null;
      this.#flush();
    } else if (data.kind === 'facts') {
      this.emit('facts', data.hop);
    } else if (data.kind === 'ready') {
      this.emit('ready', data);
    } else if (data.kind === 'data') {
      const busy = this.#receiving;
      const outOfOrder = data.sequence !== this.#received + 1;
      const blocked = busy || outOfOrder;
      const size = blocked ? 0 : rtcBridgeSize(data.packet);
      if (blocked || size > RTC_BRIDGE_MAX_BYTES) {
        throw new Error('Invalid RTC bridge credit or packet');
      }
      this.#receiving = true;
      await this.#deliver(data.packet);
      this.#receiving = false;
      this.#received = data.sequence;
      this.post('ack', { sequence: data.sequence });
    }
  }

  drain() {
    const isIdle = !this.#inflight && this.#queue.length === 0;
    if (this.closed || isIdle) return Promise.resolve();
    return this.#waiters.wait();
  }

  close(error = null, notify = true) {
    if (this.closed) return;
    if (notify) {
      try {
        this.post('close', { message: error?.message });
      } catch (reason) {
        error ??= reason;
      }
    }
    this.closed = true;
    this.#port.removeEventListener('message', this.#listener);
    this.#port.close();
    this.#queue = new SizedFifo();
    this.#inflight = null;
    this.#waiters.release();
    this.emit('close', error);
  }
}

class ClientRtcBridgeTransport extends ClientTransport {
  announces = true;
  #instance = generateUUID();
  #scope = null;
  #listener = null;
  #options = null;
  #link = null;
  #opening = null;
  #pending = null;
  #generation = null;
  #retired = new Set();
  #timer = null;
  #heartbeat = null;
  #lastPing = 0;
  #epoch = 0;
  #owner = null;
  #messageLimit = null;

  #maxMessageBytes = RTC_BRIDGE_MAX_BYTES;

  get maxMessageBytes() {
    return this.#maxMessageBytes;
  }

  // Owner tab is local, the network is its WebRTC hop
  hops() {
    const peerId = this.#options?.peerId ?? '';
    return [bridgeHop(), this.#owner ?? webrtcHop(peerId)];
  }

  audience() {
    return `rtc:${this.#options?.peerId ?? ''}`;
  }

  // Limit in bytes for each message. The owner of the channel passes on what
  // it receives and does not know whether there is a session
  limitMessages(limit) {
    this.#messageLimit = limit;
  }

  #checkMessage(packet) {
    if (!this.#messageLimit) return;
    const limit = this.#messageLimit(typeof packet !== 'string');
    if (rtcBridgeSize(packet) <= limit) return;
    throw new RangeError('RTC message limit exceeded');
  }

  open(options = {}) {
    if (this.active) return Promise.resolve();
    if (this.#opening) return this.#opening;
    const scope = globalThis.self;
    const hasClients = Boolean(scope?.clients);
    const hasLocation = Boolean(scope?.location);
    const authorize = typeof options.bridge?.authorize === 'function';
    if (!hasClients || !hasLocation || !authorize) {
      return Promise.reject(
        new Error(
          'RTC bridge requires a worker and explicit client authorization',
        ),
      );
    }
    this.#options = options.bridge;
    this.#scope = scope;
    if (!this.#listener) {
      this.#listener = (event) => {
        this.#control(event).catch((error) => {
          const port = event.ports?.[0];
          const { message } = error;
          const generation = event.data?.generation;
          try {
            const reply = rtcBridgeMessage(generation, 'error', { message });
            port?.postMessage(reply);
          } catch (reason) {
            emitError(this, reason);
          }
          port?.close();
        });
      };
      scope.addEventListener('message', this.#listener);
    }
    this.#pending = Promise.withResolvers();
    this.#opening = this.#pending.promise;
    this.#timer = setTimeout(
      () => this.#release(new Error('RTC bridge handshake timeout')),
      options.bridge.handshakeTimeout ?? RTC_BRIDGE_HANDSHAKE_MS,
    );
    return this.#opening;
  }

  async #control(event) {
    const data = event.data;
    if (data?.protocol !== RTC_BRIDGE_PROTOCOL) return;
    const { generation } = data;
    if (data.kind === 'ping') {
      if (generation === this.#generation && this.#link) {
        this.#lastPing = Date.now();
        this.#link.post('pong', { instance: this.#instance });
      } else {
        event.source?.postMessage({
          type: 'metacom:rtc-bridge:reset',
          generation,
        });
      }
      return;
    }
    if (data.kind !== 'attach') return;
    const port = event.ports?.[0];
    if (!port) return;
    const epoch = this.#epoch;
    const source = event.source;
    const expectedOrigin = this.#scope.location.origin;
    const clients = await this.#scope.clients.matchAll({
      type: 'window',
      includeUncontrolled: false,
    });
    const controlled = clients.some((client) => client.id === source?.id);
    const wrongOrigin = event.origin && event.origin !== expectedOrigin;
    const badVersion = data.version !== RTC_BRIDGE_VERSION;
    const missingGeneration = !isId(generation);
    const retired = this.#retired.has(generation);
    const badPeer = data.peerId !== this.#options.peerId;
    const rejected =
      badVersion || missingGeneration || retired || badPeer || !controlled;
    const origin = rejected ? '' : new URL(source.url).origin;
    const badSource = !rejected && origin !== expectedOrigin;
    if (rejected || badSource || wrongOrigin) {
      throw new Error('RTC bridge attachment rejected');
    }
    const authorized = await this.#options.authorize(source, data);
    if (!authorized) throw new Error('RTC bridge attachment rejected');
    if (epoch !== this.#epoch || !this.#listener) return void port.close();
    if (this.#link) throw new Error('RTC bridge owner already attached');
    this.#generation = generation;
    const link = new RtcBridgeLink(port, generation, (packet) => {
      this.#checkMessage(packet);
      this.emit('message', packet);
    });
    this.#link = link;
    link.on('close', (error) => this.#release(error));
    link.on('facts', (hop) => this.#facts(hop));
    link.once('ready', (data) => {
      const { instance, peerId, maxMessageBytes = RTC_BRIDGE_MAX_BYTES } = data;
      const isExpected = instance === this.#instance;
      const validLimit = isIntegerInRange(maxMessageBytes, 1);
      if (!isExpected || peerId !== this.#options.peerId || !validLimit) {
        return void this.#release(
          new Error('Invalid RTC bridge ready message'),
        );
      }
      this.#maxMessageBytes = Math.min(RTC_BRIDGE_MAX_BYTES, maxMessageBytes);
      clearTimeout(this.#timer);
      this.#timer = null;
      this.active = true;
      this.#lastPing = Date.now();
      const pongTimeout = this.#options.pongTimeout ?? RTC_BRIDGE_PONG_MS;
      const pingInterval = this.#options.pingInterval ?? RTC_BRIDGE_PING_MS;
      this.#heartbeat = startInterval(() => {
        if (Date.now() - this.#lastPing > pongTimeout) {
          this.#release(new Error('RTC bridge owner heartbeat timeout'));
        }
      }, pingInterval);
      link.post('ready-ack', { instance: this.#instance });
      this.#pending?.resolve();
      this.#pending = null;
      this.#opening = null;
      this.emit('open');
    });
    link.post('accepted', {
      instance: this.#instance,
      peerId: this.#options.peerId,
    });
  }

  // Only a WebRTC hop is accepted, the owner describes what it connects
  // to; a WebRTC hop is always on a network, whatever the owner says
  #facts(value) {
    const hop = readHop({ ...value, network: true });
    if (hop?.link !== 'webrtc') {
      return void this.#release(new Error('Invalid RTC bridge facts'));
    }
    this.#owner = hop;
    this.emit('protection');
  }

  #release(error = new Error('RTC bridge closed')) {
    this.#owner = null;
    this.#epoch++;
    const wasOpen = this.active || this.#pending !== null;
    this.active = false;
    clearTimeout(this.#timer);
    clearInterval(this.#heartbeat);
    const link = this.#link;
    this.#link = null;
    if (this.#generation) {
      retireRtcGeneration(this.#retired, this.#generation);
    }
    this.#generation = null;
    this.#pending?.reject(error);
    this.#pending = null;
    this.#opening = null;
    link?.close(error);
    if (wasOpen) this.emit('close', error);
  }

  close() {
    this.#scope?.removeEventListener('message', this.#listener);
    this.#listener = null;
    this.#release();
  }

  write(data) {
    if (!this.active) throw new Error('RTC bridge is not connected');
    return this.#link.write(data);
  }

  drain() {
    return this.#link?.drain() ?? Promise.resolve();
  }
}

class MetacomRtcBridge {
  static attach(worker, rtcOptions) {
    return new MetacomRtcBridge(worker, rtcOptions);
  }

  #worker;
  #rtc;
  #port;
  #link = null;
  #transport = new ClientRtcTransport('rtc-bridge-owner');
  #generation = generateUUID();
  #instance = null;
  #opening = Promise.withResolvers();
  #timer;
  #heartbeat = null;
  #lastPong = Date.now();
  #unwatch;
  #onPort;
  closed = false;

  constructor(worker, rtcOptions) {
    this.#worker = worker;
    this.#rtc = rtcOptions;
    this.ready = this.#opening.promise;
    this.ready.catch(() => {});
    const { port1, port2 } = new MessageChannel();
    this.#port = port1;
    this.#onPort = ({ data }) => {
      if (!isRtcBridgeMessage(data, this.#generation)) return;
      this.#receive(data).catch((error) => this.close(error));
    };
    port1.addEventListener('message', this.#onPort);
    port1.start();
    const container = globalThis.navigator?.serviceWorker;
    const onMessage = ({ data }) => {
      const reset = data?.type === 'metacom:rtc-bridge:reset';
      const current = reset && data.generation === this.#generation;
      if (current) this.close(new Error('RTC bridge worker restarted'));
    };
    const onControllerChange = () => {
      const { controller } = container;
      if (controller && controller !== worker) {
        this.close(new Error('RTC bridge controller replaced'));
      }
    };
    const onPageHide = () => this.close();
    const handlers = { onMessage, onControllerChange, onPageHide };
    this.#unwatch = watchWorker(container, handlers);
    const timeout = rtcOptions.handshakeTimeout ?? RTC_BRIDGE_HANDSHAKE_MS;
    const onTimeout = () => {
      this.close(new Error('RTC bridge handshake timeout'));
    };
    this.#timer = setTimeout(onTimeout, timeout);
    try {
      const { peerId, localId } = rtcOptions;
      const body = { peerId, localId };
      const message = rtcBridgeMessage(this.#generation, 'attach', body);
      worker.postMessage(message, [port2]);
    } catch (error) {
      this.close(error);
    }
  }

  async #receive(data) {
    if (this.closed) return;
    if (data.version !== RTC_BRIDGE_VERSION) {
      throw new Error('RTC bridge version mismatch');
    }
    const { kind } = data;
    if (kind === 'error') throw new Error(data.message);
    if (kind === 'accepted') await this.#accepted(data);
    else if (kind === 'ready-ack') this.#readyAck(data);
    else if (kind === 'pong') this.#pong(data);
  }

  // Worker took the port: connect the peer, then report ready
  async #accepted(data) {
    const linked = Boolean(this.#link);
    const badPeer = data.peerId !== this.#rtc.peerId;
    const badInstance = typeof data.instance !== 'string';
    if (linked || badPeer || badInstance) {
      throw new Error('Invalid RTC bridge acceptance');
    }
    this.#instance = data.instance;
    const transport = this.#transport;
    const deliver = async (packet) => {
      if (!transport.write(packet)) await transport.drain();
    };
    const link = new RtcBridgeLink(this.#port, this.#generation, deliver);
    this.#link = link;
    const onDisconnect = (error) => {
      this.close(error ?? new Error('RTC bridge peer disconnected'));
    };
    // A message the bridge can not queue closes it, nothing is lost unseen
    const forward = (packet) => {
      try {
        link.write(packet);
      } catch (error) {
        this.close(error);
      }
    };
    link.on('close', (error) => this.close(error));
    transport.on('message', forward);
    transport.on('close', onDisconnect);
    transport.on('protection', () => this.#announce());
    await transport.open({ rtc: this.#rtc });
    if (this.closed) return;
    const { peerId } = this.#rtc;
    this.#announce();
    const { maxMessageBytes } = transport;
    link.post('ready', { instance: this.#instance, peerId, maxMessageBytes });
  }

  // Facts go before ready, so the worker has them when its connection opens
  #announce() {
    const hop = this.#transport.hops()[0];
    this.#link?.post('facts', { hop });
  }

  #readyAck(data) {
    this.#checkInstance(data);
    clearTimeout(this.#timer);
    this.#lastPong = Date.now();
    this.#opening.resolve();
    const pongTimeout = this.#rtc.pongTimeout ?? RTC_BRIDGE_PONG_MS;
    const pingInterval = this.#rtc.pingInterval ?? RTC_BRIDGE_PING_MS;
    const ping = rtcBridgeMessage(this.#generation, 'ping');
    const beat = () => {
      if (Date.now() - this.#lastPong > pongTimeout) {
        const error = new Error('RTC bridge worker heartbeat timeout');
        return void this.close(error);
      }
      try {
        this.#worker.postMessage(ping);
      } catch (error) {
        this.close(error);
      }
    };
    this.#heartbeat = startInterval(beat, pingInterval);
  }

  #pong(data) {
    this.#checkInstance(data);
    this.#lastPong = Date.now();
  }

  #checkInstance(data) {
    if (data.instance === this.#instance) return;
    throw new Error('RTC bridge worker changed');
  }

  close(error = new Error('RTC bridge owner closed')) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.#timer);
    clearInterval(this.#heartbeat);
    this.#unwatch();
    this.#port.removeEventListener('message', this.#onPort);
    this.#link?.close(error);
    this.#transport.close();
    this.#port.close();
    this.#opening.reject(error);
  }
}

TRANSPORTS['rtc-bridge'] = ClientRtcBridgeTransport;

module.exports = { ClientRtcBridgeTransport, MetacomRtcBridge };
