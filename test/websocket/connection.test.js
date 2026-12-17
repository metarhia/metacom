'use strict';

const { Duplex } = require('node:stream');
const { setImmediate: settle } = require('node:timers/promises');
const v8 = require('node:v8');
const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert');

const ws = require('#ws');
const { Connection, Frame, parse } = ws;
const { OPCODES, CLOSE_TIMEOUT, CLOSE_CODES } = ws;
const { MockSocket } = require('./mockSocket.js');
const { until } = require('../helpers/until.js');

test('Connection: should emit message on text frame', async () => {
  const socket = new MockSocket();
  const connection = new Connection(socket, Buffer.alloc(0));

  await new Promise((resolve) => {
    connection.on('message', (message, isBinary) => {
      assert.ok(Buffer.isBuffer(message));
      assert.ok(message.equals(Buffer.from('hello')));
      assert.strictEqual(isBinary, false);
      resolve();
    });

    connection.on('error', (error) => {
      assert.fail(`Unexpected error: ${error.message}`);
    });

    const frame = Frame.text('hello');
    frame.maskPayload();
    socket.emit('data', frame.toBuffer());
  });

  connection.terminate();
});

test('Connection: should send pong when ping received', async () => {
  const socket = new MockSocket();
  const connection = new Connection(socket, Buffer.alloc(0), {});

  const ping = Frame.ping();
  ping.maskPayload();
  socket.emit('data', ping.toBuffer());

  const lastWrite = socket.writtenData[socket.writtenData.length - 1];
  const frame = parse(lastWrite).value.frame;
  assert.strictEqual(frame.opcode, OPCODES.PONG);
  connection.terminate();
});

test('Connection: should close on close frame', async () => {
  const socket = new MockSocket();
  const connection = new Connection(socket, Buffer.alloc(0), {});

  return new Promise((resolve) => {
    connection.on('close', () => {
      assert.strictEqual(socket.ended, true);
      resolve();
    });
    const close = Frame.close();
    close.maskPayload();
    socket.emit('data', close.toBuffer());
  });
});

test('Connection: server ends socket right after close echo', () => {
  const socket = new MockSocket();
  const connection = new Connection(socket, Buffer.alloc(0));
  const close = Frame.close(1000, 'bye');
  close.maskPayload();
  socket.emit('data', close.toBuffer());
  assert.strictEqual(socket.ended, true);
  const echo = parse(socket.writtenData[0]).value.frame;
  assert.strictEqual(echo.opcode, OPCODES.CLOSE);
  connection.terminate();
});

test('Connection: a peer close reason cannot select the code', () => {
  for (const reason of ['constructor', 'toString', 'Normal closure']) {
    const socket = new MockSocket();
    const connection = new Connection(socket, Buffer.alloc(0));
    socket.emit('data', Frame.closeBuffer(4000, reason, true));
    const echo = parse(socket.writtenData[0]).value.frame;
    assert.deepStrictEqual(echo.getCloseDetails(), { code: 4000, reason });
    connection.terminate();
  }
});

test('Connection: sendClose triggers socket end after CLOSE_TIMEOUT', () => {
  const socket = new MockSocket();
  const connection = new Connection(socket, Buffer.alloc(0), {
    closeTimeout: 100,
  });

  connection.sendClose('bye', 1000);

  return new Promise((resolve) => {
    setTimeout(() => {
      assert.strictEqual(socket.destroyed, true);
      resolve();
    }, CLOSE_TIMEOUT + 100);
  });
});

test('Connection: rejects fragmented message exceeding maxBuffer', () => {
  const socket = new MockSocket();
  const connection = new Connection(socket, Buffer.alloc(0), { maxBuffer: 10 });
  connection.on('error', () => {});

  const first = Frame.text('abcde', false);
  first.maskPayload();
  socket.emit('data', first.toBuffer());

  const continuation = new Frame(
    false,
    OPCODES.CONTINUATION,
    false,
    Buffer.from('abcde'),
    null,
  );
  continuation.maskPayload();
  socket.emit('data', continuation.toBuffer());

  const lastWrite = socket.writtenData[socket.writtenData.length - 1];
  const closeFrame = parse(lastWrite).value.frame;
  assert.strictEqual(closeFrame.opcode, OPCODES.CLOSE);
  assert.strictEqual(
    closeFrame.payload.readUInt16BE(0),
    CLOSE_CODES['Message too big'],
  );
});

