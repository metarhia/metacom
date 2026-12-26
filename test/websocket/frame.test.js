'use strict';

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');

const { Frame, parse, checkControl, OPCODES } = require('#ws');

test('Frame: create and parse text frame', () => {
  const message = 'Hello tinyWS';
  const frame = Frame.text(message);

  const buffer = frame.toBuffer();
  const parsedFrame = parse(buffer).value.frame;

  assert.strictEqual(parsedFrame.opcode, OPCODES.TEXT);
  assert.strictEqual(parsedFrame.toString(), message);
});

test('Frame: mask and unmask payload', () => {
  const payload = Buffer.from('mask-test');
  const frame = Frame.text(payload);

  frame.maskPayload();
  assert.strictEqual(frame.masked, true);
  assert.strictEqual(frame.mask.length, 4);
  const maskedPayload = Buffer.from(frame.payload);

  frame.unmaskPayload();
  assert.strictEqual(frame.masked, false);
  assert.strictEqual(frame.toString(), 'mask-test');

  assert.notDeepStrictEqual(maskedPayload, frame.payload);
});

test('Frame: maskPayload does not modify the caller buffer', () => {
  const data = Buffer.from('hello');
  const frame = Frame.binary(data);
  frame.maskPayload();
  assert.strictEqual(data.toString(), 'hello');
  frame.unmaskPayload();
  assert.deepStrictEqual(frame.payload, data);
});

test('Frame: a payload at any offset and length is masked by bytes', () => {
  const mask = Buffer.from([0x11, 0x82, 0xf3, 0x04]);
  const lengths = [0, 1, 5, 67, 4095, 4096, 4097, 4098, 4099, 9001];
  for (let offset = 0; offset < 5; offset++) {
    for (const length of lengths) {
      const source = crypto.randomBytes(offset + length + 5);
      const expected = Buffer.from(source);
      for (let i = 0; i < length; i++) expected[offset + i] ^= mask[i % 4];
      const memory = new Uint8Array(source).buffer;
      const payload = Buffer.from(memory, offset, length);
      const frame = new Frame(true, OPCODES.BINARY, true, payload, mask);
      frame.unmaskPayload();
      const message = `offset ${offset}, length ${length}`;
      assert.deepStrictEqual(Buffer.from(memory), expected, message);
    }
  }
});

test('Frame: create binary frame', () => {
  const data = crypto.randomBytes(10);
  const frame = Frame.binary(data);
  const buffer = frame.toBuffer();
  const parsedFrame = parse(buffer).value.frame;

  assert.strictEqual(parsedFrame.opcode, OPCODES.BINARY);
  assert.deepStrictEqual(parsedFrame.payload, data);
});

test('Frame: a binary frame carries the bytes of any view', () => {
  const memory = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]).buffer;
  const views = [
    new Uint8Array(memory, 2, 4),
    new Uint16Array(memory, 2, 2),
    new DataView(memory, 2, 4),
  ];
  for (const view of views) {
    const { payload } = Frame.binary(view);
    assert.deepStrictEqual(payload, Buffer.from([2, 3, 4, 5]));
  }
});

test('Frame: extended 16-bit length', () => {
  const data = Buffer.alloc(200, 0x42);
  const frame = Frame.binary(data);
  const buffer = frame.toBuffer();
  const parsedFrame = parse(buffer).value.frame;

  assert.strictEqual(parsedFrame.payload.length, 200);
  assert.deepStrictEqual(parsedFrame.payload, data);
});

test('Frame: extended 64-bit length', () => {
  const size = 70 * 1024;
  const data = Buffer.alloc(size, 0x42);
  const frame = Frame.binary(data);
  const buffer = frame.toBuffer();
  const parsedFrame = parse(buffer).value.frame;

  assert.strictEqual(parsedFrame.payload.length, size);
  assert.deepStrictEqual(parsedFrame.payload, data);
});

test('Frame: truncates close reason to 123 bytes', () => {
  const reason = 'x'.repeat(200);
  const frame = Frame.close(1000, reason);

  assert.strictEqual(frame.payload.length, 2 + 123);
  const parsed = parse(frame.toBuffer()).value.frame;
  const check = checkControl(parsed);
  assert.strictEqual(check.error, null);
});

