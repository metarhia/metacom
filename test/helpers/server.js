'use strict';

const { randomUUID } = require('node:crypto');

const { Server } = require('../../lib/server.js');

const noop = () => {};
const logger = { log: noop, info: noop, warn: noop, error: noop, debug: noop };

const coded = (message, code) => Object.assign(new Error(message), { code });

// Whole stream as text
const readText = async (stream) => {
  const chunks = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString();
};

// Server on a free local port, closed after the test
const startServer = async (
  t,
  options = {},
  application = { console: logger },
) => {
  const settings = {
    host: '127.0.0.1',
    port: 0,
    protocol: 'http',
    timeouts: { bind: 100 },
    generateId: randomUUID,
    ...options,
  };
  const server = new Server(application, settings);
  await server.listen();
  t.after(() => server.close());
  const { port } = server.httpServer.address();
  return { server, port };
};

module.exports = { noop, logger, coded, readText, startServer };
