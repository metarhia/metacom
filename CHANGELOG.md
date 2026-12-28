# Changelog

## [Unreleased][unreleased]

- For a refused sealed upload, `MetacomRouter` uses the custom network
  port's `postSealed(data)`. Without it the port gets no such reply.
- Connection limits on calls, malformed packets, streams, messages, HTTP
  bodies and pending bytes, and the server's `messageTimeout`, require
  positive safe integers. Omit a limit to use the default. Invalid values
  throw `TypeError` at construction.
- Oversized sealed RTC messages fail before taking a sequence number.
  A transport error that closes an RTC connection reaches `close` listeners
  and the `cause` of outstanding calls rejected with `ECONNRESET`.
- Aborting a call while copying its arguments prevents dispatch. Uploads
  held for a worker handler use the attaching port's timeout.
- The server's `request` event includes the visitor address in `source`
  under the same trusted proxy rules as RPC. A WebSocket close reply keeps
  the peer's status code regardless of the reason text.
- Metautil 6 is required, for now from its branch `shared-utilities`. In a
  browser `metautil.js` beside `metacom.mjs` has to be the bundle of the same
  Metautil. An application installs one Metautil for all its Metarhia packages.
- `emit('error', error)` of a Metacom class without a listener for `error`
  rejects with that error. Before, it threw `Unhandled error`.
- A cookie keeps its whole value when that has `=` in it.
- An identity `credential` has at most 1000 nested levels. A deeper one throws
  `TypeError`, and one of a peer fails the handshake. Before, it could be
  accepted and then not be serialized again.
- HTTP/1 calls whose replies wait behind an earlier one always end when their
  connection closes. Before, their clients could stay and `server.close()` never
  resolve.
- A WebSocket upgrade on a connection whose HTTP requests are not answered yet,
  those outside `/api` included, is refused with `403` and the connection is
  closed. Before, it got `101` and the replies were written between the frames.
- A thrown `ETIMEOUT` of a system call, such as a DNS query, is hidden like other
  errors: its text names the host that was asked.
- `isMetacomError(error)` tells errors whose text Metacom wrote from others with
  the same code, `ETIMEOUT`, `EPROTECTION` or another one of text.
- An `Error` of another realm, such as a `node:vm` context, returned by a handler
  of `MetacomPeer` or `MetacomProxy` fails the call as on `Server`.
- Every packet sent to `POST /api` is answered: a stream with `400`, a handshake
  message with the alert `unsupported`. Before, the request stayed open.
- A client with more than `maxUnsentBytes` waiting has to take 256 KiB of it in
  each two minutes. Before, one reply of any size in 30 seconds was enough, so a
  message the server had stopped reading could be held for days, and a client
  that read one long reply slowly was closed. Each packet that waits counts 256
  bytes besides its own.
- Errors that a handler threw or returned, and others `Server` and `Listener`
  log, come to the console as text with the message on one line, control
  characters escaped, and at most 50 frames of the stack below it. A thrown
  object that is no `Error` gives one line with its message.
- Errors of `Metacom` that name a stream or a call of its peer show the name on
  one line of at most 200 characters, control characters escaped.
- A server logs one line for a connection it closes with `1008` or `1009`.
  `Connection` of the WebSocket server has the event `refuse` for it.
- A text message over WebRTC has at most `maxTextSize` bytes (4 MiB), and
  `maxInitialTextSize` (256 KiB) until the link has an endpoint session with a
  peer key that `trusted` or `verify` accepted. New options of `Metacom`,
  `MetacomPeer` and `MetacomProxy`. A longer one closes the link.
- Candidates of an SDP are counted after a colon before their name too.
- An upload that fails, such as one past its declared size, is ended by its
  error alone, without a `terminate` before it: a Metacom client learns the
  reason. An RTC peer answers such a stream with its error too.
- A sealed stream that `Server` refuses, such as one past
  `maxUnclaimedStreams`, no longer counts among the open streams of its
  connection. Before, 4096 refusals closed the connection with `1008`. The same
  holds for one with bad metadata at an end of a direct WebRTC link.
- A text that waits for the endpoint session of its connection is parsed in its
  turn: before, the parsed packet was kept, many times the size of the text.
- A WebSocket message within its limit is accepted whatever else arrives in the
  same read. Before, all bytes that were read together counted as one message.
- `Listener` option `maxConcurrentStreams` (100) limits the open requests of
  one HTTP/2 connection.
- `Listener` lets go an HTTP/2 stream that its client reset without an error
  while a part of the reply was not sent yet.
- `Server` option `maxMessageSize` defaults to 16 MiB instead of 100 MiB, new
  `maxInitialBinarySize` (1 MiB) limits a binary message of a client that is
  not known. `createBlobUploader` sends chunks of at most 64 KiB.
- The WebSocket heartbeat pings only a client that since the last time sent
  nothing and took no waiting output, and closes it when it stays so. Bytes of
  an unfinished frame count, and the pong has time for the output ahead of it. A
  client that has to take output takes 1 MiB, or all of it, in each 16 times
  `messageTimeout` (8 minutes), else it is closed even if it sends.
- A WebSocket message above 256 KiB is written to its socket in pieces.
- `assemblyTimeout` of an RTC channel ends a message only when it brings less
  than 64 KiB in that time.
- HTTP calls that cannot be serialized receive `400 Bad Request`.
- An unsealed packet or chunk under the id of a sealed call that waits for
  its reply is dropped, so nothing but its handler's reply settles it. A
  stream that fails under the id of a running call is answered without it.
