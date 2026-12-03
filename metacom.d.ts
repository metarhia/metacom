import type { RemoteInfo, Socket as DgramSocket } from 'node:dgram';
import { EventEmitter } from 'node:events';
import {
  IncomingMessage,
  Server as HttpServer,
  ServerResponse,
} from 'node:http';
import type { Http2ServerRequest, Http2ServerResponse } from 'node:http2';
import { Server as HttpsServer } from 'node:https';
import { Socket } from 'node:net';
import type { SecureContext } from 'node:tls';
import { Writable } from 'node:stream';
import { Emitter } from 'metautil';

export class MetacomError extends Error {
  code: number | string;
  constructor(
    error: { message: string; code: number | string },
    options?: ErrorOptions,
  );
}

// Whether the code, one of text such as 'ETIMEOUT' or 'EPROTECTION', and the
// message of an error are ones Metacom writes itself: the message can be shown
// to a client. True also for such an error of another thread or server, if it
// kept its code: a server answers a thrown 'ETIMEOUT' with the code 408.
// MetacomError does not tell: a reply with any message makes one
export function isMetacomError(error: unknown): boolean;

// Inbound streams of one peer that no handler claimed yet: how many are
// open and how many bytes they hold, each its id, its name and 256 bytes,
// and 256 more for each chunk besides its own. A new one past either bound is
// refused with 429, a chunk past maxBytes fails its stream
export class StreamQuota {
  streams: number;
  bytes: number;
  maxStreams: number;
  // The lower one of both limits while the peer is not known
  readonly maxBytes: number;
  // Defaults: 4096 streams, 64 MiB and 4 MiB. isKnown is asked for each use,
  // without it the peer is known
  constructor(options?: UnclaimedStreamOptions, isKnown?: () => boolean);
  // Whether a new stream with this id and name fits
  accepts(id: string, name: string): boolean;
}

// Bounds of the inbound streams that no one claimed yet: those a client opens
// on a server, a server on its client, or an RTC peer on the other. A stream
// a client expects with createReadable() does not count
export interface UnclaimedStreamOptions {
  // 4096 by default
  maxUnclaimedStreams?: number;
  // 64 MiB by default
  maxUnclaimedBytes?: number;
  // The same while the peer is not known, 4 MiB by default. A server knows a
  // client by its application session or by an endpoint session whose client
  // key `trusted` or `verify` accepted, an end of a WebRTC link its peer by
  // such an endpoint session
  maxInitialUnclaimedBytes?: number;
}

export interface ReadableOptions {
  highWaterMark?: number;
  // Called by terminate()
  cancel?: (readable: MetaReadable) => void | Promise<void>;
  // The stream counts against it until claim()
  quota?: StreamQuota;
  // With a quota, terminate after this many ms without a claim or a chunk.
  timeout?: number;
}

export class MetaReadable extends Emitter {
  id: string;
  name: string;
  size: number;
  queue: Array<ArrayBufferView>;
  streaming: boolean;
  status: string;
  bytesRead: number;
  highWaterMark: number;
  // A handler took the stream with getStream()
  readonly claimed: boolean;
  // Chunks that wait for the reader to take what is queued
  readonly waiting: number;
  constructor(
    id: string,
    name: string,
    size: number,
    options?: ReadableOptions,
  );
  claim(): void;
  push(data: ArrayBufferView): Promise<ArrayBufferView>;
  finalize(writable: Writable): Promise<void>;
  pipe(writable: Writable): Writable;
  toBlob(type?: string): Promise<Blob>;
  close(): Promise<void>;
  // A failed cancellation is reported through 'error'.
  terminate(): Promise<void>;
  read(): Promise<ArrayBufferView | null>;
  [Symbol.asyncIterator](): AsyncIterableIterator<ArrayBufferView>;
}

export interface Transport {
  send(obj: object): void;
  write(data: string | ArrayBufferView): boolean | void;
  drain?(): Promise<void>;
}

