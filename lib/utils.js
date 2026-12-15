'use strict';

const { split } = require('metautil');

const CALL_TIMEOUT_MS = 7 * 1000;
const RECONNECT_TIMEOUT_MS = 2 * 1000;
const SERVICE_UNAVAILABLE = { message: 'Service Unavailable', code: 503 };
const TEXT_ENCODER = new TextEncoder();

// Frozen data does not change: its event packet is serialized once
// and reused for every client the event goes to
const FROZEN_EVENTS = new WeakMap();

// Timer does not keep Node.js process alive, browsers have no unref
const startInterval = (listener, interval) => {
  const timer = setInterval(listener, interval);
  if (typeof timer.unref === 'function') timer.unref();
  return timer;
};

// Method format: unit/name or unit.version/name, version defaults to '*'
const parseMethod = (method) => {
  const route = split(method, '/');
  const target = split(route[0], '.');
  const version = target[1] || '*';
  return { unit: target[0], version, name: route[1] };
};

const encodeEvent = (name, data) => {
  const isObject = typeof data === 'object' && data !== null;
  const isFrozen = isObject && Object.isFrozen(data);
  const cached = isFrozen ? FROZEN_EVENTS.get(data) : undefined;
  if (cached?.name === name) return cached.packet;
  const packet = JSON.stringify({ type: 'event', name, data });
  if (isFrozen) FROZEN_EVENTS.set(data, { name, packet });
  return packet;
};

// Emitter throws on error event without listeners
const emitError = (emitter, error) => {
  if (emitter.listenerCount('error') > 0) emitter.emit('error', error);
};

const isId = (value) => typeof value === 'string' && value !== '';

// Router and peer hosts have no sessions, so access can only be public
const requirePublicAccess = (options = {}) => {
  const { access } = options;
  if (access === undefined || access === 'public') return;
  throw new TypeError(`Access '${access}' needs a session, host has none`);
};

// Every registration stores its own entry, so removal can tell it apart
const createEntry = (handler) => ({ handler });

// Units map: unit name to Map of method entries, later methods win.
// Returns remover: it takes out only entries that are still its own,
// so a newer registration survives the removal of an older one
const registerUnit = (units, unit, methods, create = createEntry) => {
  const installed = new Map();
  const names = Object.keys(methods);
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    const handler = methods[name];
    if (typeof handler !== 'function') {
      throw new TypeError(`Method "${name}" must be a function`);
    }
    installed.set(name, create(handler, name));
  }
  // A getter or factory may throw. Publish only the complete group.
  const entries = units.get(unit) ?? new Map();
  for (const [name, entry] of installed) entries.set(name, entry);
  units.set(unit, entries);
  return () => {
    for (const [name, entry] of installed) {
      if (entries.get(name) === entry) entries.delete(name);
    }
    installed.clear();
    if (entries.size === 0 && units.get(unit) === entries) units.delete(unit);
  };
};

// Kept apart from the caller so the pending timer does not retain args
const expectCall = (calls, id, timeoutMs) =>
  new Promise((resolve, reject) => {
    const onTimeout = () => {
      calls.delete(id);
      reject(new Error('Request timeout'));
    };
    const timer = setTimeout(onTimeout, timeoutMs);
    calls.set(id, { resolve, reject, timer });
  });

const takeCall = (calls, id) => {
  const pending = calls.get(id);
  if (!pending) return null;
  calls.delete(id);
  clearTimeout(pending.timer);
  return pending;
};

// Tab side of a Service Worker link, returns a function to stop watching
const watchWorker = (container, handlers) => {
  const { onMessage, onControllerChange, onPageHide } = handlers;
  const page = globalThis.window;
  container?.addEventListener('message', onMessage);
  container?.addEventListener('controllerchange', onControllerChange);
  page?.addEventListener('pagehide', onPageHide);
  return () => {
    container?.removeEventListener('message', onMessage);
    container?.removeEventListener('controllerchange', onControllerChange);
    page?.removeEventListener('pagehide', onPageHide);
  };
};

// Writers waiting for a send queue to flush
class Waiters {
  #list = [];

  wait() {
    return new Promise((resolve) => {
      this.#list.push(resolve);
    });
  }

  release() {
    const list = this.#list;
    this.#list = [];
    for (let i = 0; i < list.length; i++) list[i]();
  }
}

module.exports = {
  CALL_TIMEOUT_MS,
  RECONNECT_TIMEOUT_MS,
  SERVICE_UNAVAILABLE,
  TEXT_ENCODER,
  startInterval,
  parseMethod,
  encodeEvent,
  emitError,
  isId,
  requirePublicAccess,
  registerUnit,
  expectCall,
  takeCall,
  watchWorker,
  Waiters,
};
