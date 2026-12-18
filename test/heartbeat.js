'use strict';

// Heartbeat of the WebSocket server while the transport stopped reading

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { setTimeout: delay } = require('node:timers/promises');

const { WebsocketServer } = require('../lib/websocket/server.js');
const { ProtocolClient } = require('./websocket/protocolClient.js');
const { until } = require('./helpers/until.js');

const PING_MS = 50;

// Client whose socket the server side can pause, answering pings or not
const connect = async (t, answers) => {
  const httpServer = http.createServer();
  const wsServer = new WebsocketServer({
    server: httpServer,
    pingInterval: PING_MS,
  });
  const accepted = new Promise((resolve) => {
    wsServer.on('connection', (connection, req) => resolve(req.socket));
  });
  await new Promise((resolve) => void httpServer.listen(0, resolve));
  t.after(() => httpServer.close());
  const { port } = httpServer.address();
  const client = new ProtocolClient(`ws://localhost:${port}`);
  t.after(() => client.socket.destroy());
  const state = { closed: false };
  client.on('close', () => void (state.closed = true));
  if (answers) client.on('ping', (payload) => client.sendFrame(0xa, payload));
  await new Promise((resolve) => void client.on('open', resolve));
  const socket = await accepted;
  return { socket, state, client };
};

test('Heartbeat: a paused connection is not taken for dead', async (t) => {
  const { socket, state } = await connect(t, true);
  socket.pause();
  await delay(PING_MS * 6);
  assert.equal(state.closed, false);
  socket.resume();
  await delay(PING_MS * 4);
  assert.equal(state.closed, false);
});

test('Heartbeat: a dead peer is found after a pause', async (t) => {
  const { socket, state } = await connect(t, false);
  socket.pause();
  await delay(PING_MS * 6);
  assert.equal(state.closed, false);
  socket.resume();
  await until(() => state.closed);
});

test('Heartbeat: pongs nobody asked for keep no peer alive', async (t) => {
  const { state, client } = await connect(t, false);
  const timer = setInterval(() => {
    client.sendFrame(0xa, Buffer.from('unasked'));
  }, PING_MS / 5);
  t.after(() => clearInterval(timer));
  await until(() => state.closed);
});

test('Heartbeat: a pong with another payload does not count', async (t) => {
  const { state, client } = await connect(t, false);
  client.on('ping', (payload) => {
    const other = Buffer.from(payload);
    other[0] ^= 1;
    client.sendFrame(0xa, other);
  });
  await until(() => state.closed);
});
