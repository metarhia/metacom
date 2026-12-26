'use strict';

// Heartbeat of the WebSocket server: what shows that a peer is alive. Time
// and the network are played by the tests, so no machine is too slow for them

const { test, mock } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Duplex } = require('node:stream');
const { setImmediate: settle } = require('node:timers/promises');

const { WebsocketServer } = require('../lib/websocket/server.js');

const KIB = 1024;
const MIB = 1024 * KIB;
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const INTERVAL = 10 * SECOND;
const PING = Buffer.from([0x89, 0x80, 0, 0, 0, 0]);
const PONG = Buffer.from([0x8a, 0x80, 0, 0, 0, 0]);
const MESSAGE = Buffer.from([0x82, 0x81, 0, 0, 0, 0, 1]);

// Socket of a peer that takes as many bytes as the test lets it. A write
// ends when all of it has left, as in Node.js
class PeerSocket extends Duplex {
  #writes = [];
  #passed = 0;
  // Bytes the system takes at once, whoever reads them
  room = 0;
  pings = 0;

  get bytesWritten() {
    return this.#passed + this.writableLength;
  }

  constructor() {
    super({ read() {} });
  }

  _write(chunk, encoding, callback) {
    if (chunk.equals(Buffer.from([0x89, 0]))) this.pings++;
    this.#writes.push({ size: chunk.length, left: chunk.length, callback });
    this.take(0);
  }

  take(bytes) {
    this.room += bytes;
    while (this.#writes.length > 0 && this.room > 0) {
      const write = this.#writes[0];
      const part = Math.min(write.left, this.room);
      write.left -= part;
      this.room -= part;
      if (write.left > 0) return;
      this.#writes.shift();
      this.#passed += write.size;
      write.callback();
    }
  }
}

const connect = async (t) => {
  mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] });
  const server = new EventEmitter();
  const wsServer = new WebsocketServer({ server });
  const socket = new PeerSocket();
  socket.take(Infinity);
  let connection = null;
  wsServer.on('connection', (accepted) => void (connection = accepted));
  const headers = {
    host: 'localhost',
    upgrade: 'websocket',
    connection: 'Upgrade',
    'sec-websocket-version': '13',
    'sec-websocket-key': Buffer.alloc(16).toString('base64'),
  };
  const req = { httpVersion: '1.1', method: 'GET', url: '/', headers, socket };
  server.emit('upgrade', req, socket, Buffer.alloc(0));
  connection.on('error', () => {});
  await settle();
  // The timers are cleared before they are real again
  const close = () => {
    server.emit('close');
    connection.terminate();
    mock.timers.reset();
  };
  t.after(close);
  // Plays the time in steps of the heartbeat. What the peer does in each is
  // done before it, returns when it was ended
  const play = async (time, act = () => {}) => {
    for (let passed = INTERVAL; passed <= time; passed += INTERVAL) {
      act();
      await settle();
      mock.timers.tick(INTERVAL);
      await settle();
      if (socket.destroyed) return passed;
    }
    return 0;
  };
  return { socket, connection, play, close };
};

test('Heartbeat: a silent peer is asked once and ended', async (t) => {
  const { socket, play } = await connect(t);
  assert.equal(await play(MINUTE), 2 * INTERVAL);
  assert.equal(socket.pings, 1);
});

test('Heartbeat: a peer that answers stays', async (t) => {
  const { socket, play } = await connect(t);
  let answered = 0;
  const answer = () => {
    if (socket.pings === answered) return;
    answered = socket.pings;
    socket.push(PONG);
  };
  assert.equal(await play(10 * MINUTE, answer), 0);
  assert.equal(answered, 30);
});

test('Heartbeat: a paused connection is not taken for dead', async (t) => {
  const { socket, play } = await connect(t);
  socket.pause();
  assert.equal(await play(10 * MINUTE), 0);
  assert.equal(socket.pings, 0);
  socket.resume();
  // Dead after the pause
  assert.equal(await play(MINUTE), 2 * INTERVAL);
});

// Header of a masked binary frame that declares so many bytes
const frameOf = (bytes) => {
  const header = Buffer.alloc(8);
  header[0] = 0x82;
  header[1] = 0xfe;
  header.writeUInt16BE(bytes, 2);
  return header;
};