test('Connection: ignores data frames after sending close', async () => {
  const socket = new MockSocket();
  const connection = new Connection(socket, Buffer.alloc(0), {
    closeTimeout: 50,
  });
  let messages = 0;

  connection.on('message', () => {
    messages++;
  });

  connection.sendClose('bye', 1000);

  const text = Frame.text('late');
  text.maskPayload();
  socket.emit('data', text.toBuffer());

  assert.strictEqual(messages, 0);
  connection.terminate();
});

test('Connection: responds to ping during close handshake', () => {
  const socket = new MockSocket();
  const connection = new Connection(socket, Buffer.alloc(0), {
    closeTimeout: 50,
  });

  connection.sendClose('bye', 1000);

  const ping = Frame.ping();
  ping.maskPayload();
  socket.emit('data', ping.toBuffer());

  const lastWrite = socket.writtenData[socket.writtenData.length - 1];
  const frame = parse(lastWrite).value.frame;
  assert.strictEqual(frame.opcode, OPCODES.PONG);
  connection.terminate();
});

test('Connection: socket error terminates connection', async () => {
  const socket = new MockSocket();
  const connection = new Connection(socket, Buffer.alloc(0));

  const error = await new Promise((resolve) => {
    connection.on('error', resolve);
    socket.emit('error', new Error('socket failure'));
  });

  assert.strictEqual(error.message, 'socket failure');
  assert.strictEqual(socket.destroyed, true);
});

test('Connection: reassembles frame delivered byte by byte', async () => {
  const socket = new MockSocket();
  const connection = new Connection(socket, Buffer.alloc(0));
  const frame = Frame.binary(Buffer.alloc(300, 7));
  frame.maskPayload();
  const buffer = frame.toBuffer();

  const received = new Promise((resolve) => {
    connection.on('message', (message, isBinary) => {
      resolve({ message, isBinary });
    });
  });
  for (let i = 0; i < buffer.length; i++) {
    socket.emit('data', buffer.subarray(i, i + 1));
  }

  const { message, isBinary } = await received;
  assert.strictEqual(isBinary, true);
  assert.ok(message.equals(Buffer.alloc(300, 7)));
  connection.terminate();
});

test('Connection: handles frames split across chunk boundaries', () => {
  const socket = new MockSocket();
  const connection = new Connection(socket, Buffer.alloc(0));
  const messages = [];
  connection.on('message', (message) => messages.push(message.toString()));

  const frames = ['first', 'second', 'third'].map((text) => {
    const frame = Frame.text(text);
    frame.maskPayload();
    return frame.toBuffer();
  });
  const stream = Buffer.concat(frames);
  const firstCut = frames[0].length - 2;
  const secondCut = frames[0].length + frames[1].length + 1;
  socket.emit('data', stream.subarray(0, firstCut));
  assert.deepStrictEqual(messages, []);
  socket.emit('data', stream.subarray(firstCut, secondCut));
  assert.deepStrictEqual(messages, ['first', 'second']);
  socket.emit('data', stream.subarray(secondCut));
  assert.deepStrictEqual(messages, ['first', 'second', 'third']);
  connection.terminate();
});

test('Connection: send reports full buffer, drain waits for it', async () => {
  const socket = new MockSocket();
  const connection = new Connection(socket, Buffer.alloc(0));
  socket.writableNeedDrain = true;
  assert.strictEqual(connection.sendBinary(Buffer.from('data')), false);
  let isDrained = false;
  const drained = connection.drain().then(() => {
    isDrained = true;
  });
  await new Promise(setImmediate);
  assert.strictEqual(isDrained, false);
  socket.writableNeedDrain = false;
  socket.emit('drain');
  await drained;
  assert.strictEqual(connection.sendBinary(Buffer.from('data')), true);
});