test('Frame: ping with no payload', () => {
  const frame = Frame.ping();
  assert.strictEqual(frame.opcode, OPCODES.PING);
  assert.strictEqual(frame.fin, true);
  assert.strictEqual(frame.masked, false);
  assert.strictEqual(frame.payload.length, 0);
});

test('Frame: ping with string payload', () => {
  const frame = Frame.ping('hello');
  assert.strictEqual(frame.opcode, OPCODES.PING);
  assert.deepStrictEqual(frame.payload, Buffer.from('hello'));
});

test('Frame: pong with no payload', () => {
  const frame = Frame.pong();
  assert.strictEqual(frame.opcode, OPCODES.PONG);
  assert.strictEqual(frame.fin, true);
  assert.strictEqual(frame.masked, false);
  assert.strictEqual(frame.payload.length, 0);
});

test('Frame: pong with string payload', () => {
  const frame = Frame.pong('hello');
  assert.strictEqual(frame.opcode, OPCODES.PONG);
  assert.deepStrictEqual(frame.payload, Buffer.from('hello'));
});

test('Frame: emptyClientPingBuffer returns 6-byte masked buffer', () => {
  const buffer = Frame.emptyClientPingBuffer();
  assert.ok(Buffer.isBuffer(buffer));
  assert.strictEqual(buffer.length, 6);
  assert.strictEqual(buffer[0], 0x89);
  assert.strictEqual(buffer[1], 0x80);
});

test('Frame: emptyClientPongBuffer returns 6-byte masked buffer', () => {
  const buffer = Frame.emptyClientPongBuffer();
  assert.ok(Buffer.isBuffer(buffer));
  assert.strictEqual(buffer.length, 6);
  assert.strictEqual(buffer[0], 0x8a);
  assert.strictEqual(buffer[1], 0x80);
});

test('Frame: emptyClientPingBuffer randomises the mask on each call', () => {
  const first = Frame.emptyClientPingBuffer();
  const second = Frame.emptyClientPingBuffer();
  assert.strictEqual(first[0], second[0]);
  assert.strictEqual(first[1], second[1]);
  const aMask = first.subarray(2);
  const bMask = second.subarray(2);
  // Probabilistic: masks should differ across independent calls
  assert.ok(!aMask.equals(bMask));
});

test('Frame: errorClose returns a Buffer with correct close code', () => {
  const buffer = Frame.errorClose('Message too big');
  assert.ok(Buffer.isBuffer(buffer));
  const code = buffer.readUInt16BE(2);
  assert.strictEqual(code, 1009);
});

// eslint-disable-next-line max-len
test('Frame: protocolErrorClose returns a Buffer with protocol error code', () => {
  const buffer = Frame.protocolErrorClose('COMMON');
  assert.ok(Buffer.isBuffer(buffer));
  const code = buffer.readUInt16BE(2);
  assert.strictEqual(code, 1002);
});

test('Frame: protocolErrorClose isClient masks the payload', () => {
  const serverBuffer = Frame.protocolErrorClose('UNMASKED');
  const clientBuffer = Frame.protocolErrorClose('UNMASKED', true);
  assert.ok(clientBuffer.length > serverBuffer.length);
});

test('Frame: getCloseDetails extracts code and reason', () => {
  const frame = Frame.close(1001, 'going away');
  const { code, reason } = frame.getCloseDetails();
  assert.strictEqual(code, 1001);
  assert.strictEqual(reason, 'going away');
});

test('Frame: getCloseDetails with no payload returns null code', () => {
  const frame = Frame.close(null);
  const { code, reason } = frame.getCloseDetails();
  assert.strictEqual(code, null);
  assert.strictEqual(reason, '');
});

test('Frame: isControlFrame true for ping, pong, close', () => {
  assert.strictEqual(Frame.ping().isControlFrame, true);
  assert.strictEqual(Frame.pong().isControlFrame, true);
  assert.strictEqual(Frame.close(1000).isControlFrame, true);
});

test('Frame: isControlFrame false for text and binary', () => {
  assert.strictEqual(Frame.text('hi').isControlFrame, false);
  assert.strictEqual(Frame.binary(Buffer.from([1])).isControlFrame, false);
});

test('Frame: toString returns null for non-text frames', () => {
  assert.strictEqual(Frame.binary(Buffer.from([1, 2])).toString(), null);
  assert.strictEqual(Frame.ping().toString(), null);
  assert.strictEqual(Frame.close(1000).toString(), null);
});
