import type { RemoteInfo, Socket as DgramSocket } from 'node:dgram';
import { EventEmitter } from 'node:events';
import {
  IncomingMessage,
  Server as HttpServer,
  ServerResponse,
} from 'node:http';
import type { Http2ServerRequest, Http2ServerResponse } from 'node:http2';
import { Server as HttpsServer } from 'node:https';
import { BlockList, Socket } from 'node:net';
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

// Options of a call: `api[unit][name](args, options)` and `peer.call`.
// `timeout` (ms, integer 0..2147483647, else TypeError) defaults to
// `callTimeout`; `0` starts no timer and needs a `signal`, so a call without
// a timer always has an owner who can end it.
// An abort rejects the call with `signal.reason` and cancels it on the callee.
export interface CallOptions {
  signal?: AbortSignal;
  timeout?: number;
}

export interface RemoteCallOptions extends CallOptions {
  // Ids of the uploads the call reads. A worker sends them to the server
  // before the call, or fails all of them with it. They end with their
  // connection, so offline such a call is rejected with 503, never queued
  streams?: string[];
}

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

// Facts about the protection of one connection, never a trust judgement.
// Frozen and JSON-safe, replaced as a whole when a fact changes

export interface ProtectionHop {
  link:
    | 'websocket'
    | 'http'
    | 'webrtc'
    | 'service-worker'
    | 'rtc-bridge'
    | 'port'
    // Nothing is known about it: described as an unencrypted network hop
    | 'unknown';
  // False for a hop inside the process or the origin
  network: boolean;
  encryption: 'none' | 'tls' | 'dtls';
  // certificate: the platform accepted the TLS certificate for the name,
  // in a browser also one the user made an exception for;
  // fingerprint: the DTLS certificate matches the signaled fingerprint;
  // verified: both fingerprints are bound into an established endpoint
  // session whose peer key was verified
  authenticated: 'none' | 'certificate' | 'fingerprint' | 'verified';
  // URL host[:port], SNI of the accepted socket, or the RTC peer id
  name: string;
  // From the URL or the socket address, never from what the remote says
  loopback: boolean;
  // Selected ICE pair of a WebRTC hop, empty for other hops
  route: 'direct' | 'relay' | 'unknown' | '';
  // Certificate fingerprints from the descriptions, 'sha-256 AB:CD:..'
  fingerprints: { local: string; remote: string } | null;
  // Accepted socket of a server hop
  remote: { address: string; port: number } | null;
}

export interface EndpointPeer {
  fingerprint: string;
  algorithm: 'Ed25519' | 'ECDSA-P256';
  verified: boolean;
  credential: unknown;
}

// Endpoint session of the path, 'off' until one is negotiated
export interface EndpointState {
  state: 'off' | 'pending' | 'established' | 'unavailable' | 'failed';
  code:
    | ''
    | 'EPROTECTION'
    | 'EUNTRUSTED'
    | 'EHANDSHAKE'
    | 'ERECORD'
    | 'EUNENCRYPTED';
  role: 'initiator' | 'responder' | '';
  sealing: 'selected' | 'all' | '';
  peer: EndpointPeer | null;
  audience: string;
  binding: 'dtls' | 'none';
  id: string;
}

// Endpoint session policy. The initiator (a client) says hello, the
// responder (a server or an RTC host) answers. Fields are checked when the
// policy is given and a wrong one is a TypeError
export interface ProtectionPolicy {
  // required: an unencrypted network hop is refused with EUNENCRYPTED
  encryption?: 'optional' | 'required';
  // required: all traffic waits for an established session, and a failure
  // closes the connection with no reconnect until open() is called;
  // auto: answer a hello (responder), negotiate when needed (initiator)
  session?: 'off' | 'auto' | 'required';
  // Key of this endpoint, or a function asked at every handshake
  identity?: EndpointIdentity | EndpointIdentitySource | null;
  // Accepted peer keys: CryptoKeys or 'sha-256:<hex>' of their SPKI
  trusted?: ReadonlyArray<string | CryptoKey>;
  // Called after trusted accepted the key or when trusted is empty: only
  // true accepts, a throw or anything else rejects with EUNTRUSTED
  verify?: (peer: EndpointKey) => boolean | Promise<boolean>;
  // Responder: the initiator must present a key that is accepted
  requireKey?: boolean;
  // Responder: audiences this endpoint answers for, any when empty
  names?: ReadonlyArray<string>;
  // Handshake timeout in milliseconds, 10000 by default
  timeout?: number;
  // Traffic that is sealed in the endpoint session or refused with
  // EPROTECTION: 'unit' or 'unit/name' of calls and events, '*' for all
  // traffic (sealing 'all'). A responder may give a predicate of
  // 'unit/name' that protects every name it does not answer false for.
  // An initiator that selects traffic starts a session under 'auto'
  protect?: ReadonlyArray<string> | '*' | ProtectPredicate;
}