const continuation = (text, fin) => {
  const payload = Buffer.from(text);
  const frame = new Frame(fin, OPCODES.CONTINUATION, false, payload, null);
  frame.maskPayload();
  return frame.toBuffer();
};

test('Connection: empty fragments count towards maxBuffer', () => {
  const socket = new MockSocket();
  const connection = new Connection(socket, null, { maxBuffer: 1024 });
  const errors = [];
  connection.on('error', (error) => errors.push(error.message));
  const first = Frame.text('a', false);
  first.maskPayload();
  socket.emit('data', first.toBuffer());
  for (let i = 0; i < 3; i++) socket.emit('data', continuation('', false));
  assert.deepStrictEqual(errors, ['Message too big']);
  const lastWrite = socket.writtenData[socket.writtenData.length - 1];
  const closeFrame = parse(lastWrite).value.frame;
  assert.strictEqual(closeFrame.opcode, OPCODES.CLOSE);
  assert.strictEqual(
    closeFrame.payload.readUInt16BE(0),
    CLOSE_CODES['Message too big'],
  );
});

test('Connection: a message with empty fragments stays whole', () => {
  const socket = new MockSocket();
  const connection = new Connection(socket, null, { maxBuffer: 4096 });
  const messages = [];
  connection.on('message', (message) => messages.push(`${message}`));
  const first = Frame.text('ab', false);
  first.maskPayload();
  socket.emit('data', first.toBuffer());
  socket.emit('data', continuation('', false));
  socket.emit('data', continuation('cd', false));
  socket.emit('data', continuation('', true));
  assert.deepStrictEqual(messages, ['abcd']);
  connection.terminate();
});

const HEADER_16_BIT = 8;
const PROGRESS_BYTES = 64 * 1024;

const bytesOf = (frame) => {
  frame.maskPayload();
  return frame.toBuffer();
};

// Connection with limits that records its errors, messages and close code
const createLimited = (options, textLimit) => {
  const socket = new MockSocket();
  const connection = new Connection(socket, null, options);
  const limit = (isBinary) => (isBinary ? Infinity : textLimit);
  if (textLimit) connection.limitMessages(limit);
  const errors = [];
  const messages = [];
  connection.on('error', (error) => errors.push(error.message));
  connection.on('message', (message) => messages.push(message.length));
  const closeCode = () => {
    const last = socket.writtenData.at(-1);
    if (!last) return 0;
    const { frame } = parse(last).value;
    const isClose = frame.opcode === OPCODES.CLOSE;
    return isClose ? frame.payload.readUInt16BE(0) : 0;
  };
  const receive = (data) => socket.emit('data', data);
  return { socket, connection, errors, messages, closeCode, receive };
};

test('Connection: a long text is refused by its declared length', () => {
  const state = createLimited({ maxBuffer: 4096 }, 100);
  const text = bytesOf(Frame.text('a'.repeat(1000)));
  state.receive(text.subarray(0, HEADER_16_BIT));
  assert.strictEqual(state.closeCode(), CLOSE_CODES['Message too big']);
  state.receive(text.subarray(HEADER_16_BIT));
  assert.deepStrictEqual(state.errors, ['Message too big']);
  assert.deepStrictEqual(state.messages, []);
  state.connection.terminate();
});

test('Connection: the text limit does not apply to binary', () => {
  const state = createLimited({ maxBuffer: 4096 }, 100);
  const binary = bytesOf(Frame.binary(Buffer.alloc(1000)));
  state.receive(binary.subarray(0, HEADER_16_BIT));
  state.receive(binary.subarray(HEADER_16_BIT));
  state.receive(bytesOf(Frame.text('a'.repeat(100))));
  assert.deepStrictEqual(state.errors, []);
  assert.deepStrictEqual(state.messages, [1000, 100]);
  const large = bytesOf(Frame.binary(Buffer.alloc(5000)));
  state.receive(large.subarray(0, HEADER_16_BIT));
  assert.strictEqual(state.closeCode(), CLOSE_CODES['Message too big']);
  state.connection.terminate();
});

