# Metacom Communication Protocol for Metarhia

[![ci status](https://github.com/metarhia/metacom/workflows/Testing%20CI/badge.svg)](https://github.com/metarhia/metacom/actions?query=workflow%3A%22Testing+CI%22+branch%3Amaster)
[![snyk](https://snyk.io/test/github/metarhia/metacom/badge.svg)](https://snyk.io/test/github/metarhia/metacom)
[![npm version](https://badge.fury.io/js/metacom.svg)](https://badge.fury.io/js/metacom)
[![npm downloads/month](https://img.shields.io/npm/dm/metacom.svg)](https://www.npmjs.com/package/metacom)
[![npm downloads](https://img.shields.io/npm/dt/metacom.svg)](https://www.npmjs.com/package/metacom)

Metacom protocol specification:
https://github.com/metarhia/Contracts/blob/master/doc/Metacom.md

## Client usage

```js
const { Metacom } = require('metacom'); // for Node.js
import { Metacom } from 'metacom'; // for browser
// const { Metacom } = require('metacom'); // for backend
const metacom = await Metacom.connect('ws://domainname.com:8000');
const { api } = metacom;
try {
  await metacom.load('auth'); // Load `auth` interface
  await api.auth.status(); // Check session status
} catch (error) {
  await api.auth.signIn({ login: 'marcus', password: 'marcus' });
}
await metacom.load('example'); // Load `example` interface
const result = api.example.methodName({ arg1, arg2 });
```

### In a browser

`metacom.mjs` imports `./metautil.js`. A bundler that reads the field `browser`
of `package.json` takes the package `metautil` for it. Without a bundler serve
the browser bundle of the same Metautil as `metautil.js` beside `metacom.mjs`.

The oldest browsers it runs in are approximately Chrome 119, Firefox 121 and
Safari 17.4, the first with `Promise.withResolvers`.

### Cancelling calls

Every call takes options as the second argument,
`api.unit.method(args, { signal, timeout })`:

```js
const controller = new AbortController();
const pending = api.storage.readRanges(args, {
  signal: controller.signal,
  timeout: 0, // no timer, the signal ends the call
});
controller.abort(); // `pending` rejects with `controller.signal.reason`
```

- `timeout` (ms) defaults to `callTimeout` (7 seconds). It must be an integer
  from 0 to 2147483647 (the longest timer), else `TypeError`. `0` starts no
  timer and requires a `signal`, so a call that may run for long always has an
  owner who can end it.
- A signal that is already aborted rejects with its reason and sends nothing.
  An abort later rejects with `signal.reason`, and the timer rejects with
  `MetacomError { code: 'ETIMEOUT' }`. Both then send `{ type: 'cancel', id }`
  for a call already written or assigned a record number. A call still
  waiting for a connection or for keys is withdrawn from the queue.
  The cancel packet is never answered.
- A closed transport rejects the calls it had written with
  `{ code: 'ECONNRESET' }`; calls queued for reconnect wait for it, and a
  `timeout: 0` call never expires in the queue. `metacom.close()` rejects all
  pending calls with `ECONNRESET`.
- A reply that arrives after the call was cancelled, timed out or answered is
  dropped silently.
- The call packet carries `timeout` only when the caller passed it. Servers
  ignore it, routers read it (see the service worker proxy).
- On HTTP a call is one request: aborting the call aborts its `fetch`, and the
  server sees the response close.

Cancellation is cooperative: it stops the handler's work if the handler
watches `context.signal` and does not undo what was already committed, so the
caller does not know the outcome of a call it cancelled.

## Server usage

`Server` takes an application with `console` and options. Plain method units
can be registered on it: handlers get `(args, context)` like worker and peer
handlers, and the built-in `system/introspect` describes registered units
when the application has no introspection of its own.

An application with `getMethod` can supply `introspect(units, context)`.
It receives the requested names, including versions such as `chat.2`, and
returns the visible methods keyed by those names. This hook owns the whole
description. An explicit `system/introspect` procedure takes precedence and
keeps its access, admission and shutdown checks. The fallback is public
and follows the server's protection policy. Use the RPC envelope at
`POST /api` to pass an array. The URL form merges body and query fields
into an object.

```js
const { Server } = require('metacom');

const server = new Server({ console }, { host, port, protocol: 'http' });
server.register('chat', {
  send: async ({ text }, context) => {
    context.client.emit('chat/message', { text });
    return { sent: true };
  },
});
server.register('admin', { stats }, { access: 'session' });
// Requests outside /api, for example static files
server.on('request', ({ req, res }) => staticFiles(req, res));
await server.listen();
```

Event data frozen with `Object.freeze` is treated as immutable: when it is
emitted to many clients, the packet is serialized once.
Registered units are `public` unless `access` is given; a method registered
with a name the application also has shadows the application one.
`isApiPath(url)` tells metacom paths from the rest. A `request` handler that
frees something on `close` of its reply has to listen to `close` of `req.socket`
as well: over HTTP/1 Node.js may not tell a reply that waits behind another one.

`register` on `Server`, `MetacomRouter`, `MetacomProxy`, `MetacomPeer` and a
direct WebRTC client checks all handlers before publishing the group. A
failed registration leaves existing methods in place. The returned
`unregister()` removes the methods of that registration and drops an empty
unit. A newer registration of the same name survives the removal of an
older one. Calling the remover again does nothing. Introspection reads the
same registry, so a removed method disappears from it. Calls already running
keep their handler. Hosts without sessions (`MetacomRouter`,
`MetacomProxy`, `MetacomPeer` and direct WebRTC clients) accept `access`
`'public'` or none. Any other value throws a `TypeError`.

```js
const unregister = server.register('chat', { send });
unregister(); // `chat/send` answers 404 again
```

Handler `context.signal` is an `AbortSignal` of the call. It aborts with
`{ code: 'ECANCELED' }` when the caller sends a cancel packet and with
`{ code: 'ECONNRESET' }` when the connection closes. A cancel is accepted only
from the connection that made the call, so one client cannot stop the call of
another, and a cancel for an unknown or already answered id is ignored. A call
that is aborted is not answered, even if its handler returns later, and one
that waits in `proc.enter()` is not invoked. A host that wraps handlers, for
example with its own timeout, may replace `context.signal` with
`AbortSignal.any([context.signal, own])`, never drop the original. A second
active call with the same id on one connection is answered `409`.
A cancel packet posted to the HTTP `/api` is answered `400`: a request is one
call and has nothing to cancel.
`client.createContext(signal)` is the host side of it.

### Errors

A handler that returns an `Error` fails the call with its `message` and
`code` (`500` when absent). Over HTTP, WebSocket and in both directions
over WebRTC, a thrown error keeps its text only with a numeric `code`,
`ETIMEOUT` (answered with the code `408`, but not one of a system call such as
a DNS query) or `EPROTECTION`. For any other exception
the caller gets `500 Internal Server Error`.

The HTTP status is the code of the error, but for a call that ran out of time:
its status is `504` while the `code` in the body stays `408`. The status `408`
would let a client send the request again by itself, and the handler may still
be at work on the first one.

`isMetacomError(error)` tells whether Metacom itself wrote the text of an error
whose `code` is not a number, such as `ETIMEOUT` or `EPROTECTION`. A driver may
use the same codes with a text about the host, and `MetacomError` may carry any
text a peer replied with. An error of Metacom that came over a `MessagePort` is
recognized too, and so is `EPROTECTION` from a server. A server answers a thrown
`ETIMEOUT` with the code `408`, which is not recognized.

`Server` logs the stack. An unexpected exception in `proc.enter()` gives
`503 Service Unavailable`. On WebRTC, listen for `error` on the local
`MetacomPeer` or `Metacom` to receive the original error with its stack.
Local calls between a tab and its worker and calls over a `MetacomPeer`
`MessagePort` keep the text of thrown errors.
The first two map codes as `Server` does, a port passes any code.

### Sessions

`client.startSession(token, data)` keeps a session in the memory of the
process and, over HTTP, sets the `token` cookie: `Path=/`, `HttpOnly`,
`SameSite=Lax`, `Secure` over TLS or when a proxy in `trustedProxies` sends
`X-Forwarded-Proto: https`, without `Domain`, so it goes to this host only,
and without `Expires`, so it ends with the browser session.
`client.restoreSession(token)` attaches a session that another client of
the process holds. A session stays in memory while a client holds it; the
last one that closes or starts another session lets it go.
`finalizeSession()` ends it for every client that holds it: their next
calls have no session, get `403` from methods that need one, and nobody
restores it. A call still waiting in `proc.enter()` loses it too.
`session.active` tells a running handler whether it still holds. After the
client disconnected, `startSession` returns `false`. An HTTP request is one
client, so a session it starts ends with its response unless a WebSocket
client holds it.

`client.closed` is `true` from the moment the connection is closed, before the
event `close`. A handler that keeps something for a client until its `close`
looks at it first, after the last `await`: the event of a closed client does not
come again. The client of a `MetacomRouter` handler has it too.

Keep sessions that outlive connections in the
application, for example in its database.

### Limits of a connection

Some limits are lower while a client is not known to the server. It is known
while one of these holds:

- It has an application session: a handler called
  `client.startSession(token, data)`, `client.initializeSession(token, data)` or
  `client.restoreSession(token)` for it, usually after its sign-in, and nobody
  called `finalizeSession()` since.
- Its endpoint session is established and `trusted` or `verify` in the
  `protection` of the server accepted the key of the client.

While `verify` works on a key the client is not known. The server does not read
a WebSocket meanwhile, so an honest client may write a large message right
behind its handshake: it is measured after the verdict.

A key alone does not count, a client can make as many as it likes. Nor does a
sign-in the application only remembers itself, in a field of its own or in a
database: it has to call one of the three methods, or give a `verify`. A server
that needs larger messages from clients it does not know raises the options
`maxInitial...` below.

- A reply waits in memory while the socket is full. Above `maxUnsentBytes`
  (16 MiB by default, counting 256 bytes for each packet besides its own) the
  server stops reading that connection, so it sends no more calls, and reads
  again below a quarter of it. A reply the socket has begun to send is not
  counted, so a connection may hold one of any size besides. A connection above
  the mark has to take 256 KiB, or a quarter of a smaller mark, in each two
  minutes, else it is closed with alert `limit`; where the system holds 2 MiB,
  see the next point, that needs about 140 kbit/s. So reading stops for about 96
  minutes at most, unless running calls and events add more.
- Output that waits in the socket has to move by 1 MiB, or all of it if less,
  in each 16 times `messageTimeout`, 8 minutes, else the connection is closed,
  whatever the client sends. That is the rate asked of a message, about 17
  kbit/s. The time is long because a system tells of room in its own buffer only
  after much of it has left: on a fast link that slows down up to 2 MiB, which
  then needs about 35 kbit/s. A message is written in pieces of 256 KiB, so a
  long one that is being read shows it.
- The WebSocket heartbeat looks every 10 seconds whether anything arrived from
  the client, a part of an unfinished frame included, or whether it took output
  that waited for it. A client that did neither gets a ping. Its pong comes only
  after all output before the ping: it has 30 seconds for each 64 KiB the server
  sent lately, 8 minutes at most, and is closed 10 seconds after the ping when
  that was little. So a client that only reads, or whose pong waits behind its
  own large message, is not taken for dead.
- Pings of a client that arrive while its socket still sends something get
  one pong, for the last of them.
- A stream that a client opened and no handler took with `getStream` is
  unclaimed. A connection holds at most `maxUnclaimedStreams` (4096) of
  them, together at most `maxUnclaimedBytes` (64 MiB), each counting its
  id, its name and 256 bytes, and 256 for each chunk besides its own. While
  the client is not known the bytes are at most `maxInitialUnclaimedBytes` (4
  MiB). A stream past either bound is answered `429`, a chunk past the bytes
  fails its stream with `400`. A stream may still arrive before the call that
  reads it.
- While a claimed stream has more chunks than its reader took (its
  `highWaterMark`, 32 chunks), the server stops reading the connection,
  so other calls of the connection wait as well. A stream whose reader
  takes nothing for 30 seconds fails with `400`; a slow reader that keeps
  taking chunks does not, however many wait. At most 64 MiB of one stream
  waits for its reader.
- A WebSocket text message has at most `maxTextSize` bytes (4 MiB by
  default), and `maxInitialTextSize` (256 KiB) while the client is not
  known. A sealed call is about a
  third longer than its packet. A binary message, such as a chunk of a
  stream, has at most `maxMessageSize` (16 MiB), which bounds texts too, and
  `maxInitialBinarySize` (1 MiB) while the client is not known. An
  uploader of `createBlobUploader` sends chunks of 64 KiB, `stream.write`
  sends what it is given as one message. A message past its limit closes the
  connection with code `1009` once its length is declared, before its payload
  arrives.
- A WebSocket message counts 256 bytes for each of its fragments against its
  limit. In one frame or in many, it goes on while each `messageTimeout` (30
  seconds) brings 64 KiB of it, about 17 kbit/s: a text of 4 MiB takes 32
  minutes at most, a binary message of `maxMessageSize` (16 MiB) about 2 hours,
  a message under 64 KiB one timeout. A slower one closes the connection with
  `1008`. The time does not run while the server itself has stopped reading the
  connection, and goes on where it stopped; what has arrived of the message is
  kept, within its limit, and the pause is bounded above. Browsers built on
  Chromium fragment large messages, others send them in one frame.
- A connection has at most `maxCalls` (1024) calls in flight, running or
  waiting in the queue of their procedure; a new one is answered `429`. A
  cancelled call counts until its handler returns.
- A connection may send `maxMalformedPackets` (8) packets that break the
  protocol: text that is not JSON, an unknown type, a missing or wrong
  field. Each is answered, the next one closes the connection. A chunk or
  an end of a stream the server no longer has is answered `400` and does
  not count.
- An error in a packet is logged as one line without a stack. Text of the
  client in it is cut to 200 characters, its control characters are
  escaped. Errors of handlers are logged with their stack and causes: the
  message cut to 1000 characters and escaped, so only frames, at most 50, are on
  lines of their own.
- A connection the server closes for one of these limits, with code `1008` or
  `1009`, leaves one line with the source, the code and the reason. A failed
  endpoint session leaves one with its own code instead.
- The body of an HTTP request has at most `maxBodySize` bytes (4 MiB by
  default), and `maxInitialBodySize` (256 KiB) unless the request has the
  cookie of a session that is in the memory of the process, so one a WebSocket
  client or a running call holds. A longer one is answered `413`. Nothing else
  is known of a client before its body is read. An application whose HTTP
  clients send longer bodies otherwise raises `maxInitialBodySize`.
- A reply over HTTP has to move by 1 MiB, or all of it if less, in each 16
  times `messageTimeout`, 8 minutes, like output of a WebSocket. Else its
  connection is closed, over HTTP/2 only its stream. The time a reply waits
  behind an earlier one of its connection does not count. A host that answers
  requests outside `/api` limits its own replies.

### Sending replies before shutdown

Stop admitting calls in the host, then `await server.drain(remainingMs)`
before closing the listener and server. This waits for queued and running
RPCs on current connections, including sealing replies and flushing local
writes. A disconnected caller releases the wait. No acknowledgement from
the peer is required.

The result is `true` on completion or `false` when the budget expires
(default 5000 ms). A zero budget allows only an immediate check. Expiry
leaves calls and connections alone. Calling `close()` directly can discard
unsent replies.

### Behind an HTTP proxy

`client.source` is the address of the visitor, used in logs and by hosts
for limits by address. For requests outside the API, the server emits
`request` with `{ req, res, source }` using the same address rule.
By default it is the address of the TCP connection,
so behind a proxy such as nginx every visitor has the proxy's address.
List the proxies in `trustedProxies`: addresses and subnets in CIDR
notation, IPv4 or IPv6.

```js
const server = new Server(application, {
  host,
  port,
  protocol: 'http',
  trustedProxies: ['127.0.0.1', '10.0.0.0/8', 'fd00::/8'],
});
```

- `X-Forwarded-For` is read only when the TCP connection comes from a
  listed address. From any other address the header is ignored, so a
  visitor cannot choose its own `source`.
- Each proxy appends the address it received the request from. Metacom
  walks the list from its end and takes the first address that is not a
  trusted proxy. Entries the visitor wrote stay to the left of it. When
  every entry is a trusted proxy, the leftmost is taken.
- Several `X-Forwarded-For` headers count as one list in their order.
  Entries may carry a port, as in `203.0.113.7:4711` or `[2001:db8::7]:443`.
  The port is dropped. A malformed entry, such as `unknown`, stops the walk:
  `source` is then the trusted proxy that wrote it.
- An IPv4-mapped IPv6 address, such as `::ffff:10.0.0.1`, matches an IPv4
  entry and the other way round.
- The same rules apply to HTTP requests and to the WebSocket upgrade.
  `client.connection.remoteAddress` of a WebSocket client and the hop in
  `client.protection` keep the address of the TCP connection. The
  `Forwarded` header is not read.
- The list is checked when the `Server` is created. An entry with a port,
  a zone, a prefix out of range or any other text throws a `TypeError`.
  The default is an empty list, which trusts no proxy.

The proxy must append the address it sees or replace the header with it.
A proxy that passes the visitor's header on unchanged lets the visitor
choose `source`. For nginx use
`proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;` and
`proxy_set_header X-Forwarded-Proto $scheme;`, which makes the session
cookie `Secure`.

### Origins of clients

CORS only tells which pages may read a reply. A page of any site can open a
WebSocket from the browser of its visitor, or call a method over HTTP without
seeing the result. `origins` lists the origins that may do either, any other one
is refused with `403`:

```js
const server = new Server(application, {
  host,
  port,
  protocol: 'http',
  origins: ['https://example.com', 'https://chat.example.com:8443'],
});
```

Without `origins` only `cors.origin` may open a WebSocket, or any origin when
it is not set or is `'*'`, and any page may call over HTTP. `origins: ['*']`
accepts any in each case. A server that also serves its own pages lists their
origin too. A client that sends no `Origin`, as programs other than browsers do,
is accepted. A handler reads the origin of a WebSocket client in
`context.client.connection.origin`.

A browser names no `Origin` when a page loads an image or a frame or opens
another page. It says in `Sec-Fetch-Site` that a page of another origin asked,
and with `origins` such a call over HTTP is refused too. One case is let
through, so that a visitor can come back from, say, a payment service: a request
whose reply the browser opens as a page of its own. Know what that leaves open:

- A page of any site can cause such a request, by itself and without a click. It
  does not see the reply.
- The browser sends the session cookie with it, which is `SameSite=Lax`.
- Any method can be called so: `/api/unit/method?args` takes `GET` for each one.
- A browser that sends no `Sec-Fetch-Site` is taken for a program, whatever the
  page loads. Old browsers do not send it, and no browser does to a server that
  it reaches over plain HTTP, other than `localhost`.

So an application should change nothing on such a call. A handler does not see
the HTTP method: one that changes something refuses a client whose
`context.client.connection` is `null`, which is one over HTTP or a port, or asks
for a secret in its arguments that a page of another site can not know. A host
that keeps a session cookie of its own sets it `SameSite=Strict`, or `Lax` and
checks the method before it trusts the cookie. And it serves over TLS.

## Listener

`Listener` takes one port and tells protocols apart by the first bytes. TLS
is terminated from SNI and ALPN. Handlers are `http/1.1`, `h2`, and a
provider `{ connection, datagram }`.

`domains` limits the names that port answers for. `matchDomain(patterns, name)`
is the same rule: an exact name, `*.name` for one label in front, and `.name`
for that name and every subdomain. Matching ignores case and a trailing dot.
With no patterns, every name is accepted.

```js
const { Listener, Server } = require('metacom');

const server = new Server({ console }, { protocol: 'http' });
const listener = new Listener({
  ports: [8000],
  protocols: ['h2', 'http/1.1'],
  domains: ['example.com', '*.example.com'],
  handlers: { h2: server, 'http/1.1': server },
});
await listener.listen();
```

One HTTP/2 connection has at most `maxConcurrentStreams` (100) requests that
are not answered yet. Browsers know the limit from the settings of the server
and let further requests wait, one sent past it is refused.

`maxConnections` limits the open TCP connections of all ports of the listener
together, from the moment they are accepted, whatever their protocol. One past
it is closed at once, without an answer. There is no limit by default. Set it
to what the memory of the process allows. It does not tell clients apart: one
address can take all the places. Limiting the connections of an address is the
work of the proxy in front, such as `limit_conn` of nginx. Datagrams over UDP
have no connection and are not counted.

An HTTP server behind `Listener` does not listen itself. `listen()` starts
its `headersTimeout` and `requestTimeout` checks as `server.listen()` would,
so a request that takes longer than `requestTimeout` (300 seconds by
default in Node.js) is answered `408`. Raise it on the server where longer
uploads are valid.

## Streams over Websocket

### Example: big file upload

Create `uploadFile` function on the client:

```js
const metacom = await Metacom.connect('ws://example.com/api');

const uploadFile = async (file) => {
  // createBlobUploader creates streamId and inits file reader for convenience
  const uploader = metacom.createBlobUploader(file);
  // Prepare backend file consumer, `streams` lists uploads the call reads
  const args = { streamId: uploader.id, name: file.name };
  await metacom.api.files.upload(args, { streams: [uploader.id] });
  // Start uploading stream and wait for its end
  await uploader.upload();
  return { uploadedFile: file };
};
```

Create API method to init file destination:

```js
// api/files/upload.js
async ({ streamId, name }) => {
  const filePath = `./application/resources/${name}`;
  // Get incoming stream by streamId sent from client
  const readable = context.getStream(streamId);
  // Create nodejs stream to write file on server
  const writable = node.fs.createWriteStream(filePath);
  // Pipe metacom readable to nodejs writable
  readable.pipe(writable);
  return { result: 'Stream initialized' };
};
```

### Example: big file download

Create `downloadFile` function on the client:

```js
const metacom = await Metacom.connect('ws://example.com/api');

const downloadFile = async (name) => {
  // Create readable stream, its id is generated on the client
  const readable = metacom.createReadable();
  // Init backend file producer and pass streamId to it
  await metacom.api.files.download({ name, streamId: readable.id });
  // Convert stream to blob to make a file on the client
  const blob = await readable.toBlob();
  return new File([blob], name);
};
```

Create API method to init file source:

```js
// api/files/download.js
async ({ name, streamId }) => {
  const filePath = `./application/resources/${name}`;
  // Create nodejs readable stream to read a file
  const readable = node.fs.createReadStream(filePath);
  // Get file size
  const { size } = await node.fsp.stat(filePath);
  // Create metacom writable stream with id received from client
  const writable = context.client.createStream(name, size, streamId);
  // Pipe nodejs readable to metacom writable
  readable.pipe(writable);
  return { name, size };
};
```

`streamId` is optional for direct connections: without it the server
generates the id and the client reads the stream with
`metacom.getStream(streamId)`. Through the service worker proxy the id must
be created on the client, the worker routes streams by ids it has seen.
Such streams that the client has not taken yet are at most
`maxUnclaimedStreams` (4096) and `maxUnclaimedBytes` (64 MiB) of a
connection; the client ends one past them, and one that received no chunks
within `callTimeout`. A stream of `createReadable` is expected and has
neither bound.

Option `streams` of a call lists the ids of the uploads it reads. A direct
server connection needs no list. A worker with `localStreams` sends these
uploads to the server before the call; when one of them cannot go, all of
them and the call fail. List them for handlers of the worker too: when the
handler is missing, its uploads end with the call instead of filling the
worker. Uploads end with their connection, so a call that lists them is
answered `503` offline instead of waiting in the queue.

If a stream cannot send its termination notice, `terminate()` still stops
the stream and reports the failure to its `error` listeners.

## WebRTC transport

Tabs and windows can communicate using a reliable, ordered RTCDataChannel.
Select it explicitly with `transport: 'webrtc'`. The URL is a logical endpoint
identifier; signaling and ICE configuration are supplied by your application.

Run `npm run build` and `node examples/webrtc/server.js`, then open
<http://127.0.0.1:8008/>. Open **Host for a tab**, then **Tab caller** in another
tab. For the worker topology, open **Host for a worker**, **Worker owner tab**,
then one or more **Worker client tab** pages. Keep each topology's host open.
The [example sources](examples/webrtc/) also show worker authorization and
cleanup. Local examples use host ICE candidates without external servers.

In the host tab:

```js
import { MetacomPeer } from './metacom.mjs';
import { broadcastSignaling } from './signaling.mjs';

const signaling = broadcastSignaling('my-app');
const host = new MetacomPeer({
  rtc: {
    localId: 'host',
    peerId: 'caller',
    role: 'answerer',
    signaling,
  },
});
host.register('demo', { echo: (args) => args });
host.on('connect', async (peerId) => {
  const options = { peerId, timeout: 5000 };
  try {
    const ids = await host.call('files', 'have', { ids: [1, 2] }, options);
    console.log(peerId, ids);
  } catch (error) {
    console.error(peerId, error);
  }
});
await host.open();
```

In the caller tab:

```js
import { Metacom } from './metacom.mjs';
import { broadcastSignaling } from './signaling.mjs';

const signaling = broadcastSignaling('my-app');
const client = Metacom.create('host', {
  transport: 'webrtc',
  rtc: {
    localId: 'caller',
    peerId: 'host',
    role: 'offerer',
    signaling,
  },
});
const files = new Set([1, 3]);
const unregister = client.register('files', {
  have: ({ ids }) => ids.filter((id) => files.has(id)),
});
await client.open();
await client.load('demo');
console.log(await client.api.demo.echo({ hello: 'world' }));
// When finished: client.close(); signaling.close();
```

Start the answerer before the offerer. `host.open()` starts accepting the
configured peers. Use `connect` and `disconnect` to follow each peer.
`host.active` is true when at least one link can carry calls. Each link
reconnects independently. `host.close()` closes them all.

Both ends can call at once. Pass the `peerId` from `connect` to
`host.call(unit, name, args, options)`. You can omit it when `rtc` is a
single object. With an array, give a distinct ID to each peer and select
one for each call or stream. A missing peer or method gives `503`.
To call a known method without loading its unit, use
`client.call(unit, name, args, options)`. It is also the way to a method
that `load` leaves out because a unit has its own member of that name:
`emit`, `on`, `once`, `off`, `clear` and others of `Emitter`, or `then`.

Register client handlers before `open()` if the host calls on `connect`.
Only those handlers are available to the host. Loading a unit exposes
nothing to the peer. Call `unregister()` to remove the handlers.
On WebSocket, HTTP, a service worker or the RTC bridge, `register` throws
and incoming calls are ignored. Neither end forwards incoming RTC calls.
An RTC host rejects `upstream` and top-level `url`.

Both directions use the same `timeout` and `signal` options. A timeout
rejects with `ETIMEOUT`, an abort with `signal.reason`, and a disconnect
with `ECONNRESET`. Older clients still call the host but silently ignore
incoming calls. Use a finite timeout with such peers.

RTC handlers receive `context.peerId`, `context.client`, `context.signal`
and `context.sealed`. `context.server` is `null`. Host handlers can use
`context.emit` to notify the caller and `context.broadcast` to notify the
other peers. When the channel closes, handlers are aborted immediately.
Records already being opened can still settle outgoing calls. They cannot
start new handlers. A failed reply or broadcast write is reported locally
through `error`. A broadcast continues to the other peers.

- To upload, call `createStream(name, size, options)` and pass its `id`
  in the call. The handler reads with `context.getStream(id)`.
- To download, pass `createReadable(options).id` to the handler. It writes with
  `context.createStream(name, size, id)`. A handler can also choose the ID and
  return it for `host.getStream(id, options)` or `client.getStream(id)`.
- On the host, use the same `{ peerId }` for the stream and the call.
  Terminating a stream stops only that transfer. Stream IDs are opaque.
  With a custom `generateId`, allow two bytes for the prefix that identifies
  which end chose the ID. The generator can use up to 253 UTF-8 bytes.

Each end applies its own `protection.protect` selection. A sealed call
requires sealed streams. Pass `protect: true` when opening them at the
caller. The handler's `context.createStream` follows the call. A required
session holds traffic until established. A failed session blocks it.

Each end limits active handlers per link with `maxCalls` (1024), and
streams awaiting `getStream` with `maxUnclaimedStreams` (4096) and
`maxUnclaimedBytes` (64 MiB), or `maxInitialUnclaimedBytes` (4 MiB) until its
peer has an endpoint session with a key that `trusted` or `verify` of this end
accepted. A new call or stream past its limit gets `429`. While `verify` works
on a key, at most 4 MiB and 1024 packets of the peer wait for it, more closes
the link: WebRTC can not stop reading. A peer with `session: 'required'` sends
nothing before the verdict. A cancelled handler counts until it returns. An
upload that no one claims and that receives no chunks expires after
`callTimeout`.

### Peer over a MessagePort

`MetacomPeer` also links two ends of one `MessagePort` (Node.js
`worker_threads` or a browser `MessagePort` or `Worker`). Both ends serve units
and call each other; there is no handshake. Packets keep metacom's `call`,
`callback`, and `event` shapes but are posted as objects, so `Date`, `Map`,
`Set`, `undefined`, and typed arrays survive. Streams are not supported.

```js
const peer = new MetacomPeer({ port, callTimeout: 5000 });
peer.register('pool', { run: async (args, context) => result });
await peer.open();
const id = await peer.call('planner', 'add', task, { timeout: 2000 });
peer.send('thread', 'ready', { at: Date.now() });
peer.subscribe('thread', 'ready', handler);
peer.unsubscribe('thread', 'ready', handler);
peer.on('close', () => {});
await peer.close();
```

Served methods get `(args, context)`; `context.peer.send(unit, event, data)`
sends an event back and `context.signal` aborts with `{ code: 'ECANCELED' }`
when the other end cancels the call, or `{ code: 'ECONNRESET' }` when the link
closes; an aborted call is not answered. A thrown or returned `Error` rejects the caller with the
same `message` and `code` (`500` when absent); an unknown unit or method gives
`Not Found` (`404`). `callTimeout` defaults to 7 seconds and `{ timeout }`
overrides it per call; `{ signal }` and `timeout: 0` work as for `Metacom`
calls, and an abort or the timer posts `{ type: 'cancel', id }` to the other
end. A late reply is ignored. `close()` or a closed port rejects pending calls
with `Link closed` (`{ code: 'ECONNRESET' }`), drops subscriptions, and emits
`close` once.

The signaling adapter implements `send(message)` and
`subscribe(listener) => unsubscribe`. Messages are plain objects containing
`protocol: 'metacom:rtc'`, `version: 1`, `source`, `target`, `generation`, and
either `description: { type, sdp }` or `candidate`. Each reconnect gets a fresh
generation. The application must authenticate signaling and authorize the peer
IDs it exposes. BroadcastChannel is a same-origin example, not an authentication
mechanism. For a known popup or parent window, the example's alternative adapter
validates both the sender window and its origin:

```js
import { windowSignaling } from './signaling.mjs';

const signaling = windowSignaling(window.opener, location.origin);
// The other window supplies its reference to this window and the same origin.
// Install the answerer first, then start the offerer using that adapter.
```

Both adapters carry discovery/negotiation messages; RPC, events, and streams use
the data channel. For remote peers, provide an authenticated signaling service
and `rtc.configuration: { iceServers: [...] }` with your STUN/TURN settings and
credentials. No public signaling or ICE servers are configured automatically.

The transport fragments complete messages into versioned binary frames of at
most 16 KiB, bounded by the negotiated SCTP limit. Defaults are 16 MiB per
message, 4096 fragments, a 10-second assembly timeout, a 32 MiB send queue, and
a 256 KiB buffered high-water mark. `rtc.maxMessageBytes`, `maxFragments`,
`assemblyTimeout`, `maxQueueBytes`, and `highWaterBytes` configure those bounds.
A message goes on while each assembly timeout brings 64 KiB of it.
Before sealing a message, Metacom checks its wire size against the local
transport limit. An oversized call or chunk fails with `RangeError`.
An oversized reply returns a small `413` error when that fits. Other calls
on the same session can continue.
A text message, which every call, reply and event is, has less room, as on a
server: `maxTextSize` (4 MiB) and, until the link has an endpoint session with
a peer key that `trusted` or `verify` of this end accepted,
`maxInitialTextSize` (256 KiB), options of `MetacomPeer`, of a WebRTC client
and of a proxy with an RTC bridge. Each end applies its own limits to what it
receives. A longer text closes the link before it is parsed: calls on it
reject with `ECONNRESET`. Send larger data as a stream.
`write()` returns false under backpressure; await `drain()` before continuing.
Closing settles drain waiters and discards queued frames. Malformed fragments
close the transport. `rtc.handshakeTimeout` defaults to 10 seconds; the existing
Metacom reconnect, call timeout, queue, and restore options still apply.
Calls already sent are not replayed automatically after disconnection.
When the channel or its worker bridge closes with an error, the client
passes it to `close` listeners and includes it as the `cause` of the
`ECONNRESET` rejection for outstanding calls.

### Media

`RtcConnection` negotiates a fixed list of media slots together with the data
channel. Pass `media` to `open()`: `{ slot, kind }[]`, with `kind` of `audio`
or `video`. An absent or empty `media` keeps a data-only link. The offering
side adds one `sendrecv` transceiver per slot, in order, before `createOffer`.
After `setLocalDescription` the offer carries `media: { [mid]: slot }`. The
answering side checks that map against its own slots and the SDP, then sets
each matching transceiver to `sendrecv` before the answer. Slots are matched
by `mid`. A data-only open rejects an offer that includes `media`, and a media
open rejects an offer without it (`Invalid RTC media`). An offer whose SDP has
more or fewer audio and video sections than there are slots is rejected too.

Turning a slot on or off is `setTrack(slot, track)`, which stores the track on
the connection and calls `replaceTrack` once the sender exists. `null` stops
sending. The same stored tracks are applied again when a later generation
opens after `close()`. `close()` leaves local tracks running; the caller owns
them. `sender(slot)` and `receiver(slot)` return the RTP sender or receiver,
or `null` before that slot is negotiated. `peerConnection` remains available
for `getStats()`. `codecs` (`{ audio, video }` lists of MIME types) is applied
with `setCodecPreferences` when the transceiver supports it.

A received track can be passed to `setTrack()` on another connection to relay
audio or video through a participant without renegotiation. The Chrome relay
test keeps the incoming audio playing in a zero-volume element at the relay.

```js
const media = [
  { slot: 'mic', kind: 'audio' },
  { slot: 'camera', kind: 'video' },
  { slot: 'screen', kind: 'video' },
  { slot: 'screenAudio', kind: 'audio' },
];
const channel = await connection.open({
  localId,
  peerId,
  role,
  signaling,
  media,
  codecs: { audio: ['audio/opus'], video: ['video/VP9', 'video/VP8'] },
});
connection.on('track', ({ slot, track }) => {});
await connection.setTrack('camera', track);
connection.sender('camera');
connection.receiver('camera');
```

### Service worker WebRTC upstream

The supported path is:

```text
local tabs -> event transport -> service worker MetacomProxy
          -> MessagePort -> owner tab -> RTCDataChannel -> peer host
```

The worker selects `transport: 'rtc-bridge'` and supplies
`bridge: { peerId, authorize(client, request) }`. Call `proxy.open()` when setting
up its message listeners. Attachments must come from controlled same-origin
clients and pass the explicit authorization callback. In the owner tab, wait for
an active controller, then call
`MetacomRtcBridge.attach(controller, rtcOptions)` and await the returned handle's
`ready` promise. `handle.close()` releases the bridge; `handle.closed` reports
its state. The runnable example contains both sides of this setup.

The owner holds the peer connection. The bridge uses generation and worker
instance IDs, heartbeats, bounded message-port queues, and credits that are
acknowledged after downstream drain. Its fixed bounds are 16 MiB per packet
and 32 MiB queued per direction, each packet counted with 256 bytes more. A
packet of the owner's connection past them closes the bridge. Worker
`bridge` options and owner RTC options support `handshakeTimeout`,
`pingInterval`, and `pongTimeout`; bridge defaults are 15 seconds, 1
second, and 5 seconds.

The owner reports its WebRTC hop to the worker (kind `facts`, bridge version
2), so the worker connection and its tabs describe `rtc-bridge` followed by
`webrtc`. Owner and worker must run the same bridge version.

Owner closure, a failed heartbeat write, worker restart or controller
replacement releases the obsolete bridge. Attach a fresh owner handle and
port after recovery. The browser can terminate the worker even while the
owner sends heartbeats. Keep
the owner tab open while using its connection. Automatic owner election,
automatic transport fallback, all-tabs-closed operation, direct service worker
RTC endpoints, a native Node WebRTC runtime, and automatic Node RTC server
registration are outside this implementation. WS/HTTP upstreams remain explicit
configuration choices.

See [browser test instructions and verified environments](browser/README.md).

## Service worker proxy

Multiple tabs can share one server connection held by a service worker. A
tab uses `Metacom` as usual, the worker forwards packets and routes replies
to the tab that sent the call or created the stream. A router with an
upstream accepts local ports only. This includes a Node.js worker's
`MessagePort`. The worker owns the network session. Ordinary and protected
traffic share the connection, and local messages need no extra encryption.

Service worker:

```js
import { MetacomProxy } from './metacom.js';

const proxy = new MetacomProxy({
  // Runs after each connect, before queued calls are sent
  restore: async (server) => {
    await server.load('auth');
    await server.api.auth.restore({ token });
  },
});

// Methods handled in the worker, the rest of the unit is proxied
proxy.register('chat', {
  send: async ({ room, text }, context) => {
    const message = await storage.append(room, text);
    context.broadcast('chat/message', message);
    return { id: message.id };
  },
});

self.addEventListener('activate', (event) => {
  event.waitUntil(proxy.open());
});
```

Create `MetacomProxy` during the initial script evaluation: it subscribes to
the worker `message` event.

Tab:

```js
const registration = await navigator.serviceWorker.ready;
const worker = registration.active;
const metacom = await Metacom.connect(url, { worker });
await metacom.load('chat');
await metacom.api.chat.send({ room, text });
metacom.on('status', ({ connected }) => {
  // Worker reached or lost the server
});
```

| Behaviour     | Description                                                  |
| ------------- | ------------------------------------------------------------ |
| Identity      | Server sees one client and one session for all tabs          |
| Calls         | Reply goes to the tab that sent the call                     |
| Events        | Server events go to tabs that loaded the event unit          |
| Streams       | Routed by stream id created in the tab                       |
| Offline calls | Queued in memory, sent after reconnect, 503 if queue is full |
| Offline load  | Local methods at once, server methods added after reconnect  |
| Heartbeat     | Tab pings worker, reconnects if worker is restarted          |
| Closed tabs   | Worker drops their routes and terminates their uploads       |
| Cancel        | A tab cancel stops that tab's call, here or on the server    |
| Server lost   | Calls already sent get 503, queued calls wait for reconnect  |

Proxy options, all optional:

| Option                     | Default                 | Description                                   |
| -------------------------- | ----------------------- | --------------------------------------------- |
| `url`                      | `ws(s)://<worker host>` | Server url, `ws` or `http`                    |
| `callTimeout`              | `7000`                  | Route lifetime for a call, ms                 |
| `reconnectTimeout`         | `2000`                  | Delay between connect attempts                |
| `queueSize`                | `1000`                  | Calls kept while offline                      |
| `restore`                  |                         | `async (server) => {}` hook                   |
| `generateId`               | `generateUUID`          | Id generator for worker calls                 |
| `sweepInterval`            | `10000`                 | Cleanup period, ms                            |
| `localStreams`             | `false`                 | Uploads may go to worker code                 |
| `localIntrospection`       | `false`                 | Local units answered locally                  |
| `forwards`                 |                         | `(unit, name) => boolean`                     |
| `maxUnclaimedStreams`      | `4096`                  | Untaken uploads of a tab                      |
| `maxUnclaimedBytes`        | `67108864`              | Their bytes, together                         |
| `maxInitialUnclaimedBytes` | `4194304`               | The same for a network port that is not known |
| `maxCalls`                 | `1024`                  | Running calls of a network port               |

With `localStreams` the init of an upload waits in the worker for a local
handler that takes it with `context.getStream(id)`. Otherwise it
goes to the server with its first chunk or its end, or before a call to the
server that lists its id in `streams`. Ids in the arguments of a call are
never searched for. An upload no one takes expires after `callTimeout`
unless it received chunks; a taken one has no deadline. Uploads no handler
took count against
`maxUnclaimedStreams` and `maxUnclaimedBytes` of their tab; past them a new
one is answered `429`. A port with a network behind it has
`maxInitialUnclaimedBytes` (4 MiB) until it describes an endpoint session with
an accepted key. A port can not stop reading: a local reader that
falls 64 MiB behind fails its stream. An RTC host of `MetacomPeer` keeps
all uploads local, with the same three options per peer.

With `forwards` a call without a local method goes to the server only when
`forwards(unit, name)` returns `true`; any other is answered `503` at once,
and with `localStreams` the uploads it lists in `streams` fail with it.
Introspection lists only the server methods it allows. With `localStreams`
an upload then stays in the worker, also after its first chunk, until a call
to the server lists it: make that call before writing to the upload. A call
for an upload that already has chunks in the worker is answered `503`.

A unit can have local and server methods, the local one wins for the same
name and the server one is back once it is removed. `localIntrospection`
answers units with local methods at once, with the server methods known so
far. When `forwards(unit)`, called without a name, returns `true` for such a
unit, the worker asks the server about it once for each connection. After
the worker reaches the server or its upstream is replaced, tabs load their
units again: methods that are gone disappear, event listeners stay.
While the worker is offline tabs keep the methods they know.

Handler context:

| Field                           | Description                          |
| ------------------------------- | ------------------------------------ |
| `context.server`                | Worker `Metacom` connected to server |
| `context.client`                | Calling tab, like server `Client`    |
| `context.emit(name, data)`      | Event for the calling tab            |
| `context.broadcast(name, data)` | Event for all other tabs             |
| `context.signal`                | `AbortSignal` of the call            |

`context.client` has `id`, `emit(name, data)`, `getStream(id)`,
`createStream(name, size, id?)`, and emits `close` when the tab or peer is
detached, so handlers written for a metacom server work in a worker and in
a `MetacomPeer` host too: for example, keep subscribers and drop them on close.

A tab cancel (`{ type: 'cancel', id }`) is accepted only from the port that made
the call. For a method handled in the worker it aborts `context.signal` with
`{ code: 'ECANCELED' }`; a call forwarded to the server is dropped from the
route table. Cancellation withdraws a call waiting offline or waiting for
keys before a record number is assigned. Once committed to the wire, the
call receives a separate cancellation packet. A detached tab aborts its
local handlers with `{ code: 'ECONNRESET' }` and cancels its forwarded calls. An
aborted call is not answered. When the connection to the server closes, calls
that were already written are answered `503`, as the server aborted them.
A call that is still queued, also one that came while `restore` ran, waits for
the reconnect and can still be cancelled.
With `queueSize: 0`, an offline call fails immediately with `503`.
When `restore` fails, calls that waited for it are answered `503` and the
failure goes to `error`: they never run without the restored session. The
connection stays open. A queued call that cannot be written fails alone,
the ones behind it go on.
The route of a call lives `callTimeout` ms (a tab may set its own, an integer
from 1 to 2147483647; any other value leaves the default); a call
packet with `timeout` (an integer, 0 to 2147483647, else `400`) overrides it per
call, and `timeout: 0` keeps the route
until the reply, a cancel, or the tab is gone. A second active call with an
id that is already in use, from any tab, is answered `409`.

`proxy.broadcast(name, data)` sends an event to all tabs. A failed write to
one tab leaves the others connected and their broadcasts continue. The proxy
emits `connect` and `disconnect` with the tab id, and `error` for failed
writes. If an upload cannot be written upstream, the worker releases its
route and answers the tab with `503`.

Tab options for `Metacom.connect(url, { worker })`: `callTimeout`,
`generateId`, `pingInterval` (20000), `pongTimeout` (5000),
`handshakeTimeout` (5000). A failed heartbeat write reports `error` and
drops the worker connection so the tab can reconnect.

## Protection of a connection

Every connection describes the protection it actually has. The description
holds facts, never a trust judgement, and is one frozen JSON-safe object that
is replaced as a whole when a fact changes.

```js
const metacom = Metacom.create('wss://example.com/');
metacom.protection; // the object below
metacom.on('protection', (protection) => {}); // open, close, any change
```

```js
{
  version: 1,
  hops: [{                       // from this side outward, as far as known
    link: 'websocket',           // websocket, http, webrtc, service-worker,
                                 // rtc-bridge, port, unknown
    network: true,               // false: inside the process or the origin
    encryption: 'tls',           // none, tls, dtls
    authenticated: 'none',       // none, certificate, fingerprint, verified
    name: 'example.com',         // URL host[:port], SNI, or RTC peer id
    loopback: false,             // from the URL or socket address only
    route: '',                   // WebRTC: direct, relay, unknown
    fingerprints: null,          // WebRTC: { local, remote }, 'sha-256 AB:..'
    remote: null,                // server side: { address, port }
  }],
  endpoint: { state: 'off', code: '', role: '', sealing: '', peer: null,
              audience: '', binding: 'none', id: '' },
  ordinary: 'hop',               // local, none, hop, endpoint
  selected: 'refused',           // local, endpoint, refused
  intermediaries: 'unknown',     // none, ciphertext, unknown
}
```

- `ordinary` is the protection of unselected traffic: `local` when no hop is
  on a network, `endpoint` when every network hop is DTLS `verified`, `none`
  when any network hop is unencrypted, else `hop`. TLS to a server is hop
  protection: the server and any intermediary that terminates TLS can read
  it.
- `selected` is the protection of traffic that asked for end-to-end
  protection: `endpoint` once an endpoint session is established, `local`
  when no hop is on a network, else `refused`.
- `intermediaries` is `none` when no hop is on a network or every one is DTLS
  `verified` and `direct`, `ciphertext` when the only difference is a TURN
  relay on verified hops, else `unknown`: a TLS terminator, reverse proxy or
  signaling attacker cannot be ruled out. A relay that reads plaintext is
  never inferred; the application knows its own relays.
- `authenticated: 'certificate'` means the platform validated the TLS
  certificate for `name`. Browsers do, so a `wss:` or `https:` hop reports
  it; in a browser it means the browser accepted the certificate, which
  includes a certificate exception the user clicked through for that host.
  The Node.js client has no access to the socket of its WebSocket or
  `fetch`, so its TLS hops report `'none'`; a server hop never does, as no
  client certificates are requested. `'fingerprint'` means the DTLS
  certificate matches the fingerprint of the session description that
  signaling delivered; `'verified'` means both fingerprints are bound into an
  established endpoint session whose peer key was verified.
- A call over HTTP does not follow a redirect to another address, which the
  hop would not name. It fails with `503`.
- `loopback` is true for `localhost`, `*.localhost`, `127.0.0.0/8`, `::1` and
  `::ffff:127.0.0.0/104`, taken from the URL the client opened or from the
  accepted socket, never from anything the remote side says. It is the fact
  an application needs to exempt a configured local server from a warning.
- The description of a closed connection keeps what the URL says; WebRTC
  fingerprints and route are known only while the channel is open.

Where it is exposed:

| Connection                          | Hops (outward)                                | API                                                                |
| ----------------------------------- | --------------------------------------------- | ------------------------------------------------------------------ |
| Client, WebSocket or HTTP           | `websocket` or `http` from the URL            | `metacom.protection`, `'protection'`                               |
| Tab behind the service worker proxy | `service-worker`, then the upstream's hops    | same, and `status` `{ connected, protection }`                     |
| WebRTC client                       | `webrtc`: DTLS, fingerprints, route           | `metacom.protection`                                               |
| RTC bridge worker upstream          | `rtc-bridge`, then the owner's `webrtc`       | `metacom.protection` of the worker connection                      |
| `MetacomPeer` over a port           | `port`                                        | `peer.protection()`                                                |
| `MetacomPeer` RTC host              | per peer `webrtc`                             | `peer.protection(peerId)`, `'protection'` `{ peerId, protection }` |
| Server, per client                  | `websocket` or `http` from the socket, `port` | `client.protection`, `context.protection`                          |
| Router and proxy handlers           | `port` for tabs, the RTC link for RTC peers   | `context.protection`, `context.client.protection`                  |

A router handler sees `port` only for a real `MessagePort`; a port that is
neither one nor describes its own link is `unknown`.

On the server a hop is `tls` when the socket is encrypted, whether this
process or a `Listener` in front of it terminated TLS, and `name` is the SNI
server name. `client.connection` is unchanged. The `protection` event name of
a server `Client` is local like `close` and is never sent to the client.

`MetacomProxy` sends the upstream's description in `metacom:ready` and
`metacom:status`, and again whenever it changes or the upstream is replaced.
`MetacomRouter` emits `'protection'` when the protection of its current
upstream changes. A custom `ClientTransport` reports its links in `hops()`
and emits `'protection'` when they change; a custom server transport does it
in `hop()`. A link nothing is known about is a hop with `link: 'unknown'`
(`network: true`, `encryption: 'none'`, no name): a transport that does not
report its links, and a description with no hop at all, are never `local`,
so they give `ordinary: 'none'` and `selected: 'refused'`. A custom
`ClientTransport` to a router sets its field `announces` to `true`: the router
is then told of each stream the client expects.

### Endpoint sessions

An endpoint session authenticates the other end by its own key, whatever
terminates TLS or relays the path. Each side gives a policy in `protection`:
the client is the initiator, a `Server` or an RTC host `MetacomPeer` the
responder. Keys are WebCrypto `CryptoKey`s, Ed25519 or ECDSA P-256. The
exchange itself uses X25519, which browsers have approximately since Chrome 133,
Firefox 130 and Safari 17.

```js
const { publicKey, privateKey } = await crypto.subtle.generateKey(
  { name: 'Ed25519' },
  false,
  ['sign', 'verify'],
);
const server = new Server(application, {
  ...options,
  protection: {
    session: 'auto', // answer clients that ask for a session
    identity: { publicKey, privateKey, credential: { node: 'n1' } },
  },
});

const metacom = await Metacom.connect('wss://example.com/', {
  protection: {
    session: 'required',
    trusted: ['sha-256:5d41...'], // SHA-256 of the key's SPKI, or CryptoKeys
  },
});
metacom.protection.endpoint;
// { state: 'established', code: '', role: 'initiator', sealing: 'selected',
//   peer: { fingerprint: 'sha-256:5d41...', algorithm: 'Ed25519',
//           verified: true, credential: { node: 'n1' } },
//   audience: 'wss://example.com', binding: 'none',
//   id: 'aF-lfJ9xHOBHMXG5Zo9Efw' }
```

| Field        | Values                       | Meaning                                                                    |
| ------------ | ---------------------------- | -------------------------------------------------------------------------- |
| `encryption` | `optional`, `required`       | `required` refuses an unencrypted network hop with `EUNENCRYPTED`          |
| `session`    | `off`, `auto`, `required`    | `required` holds all traffic until the session is established              |
| `identity`   | key, function, `null`        | `{ publicKey, privateKey }` or `{ publicKey, sign }`, optional credential  |
| `trusted`    | fingerprints or `CryptoKey`s | peer keys accepted; `'sha-256:<hex>'` is SHA-256 of the key's SPKI         |
| `verify`     | `(peer) => boolean`          | judges a peer key after `trusted`; only `true` accepts                     |
| `requireKey` | `boolean`                    | responder: the client must present a key that `trusted` or `verify` accept |
| `names`      | array of strings             | responder: audiences it answers for, any when empty                        |
| `timeout`    | milliseconds                 | handshake timeout, `10000` by default                                      |
| `protect`    | names, `'*'`, function       | traffic sealed in the session, see [Sealed traffic](#sealed-traffic)       |

- A policy is checked when it is given: an unknown field or value is a
  `TypeError`. A required client session needs `trusted` or `verify`, a
  required responder session an `identity`.
- `identity.sign` lets the private key stay elsewhere, like another worker.
  Metacom calls it only with `metacom/1 initiator` or `metacom/1 responder`
  followed by a 32-byte transcript hash and checks the returned 64-byte
  signature against `publicKey`; a hook that throws or signs anything else
  fails the handshake. A function as `identity` is asked again at every
  handshake; on a responder, one that returns `null` fails the handshake
  with `EHANDSHAKE`. A `credential` is JSON of at most 64 KiB and
  1000 nested levels shown to the peer.
- `await server.prepare()` checks the responder's key pair and requires
  an extractable public key. It samples an identity function once at startup
  and leaves custom signing hooks for the actual handshake. Repeated calls
  share the same promise, including a startup failure. Both `Server.listen()`
  and `Listener.listen()` with a Metacom server as a handler prepare it before
  binding any port. Client `open()` also checks a static key pair. Every
  handshake verifies the actual signature, including after key rotation.
- The audience is the origin the client opened, or `rtc:<peerId>`. A
  responder with `names: []` answers for any audience, so the audience
  check protects only when servers list their `names` or clients keep
  `trusted` lists per origin.
- `verify(peer)` receives a frozen object with `key`, `fingerprint`,
  `algorithm`, `credential`, `audience`, `binding` and `role`. A key listed
  in `trusted` still goes to `verify` when it is given; both must accept.
- Under `session: 'required'` calls, events and streams wait until the
  session is established, and `open()` resolves only then. A responder
  answers a call that comes before with `EPROTECTION` and closes a link that
  does not negotiate within `timeout`.
- The client's session is `established` only once the first record of the
  server opens with the new keys, which proves the server holds them; until
  then it stays `pending`. Under `session: 'auto'` sealed traffic goes as
  soon as the client has sent its last handshake message.
- `endpoint.peer` names the key that completed the handshake, not the sender
  of a given call: whoever terminates TLS or relays an unencrypted hop can
  write unsealed packets on the connection after it. Authorize by `peer`
  only calls with `context.sealed`, see below.
- Over WebRTC the session binds both DTLS certificate fingerprints, so a
  relay with certificates of its own fails it, and a verified session marks
  the hop `verified`. A description without exactly one fingerprint cannot
  be bound and fails the session with `EHANDSHAKE`.
- HTTP carries no session: a required client session over it is refused
  with `EPROTECTION`. A link inside the process or the origin needs none.
- A tab behind `MetacomProxy` has no policy of its own; the worker
  negotiates with `protection` in the proxy options and the tab sees its
  `endpoint`. An RTC host takes `protection` for every peer and attaches a
  peer to its handlers only once its session lets traffic through.

| Code           | `endpoint.state` | Cause                                                       | Reconnects     |
| -------------- | ---------------- | ----------------------------------------------------------- | -------------- |
| `EPROTECTION`  | `unavailable`    | no session: the other side does not offer one, or timed out | yes            |
| `EUNTRUSTED`   | `failed`         | a key or audience was not accepted                          | until `open()` |
| `EHANDSHAKE`   | `failed`         | a handshake message was wrong, tampered with or replayed    | until `open()` |
| `ERECORD`      | `failed`         | a record did not open, here or on the other side            | until `open()` |
| `EUNENCRYPTED` | `off`            | `encryption: 'required'` and an unencrypted network hop     | until `open()` |

A failed session closes the connection, is reported in `'error'` with its
code, and is not retried, not even when the browser comes back online,
until the application calls `open()`, which applies the policy again. An
attacker on the path can always stop a connection; a failure never falls
back to an unprotected one. `endpoint.id` is the same on both ends and may
be shown to users to compare.

`close()`, on a client or on a server `Client`, ends the endpoint session at
once: the description has no session from then on and nothing more is
received, even while the transport is still closing. An `open()` right
after `close()` waits until the transport has closed and then connects
anew, with a new session; `active` is `false` in between. A WebSocket peer
that does not answer the close frame within 1 second is let go then: the
close is reported once, calls routed over it fail, and the old socket's late
events reach no later connection. `close()` while the WebSocket connects, or
while the client identity is checked, rejects the pending `open()` with
`Connection closed`, whatever the session mode.

### Binding application data to the session

The side that holds a connection's endpoint session can derive bytes that
only the two ends of that session can compute, to bind application data,
such as a signed login, to it:

```js
// Client, or a worker's upstream
const bytes = await metacom.exportBinding('app/login', challengeBytes);

// Server handler, for the connection of the call
const expected = await context.exportBinding('app/login', challengeBytes);
// context.client.exportBinding(label, context) is the same
```

- Both ends get the same 32 bytes for the same `label` and `context`.
  Another label, another context or another session gives other bytes, so
  a value relayed into a different session never matches there.
- `label` is 1 to 64 visible ASCII characters, no spaces (0x21 to 0x7E);
  the `metacom/` prefix is reserved. `context` is an optional `Uint8Array`
  (or `Buffer`, from any realm) of at most 1024 bytes; an absent context is
  the same as an empty one. Anything else rejects with a `TypeError`.
- Without an established session it rejects with `EPROTECTION`: the
  session is off, pending, unavailable or failed, the link is HTTP or local,
  or the connection is a tab behind `MetacomProxy`, whose session belongs to
  the worker. It also rejects from the moment the session's teardown
  begins (`close()`, a limit or an overflow), before the transport reports
  the close, and when the session ends while the bytes are derived, so they
  never stand for a session that is gone.
- The bytes are HKDF-SHA-256 from the session's exporter secret, with an
  empty salt and as info the 4-byte length-prefixed fields
  `'metacom/1 export'`, `label` and `context`. The exporter secret is a
  non-extractable key inside the session and appears in no description,
  event or message to tabs. One label's bytes reveal nothing about another
  label's, but treat them as secret if the application uses them as a key.

### Sealed traffic

`protect` selects the traffic that is sealed in the endpoint session: names
of units (`'gs'`) and of methods or events (`'chat/send'`), or `'*'` for all
traffic. The selection of each side applies to what it sends and to what it
accepts; a server or RTC host may give a function of `'unit/name'` that
protects every name it does not answer exactly `false` for. The function
must be synchronous, a promise it returns counts as protecting, and it is
asked for every name, `system/introspect` included. A client with a
selection starts a session under `session: 'auto'` and needs `trusted` or
`verify`.

```js
const server = new Server(application, {
  ...options,
  protection: { session: 'auto', identity, protect: ['chat/send'] },
});
server.register('gs', methods, { access: 'public', protect: true });

// in a handler
const send = async ({ text }, context) => {
  const { peer } = context.protection.endpoint;
  if (!context.sealed || !peer) throw new Error('Sealed calls by key only');
  return chat.post(peer.fingerprint, text);
};

const metacom = await Metacom.connect('wss://example.com/', {
  protection: { trusted: ['sha-256:5d41...'], protect: ['gs', 'chat/send'] },
});
const upload = metacom.createStream('photo', size, { protect: true });
const download = metacom.createReadable({ protect: true });
```

- A selected call goes sealed with its reply, cancel and errors; a selected
  event, and a stream with `protect` (`createStream`, `createReadable`,
  `createBlobUploader`), go sealed with every packet and chunk. A call
  made while the session is negotiated waits for it, in order with the rest.
  On the built-in network transports, protected traffic fails with
  `EPROTECTION` before any write without a session. This also applies when
  a call queued offline reaches a connection without a session.
- A custom network port attached to `MetacomRouter` marks a verified
  incoming packet or chunk with `sealed: true` on its message event.
  For a refusal of a sealed upload, even before the stream exists, the
  router calls `port.postSealed(data)` with the JSON callback. Seal it in
  that session or throw. If the method is missing or fails, the router
  skips the reply and the sender can time out. It never retries through
  `postMessage`. Local `MessagePort` traffic between a tab and its worker
  is unchanged.
- `context.sealed` is true when the call arrived sealed in the session of its
  connection, so `context.protection.endpoint.peer` made it: authorize by that
  key only such calls. A stream from `context.createStream` is sealed when its
  call was, and `context.getStream` in a sealed call throws `EPROTECTION` for a
  stream whose init did not arrive sealed in the same session (or that this side
  did not create protected). An unsealed call gets `EPROTECTION` for a stream
  that did. A request to protect a stream is never taken as proof that it was.
  The id of a stream is not a secret: it travels in clear text with every chunk.
  A handler that takes a stream with `context.client.getStream(id)` skips these
  checks, unless it passes `context.sealed` as the second argument. On a link
  inside the process or the origin nothing is sealed and `sealed` is false.
- `register(unit, methods, { protect: true })` on a `Server`, router, proxy
  or either end of a direct RTC link, or a selected method, never runs for an
  unsealed call over a network link: it is answered `EPROTECTION`. Over a
  local port it runs. `client.emit` of a selected event without a session
  throws `EPROTECTION`, and so does any event of a server that requires a
  session before there is one.
- Once a session breaks or ends, its connection writes nothing more in the
  clear: a reply that comes late is dropped with the connection.
- Closing is not sealed: a party on the path can withhold the last packets
  and close, which looks like a normal close. A stream cut short fails on its
  size; an application that must not miss the last events counts them.
- `protect: '*'` seals every packet and chunk (`sealing: 'all'`), and a
  session that seals all makes `ordinary` `endpoint`; a responder agrees to
  it whatever its own selection.
- An unsealed packet that should have been sealed is dropped: a reply,
  cancel, event, chunk or `terminate` of a sealed call or protected stream,
  any packet or chunk under the id of a sealed call that waits for its
  reply, anything under `'*'`. The client reports each drop in `'error'` with
  `EPROTECTION`; the call or stream goes on. A protected stream stays
  known until the host lets it go, also when it stops early, and the ids
  of the last 1,024 such streams are kept after that: a plain packet or
  chunk for them is dropped, and what this side still writes for them,
  like a `terminate` after its reader stopped, goes sealed.
- In a session every binary chunk says its kind: after its stream id the
  payload starts with `0x00` for a plain chunk, followed by the host's
  bytes, or `0x01` for a sealed record. Each direction starts it with the
  handshake message that shows the other end speaks it, the responder's
  accept and the initiator's confirm, on both ends whatever comes of the
  session, also when it arrives after a timeout; before it, and on a connection
  without a session, a chunk is the host's bytes as before, so a peer
  without sessions keeps working. The kind is read, never guessed from
  what the link remembers: a record is opened in its place in the
  sequence, and dropped when its stream is let go or unknown; a plain
  chunk of a protected stream is dropped as unsealed; any other kind fails
  the session with `ERECORD`. A plain chunk is plain whatever its bytes.
  A sealed record that does not open (replayed on this or another
  connection, reordered, cut out, from a parallel session, or tampered
  with) fails the session with `ERECORD` and closes the connection, so a
  protected stream it cut is aborted.
- Stream ids must stay random (`createReadable` and `createStream` make
  them): a plain init of a readable expected protected aborts it, so a
  guessed id lets the path end a stream, never read or replace it.
- A connection tracks at most 4,096 inbound protected streams the host has
  not let go; past it the oldest ended one is only remembered among the
  ended ids, and a peer with more streams still open is closed with alert
  `limit`.
- Records take their sequence numbers as they arrive and are delivered in order.
  At most 256 of them, or 8 MiB, are being opened or wait opened for delivery, a
  larger record alone; the rest wait unopened. At most 256 MiB, counting 256
  bytes for each record, waits, past it the connection closes with alert
  `limit`. The bound counts data as it arrived: the plaintext of the opened
  records, up to 8 MiB more, is not counted. Where the transport can stop
  reading, as the WebSocket server transport does, reading pauses while more
  than 16 MiB waits and resumes below 4 MiB, so a client uploading faster than
  the server opens waits for `drain`. The server's heartbeat takes a paused
  connection for alive and pings it again once reading resumes; the pause has
  its own bounds (see Limits of a connection). A browser, the WebSocket of
  Node.js, a WebRTC channel and a service worker port can not stop reading:
  there the bound and the close remain.
- Records are AES-256-GCM with keys of the current session only, one key
  per direction, and a nonce from a strict sequence number. A key seals at
  most 2^24 records; at the limit the connection closes and the next one
  negotiates new keys.
- A tab marks its protected streams for the worker. The worker applies its
  upstream selection and any explicit protection requested by the tab.
  `metacom.relay(packet, data, protect, timeout)` accepts a boolean
  `protect`. The default `false` follows the connection policy. Passing
  `true` requires protection. The worker keeps the download ID and the
  requesting port together until a stream arrives or the route ends.
- A worker forwards at most 1,024 simultaneous streams per local port,
  including uploads and expected downloads. Further requests receive
  `429`. A finished upload stops counting immediately. Its route can still
  carry a server error for the last 1,024 finished uploads per port.
  Several tabs together can reach the shared connection limit of 4,096
  open protected streams and cause a `limit` alert.
- WebRTC secures each RTC connection. An application forwarding content
  through a server can encrypt the content once for its recipients and
  pass the ciphertext through unchanged. A session with the server alone
  gives that server access to the session plaintext.

## Release benchmarks

Run `npm run bench` for chunk codecs, `npm run bench:rpc` for RPC latency
and throughput, or `npm run bench:volume` for large transfers and load
checks. These [manual benchmarks](benchmarks/README.md) run separately
from tests and CI.

## Helpers

Small functions shared by metacom modules are exported too:

| Function                                   | Description                                    |
| ------------------------------------------ | ---------------------------------------------- |
| `parseMethod(method)`                      | `{ unit, version, name }`, version `'*'`       |
| `encodeEvent(name, data)`                  | Event packet, frozen data serialized once      |
| `isStreamMeta(name, size)`                 | String name and non-negative integer size      |
| `startInterval(listener, interval)`        | `setInterval` that does not keep Node.js alive |
| `isMetacomError(error)`                    | Whether Metacom itself wrote the error text    |
| `emitError(emitter, error)`                | Emits `error` only when someone listens        |
| `retireRtcGeneration(retired, generation)` | Remembers last 256 finished RTC generations    |

## License & Contributors

Copyright (c) 2018-2026 [Metarhia contributors](https://github.com/metarhia/metacom/graphs/contributors).
Metacom is [MIT licensed](./LICENSE).\
Metacom is a part of [Metarhia](https://github.com/metarhia) technology stack.