export type ProtectPredicate = (name: string) => boolean;

// Stream option: sealed in the endpoint session, or EPROTECTION when no
// session can carry it; a tab marks it protected for its worker
export interface StreamProtection {
  protect?: boolean;
}

export type EndpointIdentitySource = () =>
  EndpointIdentity | null | Promise<EndpointIdentity | null>;

// Ed25519 or ECDSA P-256 key with exactly one of privateKey and sign.
// sign receives only 'metacom/1 initiator' or 'metacom/1 responder'
// followed by a 32-byte transcript hash and returns a 64-byte signature.
// A privateKey is matched to publicKey before the first connection: open()
// and listen() reject a mismatched pair with TypeError
export type EndpointIdentity =
  | {
      publicKey: CryptoKey;
      privateKey: CryptoKey;
      sign?: undefined;
      // JSON shown to the peer, at most 64 KiB and 1000 nested levels
      credential?: unknown;
    }
  | {
      publicKey: CryptoKey;
      privateKey?: undefined;
      sign: (
        data: Uint8Array<ArrayBuffer>,
      ) =>
        ArrayBuffer | ArrayBufferView | Promise<ArrayBuffer | ArrayBufferView>;
      credential?: unknown;
    };

// Peer key as verify sees it, frozen
export interface EndpointKey {
  key: CryptoKey;
  fingerprint: string;
  algorithm: 'Ed25519' | 'ECDSA-P256';
  credential: unknown;
  audience: string;
  binding: string;
  role: 'initiator' | 'responder';
}

export interface Protection {
  version: 1;
  // From this side outward, as far as known
  hops: ReadonlyArray<ProtectionHop>;
  endpoint: EndpointState;
  // Unselected traffic: local, none (some network hop is unencrypted),
  // hop (every network hop is encrypted, ends may read it) or endpoint
  ordinary: 'local' | 'none' | 'hop' | 'endpoint';
  // Selected traffic: local, endpoint (session established) or refused
  selected: 'local' | 'endpoint' | 'refused';
  // Who may sit on the path: none, ciphertext only (TURN), or unknown
  // (a TLS terminator, reverse proxy or signaling attacker is not excluded)
  intermediaries: 'none' | 'ciphertext' | 'unknown';
}

export interface MetacomStatus {
  connected: boolean;
  protection: Protection;
}