test('Connection: binary has a limit of its own', () => {
  const state = createLimited({ maxBuffer: 4096 });
  state.connection.limitMessages((isBinary) => (isBinary ? 100 : 2000));
  state.receive(bytesOf(Frame.text('a'.repeat(1000))));
  state.receive(bytesOf(Frame.binary(Buffer.alloc(100))));
  assert.deepStrictEqual(state.messages, [1000, 100]);
  const large = bytesOf(Frame.binary(Buffer.alloc(1000)));
  state.receive(large.subarray(0, HEADER_16_BIT));
  assert.deepStrictEqual(state.errors, ['Message too big']);
  assert.strictEqual(state.closeCode(), CLOSE_CODES['Message too big']);
  state.connection.terminate();
});

test('Connection: a pause holds what was read with a message', () => {
  const state = createLimited({ maxBuffer: 4096 });
  const { socket, connection, messages, errors } = state;
  let limit = 100;
  connection.limitMessages(() => limit);
  connection.on('message', () => socket.emit('pause'));
  const sizes = [10, 1000, 2000, 5000];
  const frames = sizes.map((size) => bytesOf(Frame.text('a'.repeat(size))));
  // The last frame is not whole yet
  const read = Buffer.concat(frames);
  state.receive(read.subarray(0, -1));
  assert.deepStrictEqual(messages, [10]);
  limit = 4096;
  socket.emit('resume');
  assert.deepStrictEqual(messages, [10, 1000]);
  socket.emit('resume');
  assert.deepStrictEqual(messages, [10, 1000, 2000]);
  assert.deepStrictEqual(errors, []);
  socket.emit('resume');
  assert.deepStrictEqual(errors, ['Message too big']);
  assert.strictEqual(state.closeCode(), CLOSE_CODES['Message too big']);
  connection.terminate();
});

test('Connection: fragments of a text count towards its limit', () => {
  const state = createLimited({ maxBuffer: 65536 }, 1024);
  state.receive(bytesOf(Frame.text('a'.repeat(100), false)));
  assert.deepStrictEqual(state.errors, []);
  state.receive(continuation('a'.repeat(1000), false));
  assert.strictEqual(state.closeCode(), CLOSE_CODES['Message too big']);
  assert.deepStrictEqual(state.messages, []);
  state.connection.terminate();
});

test('Connection: a long control frame is refused by its header', () => {
  const state = createLimited({ maxBuffer: 4096 });
  const ping = bytesOf(Frame.ping(Buffer.alloc(1000)));
  state.receive(ping.subarray(0, HEADER_16_BIT));
  assert.strictEqual(state.closeCode(), CLOSE_CODES['Protocol error']);
  state.connection.terminate();
});

test('Connection: an unfinished message has a time limit', async () => {
  const state = createLimited({ messageTimeout: 20 });
  state.receive(bytesOf(Frame.text('a', false)));
  state.receive(continuation('b', true));
  const closed = new Promise((resolve) => {
    state.connection.once('error', (error) => resolve(error.message));
  });
  assert.deepStrictEqual(state.messages, [2]);
  state.receive(bytesOf(Frame.text('a', false)));
  assert.strictEqual(await closed, 'Message timeout');
  assert.strictEqual(state.closeCode(), CLOSE_CODES['Policy violation']);
  state.connection.terminate();
});

test('Connection: message time stops while reading is paused', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const state = createLimited({ messageTimeout: 100 });
  state.receive(bytesOf(Frame.text('a', false)));
  // Pauses give no new time, however many there are
  for (let i = 0; i < 9; i++) {
    t.mock.timers.tick(10);
    state.socket.emit('pause');
    t.mock.timers.tick(1000);
    state.socket.emit('resume');
  }
  t.mock.timers.tick(9);
  assert.deepStrictEqual(state.errors, []);
  t.mock.timers.tick(1);
  assert.deepStrictEqual(state.errors, ['Message timeout']);
  state.connection.terminate();
});