- A client bounds the streams its server opens that no one took with
  `getStream` by `maxUnclaimedStreams` and `maxUnclaimedBytes` on every
  transport, and lets go one without chunks after `callTimeout`. Streams of
  `createReadable` do not count.
- Refusals of calls that need an endpoint session count towards
  `maxUnsentBytes` like other replies. A connection is told once that it has no
  session, further handshake messages are ignored.
- A stored WebSocket fragment, a chunk of an unclaimed stream and binary data
  that waits for an endpoint session keep only their own bytes, not the whole
  buffer they were received in.
- WebSocket pings that arrive while the socket of their connection still sends
  something are answered with one pong, for the last of them.
- The session cookie is `Secure` too when a trusted proxy sends
  `X-Forwarded-Proto: https`.
- `Server` option `origins` lists the origins that may open a WebSocket or call
  over HTTP, others get `403`. A call for which a browser names no origin but
  says that a page of another one asked is refused too, except for a link the
  browser opens as a page of its own. By default a WebSocket is open to
  `cors.origin`, or to any origin when that is not set or is `'*'`, and HTTP to
  any. `client.connection` has `origin`.
- `Server` option `maxCalls` (1024): calls in flight of one connection, a call
  past them is answered `429`.
- `MetacomRouter` option `maxCalls` (1024) limits the running handlers of a
  port that is not local. A stream it refuses under the id of a running call
  of the same port is answered without the id.
- `callTimeout` of `MetacomRouter` and of a port given to `attach`, as a tab
  sends it, is an integer from 1 to 2147483647: any other value leaves the
  default. Before, `0` or a value that is no number let the next sweep end
  the downloads a tab expected, and some values kept routes without an end.
  The same holds for `sweepInterval`: text or `NaN` made it 1 ms.
- `Server` option `maxMalformedPackets` (8): a connection that sends more
  packets that break the protocol is closed.
- Errors in packets are logged as one line without a stack; text of the client
  in the log is escaped and cut to 200 characters. `getStream` and
  `createStream` leave the stream id out of the errors they throw.
- The HTTP client transport does not follow redirects, the call fails with
  `503`.
- An RTC offer whose SDP has a media section without a slot is refused with
  `Invalid RTC media`, on a data-only link too.
- An RTC connection accepts 256 ICE candidates of its peer in all, those after
  its description and those inside it included.
- `Server` answers a returned value as an error only if it is one by type, of
  this or another `node:vm` context. Data with a `constructor` field is data.
- `load` does not install methods named as members of the unit emitter, such
  as `emit` and `on`, nor `then`; `client.call` reaches them.
- A rejection of a listener of a unit event is reported in `'error'`.
- `context.getStream` in an unsealed call throws `EPROTECTION` for a sealed
  stream. A sealed stream replaces an unsealed one with its id.
- `Server` options `maxTextSize` (4 MiB) and `maxInitialTextSize` (256 KiB,
  for a client that is not known) limit a WebSocket text message, and
  `messageTimeout` (30 seconds) a message that has begun and neither ends nor
  brings 64 KiB more in that time, counted while the server reads.
  `maxBodySize` defaults to 4 MiB instead of 10 MiB. A WebSocket message
  over its limit is refused by its declared length.
- A client is known, and has the larger limits, while the application holds a
  session for it (`startSession`, `initializeSession`, `restoreSession`) or
  while `trusted` or `verify` accepted the key of its endpoint session. A key
  that nobody judged does not count, nor one that `verify` still works on: a
  WebSocket is not read meanwhile, other links keep the limits of a peer
  without a session.
- A WebSocket whose client ended its side without a close frame is closed at
  once, not by the heartbeat.
- A pause of a WebSocket connection holds back the messages that were read
  together with the last one too.
- `Server` option `maxInitialBodySize` (256 KiB) limits the body of an HTTP
  request without the cookie of a session in the memory of the process, a
  longer one gets `413`.
- Option `maxInitialUnclaimedBytes` (4 MiB) of `Server`, `Metacom`,
  `MetacomPeer`, `MetacomProxy` and `MetacomRouter` replaces
  `maxUnclaimedBytes` while the client or the peer is not known. Each chunk of
  an unclaimed stream counts 256 bytes besides its own.
- `Listener` option `maxConnections` limits the open TCP connections of all its
  ports together, one past it is closed at once. Off by default.
- A client that does not take its HTTP reply, 1 MiB of it or all in each 16
  times `messageTimeout` (8 minutes), is closed as a WebSocket client is.
- A call that ran out of time gets the HTTP status `504` instead of `408`, which
  allows a client to repeat it. The `code` in the body stays `408`.
- `client.closed` of `Server` and `MetacomRouter` tells whether the connection
  is closed, from before the event `close`.
- `Server` seals its refusal of a sealed stream, chunk or malformed packet.
- A call whose session ended while it waited in `proc.enter()` is answered `403`
  first and gives its place in the queue to the next call then.
- Bundlers find Metautil for the browser build: `package.json` maps
  `./metautil.js` to the package.
- Breaking change: the browser build exports only the names of
  `metacom.d.ts` that it has. The internal helpers that the modules share,
  94 names, are no longer exported
- The browser build needs `Promise.withResolvers`: approximately Chrome 119,
  Firefox 121, Safari 17.4.
- Breaking change: `MetaReadable.stop()` is removed, use `close()` or
  `terminate()`.
- Breaking change: a `ClientTransport` to a router sets its field `announces` to
  `true`. The method `announce()` is removed.
- Breaking change: `MetacomRouter` no longer calls `protect`, `protects`,
  `release` and `drain` of an attached port. A protected stream needs a local
  port, for any other one it throws `EPROTECTION`.

