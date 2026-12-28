'use strict';

const { isUtf8 } = require('node:buffer');
const { EventEmitter } = require('node:events');

const { OPCODES, CLOSE_CODES } = require('./constants.js');
const { Frame, EMPTY_PING, EMPTY_PONG } = require('./frame.js');
const { encodeText, binaryHeader } = require('./frame.js');
const parser = require('./parser.js');
const { CLOSE_TIMEOUT_MS, Fifo, Waiters } = require('../utils.js');
const { readFrame, frameEnd, frameLength, ParseError } = parser;
const { controlError, dataError } = parser;
const { readDeclared, isControlOpcode, controlLengthError } = parser;

const MAX_BUFFER_BYTES = 16 * 1024 * 1024;
// A message that arrives in parts has this long to end while it is read
const MESSAGE_TIMEOUT_MS = 30 * 1000;
const CLOSE_TIMEOUT = CLOSE_TIMEOUT_MS;
const DESTROY_DELAY_MS = 200;
const MESSAGE_TOO_BIG = 'Message too big';
// Two bytes, a length of eight and a mask of four
const MAX_HEADER_BYTES = 14;
// A fragment kept until its message is complete costs this besides its
// payload, so many tiny or empty ones can not pass the message limit
const FRAGMENT_OVERHEAD_BYTES = 256;
// A message goes on while each message timeout brings so much of it, so its
// limit divided by this rate bounds its time: bytes that arrive keep a
// connection alive, only this ends one that never finishes a message
const MESSAGE_PROGRESS_BYTES = 64 * 1024;
// So many pieces in a row that together have fewer bytes become one buffer:
// each would cost more than its bytes, which is about all that is counted
const JOIN_PIECES = 64;
const JOIN_BYTES = 64 * 1024;
// The start of the next frame may keep a buffer of this size under it
const PENDING_BUFFER_BYTES = 256 * 1024;
// Longer output goes to the socket in pieces, the next once one has left:
// Node.js tells only that a whole write ended, not that a peer reads it
const WRITE_PIECE_BYTES = 256 * 1024;
const UNEXPECTED_CONTINUATION = 'Unexpected CONTINUATION without start';
const UNEXPECTED_DATA_FRAME = 'Unexpected data frame during fragments';

const EMPTY = Buffer.alloc(0);

const copyOf = (bytes) => {
  if (bytes.length === 0) return EMPTY;
  const copy = Buffer.allocUnsafeSlow(bytes.length);
  bytes.copy(copy);
  return copy;
};

// A payload is a view and keeps the whole buffer that was read. What waits
// for the rest of its message holds little more than is counted for it
const storedFragment = (payload) => {
  const isMostly = payload.length * 5 >= payload.buffer.byteLength * 4;
  return isMostly ? payload : copyOf(payload);
};

// Parts of a frame or a message that has not ended
class Pieces {
  #list = [];
  #count = 0;
  #bytes = 0;

  add(piece) {
    const list = this.#list;
    list.push(piece);
    this.#bytes += piece.length;
    if (++this.#count < JOIN_PIECES) return;
    const isSmall = this.#bytes < JOIN_BYTES;
    if (isSmall) list.push(Buffer.concat(list.splice(-JOIN_PIECES)));
    this.#count = 0;
    this.#bytes = 0;
  }

  // Only this piece is left, or none
  reset(piece = null) {
    this.#list = piece ? [piece] : [];
    this.#count = 0;
    this.#bytes = 0;
  }

  join() {
    const list = this.#list;
    return list.length === 1 ? list[0] : Buffer.concat(list);
  }
}

class Connection extends EventEmitter {
  #socket = null;
  #isClient = false;
  #chunks = new Pieces();
  #bufferedBytes = 0;
  #neededBytes = 0;
  #bytesReceived = 0;
  #maxBuffer = MAX_BUFFER_BYTES;
  #closeTimeout = CLOSE_TIMEOUT;
  #closing = false;
  #closeReceived = false;
  #fragments = null;
  #messageTimeout = MESSAGE_TIMEOUT_MS;
  #messageTimer = null;
  // A message, or a frame of one, has begun and not ended
  #isReceiving = false;
  // Of the running period: bytes of the message at its start, time left
  // when it was last started and when that was
  #messageMark = 0;
  #messageLeft = 0;
  #messageStarted = 0;
  #paused = false;
  #messageLimit = null;
  // A frame was refused before its end: nothing after it can be parsed
  #refused = false;
  #closeTimer = null;
  #writers = new Waiters();
  // Payload of the last ping that waits until the socket has sent the rest
  #lastPing = null;
  // Output behind a piece the socket has not sent yet
  #output = new Fifo();
  #outputBytes = 0;
  #isPassing = false;
  #isEnding = false;