export interface MetacomPacket {
  type: string;
  id?: string;
  method?: string;
  args?: object;
  name?: string;
  data?: unknown;
  result?: unknown;
  error?: { message: string; code: number };
  status?: 'end' | 'terminate';
  size?: number;
}

export class MetaWritable extends Emitter {
  id: string;
  name: string;
  size: number;
  transport: Transport;
  constructor(id: string, name: string, size: number, transport: Transport);
  write(data: ArrayBufferView): boolean;
  drain(): Promise<void>;
  removeListener(event: EventName, listener: (data: unknown) => void): this;
  end(): void;
  // A failed termination notice is reported through 'error'.
  terminate(): void;
}

export interface BlobUploader {
  id: string;
  upload(): Promise<void>;
}

export interface TransportCapabilities {
  duplex: boolean;
  streams: boolean;
  events: boolean;
}

export interface TransportAdapter {
  Client: typeof ClientTransport;
  Server: (new (...args: unknown[]) => ServerTransport) & {
    capabilities: TransportCapabilities;
  };
  capabilities: TransportCapabilities;
  attach?: (
    server: Server,
    options: TransportAttachOptions,
    onConnection: (transport: ServerTransport) => void,
  ) => unknown;
}

export interface TransportAttachOptions {
  headers: Record<string, string>;
  generateId?: () => string;
  maxBodySize?: number;
  maxMessageSize?: number;
  path?: string;
  verifyClient?: (info: { req: IncomingMessage }) => boolean;
}

export function registerTransport(
  name: string,
  adapter: TransportAdapter,
): void;
export function getTransport(name: string): TransportAdapter;
export function allTransports(): IterableIterator<[string, TransportAdapter]>;

export class ClientTransport extends Emitter {
  url: string;
  active: boolean;
  constructor(url: string);
  static create(url: string): ClientTransport;
  open(options?: MetacomOptions): Promise<void>;
  close(): void;
  send(obj: object): void;
  write(data: string | ArrayBufferView): boolean | void;
  drain(): Promise<void>;
  announce(id: string): void;
  online(): void;
  offline(): void;
}

export class ClientWsTransport extends ClientTransport {}

export class ClientHttpTransport extends ClientTransport {}

export interface RtcSignal {
  protocol: 'metacom:rtc';
  version: 1;
  source: string;
  target: string;
  generation: string;
  description?: RTCSessionDescriptionInit;
  candidate?: RTCIceCandidateInit;
  media?: Record<string, string>;
}

export interface RtcMediaSlot {
  slot: string;
  kind: 'audio' | 'video';
}

export interface RtcTrackEvent {
  slot: string;
  track: MediaStreamTrack;
}

export interface RtcSignaling {
  send(message: RtcSignal): void | Promise<void>;
  subscribe(listener: (message: RtcSignal) => void): () => void;
}

export interface RtcChannelOptions {
  maxMessageBytes?: number;
  maxQueueBytes?: number;
  highWaterBytes?: number;
  maxFragments?: number;
  assemblyTimeout?: number;
  maxMessageSize?: number;
}

export interface RtcOptions extends RtcChannelOptions {
  localId: string;
  peerId: string;
  role: 'offerer' | 'answerer';
  configuration?: RTCConfiguration;
  signaling: RtcSignaling;
  handshakeTimeout?: number;
}

export interface RtcOpenOptions extends RtcOptions {
  media?: RtcMediaSlot[];
  codecs?: {
    audio?: string[];
    video?: string[];
  };
}

export class RtcConnection extends Emitter {
  readonly peerConnection: RTCPeerConnection | null;
  open(options: RtcOpenOptions): Promise<RTCDataChannel>;
  setTrack(slot: string, track: MediaStreamTrack | null): Promise<void>;
  sender(slot: string): RTCRtpSender | null;
  receiver(slot: string): RTCRtpReceiver | null;
  close(): void;
  on(event: 'track', listener: (event: RtcTrackEvent) => void): void;
  on(event: PropertyKey, listener: (data: unknown) => void): void;
}