- `finalizeSession` ends the session of every client that holds it, also
  for calls that wait in `proc.enter()`. `session.active` tells whether it
  is still held. `startSession`, `initializeSession` and `restoreSession`
  return `false` after the client disconnected.
- Breaking change: call option and packet field `streams` lists uploads the
  call reads. A worker with `localStreams` no longer searches call data for
  stream ids: without the list a call goes before its upload. Listed uploads
  and their call go to the server together or fail together, and such a call
  is never queued for another connection.
- A queued call that can not be written is rejected, later ones still go.
  Calls that waited for a failed `restore` are answered `503` instead of
  running without the session. `close()` answers queued calls of tabs.
- `Metacom.relay` throws when it does not take a packet, and a custom
  `setProxy` object needs `refuse(id, error)` for calls refused later.
- A stream taken with `getStream` in a worker no longer expires before its
  first chunk. A sealed call that asks for an unsealed stream leaves it
  unclaimed.
- Loaded units follow the server: a removed method disappears from `api`
  after the next full introspection, and an older answer never replaces a
  newer one. With `localIntrospection` a unit that `forwards` allows lists
  local and server methods. A change of protection loads nothing again.
- Limits count text in UTF-8 bytes. `StreamQuota.accepts(id, name)` replaces
  `isFull`: a stream whose id and name do not fit is refused.
- Both ends of a direct WebRTC link can call at once. `MetacomPeer.call`
  targets one `peerId`, with `timeout` and `signal`. The client serves
  only handlers installed with `Metacom.register`. Other client transports
  ignore incoming calls. `Metacom.call` calls a known method without
  `load`. Older RTC clients ignore calls from the host.
- An end of a direct WebRTC link answers a stream it refuses under the id of
  a call of its peer that still runs without the id, as `Server` and
  `MetacomRouter` do. Before, the caller took the refusal for the reply.
- A handler of a direct WebRTC link that outlives its connection keeps the last
  description of that connection in `context.protection`. Before, it read the
  one of the next connection under the same `peerId`, with another peer.
- A stream packet with an empty, `null` or `0` status no longer opens a stream
  on `Server`.
- A call over HTTP ends with the refusal of its request when that does not name
  the call, such as `413` or the `503` of a server that closes. Before, the
  client reported `Packet structure error` and the call waited for its timer.
- RTC hosts have `createStream`, `createReadable` and `getStream` per peer.
  Both ends apply endpoint protection and the same limits on unclaimed
  streams and bytes. `maxCalls` defaults to 1024 active handlers per link
  at each end. A call over the limit gets `429`. Unclaimed uploads with
  no chunks expire after `callTimeout`.

- `MetacomRouter` and `MetacomProxy` option `forwards(unit, name)`: a call
  without a local method goes to the server only when it returns `true`,
  any other is answered `503` at once and the held uploads it names are
  terminated. Introspection lists only the server methods it allows. With
  `localStreams` an upload stays in the worker until a call to the server
  names it, not only until its first chunk. Without the option every call
  goes, as before.
- `Server` option `trustedProxies` lists addresses and subnets of HTTP
  proxies. On a connection from one of them `client.source` is the last
  address in `X-Forwarded-For` that is not a trusted proxy, over HTTP and
  for the WebSocket upgrade. Other connections ignore the header, and the
  peer's `remoteAddress` stays the TCP address. The list is empty by
  default. An invalid entry throws when the server is created.
- A thrown error without a numeric `code`, `ETIMEOUT` or `EPROTECTION` is
  answered `500 Internal Server Error` over HTTP, WebSocket and in both
  directions over WebRTC. The server logs the stack and answers `503` for
  an unexpected error in `proc.enter()`. `client.error` takes `hidden` for
  that. RTC peers report the original error locally through `error`. Local
  tab and worker calls and `MessagePort` peers keep the message.
- A worker and both ends of a direct RTC link answer a returned `Error`
  with its message and code (`500` by default), and a thrown `ETIMEOUT`
  with `408`.
- What a packet handler of `Server` throws is logged, the process goes on.
  Frames that come with the WebSocket upgrade request are read once the
  connection has its listeners. A malformed packet is answered with its id
  when that is a string.
- Options `maxUnclaimedStreams` (4096) and `maxUnclaimedBytes` (64 MiB) of
  `Server`, `MetacomProxy`, `MetacomRouter` and `MetacomPeer` bound the
  inbound streams of a connection or port that no handler took with
  `getStream`; a stream past them is answered `429`. `StreamQuota` and
  `MetaReadable` `claim()`, `claimed` and `waiting` carry it.
  `client.getStream` claims a stream. While a claimed reader is behind, the
  server stops reading its WebSocket; a reader that takes nothing for
  30 seconds fails its stream.
- Option `maxUnsentBytes` (16 MiB) of `Server`: above it a connection is
  not read until a quarter of it is left, and closed with alert `limit`
  once it takes nothing for 30 seconds.
- A WebSocket message counts 256 bytes for each fragment against
  `maxMessageSize`, and empty fragments are not kept.
- `Listener.listen()` starts the `headersTimeout` and `requestTimeout`
  checks of the HTTP servers behind it.
- A failed link closes its transport after one second when the peer does
  not read the alert. A closed RTC channel stops accepting calls immediately,
  even while its last replies are opening. A discarded sealed call leaves
  no pending id.
- A failed reply or broadcast write is reported locally. Broadcasts skip
  unavailable peers and continue to the others. Stream termination reports
  a failed write through `error`. A worker releases a failed upload route
  and answers `503` when the upstream write throws.
- A failed worker heartbeat write closes the tab connection or RTC bridge.
  A failed connection attempt leaves no handshake timer behind.