export interface MetacomPacket {
  type: string;
  id?: string;
  method?: string;
  args?: object;
  name?: string;
  data?: unknown;
  result?: unknown;
  error?: { message: string; code: number | string };
  status?: 'end' | 'terminate';
  size?: number;
  timeout?: number;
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
  // Bytes of a body of a request without the cookie of a live session
  maxInitialBodySize?: number;
  // Whether a session of the application with this token is in memory
  hasSession?: (token: string) => boolean;
  // Time in which a message has to go on, see Options
  messageTimeout?: number;
  verifyClient?: (info: { req: IncomingMessage }) => boolean;
  // Whether an HTTP request may call, given when Server has `origins`
  verifyRequest?: (info: { req: IncomingMessage }) => boolean;
  // Built from the trustedProxies option of Server, null when it is empty
  trustedProxies?: BlockList | null;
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
  // Optional: stop and restart reading while received data waits
  pause?(): void;
  resume?(): void;
  // Optional: bytes a received message may have, asked for each
  limitMessages?(limit: (isBinary: boolean) => number): void;
  cancel(id: string): void;
  online(): void;
  offline(): void;
  // Links from this side outward. A transport that does not override it is
  // described as unknown, never as local. Emit 'protection' (no data) when
  // the links change
  hops(): ProtectionHop[];
  // False for one exchange per request, like HTTP: it carries no session
  duplex: boolean;
  // True when a router at the other end has to be told of each readable
  // the client expects, by the packet `metacom:stream`; false by default
  announces: boolean;
  // Endpoint a session is meant for: the URL origin or 'rtc:<peerId>'
  audience(): string;
  // Endpoint state when another context negotiates for this connection
  endpoint(): EndpointState | null;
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
  // Milliseconds in which a message in fragments has to end or to bring
  // 64 KiB more, 10000 by default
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
  // Known when the channel is open, 'facts' follows a route change
  readonly facts: {
    fingerprints: { local: string; remote: string } | null;
    route: 'direct' | 'relay' | 'unknown';
  };
  open(options: RtcOpenOptions): Promise<RTCDataChannel>;
  setTrack(slot: string, track: MediaStreamTrack | null): Promise<void>;
  sender(slot: string): RTCRtpSender | null;
  receiver(slot: string): RTCRtpReceiver | null;
  close(): void;
  on(event: 'track', listener: (event: RtcTrackEvent) => void): void;
  on(event: 'facts', listener: () => void): void;
  on(event: PropertyKey, listener: (data: unknown) => void): void;
}

export class RtcChannelEndpoint extends Emitter {
  readonly closed: boolean;
  readonly maxMessageBytes: number;
  constructor(channel: RTCDataChannel, options?: RtcChannelOptions);
  write(data: string | ArrayBuffer | ArrayBufferView): boolean;
  drain(): Promise<void>;
  // Bytes a message may have, asked when its first fragment arrives, besides
  // maxMessageBytes for all of them. A longer one closes the channel
  limitMessages(limit: ((isBinary: boolean) => number) | null): void;
  close(error?: Error | null): void;
}

export class ClientRtcTransport extends ClientTransport {
  readonly maxMessageBytes: number | undefined;
}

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
  // Loaded units. A method named as a member of Emitter, or `then`, is not
  // here, only in call()
  api: Record<string, Emitter>;
  readonly active: boolean;
  // Facts about the path of this connection, also while it is closed
  readonly protection: Protection;
  // 32 bytes both ends of the established endpoint session derive for an
  // application label (visible ASCII, no spaces, 1 to 64, not 'metacom/...')
  // and a context of at most 1024 bytes, absent meaning empty. Rejects with
  // EPROTECTION without a session of its own, from close() or the start of
  // the session's teardown on, and when the session ends meanwhile
  exportBinding(label: string, context?: Uint8Array): Promise<Uint8Array>;

  constructor(
    url: string,
    transport: ClientTransport,
    options?: MetacomOptions,
  );
  // After close(), waits for the transport to close (at most 1 s for a
  // WebSocket peer that does not answer), then connects anew; rejects with
  // 'Connection closed' when close() is called before it connects
  open(): Promise<void>;
  // Ends the endpoint session at once, then closes the transport
  close(): void;
  load(...units: Array<string>): Promise<void>;
  call(
    unit: string,
    name: string,
    args?: unknown,
    options?: RemoteCallOptions,
  ): Promise<any>;
  // Direct WebRTC only. Other transports throw TypeError.
  register(
    unit: string,
    methods: Record<string, ProxyHandler>,
    options?: HostlessRegisterOptions,
  ): Unregister;
  getStream(id: string): MetaReadable;
  createStream(
    name: string,
    size: number,
    options?: StreamProtection,
  ): MetaWritable;
  createReadable(options?: StreamProtection): MetaReadable;
  createBlobUploader(blob: Blob, options?: StreamProtection): BlobUploader;
  send(obj: object): void;
  write(data: string | ArrayBufferView): boolean | void;
  drain(): Promise<void>;
  setProxy(proxy: PacketProxy | null): void;
  // Timeout in ms, 0 never expires; a queued packet carries the id of its call
  deliver(data: string, timeout?: number, id?: string): boolean;
  // Forward a trusted local port's packet (null for a binary chunk).
  // The upstream seals selected traffic and packets of protected calls
  // and streams. Set protect to require sealing for this packet as well.
  // Returns false if protection is unavailable and throws when the packet
  // is not taken for another reason. A call refused after it was queued is
  // reported to the proxy.
  relay(
    packet: MetacomPacket | null,
    data: string | Uint8Array,
    protect?: boolean,
    timeout?: number,
  ): boolean;
  // Tells the callee to stop the call, withdraws it if it is still queued
  cancel(id: string): void;
  // The packet of the call waits in the queue: not written, may still run
  queued(id: string): boolean;
  // The id belongs to a call of this connection that is not answered yet
  pending(id: string): boolean;
  // Announced on open and close and when a fact changes
  on(eventName: 'protection', listener: (protection: Protection) => void): void;
  on(eventName: 'status', listener: (status: MetacomStatus) => void): void;
  on(eventName: 'close', listener: (reason?: Error) => void): void;
  on(...args: Parameters<Emitter['on']>): void;
}