export class RtcChannelEndpoint extends Emitter {
  readonly closed: boolean;
  constructor(channel: RTCDataChannel, options?: RtcChannelOptions);
  write(data: string | ArrayBuffer | ArrayBufferView): boolean;
  drain(): Promise<void>;
  close(error?: Error | null): void;
}

export class ClientRtcTransport extends ClientTransport {}

export class ClientEventTransport extends ClientTransport {
  static instance: ClientEventTransport | null;
  static getInstance(url: string): ClientEventTransport;
}

export declare const TRANSPORTS: {
  ws: typeof ClientWsTransport;
  http: typeof ClientHttpTransport;
  event: typeof ClientEventTransport;
  webrtc: typeof ClientRtcTransport;
  [name: string]: typeof ClientTransport;
};

export function isApiPath(url: string): boolean;

export function buildHeaders(
  cors?: { origin?: string } | null,
): Record<string, string>;

export class Metacom extends Emitter {
  static connections: Set<Metacom>;
  static isOnline: boolean;
  static online(): void;
  static offline(): void;
  static initialize(): void;
  static create(url: string, options?: MetacomOptions): Metacom;
  static connect(url: string, options?: MetacomOptions): Promise<Metacom>;
  static transport: typeof TRANSPORTS;

  url: string;
  api: Record<string, Emitter>;
  readonly active: boolean;

  constructor(
    url: string,
    transport: ClientTransport,
    options?: MetacomOptions,
  );
  open(): Promise<void>;
  close(): void;
  load(...units: Array<string>): Promise<void>;
  getStream(id: string): MetaReadable;
  createStream(name: string, size: number): MetaWritable;
  createReadable(): MetaReadable;
  createBlobUploader(blob: Blob): BlobUploader;
  send(obj: object): void;
  write(data: string | ArrayBufferView): boolean | void;
  drain(): Promise<void>;
  setProxy(proxy: PacketProxy | null): void;
  deliver(data: string, timeout?: number): boolean;
}

export interface PacketProxy {
  packet(packet: MetacomPacket, data: string): void;
  binary(id: string, data: Uint8Array): void;
}

export interface MetacomOptions {
  rtc?: RtcOptions;
  bridge?: RtcBridgeOptions;
  transport?: string;
  callTimeout?: number;
  reconnectTimeout?: number;
  queueSize?: number;
  generateId?: () => string;
  restore?: (metacom: Metacom) => Promise<void>;
  worker?: ServiceWorker;
  container?: ServiceWorkerContainer;
  pingInterval?: number;
  pongTimeout?: number;
  handshakeTimeout?: number;
}

export interface MetacomProxyOptions extends MetacomOptions {
  url?: string;
  sweepInterval?: number;
}

export interface RouterClient extends Emitter {
  readonly id: string;
  emit(name: EventName, data?: unknown): Promise<void>;
  getStream(id: string): MetaReadable;
  createStream(name: string, size: number, id?: string): MetaWritable;
}

export interface ProxyContext {
  server: Metacom | null;
  client: RouterClient;
  peerId: string;
  emit(name: string, data?: unknown): void;
  broadcast(name: string, data?: unknown): void;
  getStream(id: string): MetaReadable;
  createStream(name: string, size: number, id?: string): MetaWritable;
}

export type ProxyHandler = (
  args: any,
  context: ProxyContext,
) => Promise<unknown> | unknown;

export class MetacomProxy extends MetacomRouter {
  readonly server: Metacom;
  constructor(options?: MetacomProxyOptions);
}

export interface RouterOptions extends MetacomProxyOptions {
  upstream?: Metacom;
  localStreams?: boolean;
  getClients?: () => Promise<Array<{ id: string }> | null>;
}