- The link no longer keeps a table of plain inbound streams: test option
  `plainLimit` and `tracked.plain` are removed.
- A stream a host opens sealed under the id of a sealed stream of its peer
  takes that id out of the count of streams the peer has open. Before, the
  id stayed counted for the rest of the connection.
- A `restore` that ends after the next connection started its own leaves
  the queue of calls alone.
- A session stays in memory while a client holds it and `finalizeSession`
  ends it for all. The session cookie is host-only, `HttpOnly`,
  `SameSite=Lax`, `Secure` over TLS and ends with the browser session.
- The RTC bridge bounds its queue by bytes, counting 256 for each packet,
  instead of 1024 packets, and a packet past it closes the bridge. A
  failed RTC attempt closes the connection only while it is the current one.
- Queues of the link take from their head in constant time.
- A link past its 4096 sealed streams of a peer lets go the one the peer ended
  first, in constant time. Before, it searched them all for the oldest one
  that had ended, for each new stream.
- Breaking change for RTC hosts. `MetacomPeer` serves registered methods
  locally and rejects `upstream` and top-level `url`.
  Only local ports may share an upstream through `MetacomRouter`.
  Direct peer RPC, media relay and the worker RTC bridge remain available.
- Offline calls with no queue fail immediately. Calls waiting for keys
  can be cancelled before the link assigns a record number. A worker owns
  download reservations until the first stream packet arrives.
- Queued writes respect transport backpressure. A rejected numbered record
  fails the session immediately. Empty hop lists follow the same unknown
  network policy as the public connection description.
- Sealed text records use lookup tables for base64url, a sealed chunk is
  copied once, and an RTC host parses each packet once and reads its SDP
  only for protected traffic. A listener lets go of the first bytes of a
  connection once its protocol is known.
- `Listener` keeps no TLS contexts by server name, so names chosen by
  clients cannot grow its memory. It calls `secureContext` a second time
  during each handshake: return a ready context instead of creating one.
- `Server.listen` announces success once after retrying a busy port. Later
  errors of the HTTP server go to `console.error`: the first one used to
  disappear and the next one could end the process.
- Check the TypeScript usage examples and the RTC bridge version. Run
  [release benchmarks](benchmarks/README.md) manually.
- Every connection describes its protection as facts: `metacom.protection`,
  `client.protection`, `Context#protection`, `RouterClient#protection`,
  `ProxyContext#protection` and `peer.protection(peerId)` hold one frozen,
  JSON-safe `Protection` with `hops`, `endpoint`, `ordinary`, `selected` and
  `intermediaries`, replaced as a whole and announced by a `'protection'`
  event; hops report TLS, DTLS fingerprints and the selected ICE route, and
  `loopback` only from the URL or the accepted socket address
- A link nothing is known about is a `link: 'unknown'` network hop without
  encryption: a transport that reports no links, an empty hop list, a tab
  whose worker has no valid upstream description and a router port that is
  not a `MessagePort` are never described as local
- In a browser `authenticated: 'certificate'` means the browser accepted the
  certificate, including an exception the user made; Node.js clients report
  `'none'` for TLS hops, and server hops never report a certificate
- `status` is `{ connected, protection }`; `metacom:ready` and
  `metacom:status` carry the upstream's description, which a tab reads
  field by field and recomputes; `MetacomProxy` re-sends it when the
  upstream changes or is replaced, and `MetacomRouter` emits `'protection'`
  for its current upstream
- Breaking: the RTC bridge protocol is version 2: the owner reports its
  WebRTC hop with a `facts` message before `ready` and on change
- `'protection'` on a server `Client` is a local event and is never sent to
  the remote side
- Endpoint sessions: a `protection` policy on `Metacom`, `MetacomProxy` and
  `MetacomRouter` (initiator), `Server` and an RTC host `MetacomPeer`
  (responder) with `encryption`, `session`, `identity` (a private key or a
  `sign` hook), `trusted`, `verify` (only `true` accepts), `requireKey`,
  `names` and `timeout`; an identity's key pair is checked before traffic
- A SIGMA-I handshake over WebCrypto (X25519, Ed25519 or ECDSA P-256,
  HKDF-SHA-256, AES-GCM) with a transcript over every negotiated field and,
  for WebRTC, a binding to both DTLS fingerprints in role order;
  `protection.endpoint` reports `state`, `code`, `role`, `sealing`, `peer`,
  `audience`, `binding` and `id`, and a WebRTC hop is
  `authenticated: 'verified'` only for the bound certificates
- `metacom.exportBinding(label, context)`, `client.exportBinding` and
  `Context#exportBinding` derive 32 bytes from the exporter secret of the
  connection's established session under an application label (visible
  ASCII without spaces, up to 64 bytes, `metacom/` reserved) and an
  optional context of up to 1024 bytes, the same on both ends and
  different in any other session; `EPROTECTION` without an established
  session, for a tab behind the proxy, from the moment `close()` is called
  or the session's teardown begins, and when the session ends meanwhile.
  The exporter secret is a non-extractable key and is in no description
- `close()` on `Metacom` and on a server `Client` ends the endpoint session
  at once, before the transport reports the close, and drops what arrives
  meanwhile; `open()` right after `close()` waits for the transport to
  close and connects anew instead of resolving on the closing connection,
  and `active` is `false` in between. A WebSocket peer that does not answer
  the close frame within 1 second is let go then, with one `close` event,
  and events of a socket let go reach no later connection
- `close()` while a WebSocket connects, or while the client identity is
  checked, rejects the pending `open()` with `Connection closed` in every
  session mode; before, the socket opened anyway and the session was
  established