// Packets of the upstream for a router, with whether they arrived sealed
export interface PacketProxy {
  packet(packet: MetacomPacket, data: string, sealed?: boolean): void;
  binary(id: string, data: Uint8Array, sealed?: boolean): void;
  // A relayed or delivered call left the queue and was not written
  refuse(id: string, error: { message: string; code: number | string }): void;
}

export interface MetacomOptions extends UnclaimedStreamOptions {
  // Handlers of incoming calls that run at once, 1024 by default: per
  // connection of a direct WebRTC client, and per port of a MetacomRouter
  // that has a network behind it. Tabs have no such limit
  maxCalls?: number;
  // Bytes of a text message a peer over WebRTC may send, 4 MiB by default,
  // and 256 KiB until the link has an endpoint session whose peer key was
  // accepted by `trusted` or `verify`. A longer one closes the link. Texts of
  // a server have no such limit
  maxTextSize?: number;
  maxInitialTextSize?: number;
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
  // A failed heartbeat write drops the worker connection.
  pingInterval?: number;
  pongTimeout?: number;
  handshakeTimeout?: number;
  // Initiator policy; a tab behind a proxy has none, its worker negotiates
  protection?: ProtectionPolicy;
}

export interface MetacomProxyOptions extends MetacomOptions {
  ready?: () => Promise<void>;
  localStreams?: boolean;
  localIntrospection?: boolean;
  // A call without a local method goes upstream only when this returns
  // true, others are answered 503; by default every call goes. Called
  // without a name it tells whether the unit may have methods there
  forwards?: (unit: string, name?: string) => boolean;
  url?: string;
  sweepInterval?: number;
}

export interface RouterClient extends Emitter {
  readonly id: string;
  // True once the port is detached, before signals of its calls abort
  readonly closed: boolean;
  // The port of this client: local for a MessagePort (a tab), the RTC link
  // for an RTC peer, unknown for any other port
  readonly protection: Protection;
  emit(name: EventName, data?: unknown): Promise<void>;
  // `sealed` as for Client of Server
  getStream(id: string, sealed?: boolean): MetaReadable;
  // A protected stream needs a local port, else EPROTECTION
  createStream(
    name: string,
    size: number,
    id?: string,
    options?: StreamProtection,
  ): MetaWritable;
}

export interface ProxyContext {
  server: Metacom | null;
  client: RouterClient;
  peerId: string;
  // Protection of the port the call came from
  readonly protection: Protection;
  // Aborts with ECANCELED when the port cancels the call, with ECONNRESET
  // when the port is detached or the router closes. An RTC channel detaches
  // before its last received records finish opening.
  signal: AbortSignal;
  // The call arrived sealed in the endpoint session of its port; false
  // from a local port
  readonly sealed: boolean;
  // An event of the port's selection is sealed or throws EPROTECTION
  emit(name: string, data?: unknown): void;
  // Ports that can not carry it are skipped
  broadcast(name: string, data?: unknown): void;
  // In a sealed call an unsealed stream throws EPROTECTION
  getStream(id: string): MetaReadable;
  // Sealed when the call was
  createStream(name: string, size: number, id?: string): MetaWritable;
}