export class MetacomRouter extends Emitter {
  readonly instance: string;
  readonly server: Metacom | null;
  readonly active: boolean;
  constructor(options: RouterOptions);
  open(): Promise<void>;
  close(): void;
  register(unit: string, methods: Record<string, ProxyHandler>): void;
  broadcast(name: string, data?: unknown): void;
  attach(
    port: MessagePort,
    options?: {
      id?: string;
      clientId?: string;
      callTimeout?: number;
    },
  ): void;
  detach(id: string): void;
  port(id: string): MessagePort | undefined;
  receive(port: MessagePort, data: unknown): void;
}

export interface PeerOptions {
  rtc: RtcOptions | RtcOptions[];
  upstream?: Metacom;
  callTimeout?: number;
  reconnectTimeout?: number;
}

export interface PeerPortLike {
  postMessage(message: unknown): void;
  addEventListener(name: string, listener: (event: any) => void): void;
  removeEventListener(name: string, listener: (event: any) => void): void;
  start?(): void;
  close?(): void;
}

export interface PeerPortOptions {
  port: PeerPortLike;
  callTimeout?: number;
}

export interface PeerPortContext {
  peer: MetacomPeer;
}

export type PeerPortHandler = (
  args: any,
  context: PeerPortContext,
) => unknown | Promise<unknown>;

export interface PeerCallOptions {
  timeout?: number;
}

export class MetacomPeer extends Emitter {
  readonly active: boolean;
  constructor(options: PeerOptions | PeerPortOptions);
  register(
    unit: string,
    methods: Record<string, ProxyHandler | PeerPortHandler>,
  ): void;
  open(): Promise<void>;
  close(): void;
  broadcast(name: string, data?: unknown): void;
  call(
    unit: string,
    name: string,
    args?: unknown,
    options?: PeerCallOptions,
  ): Promise<any>;
  send(unit: string, event: string, data?: unknown): void;
  subscribe(unit: string, event: string, handler: (data: any) => void): void;
  unsubscribe(unit: string, event: string, handler: (data: any) => void): void;
}

export interface RtcBridgeRequest {
  protocol: 'metacom:rtc-bridge';
  version: 1;
  generation: string;
  peerId: string;
  localId: string;
  kind: 'attach';
}

export interface RtcBridgeOptions {
  peerId: string;
  authorize(
    client: ClientInfo,
    request: RtcBridgeRequest,
  ): boolean | Promise<boolean>;
  handshakeTimeout?: number;
  pingInterval?: number;
  pongTimeout?: number;
}

export interface ClientInfo {
  id: string;
  url: string;
}

export interface RtcBridgeOwnerOptions extends RtcOptions {
  pingInterval?: number;
  pongTimeout?: number;
}

export class ClientRtcBridgeTransport extends ClientTransport {}

export class MetacomRtcBridge {
  readonly ready: Promise<void>;
  readonly closed: boolean;
  static attach(
    worker: ServiceWorker,
    options: RtcBridgeOwnerOptions,
  ): MetacomRtcBridge;
  constructor(worker: ServiceWorker, options: RtcBridgeOwnerOptions);
  close(error?: Error): void;
}

export class ServerTransport extends Emitter {
  source: string;
  constructor(source: string);
  close(): void;
  getCookies(): Record<string, string>;
  sendSessionCookie(token: string): void;
  removeSessionCookie(): void;
  drain(): Promise<void>;
  error(code?: number | string, options?: ErrorOptions): void;
  send(obj: object, code?: number): void;
  write(data: string | Buffer, code?: number): boolean | void;
}

export class ServerHttpTransport extends ServerTransport {
  static capabilities: TransportCapabilities;
  req: IncomingMessage;
  res: ServerResponse;
  headers: Record<string, string>;
  constructor(
    req: IncomingMessage,
    res: ServerResponse,
    options?: TransportOptions,
  );
  receive(): Promise<void>;
  write(data: string | Buffer, httpCode?: number): void;
  options(): void;
  getCookies(): Record<string, string>;
  sendSessionCookie(token: string): void;
  removeSessionCookie(): void;
}