- `session: 'required'` holds calls, events and streams until established;
  `EUNTRUSTED`, `EHANDSHAKE` and `ERECORD` close without reconnect until
  `open()`, `EPROTECTION` (no session available) may reconnect, and
  `EUNENCRYPTED` refuses unencrypted network hops; one session per
  connection, and a handshake step that ends after its connection has no
  effect
- Before a session is established a link queues at most 1,024 packets and
  4 MiB, then alerts `limit`
- `endpoint.peer` names the key that completed the handshake: authorize by
  it only calls with `context.sealed`, or any call when `ordinary` is
  `endpoint`
- Selected protection: `protection.protect` (`'unit'`, `'unit/name'`,
  `'*'`, or a responder predicate) seals chosen calls with their replies
  and cancels, events and streams in the endpoint session with AES-256-GCM
  records (per-direction keys, strict 64-bit sequence nonces, 2^24 records
  per key, then reconnect with new keys); protected traffic never goes
  unsealed, it fails with `EPROTECTION`
- A connection whose session broke or ended writes nothing more in the
  clear, a server that requires a session sends no event before it, and a
  sealed stream replaces a plain one started with its id
- `register(unit, methods, { protect: true })` on `Server`, `MetacomRouter`,
  `MetacomProxy` and `MetacomPeer`: the methods run only for calls that
  arrived sealed, or over a local port
- `Context#sealed` and `ProxyContext#sealed`: the basis for authorizing by
  the session's peer key; `context.createStream` seals with its call,
  `context.getStream` refuses an unsealed stream in a sealed call
- `{ protect }` option for `createStream`, `createReadable`,
  `createBlobUploader` and `client.createStream`
- `metacom.relay(packet, data, protect, timeout)` handles worker traffic
  with a boolean protection flag. Packet proxies receive a `sealed` flag.
- The client's endpoint session becomes `established` only after the
  server's first sealed record proves it holds the keys
- Replayed, reordered, spliced or cut records fail with `ERECORD` and close
  the connection; unsealed packets for sealed calls and protected streams,
  including their closing packets, are dropped and reported as
  `EPROTECTION`
- Breaking: inside an endpoint session every binary chunk carries a kind
  byte after its id (`0x00` plain, `0x01` record); both ends switch at the
  accept and the confirm, whatever the session outcome
- A link opens at most 256 records or 8 MiB at a time and keeps arrival
  order; it accepts at most 4,096 open protected streams (then alerts
  `limit`) and remembers 65,536 open plain streams, forgetting the oldest;
  it lets go of a stream of the peer that it terminates
- Transports may implement `pause()` and `resume()`: a Node.js server stops
  reading a connection with more than 16 MiB waiting to be opened and
  resumes below 4 MiB, and its heartbeat keeps a paused connection alive
- Routers forward at most 1,024 streams per port through the upstream and
  answer `429 Too many streams` past it; a finished upload stops counting,
  takes no further chunks (400) and keeps its route only to pass server
  errors, for the last 1,024 finished uploads of a port
- Tabs behind `MetacomProxy` see their worker's endpoint session
- Procedure `enter(context)` and `leave(context)` receive the call context,
  so hosts can limit calls per client; an `enter` refusal with a numeric
  `code` is answered with that code
- Calls take `{ signal, timeout }` in `api[unit][name](args, options)` and
  `peer.call`: `timeout` is an integer 0..2147483647 ms, `0` starts no timer
  and requires a signal, other values throw `TypeError`; an abort rejects
  with `signal.reason`, the timer with `MetacomError` code `ETIMEOUT`, and
  both send `{ type: 'cancel', id }` for a written call or drop a queued one
- New wire packet `{ type: 'cancel', id }`, never answered; the call packet
  carries `timeout` only when the caller passed it, and routers read it
- Handlers get `context.signal` on `Server`, `MetacomRouter`,
  `MetacomProxy` and port links: it aborts with `ECANCELED` on cancel and
  `ECONNRESET` on close; a cancel works only for a call of the same
  connection or port, an aborted call is not answered, and a duplicate
  active id is answered 409; `client.createContext(signal)` is the host hook
- A closed transport rejects written calls with `ECONNRESET` and
  `metacom.close()` rejects all pending calls; a late reply for an unknown
  id is dropped silently instead of raising "Callback not found"
- Routers accept cancel and deliver it upstream; a closed tab or port
  cancels its forwarded calls and aborts its local handlers; a call packet
  `timeout` overrides the route lifetime and `0` skips the sweep; routes
  dropped by the sweep are cancelled upstream; a closed upstream answers
  503 to calls already written, while calls still queued, also during
  `restore`, wait for the reconnect and stay cancellable
- Routers answer 409 to a port call whose id is pending for a call of the
  router's own upstream connection, and 400 to a call packet with an
  invalid `timeout`; `router.close()` also closes ports attached with an
  empty id
- New `Metacom.cancel(id)`, `Metacom.queued(id)` and `Metacom.pending(id)`;
  `Metacom.deliver(data, timeout, id)` takes the call id
- `register` on `Server`, `MetacomRouter`, `MetacomProxy` and `MetacomPeer`
  returns `unregister()`: identity-checked and idempotent, it drops an empty
  unit and its introspection entry; router and peer `register` throw
  `TypeError` for `access` other than `'public'`
- A `{ type: 'cancel' }` packet posted to the HTTP `/api` is answered 400
- Fix: the HTTP server transport emits `close` from the response, not the
  request, which closed as soon as the body was read and destroyed the
  `Client` before the handler replied
- `MetacomError` is exported from `lib/utils.js` and its `code` may be a
  string; `MetacomPacket.error.code` is `number | string`
