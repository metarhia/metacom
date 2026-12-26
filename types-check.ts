import {
  ApplicationContext,
  Client,
  ClientEventTransport,
  ClientHttpTransport,
  ClientRtcTransport,
  ClientTransport,
  ClientWsTransport,
  Context,
  Metacom,
  MetacomError,
  isMetacomError,
  MetacomProxy,
  MetacomPeer,
  MetacomRtcBridge,
  MetaReadable,
  MetaWritable,
  Server,
  ServerHttpTransport,
  ServerTransport,
  ServerWsTransport,
  Session,
} from './metacom.js';
import type {
  BlobUploader,
  CallOptions,
  CallPacket,
  CancelPacket,
  EndpointIdentity,
  EndpointKey,
  HostlessRegisterOptions,
  MetacomOptions,
  MetacomPacket,
  Options,
  ParsedFrame,
  PeerOptions,
  PeerProtectionEvent,
  Procedure,
  Protection,
  ProtectionPolicy,
  ProxyContext,
  ProxyHandler,
  Result,
  RouterOptions,
  RtcBridgeRequest,
  StreamPacket,
  TransportAdapter,
  TransportCapabilities,
  RtcSignaling,
  Unregister,
} from './metacom.js';

type Assert<T extends true> = T;

type _ClientTransportOpen = Assert<
  ClientTransport['open'] extends (options?: MetacomOptions) => Promise<void>
    ? true
    : false
>;

type _ServerTransportCapabilities = Assert<
  (typeof ServerHttpTransport)['capabilities'] extends TransportCapabilities
    ? true
    : false
>;

type _ParseNullable = Assert<
  Result<ParsedFrame | null>['value'] extends ParsedFrame | null ? true : false
>;

type _MetacomActive = Assert<Metacom['active'] extends boolean ? true : false>;

type _MetacomDeliver = Assert<
  Metacom['deliver'] extends (data: string, timeout?: number) => boolean
    ? true
    : false
>;

type _MetacomReadable = Assert<
  ReturnType<Metacom['createReadable']> extends MetaReadable ? true : false
>;

type _ProxyServer = Assert<
  MetacomProxy['server'] extends Metacom ? true : false
>;

type _ProxyRegister = Assert<
  MetacomProxy['register'] extends (
    unit: string,
    methods: Record<string, ProxyHandler>,
    options?: HostlessRegisterOptions,
  ) => Unregister
    ? true
    : false
>;

type _ServerRegister = Assert<
  ReturnType<Server['register']> extends Unregister ? true : false
>;

type _PeerRegister = Assert<
  ReturnType<MetacomPeer['register']> extends Unregister ? true : false
>;

type _PeerLocalOnly = Assert<
  'upstream' extends keyof PeerOptions ? false : true
>;

type _RouterUpstream = Assert<
  RouterOptions['upstream'] extends Metacom | undefined ? true : false
>;

type _RtcBridgeVersion = Assert<
  RtcBridgeRequest['version'] extends 2 ? true : false
>;

type _ProxyContextServer = Assert<
  ProxyContext['server'] extends Metacom | null ? true : false
>;

type _ClientStreamId = Assert<
  Client['createStream'] extends (
    name: string,
    size: number,
    id?: string,
  ) => MetaWritable
    ? true
    : false
>;

type _SessionState = Assert<Session['state'] extends object ? true : false>;

type _StreamPacket = Assert<
  StreamPacket['type'] extends 'stream' ? true : false
>;

type _PacketErrorCode = Assert<
  NonNullable<MetacomPacket['error']>['code'] extends number | string
    ? string extends NonNullable<MetacomPacket['error']>['code']
      ? true
      : false
    : false
>;

type _CancelPacket = Assert<
  CancelPacket['type'] extends 'cancel' ? true : false
>;

type _ContextSignal = Assert<
  Context['signal'] extends AbortSignal ? true : false
>;

type _CreateContext = Assert<
  Client['createContext'] extends (signal?: AbortSignal) => Context
    ? true
    : false
>;

