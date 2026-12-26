'use strict';

const { Metacom } = require('./metacom.js');
const { MetacomRouter } = require('./router.js');
const { LocalRouter } = require('./local.js');

// Service Worker control messages, the tab port carries metacom packets
const CONTROL = {
  'metacom:connect': (proxy, event) => {
    const clientId = event.source?.id ?? '';
    proxy.attach(event.ports[0], { ...event.data, clientId });
  },
  'metacom:ping': (proxy, event) => {
    const port = proxy.port(event.data.id);
    const target = port ?? event.source;
    if (!target) return;
    const message = port
      ? { type: 'metacom:pong', instance: proxy.instance }
      : { type: 'metacom:reset' };
    LocalRouter.post(proxy, target, message);
  },
  'metacom:disconnect': (proxy, event) => {
    proxy.detach(event.data.id);
  },
  'metacom:online': () => {
    Metacom.online();
  },
  'metacom:offline': () => {
    Metacom.offline();
  },
};

const getWorkerUrl = () => {
  const { protocol, host } = self.location;
  const scheme = protocol === 'https:' ? 'wss:' : 'ws:';
  return `${scheme}//${host}`;
};

class MetacomProxy extends MetacomRouter {
  #scope;
  #ready;
  #listener;
  #tabs = new Set();
  #connected = false;

  constructor(options = {}) {
    const scope = globalThis.self;
    if (!scope) {
      throw new Error('MetacomProxy must run in ServiceWorker context');
    }
    const getClients = async () => {
      if (!scope.clients) return null;
      return scope.clients.matchAll({ includeUncontrolled: true, type: 'all' });
    };
    super({ ...options, url: options.url ?? getWorkerUrl(), getClients });
    this.#connected = this.active;
    this.#scope = scope;
    this.#ready = options.ready;
    this.#listener = (event) => this.#control(event);
    scope.addEventListener('message', this.#listener);
    this.on('connect', (id) => this.#tabs.add(id));
    this.on('disconnect', (id) => this.#tabs.delete(id));
    this.on('upstream', ({ server, connected, replaced }) => {
      if (server !== this.server) return;
      // Failed reconnect attempts close the transport again and again
      if (replaced || connected !== this.#connected) {
        this.#notify(connected, replaced);
      }
    });
    this.on('protection', () => this.#notify(this.active, false));
  }

  #control(event) {
    const type = event.data?.type;
    const handler = Object.hasOwn(CONTROL, type) ? CONTROL[type] : null;
    if (!handler) return;
    if (type !== 'metacom:connect' || !this.#ready) {
      handler(this, event);
      return;
    }
    const connect = async () => {
      try {
        await this.#ready();
        handler(this, event);
      } catch (error) {
        event.ports[0]?.close();
        if (event.source) {
          LocalRouter.post(this, event.source, { type: 'metacom:reset' });
        }
        throw error;
      }
    };
    event.waitUntil(connect());
  }

  // Tab waits for ready before it treats the port as connected
  attach(port, options = {}) {
    if (!port) return;
    const { instance, active: connected } = this;
    const protection = this.server?.protection ?? null;
    const ready = { type: 'metacom:ready', instance, connected, protection };
    if (!LocalRouter.post(this, port, ready)) return void port.close();
    super.attach(port, options);
  }

  #notify(connected, replaced) {
    this.#connected = connected;
    const protection = this.server?.protection ?? null;
    const type = 'metacom:status';
    const message = { type, connected, replaced, protection };
    for (const id of this.#tabs) {
      const port = this.port(id);
      if (port) LocalRouter.post(this, port, message);
    }
  }

  // Disconnect goes through the port to follow packets sent before it
  receive(port, data, sealed) {
    if (data?.type !== 'metacom:disconnect') {
      return void super.receive(port, data, sealed);
    }
    if (this.port(data.id) === port) this.detach(data.id);
  }

  close() {
    this.#scope.removeEventListener?.('message', this.#listener);
    super.close();
  }
}

module.exports = { MetacomProxy };