test('Connection: a pause keeps what a message brought', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const state = createLimited({ messageTimeout: 100 });
  const part = 'a'.repeat(PROGRESS_BYTES / 2);
  state.receive(bytesOf(Frame.text(part, false)));
  t.mock.timers.tick(50);
  state.socket.emit('pause');
  state.socket.emit('resume');
  state.receive(continuation(part, false));
  t.mock.timers.tick(50);
  assert.deepStrictEqual(state.errors, []);
  // A message that starts in a pause has its time after it
  state.receive(continuation('b', true));
  state.socket.emit('pause');
  state.receive(bytesOf(Frame.text('a', false)));
  t.mock.timers.tick(1000);
  assert.deepStrictEqual(state.errors, []);
  state.socket.emit('resume');
  t.mock.timers.tick(99);
  assert.deepStrictEqual(state.errors, []);
  t.mock.timers.tick(1);
  assert.deepStrictEqual(state.errors, ['Message timeout']);
  state.connection.terminate();
});

test('Connection: a slow message that goes on is not ended', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const state = createLimited({ messageTimeout: 100 });
  const part = 'a'.repeat(PROGRESS_BYTES / 2);
  state.receive(bytesOf(Frame.text(part, false)));
  for (let i = 0; i < 9; i++) {
    t.mock.timers.tick(50);
    state.receive(continuation(part, false));
  }
  // Bytes of a fragment that has not ended count too
  const last = continuation(part + part, true);
  state.receive(last.subarray(0, last.length - 1));
  t.mock.timers.tick(100);
  assert.deepStrictEqual(state.errors, []);
  state.receive(last.subarray(last.length - 1));
  assert.deepStrictEqual(state.messages, [12 * part.length]);
  t.mock.timers.tick(1000);
  assert.deepStrictEqual(state.errors, []);
  state.connection.terminate();
});

test('Connection: a message that brings too little is ended', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const state = createLimited({ messageTimeout: 100 });
  state.receive(bytesOf(Frame.text('a'.repeat(PROGRESS_BYTES), false)));
  t.mock.timers.tick(100);
  assert.deepStrictEqual(state.errors, []);
  // Neither pongs nor empty fragments move the message on
  const pong = bytesOf(Frame.pong(Buffer.alloc(125)));
  for (let i = 0; i < 3000; i++) state.receive(pong);
  for (let i = 0; i < 2000; i++) state.receive(continuation('', false));
  state.receive(continuation('a'.repeat(PROGRESS_BYTES / 2), false));
  t.mock.timers.tick(100);
  assert.deepStrictEqual(state.errors, ['Message timeout']);
  assert.strictEqual(state.closeCode(), CLOSE_CODES['Policy violation']);
  state.connection.terminate();
});

test('Connection: a frame has the time of its message', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const state = createLimited({ messageTimeout: 100 });
  const size = PROGRESS_BYTES * 4;
  const frame = bytesOf(Frame.binary(Buffer.alloc(size)));
  // Enough of it in each period, then all of it
  for (let i = 0; i < 4; i++) {
    const start = i * PROGRESS_BYTES;
    state.receive(frame.subarray(start, start + PROGRESS_BYTES));
    t.mock.timers.tick(99);
  }
  state.receive(frame.subarray(size));
  assert.deepStrictEqual(state.messages, [size]);
  t.mock.timers.tick(1000);
  assert.deepStrictEqual(state.errors, []);
  // Too little, however often some bytes arrive
  state.receive(frame.subarray(0, HEADER_16_BIT * 2));
  for (let i = 0; i < 9; i++) {
    t.mock.timers.tick(10);
    state.receive(Buffer.alloc(1));
  }
  assert.deepStrictEqual(state.errors, []);
  t.mock.timers.tick(10);
  assert.deepStrictEqual(state.errors, ['Message timeout']);
  assert.strictEqual(state.closeCode(), CLOSE_CODES['Policy violation']);
  state.connection.terminate();
});