// Removes the methods of one register call that are still its own
export type Unregister = () => void;

// Router and peer have no sessions: any access but public is a TypeError
export interface HostlessRegisterOptions {
  access?: 'public';
  // The methods run only for calls that arrived sealed or from a local port
  protect?: boolean;
}

// Over WebRTC a thrown error without a numeric code, ETIMEOUT or EPROTECTION
// gives the caller 500 Internal Server Error, and so does an ETIMEOUT of a
// system call, one with a syscall. The local 'error' listener
// receives the original error. Local worker calls keep the message.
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
  getClients?: () => Promise<Array<{ id: string }> | null>;
}

export interface RouterUpstreamStatus {
  server: Metacom;
  connected: boolean;
  replaced: boolean;
}

export interface RouterPort extends PeerPortLike {
  start(): void;
  close(): void;
  hops?(): ProtectionHop[];
  // Seal a stream refusal in the receiving session or throw.
  postSealed?(data: string): void;
}

export class MetacomRouter<
  Port extends RouterPort = MessagePort,
> extends Emitter {
  readonly instance: string;
  readonly server: Metacom | null;
  readonly active: boolean;
  constructor(options: RouterOptions);
  on(
    eventName: 'upstream',
    listener: (status: RouterUpstreamStatus) => void,
  ): void;
  // Protection of the current upstream changed
  on(eventName: 'protection', listener: (value: Protection) => void): void;
  on(...args: Parameters<Emitter['on']>): void;
  open(): Promise<void>;
  replaceUpstream(server: Metacom): void;
  close(): void;
  register(
    unit: string,
    methods: Record<string, ProxyHandler>,
    options?: HostlessRegisterOptions,
  ): Unregister;
  // A failed write is reported through 'error' and the other ports continue.
  broadcast(name: string, data?: unknown): void;
  attach(
    port: Port,
    options?: {
      id?: string;
      clientId?: string;
      callTimeout?: number;
    },
  ): void;
  detach(id: string): void;
  port(id: string): Port | undefined;
  receive(port: Port, data: unknown, sealed?: boolean): void;
}

export interface PeerOptions extends UnclaimedStreamOptions {
  rtc: RtcOptions | RtcOptions[];
  // Concurrent incoming handlers per peer. Default 1024.
  maxCalls?: number;
  // Bytes of a text message, see MetacomOptions
  maxTextSize?: number;
  maxInitialTextSize?: number;
  generateId?: () => string;
  callTimeout?: number;
  reconnectTimeout?: number;
  // Responder policy for every RTC peer
  protection?: ProtectionPolicy;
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
  // Aborts with ECANCELED when the other end cancels the call and with
  // ECONNRESET when the link closes
  signal: AbortSignal;
}

export type PeerPortHandler = (
  args: any,
  context: PeerPortContext,
) => unknown | Promise<unknown>;

export interface PeerTarget {
  // Required when the RTC host was configured with an array of peers
  peerId?: string;
}

export type PeerCallOptions = PeerTarget & RemoteCallOptions;
export type PeerStreamOptions = PeerTarget & StreamProtection;

export interface PeerProtectionEvent {
  peerId: string;
  protection: Protection;
}

export class MetacomPeer extends Emitter {
  readonly active: boolean;
  constructor(options: PeerOptions | PeerPortOptions);
  // RTC host: the link to one peer, null while it has no session.
  // Port mode: the local port, the argument is ignored
  protection(peerId?: string): Protection | null;
  on(
    eventName: 'protection',
    listener: (event: PeerProtectionEvent) => void,
  ): void;
  on(...args: Parameters<Emitter['on']>): void;
  register(
    unit: string,
    methods: Record<string, ProxyHandler | PeerPortHandler>,
    options?: HostlessRegisterOptions,
  ): Unregister;
  open(): Promise<void>;
  close(): void;
  // A failed write is reported through 'error' and the other peers continue.
  broadcast(name: string, data?: unknown): void;
  call(
    unit: string,
    name: string,
    args?: unknown,
    options?: PeerCallOptions,
  ): Promise<any>;
  // RTC only. Pass the stream id in the arguments of the call.
  createStream(
    name: string,
    size: number,
    options?: PeerStreamOptions,
  ): MetaWritable;
  createReadable(options?: PeerStreamOptions): MetaReadable;
  getStream(id: string, options?: PeerTarget): MetaReadable;
  send(unit: string, event: string, data?: unknown): void;
  subscribe(unit: string, event: string, handler: (data: any) => void): void;
  unsubscribe(unit: string, event: string, handler: (data: any) => void): void;
}