export class ServerWsTransport extends ServerTransport {
  static capabilities: TransportCapabilities;
  connection: Connection;
  constructor(req: IncomingMessage, connection: Connection);
  write(data: string | Buffer): boolean;
}

export class ServerEventTransport extends ServerTransport {
  static capabilities: TransportCapabilities;
  port: MessagePort;
  constructor(port: MessagePort);
  write(data: string | Buffer): void;
}

export interface ApplicationContext {
  console: Console;
  auth?: Auth;
  static?: {
    constructor: { name: string };
    serve(path: string, transport: Transport): void;
  };
  getMethod?(unit: string, version: string, methodName: string): object | null;
}

export type ServerHandler = (
  args: any,
  context: Context,
) => Promise<unknown> | unknown;

export interface ServerRequest {
  req: IncomingMessage;
  res: ServerResponse;
}

export interface Options {
  host: string;
  port: number;
  kind?: 'server' | 'balancer';
  protocol?: string;
  ports?: Array<number>;
  cors?: { origin: string };
  nagle?: boolean;
  key?: string;
  cert?: string;
  SNICallback?: (
    servername: string,
    callback: (error: Error | null, context?: object) => void,
  ) => void;
  timeouts?: { bind: number };
  retry?: number;
  websocketPath?: string;
  generateId?: () => string;
  maxBodySize?: number;
  maxMessageSize?: number;
}

export interface ErrorOptions {
  id?: string;
  error?: Error;
}

export interface TransportOptions {
  headers?: Record<string, string>;
  maxBodySize?: number;
  generateId?: () => string;
}

export interface Auth {
  generateToken(): string;
  saveSession(token: string, data: object): Promise<void>;
  createSession(token: string, data: object, fields?: object): Promise<void>;
  readSession(token: string): Promise<object | null>;
  deleteSession(token: string): Promise<void>;
  registerUser(login: string, password: string): Promise<object>;
  getUser(login: string): Promise<object>;
}

export type EventName = PropertyKey;

export class Client extends Emitter {
  source: string;
  session: Session | null;
  streams: Map<string, MetaReadable | MetaWritable>;
  constructor(
    transport: ServerTransport,
    context: ApplicationContext,
    options?: { generateId?: () => string },
  );
  error(code: number, options?: ErrorOptions): void;
  send(obj: object, options?: { code?: number; method?: string }): void;
  createContext(): Context;
  emit(name: EventName, data: unknown): Promise<void>;
  sendEvent(name: string, data?: unknown): void;
  getStream(id: string): MetaReadable | MetaWritable;
  createStream(name: string, size: number, id?: string): MetaWritable;
  initializeSession(token: string, data?: object): boolean;
  finalizeSession(): boolean;
  startSession(token: string, data?: object): boolean;
  restoreSession(token: string): boolean;
  close(): void;
  destroy(): void;
}

export type ListenerTransport = 'tcp' | 'udp';

export type ListenerProtocol =
  'h2' | 'http/1.1' | 'stun.turn' | 'stun.nat-discovery';

export interface ListenerEndpoint {
  port: number;
  transport: ListenerTransport;
  address: string;
}

export interface ListenerConnectionInfo {
  port: number;
  transport: 'tcp';
  tls: boolean;
  servername: string;
  alpn: string;
  remote: {
    address: string;
    port: number;
  };
}

export interface ListenerProvider {
  connection?(socket: Socket, info: ListenerConnectionInfo): void;
  datagram?(buffer: Buffer, remote: RemoteInfo, socket: DgramSocket): void;
}

export interface ListenerHttp2Handler {
  request?(request: Http2ServerRequest, response: Http2ServerResponse): void;
}

export interface ListenerHandlers {
  h2?:
    | ((request: Http2ServerRequest, response: Http2ServerResponse) => void)
    | ListenerHttp2Handler
    | Server;
  'http/1.1'?: HttpServer | ListenerProvider | Server;
  'stun.turn'?: ListenerProvider;
  'stun.nat-discovery'?: ListenerProvider;
}