type _PeerCall = Assert<
  MetacomPeer['call'] extends (
    unit: string,
    name: string,
    args?: unknown,
    options?: CallOptions,
  ) => Promise<any>
    ? true
    : false
>;

type _CallPacket = Assert<CallPacket['type'] extends 'call' ? true : false>;

type _CallStreams = Assert<
  Parameters<Metacom['call']>[3] extends { streams?: string[] } | undefined
    ? true
    : false
>;

type _TransportRegistry = Assert<
  TransportAdapter['capabilities'] extends TransportCapabilities ? true : false
>;

type _MetacomProtection = Assert<
  Metacom['protection'] extends Protection ? true : false
>;

type _ClientProtection = Assert<
  Client['protection'] extends Protection ? true : false
>;

type _ContextProtection = Assert<
  Context['protection'] extends Protection | null ? true : false
>;

type _ProxyContextProtection = Assert<
  ProxyContext['protection'] extends Protection ? true : false
>;

type _PeerProtection = Assert<
  MetacomPeer['protection'] extends (peerId?: string) => Protection | null
    ? true
    : false
>;

type _ProtectionDerived = Assert<
  Protection['ordinary'] extends 'local' | 'none' | 'hop' | 'endpoint'
    ? true
    : false
>;

type _PolicyVerify = Assert<
  ProtectionPolicy['verify'] extends
    ((peer: EndpointKey) => boolean | Promise<boolean>) | undefined
    ? true
    : false
>;

type _ProcedureContext = Assert<
  Procedure['enter'] extends (context?: Context) => Promise<void>
    ? Procedure['leave'] extends (context?: Context) => void
      ? true
      : false
    : false
>;

// Runtime smoke imports (tree-shaking safe, never executed)
const _exports: Record<string, unknown> = {
  Client,
  ClientEventTransport,
  ClientHttpTransport,
  ClientTransport,
  ClientWsTransport,
  Context,
  Metacom,
  MetacomError,
  isMetacomError,
  MetacomProxy,
  MetacomPeer,
  MetacomRtcBridge,
  MetaReadable,
  MetaWritable,
  Server,
  ServerHttpTransport,
  ServerTransport,
  ServerWsTransport,
  Session,
};

void _exports;

declare const app: ApplicationContext;
declare const opts: Options;

async function _usage(): Promise<void> {
  const server = new Server(app, opts);
  await server.prepare();
  await server.listen();
  const drained: boolean = await server.drain(1000);
  void drained;

  const metacom = await Metacom.connect('ws://localhost:8000');
  const rtc = new ClientRtcTransport('peer');
  await rtc.open({
    rtc: {
      localId: 'caller',
      peerId: 'host',
      role: 'offerer',
      signaling: {
        send() {},
        subscribe() {
          return () => {};
        },
      },
    },
  });
  rtc.close();
  const uploader: BlobUploader = metacom.createBlobUploader(new Blob(['test']));
  await uploader.upload();
  await metacom.load('system');
  metacom.on('protection', (protection) => {
    const hop = protection.hops[0];
    const isLocal = protection.ordinary === 'local' || hop.loopback;
    void isLocal;
  });
  metacom.on('status', ({ connected, protection }) => {
    void [connected, protection.endpoint.state];
  });
  metacom.close();

  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, false, [
    'sign',
    'verify',
  ]);
  const { publicKey, privateKey } = pair as CryptoKeyPair;
  const identity: EndpointIdentity = { publicKey, privateKey };
  const remote: EndpointIdentity = {
    publicKey,
    sign: (data) => crypto.subtle.sign('Ed25519', privateKey, data),
    credential: { n: 1 },
  };
  const strict = new Server(app, {
    ...opts,
    protection: { session: 'required', identity, requireKey: true },
  });
  void [strict, remote];
  const secure = await Metacom.connect('wss://example.com', {
    protection: {
      encryption: 'required',
      session: 'required',
      trusted: ['sha-256:00'],
      verify: async (peer) => peer.algorithm === 'Ed25519',
      timeout: 5000,
    },
  });
  const { endpoint } = secure.protection;
  void [endpoint.id, endpoint.peer?.credential];
  const challenge = new TextEncoder().encode('challenge');
  const bound: Uint8Array = await secure.exportBinding('app/login', challenge);
  void bound;
}

