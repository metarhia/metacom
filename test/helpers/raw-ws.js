'use strict';

const net = require('node:net');
const crypto = require('node:crypto');

const { until } = require('./until.js');

// Masked final frame with a zero mask, which leaves the payload as it is
const masked = (opcode, payload) => {
  const { length } = payload;
  const mask = Buffer.alloc(4);
  if (length < 126) {
    const header = Buffer.from([0x80 | opcode, 0x80 | length]);
    return Buffer.concat([header, mask, payload]);
  }
  const header = Buffer.alloc(4);
  header[0] = 0x80 | opcode;
  header[1] = 0x80 | 126;
  header.writeUInt16BE(length, 2);
  return Buffer.concat([header, mask, payload]);
};

const maskedText = (text) => masked(1, Buffer.from(text));
const maskedBinary = (bytes) => masked(2, Buffer.from(bytes));

// Unmasked server frames: opcode and payload of each complete one, and
// the offset where the next one starts
const readFrames = (buffer) => {
  const frames = [];
  let offset = 0;
  while (offset + 2 <= buffer.length) {
    let length = buffer[offset + 1] & 0x7f;
    let start = offset + 2;
    if (length === 126) {
      if (offset + 4 > buffer.length) break;
      length = buffer.readUInt16BE(offset + 2);
      start = offset + 4;
    } else if (length === 127) {
      if (offset + 10 > buffer.length) break;
      length = Number(buffer.readBigUInt64BE(offset + 2));
      start = offset + 10;
    }
    if (start + length > buffer.length) break;
    const opcode = buffer[offset] & 0x0f;
    const payload = buffer.subarray(start, start + length);
    offset = start + length;
    frames.push({ opcode, payload, end: offset });
  }
  return frames;
};

// WebSocket client on a raw socket: extra request headers, bytes sent in
// the same write as the upgrade request, parsed text messages
const openRaw = (port, options = {}) => {
  const { headers = {}, head = Buffer.alloc(0), path = '/' } = options;
  const socket = net.connect({ port, host: '127.0.0.1' });
  const client = { socket, status: 0, messages: [], frames: [], closed: false };
  let buffer = Buffer.alloc(0);
  socket.on('connect', () => {
    const key = crypto.randomBytes(16).toString('base64');
    const lines = [
      `GET ${path} HTTP/1.1`,
      `Host: 127.0.0.1:${port}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${key}`,
      'Sec-WebSocket-Version: 13',
    ];
    for (const name in headers) lines.push(`${name}: ${headers[name]}`);
    const request = Buffer.from(`${lines.join('\r\n')}\r\n\r\n`);
    socket.write(Buffer.concat([request, head]));
  });
  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    if (client.status === 0) {
      const end = buffer.indexOf('\r\n\r\n');
      if (end === -1) return;
      client.status = Number(buffer.toString('latin1', 9, 12));
      buffer = buffer.subarray(end + 4);
    }
    const frames = readFrames(buffer);
    for (const frame of frames) {
      client.frames.push(frame);
      if (frame.opcode === 1) client.messages.push(JSON.parse(frame.payload));
    }
    if (frames.length > 0) buffer = buffer.subarray(frames.at(-1).end);
  });
  socket.on('error', () => {});
  socket.on('close', () => {
    client.closed = true;
  });
  client.send = (packet) => socket.write(maskedText(JSON.stringify(packet)));
  client.sendBinary = (bytes) => socket.write(maskedBinary(bytes));
  client.opened = () => until(() => client.status === 101);
  client.reply = async (id) => {
    const find = () => client.messages.find((packet) => packet.id === id);
    await until(() => find() !== undefined, `No reply to ${id}`);
    return find();
  };
  client.close = () => socket.destroy();
  return client;
};

module.exports = { maskedText, maskedBinary, openRaw };
