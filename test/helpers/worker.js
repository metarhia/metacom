'use strict';

// Global scope of a service worker as the proxy sees it. It loads no library
// module: a test may have to replace a global before it does
const createEnvironment = (host) => {
  const listeners = [];
  return {
    location: { protocol: 'http:', host },
    addEventListener(type, listener) {
      listeners.push({ type, listener });
    },
    dispatch(event) {
      for (const { type, listener } of listeners) {
        if (type === 'message') listener(event);
      }
    },
  };
};

// Worker as the tab with this id sees it
const createWorker = (environment, id) => ({
  postMessage: (data, ports = []) => {
    environment.dispatch({ data, ports, source: { id } });
  },
});

module.exports = { createEnvironment, createWorker };
