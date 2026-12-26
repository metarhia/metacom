'use strict';

const { ClientTransport } = require('../../lib/client.js');

// Client transport without a peer: keeps the packets written to it
class RecordingTransport extends ClientTransport {
  static last = null;
  sent = [];

  constructor(url) {
    super(url);
    RecordingTransport.last = this;
  }

  async open() {
    this.active = true;
    this.emit('open');
  }

  close() {
    if (!this.active) return;
    this.active = false;
    this.emit('close');
  }

  write(data) {
    if (!this.active) throw new Error('Not connected');
    this.sent.push(JSON.parse(data));
  }

  reply(packet) {
    this.emit('message', JSON.stringify(packet));
  }

  ofType(type) {
    return this.sent.filter((packet) => packet.type === type);
  }
}

module.exports = { RecordingTransport };