test('Heartbeat: a frame that still arrives is a sign of life', async (t) => {
  const { socket, connection, play } = await connect(t);
  const sizes = [];
  connection.on('message', (message) => sizes.push(message.length));
  const count = 60 * KIB;
  socket.push(frameOf(count));
  const part = Buffer.alloc(count / 60);
  const send = () => socket.push(part);
  assert.equal(await play(20 * SECOND, send), 0);
  assert.equal(socket.pings, 0);
  for (let i = 0; i < 58; i++) send();
  await settle();
  assert.deepEqual(sizes, [count]);
  // The client falls silent and does not answer
  assert.equal(await play(MINUTE), 3 * INTERVAL);
  assert.equal(socket.pings, 1);
});

test('Heartbeat: a peer silent within a frame is dead', async (t) => {
  const { socket, play } = await connect(t);
  socket.push(frameOf(1000));
  await settle();
  assert.equal(await play(MINUTE), 3 * INTERVAL);
});

// How long output of so many bytes is held for a peer that takes none
const holdTime = async (t, sizes, act) => {
  const { socket, connection, play, close } = await connect(t);
  socket.room = 0;
  for (const size of sizes) connection.sendBinary(Buffer.alloc(size));
  const time = await play(60 * MINUTE, () => act(socket));
  close();
  return time;
};

test('Heartbeat: a peer that only sends is ended in time', async (t) => {
  for (const data of [PING, MESSAGE]) {
    const send = (socket) => void socket.push(data);
    for (const sizes of [[1], [64 * KIB], [16 * MIB], [64 * MIB]]) {
      const time = await holdTime(t, sizes, send);
      assert.ok(time > 8 * MINUTE, `${sizes} ends after ${time}`);
      assert.ok(time <= 9 * MINUTE, `${sizes} stays for ${time}`);
    }
  }
});

test('Heartbeat: output taken in drops is ended in time', async (t) => {
  const sizes = new Array(1000).fill(16 * KIB);
  // 1 KiB/s, half of the lowest rate
  const time = await holdTime(t, sizes, (socket) => {
    socket.push(PING);
    socket.take(10 * KIB);
  });
  assert.ok(time > 8 * MINUTE && time <= 9 * MINUTE, `stays for ${time}`);
});

test('Heartbeat: a dead peer is ended while output waits', async (t) => {
  const time = await holdTime(t, [16 * MIB], () => {});
  assert.ok(time > 0 && time <= 9 * MINUTE, `stays for ${time}`);
});

test('Heartbeat: a silent peer that reads one reply is alive', async (t) => {
  // It never answers a ping: only what it reads shows that it is there
  for (const rate of [4 * KIB, 32 * KIB, 87 * KIB]) {
    const { socket, connection, play, close } = await connect(t);
    socket.room = 0;
    connection.sendBinary(Buffer.alloc(16 * MIB));
    const seconds = (16 * MIB) / rate;
    const read = () => void socket.take(rate * 10);
    const time = Math.floor(seconds / 10) * INTERVAL;
    assert.equal(await play(time, read), 0, `at ${rate} bytes a second`);
    socket.take(Infinity);
    await settle();
    assert.equal(connection.unsentBytes, 0);
    // Then it is dead
    const end = await play(20 * MINUTE);
    assert.ok(end > 0 && end <= 9 * MINUTE);
    close();
  }
});

test('Heartbeat: a pong may be behind what the system holds', async (t) => {
  const { socket, connection, play } = await connect(t);
  // All of it is taken at once and nothing shows how it is read
  connection.sendBinary(Buffer.alloc(MIB));
  await settle();
  assert.equal(connection.unsentBytes, 0);
  assert.equal(await play(7 * MINUTE), 0);
  assert.equal(socket.pings, 1);
  socket.push(PONG);
  assert.equal(await play(INTERVAL), 0);
  // The pong showed that all of it was read
  assert.equal(await play(MINUTE), 2 * INTERVAL);
});

test('Heartbeat: small output gives a dead peer no time', async (t) => {
  const { connection, play } = await connect(t);
  const send = () => connection.sendBinary(Buffer.alloc(4 * KIB));
  assert.equal(await play(MINUTE, send), 2 * INTERVAL);
});