export interface RtcBridgeRequest {
  protocol: 'metacom:rtc-bridge';
  version: 2;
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
  // A failed heartbeat write closes the bridge.
  pingInterval?: number;
  pongTimeout?: number;
}

export class ClientRtcBridgeTransport extends ClientTransport {
  readonly maxMessageBytes: number;
}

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
  // Address of the visitor, see the trustedProxies option of Server
  source: string;
  constructor(source: string);
  close(): void;
  // Link of the accepted client, unknown when the transport does not say
  hop(): ProtectionHop;
  getCookies(): Record<string, string>;
  sendSessionCookie(token: string): void;
  removeSessionCookie(): void;
  drain(): Promise<void>;
  // Optional: stop and restart reading while received data waits
  pause?(): void;
  resume?(): void;
  // Optional: bytes a message may have, asked for each one
  limitMessages?(limit: (isBinary: boolean) => number): void;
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

export interface WebSocketPeerInfo {
  readonly transport: 'websocket';
  readonly secure: boolean;
  readonly localAddress: string;
  readonly remoteAddress: string;
  // Origin of the page that opened it, empty for a client that sent none
  readonly origin: string;
}

export class ServerWsTransport extends ServerTransport {
  static capabilities: TransportCapabilities;
  readonly peer: WebSocketPeerInfo;
  connection: Connection;
  constructor(
    req: IncomingMessage,
    connection: Connection,
    options?: Pick<TransportOptions, 'trustedProxies'>,
  );
  write(data: string | Buffer): boolean;
  pause(): void;
  resume(): void;
  limitMessages(limit: (isBinary: boolean) => number): void;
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
  getMethod?(
    unit: string,
    version: string,
    methodName: string,
  ): Procedure | null;
  // Fallback when getMethod supplies no explicit system/introspect.
  introspect?(
    units: string[],
    context: Context,
  ): Record<string, object> | Promise<Record<string, object>>;
}

// Method a host resolves for a call. enter() runs before invoke() with the
// call context and may refuse it: an error with a numeric code is answered
// with that code, any other with 503. leave() gets the same context after
// invoke(), and also when the call was cancelled before invoke()
export interface Procedure {
  access?: string;
  // Invoked only for a call that arrived sealed, or over a local link;
  // any other call is answered EPROTECTION
  protect?: boolean;
  enter(context?: Context): Promise<void>;
  leave(context?: Context): void;
  invoke(context: Context, args: any): unknown;
}

export type ServerHandler = (
  args: any,
  context: Context,
) => Promise<unknown> | unknown;

export interface ServerRequest {
  req: IncomingMessage;
  res: ServerResponse;
  source: string;
}