test('Connection: each frame has a time of its own', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const state = createLimited({ messageTimeout: 100 });
  const frame = bytesOf(Frame.binary(Buffer.alloc(100)));
  const half = frame.length / 2;
  state.receive(frame.subarray(0, half));
  // The end of a frame comes with the start of the next one
  const next = Buffer.concat([frame.subarray(half), frame.subarray(0, half)]);
  for (let i = 0; i < 9; i++) {
    t.mock.timers.tick(60);
    state.receive(next);
  }
  assert.strictEqual(state.messages.length, 9);
  assert.deepStrictEqual(state.errors, []);
  t.mock.timers.tick(100);
  assert.deepStrictEqual(state.errors, ['Message timeout']);
  state.connection.terminate();
});

test('Connection: a busy socket answers its last ping', async () => {
  const socket = new MockSocket();
  const connection = new Connection(socket, Buffer.alloc(0));
  // An empty write is told when all before it has left
  const marks = [];
  const write = socket.write.bind(socket);
  socket.write = (data, callback) => {
    if (callback) marks.push(callback);
    else write(data);
  };
  const ping = (text) => {
    const frame = Frame.ping(text);
    frame.maskPayload();
    socket.emit('data', frame.toBuffer());
  };
  // Far below the high water mark
  socket.writableLength = 1;
  for (const text of ['1', '2', '3']) ping(text);
  assert.strictEqual(socket.writtenData.length, 0);
  assert.strictEqual(marks.length, 1);
  socket.writableLength = 0;
  marks.shift()();
  const pong = Frame.pong('3').toBuffer();
  assert.deepStrictEqual(socket.writtenData, [pong]);
  ping('4');
  assert.deepStrictEqual(socket.writtenData, [
    pong,
    Frame.pong('4').toBuffer(),
  ]);
  // Nothing is written once the socket is gone
  socket.writableLength = 1;
  ping('5');
  connection.terminate();
  marks.shift()();
  assert.strictEqual(socket.writtenData.length, 2);
});

const SEGMENT_BYTES = 64 * 1024;

// Collected memory is given back in the background, so a test asks again
const heldBytes = () => {
  v8.setFlagsFromString('--expose-gc');
  vm.runInNewContext('gc')();
  return process.memoryUsage().arrayBuffers;
};

// Bytes at the start of a segment of their own, the rest are pongs
const padded = (...frames) => {
  const segment = Buffer.allocUnsafeSlow(SEGMENT_BYTES);
  const pong = bytesOf(Frame.pong(Buffer.alloc(125)));
  let offset = 0;
  for (const bytes of frames) offset += bytes.copy(segment, offset);
  const count = Math.floor((SEGMENT_BYTES - offset) / pong.length);
  for (let i = 0; i < count; i++) offset += pong.copy(segment, offset);
  return segment.subarray(0, offset);
};

test('Connection: each message has the whole limit', () => {
  const maxBuffer = 4096;
  const state = createLimited({ maxBuffer });
  const small = bytesOf(Frame.binary(Buffer.alloc(maxBuffer / 4)));
  const large = bytesOf(Frame.binary(Buffer.alloc(maxBuffer)));
  // Ten messages and the start of the next in one read, then its rest
  const start = large.subarray(0, maxBuffer);
  state.receive(Buffer.concat([...new Array(10).fill(small), start]));
  state.receive(Buffer.concat([large.subarray(maxBuffer), small]));
  assert.deepStrictEqual(state.errors, []);
  const sizes = new Array(10).fill(maxBuffer / 4);
  assert.deepStrictEqual(state.messages, [...sizes, maxBuffer, maxBuffer / 4]);
  state.receive(bytesOf(Frame.binary(Buffer.alloc(maxBuffer + 1))));
  assert.deepStrictEqual(state.errors, ['Message too big']);
  state.connection.terminate();
});

