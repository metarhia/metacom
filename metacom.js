'use strict';

const { Metacom } = require('./lib/metacom.js');
const { MetacomProxy } = require('./lib/proxy.js');
const { MetacomRouter } = require('./lib/router.js');
const { MetacomPeer } = require('./lib/peer.js');
const rtcBridge = require('./lib/rtc-bridge.js');
const { ClientRtcBridgeTransport, MetacomRtcBridge } = rtcBridge;
const server = require('./lib/server.js');
const { Server, Client, Context, Session, createProxy } = server;
const { matchDomain, Listener } = require('./lib/listener.js');
const transport = require('./lib/transport.js');
const { ServerTransport, buildHeaders, isApiPath } = transport;
const { registerTransport, getTransport, allTransports } = transport;
const { ServerWsTransport, ServerHttpTransport } = transport;
const { ServerEventTransport } = transport;
const client = require('./lib/client.js');
const { ClientTransport, ClientWsTransport, ClientHttpTransport } = client;
const { ClientEventTransport, ClientRtcTransport, TRANSPORTS } = client;
const { RtcConnection, retireRtcGeneration } = require('./lib/rtc.js');
const { RtcChannelEndpoint } = require('./lib/rtc-channel.js');
const streams = require('./lib/streams.js');
const { StreamQuota, MetaReadable, MetaWritable, isStreamMeta } = streams;
const utils = require('./lib/utils.js');
const { startInterval, parseMethod, encodeEvent, emitError } = utils;
const { MetacomError, isMetacomError } = utils;
const { chunkEncode, chunkDecode } = require('./lib/chunks-node.js');
const ws = require('./lib/websocket/ws.js');

module.exports = {
  Metacom,
  MetacomProxy,
  MetacomRouter,
  MetacomPeer,
  ClientRtcBridgeTransport,
  MetacomRtcBridge,
  MetacomError,
  isMetacomError,
  Server,
  Listener,
  matchDomain,
  Client,
  Context,
  Session,
  createProxy,
  ClientTransport,
  ServerTransport,
  buildHeaders,
  isApiPath,
  registerTransport,
  getTransport,
  allTransports,
  ClientWsTransport,
  ServerWsTransport,
  ClientHttpTransport,
  ServerHttpTransport,
  ClientEventTransport,
  ClientRtcTransport,
  RtcConnection,
  retireRtcGeneration,
  RtcChannelEndpoint,
  ServerEventTransport,
  TRANSPORTS,
  StreamQuota,
  MetaReadable,
  MetaWritable,
  isStreamMeta,
  startInterval,
  parseMethod,
  encodeEvent,
  emitError,
  chunkEncode,
  chunkDecode,
  ...ws,
};