  constructor(socket, head, options = {}) {
    super();
    this.#socket = socket;
    const { isClient, maxBuffer, closeTimeout, messageTimeout } = options;
    if (isClient !== undefined) this.#isClient = isClient;
    if (maxBuffer !== undefined) this.#maxBuffer = maxBuffer;
    if (closeTimeout !== undefined) this.#closeTimeout = closeTimeout;
    if (messageTimeout !== undefined) this.#messageTimeout = messageTimeout;
    this.#init(head);
  }

  #init(head) {
    this.#socket.on('data', (data) => this.#receive(data));
    this.#socket.on('error', (error) => {
      if (this.#socket.destroyed) return;
      this.emit('error', error);
      this.terminate();
    });
    this.#socket.on('pause', () => {
      this.#paused = true;
      this.#holdMessageTimer();
    });
    this.#socket.on('resume', () => {
      // Told a tick later: it may have been paused again
      if (this.#socket.isPaused?.()) return;
      this.#paused = false;
      this.#runMessageTimer();
      if (this.#hasFrame()) this.#processFrame();
    });
    this.#socket.on('drain', () => this.#releaseWriters());
    // The peer sends nothing more. Without a close frame before it nobody
    // waits for one either
    this.#socket.on('end', () => {
      if (!this.#closing) this.#beginClosing();
      this.#end();
    });
    this.#socket.on('close', () => {
      clearTimeout(this.#closeTimer);
      this.#endMessage();
      this.#dropOutput();
      this.#writers.release();
      this.emit('close');
    });
    if (head && head.length > 0) this.#receive(head);
  }

  // All that was read from the peer, parts of an unfinished frame included
  get bytesReceived() {
    return this.#bytesReceived;
  }

  // The owner stopped reading
  get isPaused() {
    return this.#socket.isPaused();
  }

  // Output the socket has not passed to the system yet, and what it has
  get unsentBytes() {
    return this.#outputBytes + this.#socket.writableLength;
  }

  get bytesSent() {
    return this.#socket.bytesWritten - this.#socket.writableLength;
  }

  // More output should wait for drain()
  get isFull() {
    return this.#output.length > 0 || this.#socket.writableNeedDrain === true;
  }

  // Bytes a message may have by whether it is binary, asked when a frame of
  // one arrives. The limit of every message, maxBuffer, applies as well
  limitMessages(limit) {
    this.#messageLimit = limit;
  }

  #sizeLimit(opcode) {
    if (!this.#messageLimit) return this.#maxBuffer;
    const isBinary = opcode !== OPCODES.TEXT;
    return Math.min(this.#messageLimit(isBinary), this.#maxBuffer);
  }

  // The message so far, with the part of an unfinished frame
  #messageBytes() {
    const bytes = this.#fragments ? this.#fragments.bytes : 0;
    return bytes + this.#bufferedBytes;
  }

  // The time runs once what was read leaves a message unfinished
  #beginMessage() {
    const isUnfinished = this.#fragments !== null || this.#bufferedBytes > 0;
    if (!isUnfinished || this.#isReceiving || this.#closing) return;
    this.#isReceiving = true;
    this.#startMessageTimer(0);
  }

  #endMessage() {
    this.#stopMessageTimer();
    this.#fragments = null;
    this.#isReceiving = false;
  }

  // A period in which the message has to end or to bring enough
  #startMessageTimer(received) {
    this.#messageMark = received;
    this.#messageLeft = this.#messageTimeout;
    this.#runMessageTimer();
  }

  // Only while the socket is read, for the time that is left
  #runMessageTimer() {
    this.#stopMessageTimer();
    if (!this.#isReceiving || this.#paused) return;
    this.#messageStarted = Date.now();
    this.#messageTimer = setTimeout(() => {
      const bytes = this.#messageBytes();
      const isMoving = bytes - this.#messageMark >= MESSAGE_PROGRESS_BYTES;
      if (isMoving) return void this.#startMessageTimer(bytes);
      this.#refusePeer('Policy violation', new Error('Message timeout'));
    }, this.#messageLeft);
  }

  // A pause gives no new time: a client can cause as many as it likes
  #holdMessageTimer() {
    if (this.#messageTimer === null) return;
    const spent = Math.max(Date.now() - this.#messageStarted, 0);
    this.#messageLeft = Math.max(this.#messageLeft - spent, 0);
    this.#stopMessageTimer();
  }

  #stopMessageTimer() {
    clearTimeout(this.#messageTimer);
    this.#messageTimer = null;
  }

  #receive(data) {
    this.#bytesReceived += data.length;
    if (this.#refused || (this.#closeReceived && this.#closing)) return;
    this.#chunks.add(data);
    this.#bufferedBytes += data.length;
    if (this.#hasFrame()) this.#processFrame();
    // Frames that wait for a resume are measured then
    if (this.#paused) return;
    // Complete frames have left. The rest is one frame, within its limit by
    // the declared length unless the connection is closing
    if (this.#bufferedBytes <= this.#maxBuffer + MAX_HEADER_BYTES) return;
    this.#refuse();
    this.#refusePeer(MESSAGE_TOO_BIG, new Error(MESSAGE_TOO_BIG));
  }

  #hasFrame() {
    const bytes = this.#bufferedBytes;
    return bytes > 0 && bytes >= this.#neededBytes;
  }

  #refuse() {
    this.#refused = true;
    this.#chunks.reset();
    this.#bufferedBytes = 0;
  }

  // Refuses the frame at the head by its header, before its payload is
  // received and kept
  #admitsFrame(buffer) {
    const declared = readDeclared(buffer);
    if (!declared) return true;
    const { opcode, length } = declared;
    if (isControlOpcode(opcode)) {
      const error = controlLengthError(length);
      if (!error) return true;
      this.#refuse();
      this.#processFrameParserError(error);
      return false;
    }
    if (this.#closing || this.#fitsMessage(opcode, length)) return true;
    this.#refuse();
    return false;
  }

  #storePending(buffer) {
    this.#bufferedBytes = buffer.length;
    if (buffer.length === 0) {
      this.#chunks.reset();
      this.#neededBytes = 0;
      return;
    }
    const isLarge = buffer.buffer.byteLength > PENDING_BUFFER_BYTES;
    this.#chunks.reset(isLarge ? storedFragment(buffer) : buffer);
    this.#neededBytes = frameLength(buffer);
  }

  #processFrame() {
    let buffer = this.#chunks.join();
    // The owner may stop reading with any message. Those read together with
    // it wait too, for the limits that hold when it goes on
    while (!this.#paused) {
      const frame = readFrame(buffer);
      if (frame instanceof ParseError) {
        this.#refuse();
        return void this.#processFrameParserError(frame);
      }
      if (frame === null) {
        if (!this.#admitsFrame(buffer)) return;
        break;
      }

      buffer = buffer.subarray(frameEnd(buffer, frame));
      if (this.#fragments === null) this.#endMessage();
      // Client frames must be masked, server frames must not
      if (frame.masked === this.#isClient) {
        this.#storePending(buffer);
        const type = this.#isClient ? 'MASKED' : 'UNMASKED';
        const closeFrame = Frame.protocolErrorClose(type, this.#isClient);
        return void this.#close(closeFrame);
      }

      if (frame.masked) frame.unmaskPayload();
      if (this.#closing && !frame.isControlFrame) continue;
      if (frame.isControlFrame) {
        this.#processControlFrame(frame);
      } else {
        this.#processDataFrame(frame);
      }
    }
    this.#storePending(buffer);
    // The header of the frame that waits is still to be measured
    if (this.#paused) this.#neededBytes = 0;
    this.#beginMessage();
  }

  #processControlFrame(frame) {
    const error = controlError(frame);
    if (error) return void this.#processFrameParserError(error);
    const { opcode } = frame;
    if (opcode === OPCODES.PING) return void this.#answerPing(frame.payload);
    if (opcode === OPCODES.PONG) return void this.emit('pong', frame.payload);
    if (opcode !== OPCODES.CLOSE) return;
    this.#closeReceived = true;
    const { code, reason } = frame.getCloseDetails();
    if (this.#closing) return void this.terminate();
    this.#close(Frame.closeBuffer(code, reason, this.#isClient));
    // Server closes TCP first once close frames are exchanged, RFC 6455 7.1.1
    if (!this.#isClient) this.#end();
  }

  #processDataFrame(frame) {
    if (!this.#fitsMessage(frame.opcode, frame.payload.length)) return;
    const error = dataError(frame);
    if (error) return void this.#processFrameParserError(error);
    this.#handleDataFrame(frame);
  }

  #processFrameParserError(error) {
    const { code } = error;
    if (code === MESSAGE_TOO_BIG) return void this.#refusePeer(code, error);
    this.#failFrame(code, error);
  }

  // Closes with the close code of what the peer broke
  #failFrame(type, error) {
    this.emit('error', error);
    let close = Frame.errorClose;
    if (Frame.isProtocolErrorType(type)) close = Frame.protocolErrorClose;
    const frame = close(type, this.#isClient);
    this.#close(frame);
  }

  // Whether the message is within its limit with this frame, closes if not
  #fitsMessage(opcode, length) {
    const fragments = this.#fragments;
    const isNext = fragments !== null && opcode === OPCODES.CONTINUATION;
    if (!isNext) return this.#trackMessageSize(opcode, length);
    const size = fragments.totalSize + length + FRAGMENT_OVERHEAD_BYTES;
    return this.#trackMessageSize(fragments.opcode, size);
  }

  #trackMessageSize(opcode, size) {
    if (size <= this.#sizeLimit(opcode)) return true;
    this.#refusePeer(MESSAGE_TOO_BIG, new Error(MESSAGE_TOO_BIG));
    return false;
  }

  // Closes for a limit, told apart from what the peer or the network broke:
  // the owner may want to see who meets its limits
  #refusePeer(reason, error) {
    if (this.#closing) return;
    this.emit('refuse', { code: CLOSE_CODES[reason], reason: error.message });
    this.emit('error', error);
    this.sendClose(reason);
  }

  #failProtocol(reason) {
    this.#failFrame('COMMON', new Error(`Protocol error: ${reason}`));
  }

  #appendFragment(frame) {
    const { fin, payload } = frame;
    const fragments = this.#fragments;
    fragments.bytes += payload.length;
    fragments.totalSize += payload.length + FRAGMENT_OVERHEAD_BYTES;
    if (payload.length > 0) fragments.payloads.add(storedFragment(payload));
    if (!fin) return;
    const isBinary = fragments.opcode === OPCODES.BINARY;
    const isText = fragments.opcode === OPCODES.TEXT;
    const message = fragments.payloads.join();
    if (isText && !isUtf8(message)) {
      const error = new Error('Invalid UTF-8 in text frame');
      return void this.#failFrame('Invalid payload data', error);
    }
    this.#endMessage();
    this.emit('message', message, isBinary);
  }

  #handleDataFrame(frame) {
    const { fin, opcode, payload } = frame;
    const isContinuation = opcode === OPCODES.CONTINUATION;
    if (this.#fragments) {
      if (isContinuation) return void this.#appendFragment(frame);
      return void this.#failProtocol(UNEXPECTED_DATA_FRAME);
    }
    if (isContinuation) return void this.#failProtocol(UNEXPECTED_CONTINUATION);
    if (fin) {
      const isBinary = opcode === OPCODES.BINARY;
      return void this.emit('message', payload, isBinary);
    }
    const totalSize = payload.length + FRAGMENT_OVERHEAD_BYTES;
    if (!this.#trackMessageSize(opcode, totalSize)) return;
    const payloads = new Pieces();
    payloads.add(storedFragment(payload));
    const bytes = payload.length;
    this.#fragments = { opcode, payloads, bytes, totalSize };
  }

  send(data) {
    if (typeof data === 'string') return this.sendText(data);
    if (!ArrayBuffer.isView(data)) {
      throw new TypeError('send() accepts only string or ArrayBufferView');
    }
    const { buffer, byteOffset, byteLength } = data;
    const isBuffer = Buffer.isBuffer(data);
    const view = isBuffer ? data : Buffer.from(buffer, byteOffset, byteLength);
    return this.sendBinary(view);
  }

  // All output of the connection, in order: what follows a long message
  // waits behind its pieces
  #put(data, callback) {
    const isDirect = !this.#isPassing && data.length <= WRITE_PIECE_BYTES;
    if (isDirect) return void this.#socket.write(data, callback);
    this.#output.push({ data, callback });
    this.#outputBytes += data.length;
    if (!this.#isPassing) this.#pass();
  }

  // Passes one piece to the socket, of one long message or many short ones
  #pass() {
    const socket = this.#socket;
    const output = this.#output;
    this.#isPassing = true;
    let room = WRITE_PIECE_BYTES;
    socket.cork();
    while (output.length > 0 && room > 0) {
      const { data, callback } = output.shift();
      const isWhole = data.length <= room;
      const piece = isWhole ? data : data.subarray(0, room);
      if (!isWhole) output.unshift({ data: data.subarray(room), callback });
      room -= piece.length;
      this.#outputBytes -= piece.length;
      socket.write(piece, isWhole ? callback : undefined);
    }
    socket.write(EMPTY, (error) => {
      this.#isPassing = false;
      if (error) return void this.#dropOutput();
      if (output.length > 0) this.#pass();
      else if (this.#isEnding) socket.end();
      this.#releaseWriters();
    });
    socket.uncork();
  }

  #dropOutput() {
    this.#output = new Fifo();
    this.#outputBytes = 0;
  }

  // Once all output is with the socket
  #end() {
    if (this.#isPassing) this.#isEnding = true;
    else this.#socket.end();
  }

  // Returns false when the socket buffer is full, as stream write does
  #write(header, payload) {
    const socket = this.#socket;
    socket.cork();
    this.#put(header);
    this.#put(payload);
    socket.uncork();
    return !this.isFull;
  }

  #writeFrame(frame) {
    if (this.#isClient) frame.maskPayload();
    return this.#write(frame.header, frame.payload);
  }

  // Server frames are not masked and skip the Frame object
  sendText(message) {
    if (this.#closing) return false;
    if (this.#isClient) return this.#writeFrame(Frame.text(message));
    this.#put(encodeText(message));
    return !this.isFull;
  }

  sendBinary(buffer) {
    if (this.#closing) return false;
    if (this.#isClient) return this.#writeFrame(Frame.binary(buffer));
    return this.#write(binaryHeader(buffer.length), buffer);
  }

  // Shared by all writers waiting for the socket buffer to flush
  drain() {
    if (!this.isFull || this.#socket.destroyed) return Promise.resolve();
    return this.#writers.wait();
  }

  #releaseWriters() {
    if (!this.isFull || this.#socket.destroyed) this.#writers.release();
  }

  sendPing(payload) {
    if (this.#closing) return false;
    if (!payload) return this.#fastPing();
    this.#writeFrame(Frame.ping(payload));
    return true;
  }

  sendPong(payload) {
    if (!payload?.length) return this.#fastPong();
    this.#writeFrame(Frame.pong(payload));
    return true;
  }

  // Pings that arrive while the socket still sends share one pong, for the
  // last of them, as RFC 6455 5.5.3 permits. A queued pong costs far more
  // than its bytes, so its high water mark would not bound them
  #answerPing(payload) {
    const socket = this.#socket;
    // The socket keeps it until the peer reads, not what it was read with
    const own = copyOf(payload);
    const isWaiting = this.#lastPing !== null;
    if (!isWaiting && this.unsentBytes === 0) {
      return void this.sendPong(own);
    }
    this.#lastPing = own;
    if (isWaiting || socket.writableEnded) return;
    // Called when all that was written before has left
    this.#put(EMPTY, () => {
      const last = this.#lastPing;
      this.#lastPing = null;
      if (!socket.destroyed && !socket.writableEnded) this.sendPong(last);
    });
  }

  #fastPing() {
    const buffer = this.#isClient ? Frame.emptyClientPingBuffer() : EMPTY_PING;
    this.#put(buffer);
    return !this.isFull;
  }

  #fastPong() {
    const buffer = this.#isClient ? Frame.emptyClientPongBuffer() : EMPTY_PONG;
    this.#put(buffer);
    return !this.isFull;
  }

  #close(frameBuffer) {
    if (this.#closing) return;
    this.#put(frameBuffer);
    this.#beginClosing();
  }

  #beginClosing() {
    this.#closing = true;
    this.#endMessage();
    this.#closeTimer = setTimeout(() => {
      this.#end();
      setTimeout(() => {
        this.#socket.destroy();
      }, DESTROY_DELAY_MS);
    }, this.#closeTimeout);
  }

  sendClose(reason = 'Normal closure', code) {
    const known = Object.hasOwn(CLOSE_CODES, reason);
    const status = known ? CLOSE_CODES[reason] : code;
    const frame = Frame.closeBuffer(status, reason, this.#isClient);
    this.#close(frame);
  }

  terminate() {
    clearTimeout(this.#closeTimer);
    this.#closeTimer = null;
    if (!this.#socket.destroyed) this.#socket.destroy();
  }
}

module.exports = {
  Connection,
  CLOSE_TIMEOUT,
  MESSAGE_TIMEOUT_MS,
  MESSAGE_PROGRESS_BYTES,
};