- WebSocket `Connection.send` accepts any `ArrayBufferView`, server frames
  are written without intermediate objects
- `Frame.binary` takes the bytes of any `ArrayBufferView`. Before, a view of
  wider elements gave one byte for each element and a `DataView` an empty
  payload.
- WebSocket server ping timer does not keep the process alive
- `MetacomProxy` owns the tab protocol: it sends `metacom:ready` and
  `metacom:status`, while `MetacomRouter` carries only packets
- Breaking: download announcements `metacom:stream` go as JSON packets only,
  object announcements are ignored
- Breaking: `lib/transport.js` no longer re-exports client transports,
  import them from `lib/client.js`
- Add port mode to `MetacomPeer`: `new MetacomPeer({ port, callTimeout })` is
  a symmetric link on one `MessagePort` where both ends serve units and use
  `call`, `send`, `subscribe`, and `unsubscribe`; packets are posted as
  objects, so structured types survive
- Unknown TLS names are refused with the unrecognized_name alert before the
  handshake
- Add multi-protocol `Listener`: one port, protocols by the first bytes, TLS
  by SNI and ALPN, handlers for `http/1.1`, `h2`, and a provider
  `{ connection, datagram }`
- Add `domains` and `matchDomain`: exact name, one label, and every subdomain
- Close clients and the WebSocket server when `Server` is fed by a listener
- Send pagehide disconnect synchronously through the tab port after queued
  packets, falling back to the worker when the port is missing
- Add fixed media slots to `RtcConnection`: `setTrack`, `sender`, `receiver`,
  and a `track` event, switched with `replaceTrack` and no renegotiation
- Add `RtcConnection`: reliable WebRTC data channels negotiated through a
  signaling adapter, with messages scoped by source, target, and generation
- Add `RtcChannelEndpoint`: bounded message framing and data channel
  backpressure
- Add opt-in `webrtc` client transport `ClientRtcTransport` and browser
  exports
- Add `MetacomRouter`: browser-safe routing extracted from `MetacomProxy`
- Add `MetacomPeer` to host local APIs over RTC in tabs
- Add `MetacomRtcBridge` to route worker upstreams through authorized RTC
  owner tabs
- Add browser integration tests and runnable WebRTC examples
- Breaking: client transports live in `lib/client.js`
- Breaking: server transports in `lib/transport.js`
- Renamed `lib/chunks.js` to `lib/chunks-node.js`
- Service worker proxy: route calls and streams by ids created in tabs
- Add local units to `MetacomProxy`: `register`, `broadcast`, handler context
- Queue calls while offline, `restore` hook runs before the queue is flushed
- Add `Metacom.createReadable()` and `Client.createStream(name, size, id)`
- Add `generateId` option to `Metacom`, `MetacomProxy` and `Server`
- Add `Metacom.create()` to build a connection without opening it
- Event transport: worker handshake, heartbeat, reconnect after worker restart
- Remove closed tabs with their routes, terminate their uploads
- Breaking: `proxy` option is removed, `setProxy(proxy)` takes an object with
  `packet` and `binary` methods
- Breaking: server stream without tab id is not delivered through the proxy
- Add `Server.register(unit, methods, { access })` with built-in
  introspection, non-API requests go to the server `request` event
- Add `context.client` to router, proxy, and peer handlers, like server
  `Client`: `emit`, streams, and `close` event
- Breaking: router attach option `client` is renamed to `clientId`
- Breaking: upstream events go only to ports that loaded the event unit
- Router accepts `metacom:stream` announcements sent as text
- Frozen event data is serialized once for all clients
- Export `parseMethod`, `isStreamMeta`, `startInterval`, `emitError`, and
  `retireRtcGeneration`
- Export `isApiPath`
- Export `encodeEvent`
- Fix chunk order: read websocket binary frames as `ArrayBuffer`
- Fix reconnect after failed `open()` and duplicate error on failed connect

## [3.2.6][] - 2025-09-20

- Migrate tests from metatests to Node.js native test runner
- Update dependencies, and remove metatests
- Update Node.js engine requirement to >=18, update CI

## [3.2.5][] - 2025-05-25

- Add node.js 23 and 24 to CI
- Update dependencies

## [3.2.4][] - 2024-09-01

- Update eslint to 9.x and prettier with configs
- Add node.js 22 to CI

## [3.2.3][] - 2024-04-27

- Fixed ping packets
- Update dependencies

## [3.2.2][] - 2024-03-26

- Fixed MetaReadable and MetaWritable

## [3.2.1][] - 2024-02-12

- Added call limits with queue to hooks
- Fix conversion of custom thrown exceptions for response to client
- Update dependencies

## [3.2.0][] - 2023-12-10

- Remove `EventEmitter` polyfill, use polyfill from metautil 5.0.0
- Stop using deprecated `fetch` polyfill from metautil
- Do not add `online` event if we have no `window`
- Implement simple websocket server
- Fixed MetaReadable stream
- Fixed timeouts in unittests
- Package maintenance: update dependencies and eslint and CI configs

## [3.1.2][] - 2023-10-22

- Fix: proc timeout reached error detection

## [3.1.1][] - 2023-10-09

- Fix: do not serve API over http and ws on balancing port

## [3.1.0][] - 2023-10-06

- Decompose bind to init and listen to handle EADDRINUSE and escalate error
- Fix buffer length calculation for unicode strings
- Drop node.js 16 and 19 and update dependencies

## [3.0.6][] - 2023-09-13

- Log requests to static
- Template pages for HTTP errors

## [3.0.5][] - 2023-09-08

- Check static handler class
- Update dependencies

## [3.0.4][] - 2023-08-20