export interface ListenerTimeouts {
  bind?: number;
  request?: number;
}

export interface ListenerOptions {
  host?: string;
  ports: number[];
  transports?: ListenerTransport[];
  protocols?: ListenerProtocol[];
  tls?: boolean;
  secureContext?: (servername: string) => SecureContext | null;
  domains?: string[];
  handlers?: ListenerHandlers;
  nagle?: boolean;
  timeouts?: ListenerTimeouts;
  console?: Console;
}

export class Listener {
  ports: ListenerEndpoint[];
  constructor(options: ListenerOptions);
  listen(): Promise<void>;
  close(): Promise<void>;
}

export function matchDomain(
  patterns: readonly string[] | null | undefined,
  name: string,
): boolean;

export class Server extends Emitter {
  httpServer: HttpServer | HttpsServer;
  wsServer: WebsocketServer | null;
  constructor(context: ApplicationContext, options: Options);
  register(
    unit: string,
    methods: Record<string, ServerHandler>,
    options?: { access?: string },
  ): void;
  listen(): Promise<Server>;
  close(): Promise<void>;
  on(name: 'request', listener: (request: ServerRequest) => void): void;
  on(name: string, listener: (...args: any[]) => void): void;
}

export interface State {
  [key: string]: unknown;
}

export class Session {
  token: string;
  state: State;
  constructor(token: string, data: State, context: ApplicationContext);
}

export class Context {
  client: Client;
  uuid: string;
  state: Record<string, unknown>;
  session: Session | null;
  constructor(client: Client);
}

export interface CallPacket {
  type: 'call';
  id: string;
  method: string;
  args: object;
}

export interface StreamPacket {
  type: 'stream';
  id: string;
  name?: string;
  size?: number;
  status?: 'end' | 'terminate';
}

export function createProxy<T extends object>(
  data: T,
  save?: (data: T) => void,
): T;

export function chunkEncode(id: string, payload: Uint8Array): Uint8Array;
export function chunkDecode(chunk: Uint8Array): {
  id: string;
  payload: Uint8Array;
};

export interface MethodName {
  unit: string;
  version: string;
  name: string;
}

export function parseMethod(method: string): MethodName;
export function isStreamMeta(name: unknown, size: unknown): boolean;
export function startInterval(
  listener: () => void,
  interval: number,
): ReturnType<typeof setInterval>;
export function encodeEvent(name: string, data?: unknown): string;
export function emitError(emitter: Emitter, error: Error): void;
export function retireRtcGeneration(
  retired: Set<string>,
  generation: string,
): void;

export declare const MAGIC: string;
export declare const CLOSE_TIMEOUT: number;

export declare const OPCODES: {
  readonly CONTINUATION: 0x00;
  readonly TEXT: 0x01;
  readonly BINARY: 0x02;
  readonly CLOSE: 0x08;
  readonly PING: 0x09;
  readonly PONG: 0x0a;
};

export declare const CLOSE_CODES: {
  readonly 'Normal closure': 1000;
  readonly 'Going away': 1001;
  readonly 'Protocol error': 1002;
  readonly 'Unsupported data': 1003;
  readonly 'Invalid payload data': 1007;
  readonly 'Policy violation': 1008;
  readonly 'Message too big': 1009;
  readonly 'Mandatory extension': 1010;
  readonly 'Internal error': 1011;
};

export interface VerifyClientInfo {
  req: IncomingMessage;
  socket: Socket;
  head: Buffer;
}

export interface WebsocketServerOptions {
  server: HttpServer | HttpsServer;
  pingInterval?: number;
  maxBuffer?: number;
  closeTimeout?: number;
  // Milliseconds in which a message that has begun has to end or to bring
  // 64 KiB more, 30000 by default
  messageTimeout?: number;
  path?: string;
  verifyClient?: (info: VerifyClientInfo) => boolean;
}