export interface Options extends UnclaimedStreamOptions {
  host: string;
  port: number;
  kind?: 'server' | 'balancer';
  protocol?: string;
  ports?: Array<number>;
  cors?: { origin: string };
  // Origins of pages that may open a WebSocket or call over HTTP, ['*'] for
  // any. By default a WebSocket is open to cors.origin when it is set, else
  // to any, and HTTP to any. A program that sends no Origin may do both
  origins?: Array<string>;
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
  // Bytes of an HTTP request body, 4 MiB by default
  maxBodySize?: number;
  // The same for a request without the cookie of a session that is in the
  // memory of the process, 256 KiB by default
  maxInitialBodySize?: number;
  // Bytes of any WebSocket message, 16 MiB by default
  maxMessageSize?: number;
  // Bytes of a WebSocket text message, 4 MiB by default
  maxTextSize?: number;
  // The same while the client is not known, 256 KiB by default: it has no
  // application session, and no endpoint session with a client key that
  // `trusted` or `verify` accepted
  maxInitialTextSize?: number;
  // Bytes of a binary WebSocket message of such a client, 1 MiB by default
  maxInitialBinarySize?: number;
  // Calls in flight of one connection, 1024 by default; past them a new one
  // is answered 429
  maxCalls?: number;
  // Packets that break the protocol a connection may send, 8 by default;
  // the next one closes it
  maxMalformedPackets?: number;
  // Milliseconds in which a WebSocket message that has begun has to end or to
  // bring 64 KiB more, 30000 by default. So a message may take the limit of
  // its size divided by 64 KiB of them: 256 for the 16 MiB of a binary one.
  // Output that waits, a reply over HTTP too, has to move by 1 MiB, or all of
  // it, in each 16 of them
  messageTimeout?: number;
  // Responder policy for every client
  protection?: ProtectionPolicy;
  // Addresses and subnets of HTTP proxies, such as '10.0.0.1', '10.0.0.0/8'
  // or 'fd00::/8'. Only on a connection from one of them client.source is
  // read from X-Forwarded-For. Empty by default, an invalid entry throws
  trustedProxies?: string[];
  // Bytes waiting to be sent to a client above which its connection is no
  // longer read, 16 MiB by default. Each packet counts 256 besides its own,
  // one reply the socket has begun to send does not count
  maxUnsentBytes?: number;
}

export interface ErrorOptions {
  id?: string;
  error?: Error;
  // The error is logged, the reply carries the status text of the code
  hidden?: boolean;
}

export interface TransportOptions {
  headers?: Record<string, string>;
  maxBodySize?: number;
  maxInitialBodySize?: number;
  hasSession?: (token: string) => boolean;
  messageTimeout?: number;
  generateId?: () => string;
  trustedProxies?: BlockList | null;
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
  // Address of the visitor: the TCP peer, or behind a trusted proxy the
  // address it forwarded. connection.remoteAddress stays the TCP peer
  source: string;
  readonly connection: WebSocketPeerInfo | null;
  // True from the moment the connection is closed, before the event 'close':
  // who keeps something for the client until 'close' refuses it then. An HTTP
  // client is closed once its reply is sent
  readonly closed: boolean;
  // Facts about the link of this client, fixed for the connection
  readonly protection: Protection;
  // 32 bytes both ends of the established endpoint session derive for an
  // application label (visible ASCII, no spaces, 1 to 64, not 'metacom/...')
  // and a context of at most 1024 bytes, absent meaning empty. Rejects with
  // EPROTECTION without a session, from close() or the start of its
  // teardown on, and when it ends meanwhile
  exportBinding(label: string, context?: Uint8Array): Promise<Uint8Array>;
  session: Session | null;
  streams: Map<string, MetaReadable | MetaWritable>;
  calls: Map<string, AbortController>;
  constructor(
    transport: ServerTransport,
    context: ApplicationContext,
    options?: Pick<
      Options,
      | 'generateId'
      | 'maxCalls'
      | 'maxTextSize'
      | 'maxInitialTextSize'
      | 'maxInitialBinarySize'
      | 'maxMalformedPackets'
      | 'maxUnsentBytes'
      | 'maxUnclaimedStreams'
      | 'maxUnclaimedBytes'
      | 'maxInitialUnclaimedBytes'
    >,
  );
  error(code: number, options?: ErrorOptions): void;
  // Answers a call that needed an endpoint session with EPROTECTION
  refuse(id: string, method?: string): void;
  // Answers an error in a packet and logs it as one line without a stack.
  // protect: seal the answer, as that of a sealed packet is
  refusePacket(
    code: number,
    id: string,
    error?: Error | null,
    protect?: boolean,
  ): void;
  // protect: seal the packet or throw EPROTECTION
  send(
    obj: object,
    options?: { code?: number; method?: string; protect?: boolean },
  ): void;
  createContext(signal?: AbortSignal, sealed?: boolean): Context;
  cancel(id: string): void;
  // An event in the server's selection is sealed or throws EPROTECTION
  emit(name: EventName, data: unknown): Promise<void>;
  sendEvent(name: string, data?: unknown): void;
  // Whether a method or event name is in the server's selection
  selects(name: string): boolean;
  // Whether a stream of this client travels sealed
  protects(id: string): boolean;
  // As many calls in flight as `maxCalls` allows
  readonly busy: boolean;
  // Inbound streams of this client that no handler claimed yet
  readonly quota: StreamQuota;
  // Claims an inbound stream. With `sealed`, whether the call that asks is
  // sealed, a stream that differs from it throws EPROTECTION; without it any
  // stream is given, so a handler uses context.getStream
  getStream(id: string, sealed?: boolean): MetaReadable | MetaWritable;
  // Gives a chunk to an inbound stream; while a claimed reader can not take
  // it the connection is not read. A reader that takes nothing for 30 s
  // fails the stream
  push(stream: MetaReadable, payload: Uint8Array): Promise<unknown>;
  createStream(
    name: string,
    size: number,
    id?: string,
    options?: StreamProtection,
  ): MetaWritable;
  // A session stays in memory while a client holds it. False once the
  // client is closed
  initializeSession(token: string, data?: object): boolean;
  // Ends the session for every client that holds it: their next calls have
  // none and nobody restores it
  finalizeSession(): boolean;
  // Also sets the token cookie over HTTP: host-only, HttpOnly,
  // SameSite=Lax, Secure over TLS to this server or to a trusted proxy that
  // sends X-Forwarded-Proto: https, ending with the browser session
  startSession(token: string, data?: object): boolean;
  // A session another client of this process holds
  restoreSession(token: string): boolean;
  // Ends the endpoint session at once, then closes the transport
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
  // Requests of one HTTP/2 connection that are not answered yet, 100 by
  // default; a client that keeps to it has the next ones wait
  maxConcurrentStreams?: number;
  // Open TCP connections of all ports together, no limit by default. One past
  // it is closed at once
  maxConnections?: number;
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
  // protect: the methods run only for calls that arrived sealed
  register(
    unit: string,
    methods: Record<string, ServerHandler>,
    options?: { access?: string; protect?: boolean },
  ): Unregister;
  prepare(): Promise<void>;
  listen(): Promise<Server>;
  // Wait for RPC replies and local writes. False on timeout (default 5000 ms).
  drain(timeout?: number): Promise<boolean>;
  close(): Promise<void>;
  on(name: 'request', listener: (request: ServerRequest) => void): void;
  on(name: string, listener: (...args: any[]) => void): void;
}