- Bugfixes: event packets parsing and prevent echo

## [3.0.3][] - 2023-08-19

- Bugfixes: sendEvent call, checking http or ws transport

## [3.0.2][] - 2023-08-14

- Bugfixes: MetaReadable, binary packages parsing and serialization
- Refactoring: Transport API unification

## [3.0.1][] - 2023-06-22

- Add `MetacomUnit` method `post` not emitting `*`
- Fix invalid event packets parsing in server client
- Package maintenance: update code style and dependencies

## [3.0.0][] - 2023-06-30

- Implement metacom3 specs: https://github.com/metarhia/Contracts/blob/master/doc/Metacom.md
- Implement metacom streams
  - Websocket bidirectional streaming
  - Multiple simultaneous streams
  - Interaction with nodejs streams
  - File streaming
- Pass certain port for `Server` in `options`, do not pass `threadId`
- Generate UUID for each RPC call to track logic
- Add `Context` and `State` classes
- Change contracts `Client` and `Channel`
- Fix setTimeout and setInterval leaks
- Support pipe readable (for large files)
- Support SNI callback for TLS transport
- Support Content-Range, Accept-Ranges, Content-Length headers
- Move `serveStatic` to impress
- Serve static from balancing port
- Use `fetch` polyfill from metautil
- Convert package_lock.json to lockfileVersion 2
- Unify `EventEmitter` implementation
- Drop node.js 14 support, add node.js 20
- Add `node:` prefix for all internal modules
- Update dependencies

## [2.0.7][] - 2022-05-09

- Fix client to support falsy results parsing
- Add reading cors.origin from server config in impress
- Removed duplicated error handling
- Remove duplicated EventEmitter in MetacomInterface

## [2.0.6][] - 2022-04-26

- Fix missing channel handling in Client
- Fix default `httpCode` in `Channel#error()` calls
- Add custom http headers for rpc hooks
- Prevent return after semaphore enter

## [2.0.5][] - 2022-03-18

- Fix clients Map memory leak
- Add static create method for server-side Client
- Add open and close events in browser-side Client
- Add common content types (MIME) to collection
- Pass custom errors with `code` thrown or returned from handlers
- Update dependencies

## [2.0.4][] - 2021-10-12

- Return index.html not only from the root folder
- Fix parse broken JSON packets
- Fix detecting ping packets (empty objects)
- Fix error logging and passing to client
- Validation `call` identifier type

## [2.0.3][] - 2021-09-23

- Remove `toString` in `receiveBody` to be compatible with ws

## [2.0.2][] - 2021-09-11

- Rework Channel and Server
  - Decompose Channel to WsChannel and HttpChannel
  - Move event handlers from Server to WsChannel and HttpChannel
  - Return after error to avoid double reply and logging
  - Update typings

## [2.0.1][] - 2021-09-03

- Simplify Channel/Session machinery
  - Collections: sessions, channels
  - Decompose: extract transport and static modules
- Fix: empty packet structure error

## [2.0.0][] - 2021-08-19

- Support GET requests and change calls: `hook` and `invoke`
- Add `redirect` method to `Client` with delegation to `Channel`
- Update dependencies

## [1.8.2][] - 2021-08-06

- Rewrite `Client` method `startSession` and `restoreSession` to remove access
  to `auth.provider` and work with database structure, move this to application
  leyer where we `know` auth specific DB structure
- Move types to package root

## [1.8.1][] - 2021-07-10

- Move split and parseParams to metautil
- Fix custom errors over http transport
- Remove timeout in Server duplicated in rpc call (Procedure class)

## [1.8.0][] - 2021-07-07

- Add http hooks with custom method names
- Fix Metacom typings
- Improve url parsing

## [1.7.5][] - 2021-07-01

- Fix Metacom typings
- Update dependencies

## [1.7.4][] - 2021-06-26

- Update Metacom exports
- Throw errors on wrong configs
- Update Client implementation in /distr

## [1.7.3][] - 2021-06-08

- Fix passing validation error to the client

## [1.7.2][] - 2021-06-06

- Move @types/ws to dev dependencies to reduce prod module size

## [1.7.1][] - 2021-06-03

- Update dependencies for security reasons

## [1.7.0][] - 2021-05-24

- Fix method access check
- Rename id field to support new auth

## [1.6.1][] - 2021-04-13

- Fix and improve typings
- Publish typings to npm package

## [1.6.0][] - 2021-03-15

- Implement port re-bind
- Disable Nagle's algorithm if configured
- Read timeouts from config (remove hardcoded constants)
- Refactor and improve code style
- Add typing for Metacom class

## [1.5.3][] - 2021-02-28

- Marshal timeout error to the client side
- Get user ip from Client class: `context.client.ip`
- Change queue configuration: https://github.com/metarhia/impress/issues/1484

## [1.5.2][] - 2021-02-23

- Update metautil to 3.5.0, change `await timeout` to `await delay`
- Remove channel from collection on connections close
- Add Client event: 'close' for http and websockets
- Delegate server and browser socket on 'error' handler

## [1.5.1][] - 2021-02-19

- Fix restore session for Channel

## [1.5.0][] - 2021-02-19

- Move Semaphore and timeout to metautil
- Decompose Channel.prototype.rpc
- Use new impress class Procedure

## [1.4.0][] - 2021-02-17

- Fix error passing to client side
- Call application.invoke to execute methods with schema validation
- Don't pass context to `application.getMethod`
  - Pass context to application.invoke
  - Now proc is a struct, not just method with injected context

## [1.3.1][] - 2021-02-09

- Revert to lock-file version 1
- Fix memory leak: remove sessions from collection by token