void _usage;

type _ContextSealed = Assert<Context['sealed'] extends boolean ? true : false>;

type ExportBinding = (
  label: string,
  context?: Uint8Array,
) => Promise<Uint8Array>;
type _ContextBinding = Assert<
  Context['exportBinding'] extends ExportBinding ? true : false
>;
type _ClientBinding = Assert<
  Client['exportBinding'] extends ExportBinding ? true : false
>;

type _MetacomRelay = Assert<
  Metacom['relay'] extends (
    packet: MetacomPacket | null,
    data: string | Uint8Array,
    protect?: boolean,
  ) => boolean
    ? true
    : false
>;

type _RelayProtection = Assert<
  Parameters<Metacom['relay']>[2] extends boolean | undefined ? true : false
>;

async function _protectionUsage(server: Server, metacom: Metacom) {
  server.register(
    'gs',
    {
      read: ({ id }: { id: string }, context) => {
        if (!context.sealed) throw new Error('Sealed calls only');
        const stream = context.getStream(id);
        void stream;
        return context.createStream('d', 1).id;
      },
    },
    { access: 'public', protect: true },
  );
  const writable = metacom.createStream('u', 3, { protect: true });
  const readable = metacom.createReadable({ protect: true });
  const blob = metacom.createBlobUploader(new Blob(['x']), { protect: true });
  void [writable.id, readable.id, blob.id];
  const secure = await Metacom.connect('wss://example.com', {
    protection: { trusted: ['sha-256:00'], protect: ['gs', 'chat/send'] },
  });
  const all = Metacom.create('ws://example.com', {
    protection: { trusted: ['sha-256:00'], protect: '*' },
  });
  void [secure, all];
}

void _protectionUsage;

async function _rtcExamples(worker: ServiceWorker, signaling: RtcSignaling) {
  const host = new MetacomPeer({
    rtc: {
      localId: 'host',
      peerId: 'caller',
      role: 'answerer',
      signaling,
    },
    protection: { session: 'auto', identity: async () => null },
  });
  host.register('demo', {
    echo: (args: unknown, context: ProxyContext) => {
      context.emit('demo/changed', args);
      return args;
    },
    download: ({ id }: { id: string }, context: ProxyContext) => {
      const stream = context.createStream('bytes', 1, id);
      stream.write(new Uint8Array([7]));
      stream.end();
    },
  });
  host.register(
    'secure',
    {
      read: (args: unknown, context: ProxyContext) => {
        if (!context.sealed) throw new Error('Sealed calls only');
        return context.createStream('bytes', 1).id;
      },
    },
    { protect: true },
  );
  host.on('protection', (event: PeerProtectionEvent) => {
    void event.protection.hops[0].fingerprints;
  });
  const client = Metacom.create('host', {
    transport: 'webrtc',
    rtc: { localId: 'caller', peerId: 'host', role: 'offerer', signaling },
    maxCalls: 32,
    maxUnclaimedStreams: 4,
    maxUnclaimedBytes: 4096,
    maxInitialUnclaimedBytes: 1024,
  });
  const remove = client.register('files', {
    copy: async ({ input, output }, context) => {
      const source = context.getStream(input);
      const target = context.createStream('copy', source.size, output);
      for await (const chunk of source) target.write(chunk);
      target.end();
    },
  });
  await host.open();
  await client.open();
  const target = { peerId: 'caller' };
  const input = host.createStream('file', 1, target);
  const output = host.createReadable(target);
  const args = { input: input.id, output: output.id };
  const call = host.call('files', 'copy', args, { ...target, timeout: 5000 });
  input.write(new Uint8Array([1]));
  input.end();
  await Promise.all([call, output.toBlob()]);
  await client.call('demo', 'echo', args);
  remove();
  client.close();
  const bridge = MetacomRtcBridge.attach(worker, {
    localId: 'caller',
    peerId: 'host',
    role: 'offerer',
    signaling,
  });
  await bridge.ready;
  bridge.close();
  host.close();
}

void _rtcExamples;