export declare class WebsocketServer extends EventEmitter {
  constructor(options: WebsocketServerOptions);

  on(
    event: 'connection',
    listener: (ws: Connection, req: IncomingMessage) => void,
  ): this;

  on(event: 'error', listener: (error: Error) => void): this;
  on(event: 'close', listener: () => void): this;
  on(event: string | symbol, listener: (...args: unknown[]) => void): this;
}

export interface ConnectionOptions {
  isClient?: boolean;
  maxBuffer?: number;
  closeTimeout?: number;
  // Milliseconds in which a message that has begun has to end or to bring
  // 64 KiB more, 30000 by default
  messageTimeout?: number;
}

export interface Result<T> {
  readonly value: T | null;
  readonly error: Error | null;
  readonly ok: boolean;
}

export interface CloseDetails {
  code: number | null;
  reason: string;
}

export interface ParsedFrame {
  frame: Frame;
  bytesUsed: number;
}

export declare class Frame {
  fin: boolean;
  rsv: number;
  opcode: number;
  masked: boolean;
  payload: Buffer;
  mask: Buffer | null;
  constructor(
    fin: boolean,
    opcode: number,
    masked: boolean,
    payload: Buffer,
    mask?: Buffer | null,
    rsv?: number,
  );
  static text(message: string, fin?: boolean, masked?: boolean): Frame;
  static binary(
    buffer: Buffer | ArrayBufferView,
    fin?: boolean,
    masked?: boolean,
  ): Frame;
  static ping(payload?: Buffer | string): Frame;
  static pong(payload?: Buffer | string): Frame;
  static emptyClientPingBuffer(): Buffer;
  static emptyClientPongBuffer(): Buffer;
  static closeBuffer(
    code?: number | null,
    reason?: string,
    isClient?: boolean,
  ): Buffer;
  static errorClose(type: string, isClient?: boolean): Buffer;
  static protocolErrorClose(type: string, isClient?: boolean): Buffer;
  static isProtocolErrorType(type: string): boolean;
  static close(code?: number | null, reason?: string): Frame;
  unmaskPayload(): void;
  maskPayload(): void;
  toString(): string | null;
  getCloseDetails(): CloseDetails;
  get header(): Buffer;
  toBuffer(): Buffer;
  get isControlFrame(): boolean;
}

export declare class ParseError extends Error {
  code: string;
  constructor(code: string, message: string);
}

export declare function parse(buffer: Buffer): Result<ParsedFrame | null>;
export declare function frameLength(buffer: Buffer): number;
export declare function checkControl(frame: Frame): Result<boolean>;
export declare function checkData(frame: Frame): Result<boolean>;

export declare class Connection extends EventEmitter {
  constructor(socket: Socket, head: Buffer | null, options?: ConnectionOptions);

  send(data: string | ArrayBufferView): boolean;
  sendText(message: string): boolean;
  sendBinary(buffer: Buffer): boolean;
  sendPing(payload?: Buffer | string): boolean;
  sendPong(payload?: Buffer | string): boolean;
  sendClose(reason?: string, code?: number): void;
  drain(): Promise<void>;
  terminate(): void;
  // All that was read from the peer, parts of an unfinished frame included
  readonly bytesReceived: number;
  // Bytes a message may have, asked when a frame of one arrives
  limitMessages(limit: (isBinary: boolean) => number): void;

  on(
    event: 'message',
    listener: (data: Buffer, isBinary: boolean) => void,
  ): this;
  on(event: 'error', listener: (error: Error) => void): this;
  on(event: 'close', listener: () => void): this;
  on(event: 'pong', listener: (payload: Buffer) => void): this;
  // Before the error of a connection closed for a limit, with 1008 or 1009
  on(
    event: 'refuse',
    listener: (refusal: { code: number; reason: string }) => void,
  ): this;
}