## [1.3.0][] - 2021-02-07

- Fix channel collection memory leak and duplication
- Change `Server` constrictor signature to `(config, application)`
- Fix spelling in method: Channel.startSession

## [1.2.0][] - 2021-02-04

- Move cookies operations from impress/auth
- Move sessions from impress/auth

## [1.1.0][] - 2021-01-08

- Use metautil instead of metarhia/common

## [1.0.0][] - 2020-12-21

- Metacom protocol implementation for client and server
- Support ws, wss, http and https transports
- Automatic reconnect on network errors or disconnect
- Server-side introspection and Client-side scaffolding
- Domain errors passing to browser client code
- Support ping interval (default 60s) and call timeout (default 7s)
- Reconnect active connections on browser `onlene` event

## [0.0.0][] - 2018-04-14

Module stub v0.0.0 and all before 1.0.0 are experiments with syntactic and
binary structures and multiple different ideas originated from JSTP and old
protocols like USP and CLEAR.

[unreleased]: https://github.com/metarhia/metacom/compare/v3.2.6...HEAD
[3.2.6]: https://github.com/metarhia/metacom/compare/v3.2.5...v3.2.6
[3.2.5]: https://github.com/metarhia/metacom/compare/v3.2.4...v3.2.5
[3.2.4]: https://github.com/metarhia/metacom/compare/v3.2.3...v3.2.4
[3.2.3]: https://github.com/metarhia/metacom/compare/v3.2.2...v3.2.3
[3.2.2]: https://github.com/metarhia/metacom/compare/v3.2.1...v3.2.2
[3.2.1]: https://github.com/metarhia/metacom/compare/v3.2.0...v3.2.1
[3.2.0]: https://github.com/metarhia/metacom/compare/v3.1.2...v3.2.0
[3.1.2]: https://github.com/metarhia/metacom/compare/v3.1.1...v3.1.2
[3.1.1]: https://github.com/metarhia/metacom/compare/v3.1.0...v3.1.1
[3.1.0]: https://github.com/metarhia/metacom/compare/v3.0.6...v3.1.0
[3.0.6]: https://github.com/metarhia/metacom/compare/v3.0.5...v3.0.6
[3.0.5]: https://github.com/metarhia/metacom/compare/v3.0.4...v3.0.5
[3.0.4]: https://github.com/metarhia/metacom/compare/v3.0.3...v3.0.4
[3.0.3]: https://github.com/metarhia/metacom/compare/v3.0.2...v3.0.3
[3.0.2]: https://github.com/metarhia/metacom/compare/v3.0.1...v3.0.2
[3.0.1]: https://github.com/metarhia/metacom/compare/v3.0.0...v3.0.1
[3.0.0]: https://github.com/metarhia/metacom/compare/v2.0.7...v3.0.0
[2.0.7]: https://github.com/metarhia/metacom/compare/v2.0.6...v2.0.7
[2.0.6]: https://github.com/metarhia/metacom/compare/v2.0.5...v2.0.6
[2.0.5]: https://github.com/metarhia/metacom/compare/v2.0.4...v2.0.5
[2.0.4]: https://github.com/metarhia/metacom/compare/v2.0.3...v2.0.4
[2.0.3]: https://github.com/metarhia/metacom/compare/v2.0.2...v2.0.3
[2.0.2]: https://github.com/metarhia/metacom/compare/v2.0.1...v2.0.2
[2.0.1]: https://github.com/metarhia/metacom/compare/v2.0.0...v2.0.1
[2.0.0]: https://github.com/metarhia/metacom/compare/v1.8.1...v2.0.0
[1.8.2]: https://github.com/metarhia/metacom/compare/v1.8.1...v1.8.2
[1.8.1]: https://github.com/metarhia/metacom/compare/v1.8.0...v1.8.1
[1.8.0]: https://github.com/metarhia/metacom/compare/v1.7.5...v1.8.0
[1.7.5]: https://github.com/metarhia/metacom/compare/v1.7.4...v1.7.5
[1.7.4]: https://github.com/metarhia/metacom/compare/v1.7.3...v1.7.4
[1.7.3]: https://github.com/metarhia/metacom/compare/v1.7.2...v1.7.3
[1.7.2]: https://github.com/metarhia/metacom/compare/v1.7.1...v1.7.2
[1.7.1]: https://github.com/metarhia/metacom/compare/v1.7.0...v1.7.1
[1.7.0]: https://github.com/metarhia/metacom/compare/v1.6.1...v1.7.0
[1.6.1]: https://github.com/metarhia/metacom/compare/v1.6.0...v1.6.1
[1.6.0]: https://github.com/metarhia/metacom/compare/v1.5.3...v1.6.0
[1.5.3]: https://github.com/metarhia/metacom/compare/v1.5.2...v1.5.3
[1.5.2]: https://github.com/metarhia/metacom/compare/v1.5.1...v1.5.2
[1.5.1]: https://github.com/metarhia/metacom/compare/v1.5.0...v1.5.1
[1.5.0]: https://github.com/metarhia/metacom/compare/v1.4.0...v1.5.0
[1.4.0]: https://github.com/metarhia/metacom/compare/v1.3.1...v1.4.0
[1.3.1]: https://github.com/metarhia/metacom/compare/v1.3.0...v1.3.1
[1.3.0]: https://github.com/metarhia/metacom/compare/v1.2.0...v1.3.0
[1.2.0]: https://github.com/metarhia/metacom/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/metarhia/metacom/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/metarhia/metacom/compare/v0.0.0...v1.0.0
[0.0.0]: https://github.com/metarhia/metacom/releases/tag/v0.0.0