test('Connection: a closing one keeps no more than a message', async () => {
  const maxBuffer = 1024 * 1024;
  const state = createLimited({ maxBuffer });
  state.connection.sendClose();
  const before = heldBytes();
  // Its declared length is far past the limit
  const header = Buffer.from([0x82, 0xff, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0]);
  state.receive(header);
  for (let i = 0; i < 100; i++) state.receive(Buffer.alloc(SEGMENT_BYTES));
  await until(() => heldBytes() - before < maxBuffer / 4, 'Bytes held');
  assert.deepStrictEqual(state.messages, []);
  state.connection.terminate();
});

test('Connection: a broken frame is reported once', () => {
  const state = createLimited({});
  const broken = bytesOf(Frame.text('a'));
  broken[0] |= 0x40;
  for (let i = 0; i < 3; i++) state.receive(broken);
  assert.deepStrictEqual(state.errors, ['RSV bits must be 0']);
  state.connection.terminate();
});

test('Connection: a pong that waits holds only its bytes', async () => {
  const state = createLimited({});
  // A write the system took whole can still be held by the socket
  const waiting = [];
  state.socket.write = (data) => void waiting.push(data);
  state.socket.cork = () => {};
  state.socket.uncork = () => {};
  const before = heldBytes();
  const ping = bytesOf(Frame.ping('a'));
  for (let i = 0; i < 100; i++) state.receive(padded(ping));
  const limit = 10 * SEGMENT_BYTES;
  await until(() => heldBytes() - before < limit, 'Segments held');
  assert.strictEqual(waiting.length, 200, 'a header and a payload each');
  assert.strictEqual(waiting.at(-1).toString(), 'a');
  state.connection.terminate();
});

test('Connection: a fragment holds no more than its bytes', async () => {
  const state = createLimited({});
  const count = 200;
  const before = heldBytes();
  state.receive(padded(bytesOf(Frame.binary(Buffer.alloc(1), false))));
  for (let i = 1; i < count; i++) state.receive(padded(continuation('a')));
  await until(() => heldBytes() - before < 10 * SEGMENT_BYTES, 'Segments held');
  state.receive(continuation('b', true));
  assert.deepStrictEqual(state.messages, [count + 1]);
  state.connection.terminate();
});

test('Connection: a pending frame lets the last one go', async () => {
  const state = createLimited({});
  const bytes = 4 * 1024 * 1024;
  const before = heldBytes();
  const start = () => {
    const text = bytesOf(Frame.binary(Buffer.alloc(bytes)));
    state.receive(text.subarray(0, 100));
    const next = bytesOf(Frame.text('next'));
    state.receive(Buffer.concat([text.subarray(100), next.subarray(0, 3)]));
    return next.subarray(3);
  };
  const rest = start();
  await until(() => heldBytes() - before < bytes / 4, 'The last frame is held');
  state.receive(rest);
  assert.deepStrictEqual(state.messages, [bytes, 4]);
  state.connection.terminate();
});

test('Connection: small pieces do not add up', async () => {
  // Memory of the process: small buffers are held by other means too
  const memory = () => {
    heldBytes();
    const { heapUsed, external } = process.memoryUsage();
    return heapUsed + external;
  };
  const count = 64 * 1024;
  const limit = 5 * 1024 * 1024;
  const frame = createLimited({});
  const header = bytesOf(Frame.binary(Buffer.alloc(count * 20)));
  const before = memory();
  frame.receive(header.subarray(0, 14));
  // One larger segment among small ones does not keep them apart
  for (let i = 0; i < count; i++) {
    const isLarge = i % 64 === 63;
    frame.receive(Buffer.allocUnsafeSlow(isLarge ? 1024 : 1));
  }
  await until(() => memory() - before < limit, 'Segments held');
  frame.connection.terminate();
  const fragments = createLimited({ maxBuffer: count * 512 });
  const between = memory();
  fragments.receive(bytesOf(Frame.binary(Buffer.alloc(1), false)));
  const piece = continuation('a', false);
  for (let i = 0; i < count; i++) fragments.receive(piece);
  await until(() => memory() - between < limit, 'Fragments held');
  fragments.receive(continuation('b', true));
  assert.deepStrictEqual(fragments.messages, [count + 2]);
  fragments.connection.terminate();
});