export interface State {
  [key: string]: unknown;
}

export class Session {
  // Held by a client; false once it was finalized or the last one left
  readonly active: boolean;
  token: string;
  state: State;
  constructor(token: string, data: State, context: ApplicationContext);
}

export class Context {
  client: Client;
  // Aborts with ECANCELED when the caller cancels and with ECONNRESET when
  // the connection closes. A host may replace it with a signal that follows
  // this one (`AbortSignal.any([context.signal, own])`), never drop it.
  signal: AbortSignal;
  uuid: string;
  state: Record<string, unknown>;
  session: Session | null;
  readonly protection: Protection | null;
  // The call arrived sealed in the endpoint session of its connection, so
  // protection.endpoint.peer made it: the basis for authorization by key.
  // False on a local link, where protection.selected is 'local'
  readonly sealed: boolean;
  // The client's exportBinding; EPROTECTION for a context without a client
  exportBinding(label: string, context?: Uint8Array): Promise<Uint8Array>;
  constructor(client: Client, signal?: AbortSignal, sealed?: boolean);
  // Sealed when the call was
  createStream(name: string, size: number, id?: string): MetaWritable;
  // In a sealed call an unsealed stream throws EPROTECTION
  getStream(id: string): MetaReadable | MetaWritable;
}

export interface CallPacket {
  type: 'call';
  id: string;
  method: string;
  args: object;
  // Read by routers only, ms, 0 means no timer
  timeout?: number;
  // Read by routers only, ids of the uploads the call reads
  streams?: string[];
}

export interface CancelPacket {
  type: 'cancel';
  id: string;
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

// Chunk of a host. In a session a link writes it with a kind byte after
// the id (0x00 plain, 0x01 sealed record) and gives the host back this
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