test('Connection: a frame in tiny segments', () => {
  const state = createLimited({});
  const texts = [];
  state.connection.on('message', (message) => texts.push(`${message}`));
  const text = Array.from({ length: 5000 }, (_, i) => i % 10).join('');
  const bytes = bytesOf(Frame.text(text));
  for (const byte of bytes) state.receive(Buffer.of(byte));
  state.receive(bytesOf(Frame.text('next')));
  assert.deepStrictEqual(texts, [text, 'next']);
  state.connection.terminate();
});

// Output of a connection whose socket sends a write when the test lets it
const createHeld = () => {
  const writes = [];
  const sent = [];
  const socket = new Duplex({
    read() {},
    write(chunk, encoding, callback) {
      writes.push({ chunk, callback });
    },
  });
  const connection = new Connection(socket, null);
  const release = async () => {
    const { chunk, callback } = writes.shift();
    sent.push(chunk);
    callback();
    await settle();
  };
  const flush = async () => {
    while (writes.length > 0) await release();
  };
  // Opcodes and lengths of what was sent
  const frames = () => {
    const list = [];
    let rest = Buffer.concat(sent);
    while (rest.length > 0) {
      const { frame, bytesUsed } = parse(rest).value;
      list.push([frame.opcode, frame.payload.length]);
      rest = rest.subarray(bytesUsed);
    }
    return list;
  };
  return { socket, connection, writes, sent, release, flush, frames };
};

test('Connection: a long message leaves in pieces, in order', async () => {
  const held = createHeld();
  const { socket, connection, release, flush } = held;
  const size = 1024 * 1024;
  assert.strictEqual(connection.sendBinary(Buffer.alloc(size, 1)), false);
  assert.strictEqual(connection.sendText('after'), false);
  connection.sendPing();
  // A ping of the peer, answered in its turn
  socket.push(Buffer.from([0x89, 0x80, 0, 0, 0, 0]));
  await settle();
  assert.ok(socket.writableLength <= 256 * 1024 + 10);
  const { unsentBytes } = connection;
  assert.ok(unsentBytes > size);
  let isDrained = false;
  const drained = connection.drain().then(() => (isDrained = true));
  await release();
  await release();
  assert.ok(connection.unsentBytes < unsentBytes, 'progress is seen');
  assert.strictEqual(isDrained, false);
  await flush();
  await drained;
  assert.strictEqual(connection.unsentBytes, 0);
  assert.strictEqual(connection.isFull, false);
  assert.deepStrictEqual(held.frames(), [
    [OPCODES.BINARY, size],
    [OPCODES.TEXT, 5],
    [OPCODES.PING, 0],
    [OPCODES.PONG, 0],
  ]);
  connection.terminate();
});

test('Connection: a close waits behind a long message', async () => {
  const held = createHeld();
  const { socket, connection, release, flush } = held;
  const size = 600 * 1024;
  connection.sendText('x'.repeat(size));
  // The peer closes while the message is on its way
  const close = Frame.closeBuffer(1000, '', true);
  socket.push(close);
  await settle();
  assert.strictEqual(socket.writableEnded, false);
  await release();
  await flush();
  assert.strictEqual(socket.writableEnded, true);
  const frames = held.frames();
  assert.deepStrictEqual(frames[0], [OPCODES.TEXT, size]);
  assert.strictEqual(frames[1][0], OPCODES.CLOSE);
  assert.strictEqual(frames.length, 2);
  connection.terminate();
});

test('Connection: writers go on when a long message is lost', async () => {
  const { connection } = createHeld();
  connection.sendBinary(Buffer.alloc(1024 * 1024));
  const drained = connection.drain();
  connection.terminate();
  await drained;
  assert.ok(connection.unsentBytes <= 256 * 1024 + 10);
});
