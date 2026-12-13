'use strict';

const { jsonParse, trimOldest } = require('metautil');

const { binaryBytes, isId, Waiters, MetacomError } = require('./utils.js');
const { defineError, readLimit } = require('./utils.js');
const { CLOSE_TIMEOUT_MS, SESSION_REQUIRED } = require('./utils.js');
const { SizedFifo, ownBytes } = require('./utils.js');
const {
  createEndpoint,
  linkBinding,
  UNKNOWN_PROTECTION,
} = require('./protection.js');
const { hasSelection, selects, canJudge } = require('./policy.js');
const { EndpointSession, HANDSHAKE_TYPES } = require('./session.js');
const { MAX_HANDSHAKE_LENGTH, ALERT_CODES } = require('./session.js');
const { FAILURE_ALERTS, sessionFailure } = require('./session.js');
const { readAlert, createAlert } = require('./session.js');
const { readExport, exportBytes } = require('./session.js');
const { chunkDecode, textBytes } = require('./chunks-node.js');
const { RECORD_LIMIT, RecordLayer, sealedSize } = require('./records.js');
const { isSealedPacket, chunkKind } = require('./records.js');
const { PLAIN_CHUNK, SEALED_CHUNK } = require('./records.js');
const { wirePlainChunk, hostPlainChunk } = require('./records.js');

// Few packets wait while the peer cannot be established yet: an honest
// initiator sends nothing while the responder answers, and a responder
// little while the initiator confirms. Once its confirm arrives the
// initiator has keys and sends whatever the application writes, so the
// responder completes under the limits of a session, but for a key that
// trusted or verify still judges
const PRE_SESSION_PACKETS = 1024;
const PRE_SESSION_BYTES = 4 * 1024 * 1024;
// Once the peer can be established: bytes waiting for delivery, each item
// counted with an overhead, so many small records are bounded too
const MAX_WAITING_BYTES = 256 * 1024 * 1024;
const INBOUND_OVERHEAD_BYTES = 256;
// Records being opened or opened and not delivered yet; the rest wait
// unopened, so one connection does not take every crypto thread and its
// plaintext waits in a bounded window
const OPENING_RECORDS = 256;
const OPENING_BYTES = 8 * 1024 * 1024;
// Reading of a transport that can stop it pauses while this much waits
// for delivery, or by default this much to be sent, and resumes below a
// quarter of it
const PAUSE_BYTES = 16 * 1024 * 1024;
const MAX_UNSENT_BYTES = 16 * 1024 * 1024;
// Over the mark of unsent bytes a peer has to take so many of them, or a
// quarter of a smaller mark, in each such time, else the link closes with
// alert limit. Small entries taken one by one would keep all that waits, and
// a message the host stopped reading, for days. Shorter would end one that
// reads slowly: the system tells of room only after up to 2 MiB have left
const UNSENT_TIMEOUT_MS = 2 * 60 * 1000;
const UNSENT_PROGRESS_BYTES = 256 * 1024;
// A queued entry counts this besides its data: tiny replies cost more
const QUEUED_OVERHEAD_BYTES = 256;
// Inbound protected streams remembered after the host let them go
const ENDED_STREAMS = 1024;
// Inbound protected streams a connection tracks before the host lets them
// go; past it the one that ended first is only remembered, and a peer with
// more streams still open closes the connection with alert limit
const READER_STREAMS = 4096;
// Bytes queued for sealing above which a writer is asked to wait
const OUTBOX_HIGH_WATER_BYTES = 1024 * 1024;
// First record of a responder: it completed the handshake and holds the
// traffic keys. Only then an initiator reports the session established
const CONFIRMED_TYPE = 'metacom:confirmed';
const CONFIRMED_TEXT = JSON.stringify({ type: CONFIRMED_TYPE });
const NOT_PACKETS = HANDSHAKE_TYPES.concat(['sealed', CONFIRMED_TYPE]);
const CLOSING_STATUSES = ['end', 'terminate'];
const UNSEALED_DROPPED = defineError('Unsealed packet dropped', 'EPROTECTION');
const MESSAGE_TOO_LARGE = { message: 'RTC message limit exceeded', code: 413 };
// Inbound binary that is no record
const CHUNK_KINDS = ['malformed', 'unsealed', 'chunk'];

const sizeOf = (data) => {
  if (typeof data === 'string') return textBytes(data);
  return data?.byteLength ?? data?.size ?? 0;
};

// Packet waiting in the outbound queue, sealing once there are keys
const createQueued = (data, seal, options = {}, bytes = sizeOf(data)) => {
  const { id, fail } = options;
  const text = typeof data === 'string';
  const size = bytes + QUEUED_OVERHEAD_BYTES;
  return { data, text, size, seal, fail, sealing: null, id };
};

// The key of the peer was accepted by the policy; one that came without a
// key, or to a responder that judges none, only made keys of its own
const isAccepted = ({ peer }) => peer?.verified === true;

// Whoever queued the packet learns that it will not be written
const refuseEntry = (entry, error) => {
  try {
    entry.fail?.(error);
  } catch {
    // ignore: the host learns of the refusal, its handler may not throw
  }
};

// Latest ids up to the limit, oldest forgotten first
const rememberBounded = (ids, id) => {
  ids.add(id);
  trimOldest(ids, ENDED_STREAMS);
};

// Above its mark a cause stops reading, it lets go below a quarter of it
const isOver = (wasOver, bytes, mark) =>
  wasOver ? bytes >= mark / 4 : bytes > mark;

// Inbound data in arrival order: kind once classified (packet, chunk,
// unsealed, malformed, text or chunk record), the state of a record's
// opening
const createInbound = (data) => ({
  data: ownBytes(data),
  size: sizeOf(data),
  packet: undefined,
  kind: '',
  id: '',
  state: '',
  value: null,
  wire: false,
});

const isPlainNetwork = (hop) => hop.network && hop.encryption === 'none';

const createWaiter = () => {
  const waiter = Promise.withResolvers();
  waiter.promise.catch(() => {});
  return waiter;
};

// Binary that can not be viewed synchronously
const isBlob = (data) => typeof data !== 'string' && !binaryBytes(data);

// A host's chunk as a link writes it unsealed: its kind byte says plain
const plainWire = (data) => wirePlainChunk(binaryBytes(data));

const unsealedDropped = () => new MetacomError(UNSEALED_DROPPED);

const isClosing = (packet) => CLOSING_STATUSES.includes(packet.status);

// Endpoint session of one connection and everything that waits on it: the
// order of inbound packets behind a handshake step or a record being
// opened, the order of outbound packets behind a record being sealed,
// which traffic is protected and what arrives unsealed for it, refusal of
// traffic a required session does not cover yet, the timeout, alerts and
// failures. The channel is the host side: write (data, the packet of a text
// written at once if the host gave it), deliver (data, packet, sealed),
// close, hops, audience, change, established (held traffic is released),
// fail (also told of dropped packets), duplex for links that carry one
// exchange, drain where a close may drop what was written last, like an
// alert, and optional pause and resume of reading where the transport can
// stop it
class ProtectedLink {
  #policy = null;
  #role = '';
  #channel = null;
  #session = null;
  #current = null;
  #state = 'off';
  #code = '';
  #expected = '';
  #local = false;
  #busy = false;
  // Shut: what arrives while the transport drains is not handled
  #closing = false;
  #peerReady = false;
  // The peer was told that this side has no session for it
  #isDeclined = false;
  #waiting = new SizedFifo();
  // Reading stops for any of: inbound waiting, unsent bytes, the host
  #paused = false;
  #backlogged = false;
  #unsent = false;
  #throttled = false;
  #maxUnsentBytes = MAX_UNSENT_BYTES;
  #unsentTimer = null;
  // Start of the running time and what the peer took since
  #sentAt = 0;
  #sentBytes = 0;
  // What the transport had sent then, if it tells
  #sentBefore = 0;
  // Chunks of a session carry a kind byte in each direction from the
  // handshake message that proves the other end speaks it: the accept
  // from a responder, the confirm from an initiator. Before it, and on a
  // link without a session, a chunk is plain and has none
  #kindsInbound = false;
  #kindsOutbound = false;
  // The message that starts the kind byte inbound: the accept to a hello
  // this side sent, the confirm to its accept, whatever comes of them
  #kindsFrom = '';
  // Waiting items classified in arrival order, text records among them
  // still to be delivered
  #assigned = 0;
  #opening = 0;
  #openingBytes = 0;
  #reading = null;
  #timer = null;
  #waiter = null;
  #recordLimit = RECORD_LIMIT;
  #readerLimit = READER_STREAMS;
  // Inbound protected streams in the table, oldest first
  #readers = new Set();
  // Those of them the peer closed, the one closed first is first
  #endedReaders = new Set();
  #records = null;
  #sealing = '';
  #generation = 0;
  #outbox = new SizedFifo();
  #pumping = false;
  #drainWaiters = new Waiters();
  // Call ids this side sent sealed and waits replies for
  #ownCalls = new Set();
  // Call ids that arrived sealed and how many replies are owed to them
  #peerCalls = new Map();
  // Protected stream ids: open (init sealed) or expected (announced
  // protected, init not yet seen), and whether this side writes it
  #streams = new Map();
  // Protected streams the host let go, the latest ENDED_STREAMS: what
  // this side still writes for them goes sealed, what comes is a record
  #ended = new Set();
  // Tables whose ids inbound binary may not come plain for: a sealed call
  // among them, as its plain packets are dropped too
  #guarded = [this.#streams, this.#ended, this.#peerCalls];

  // Record and reader limits other than the defaults are for tests
  constructor(policy, channel, options = {}) {
    this.#policy = policy;
    this.#role = policy.role;
    this.#channel = channel;
    const { recordLimit, readerLimit } = options;
    if (recordLimit) this.#recordLimit = recordLimit;
    if (readerLimit) this.#readerLimit = readerLimit;
    const bytes = readLimit(options, 'maxUnsentBytes');
    this.#maxUnsentBytes = bytes ?? MAX_UNSENT_BYTES;
  }

  get policy() {
    return this.#policy;
  }

  // The confirm of the peer came and its key is not accepted yet. verify may
  // take long and any peer can make a key, so nothing more is read meanwhile
  // where the transport can stop, and little is kept where it can not
  get #isJudging() {
    return this.#peerReady && !this.#records && canJudge(this.#policy);
  }

  // The peer has keys and sends whatever its application writes. It tells how
  // much may wait here, not whom to trust, see known
  get #keyed() {
    if (this.#isJudging) return false;
    const isEstablished = this.#state === 'established';
    return this.#peerReady || isEstablished || this.#records !== null;
  }

  // The key of the peer was accepted through trusted or verify
  get known() {
    return this.#records !== null && isAccepted(this.#session.result);
  }

  // Values of the endpoint state for a description of the connection
  get endpoint() {
    const isEstablished = this.#state === 'established';
    const result = isEstablished ? this.#session.result : null;
    const role = this.#state === 'off' ? '' : this.#role;
    return createEndpoint({
      state: this.#state,
      code: this.#code,
      role,
      sealing: result?.sealing ?? '',
      peer: result?.peer ?? null,
      audience: this.#session?.audience ?? '',
      binding: this.#session?.binding ? 'dtls' : 'none',
      id: result?.id ?? '',
    });
  }

  // Channel binding of the established session, empty without one
  get binding() {
    const isEstablished = this.#state === 'established';
    return isEstablished ? this.#session.binding : '';
  }

  // Bytes for the application under its label and context, derived from
  // the exporter of the established session. Without one, once its
  // teardown began (a stop comes before the close event) and when it ends
  // before they are ready, EPROTECTION
  async exportBinding(label, context) {
    const input = readExport(label, context);
    const endpointSession = this.#session;
    if (!this.#isExporting(endpointSession)) {
      throw sessionFailure('EPROTECTION');
    }
    const generation = this.#generation;
    const { exporter } = endpointSession.result;
    const bytes = await exportBytes(exporter, input);
    const isSame = generation === this.#generation;
    if (isSame && this.#isExporting(endpointSession)) return bytes;
    bytes.fill(0);
    throw sessionFailure('EPROTECTION');
  }

  // The session is established and still the current one, not stopped
  #isExporting(endpointSession) {
    const isEstablished = this.#state === 'established';
    return isEstablished && this.#isCurrent(endpointSession);
  }

  // A required session holds all traffic of a network link until it is
  // established, a failed one for good; a local link has no path to guard
  get held() {
    if (this.#state === 'failed') return true;
    const isRequired = this.#policy.session === 'required';
    return isRequired && !this.#local && this.#state !== 'established';
  }

  // Failed sessions do not reconnect on their own, only a new open() does
  get halted() {
    return this.#state === 'failed';
  }

  // No network behind the link: protected traffic needs no sealing
  get local() {
    return this.#local;
  }

  // Protected traffic can go now, sealed or on a local link, or once the
  // running handshake gives keys
  get protectable() {
    if (this.#local || this.#records) return true;
    return this.#state === 'pending';
  }

  // Whether a method or event name is in the selection of this side
  selects(name) {
    return selects(this.#policy, name);
  }

  // Whether a stream travels sealed on this link
  protects(id) {
    if (this.#local) return false;
    return this.#streams.has(id) || this.#isAllSealed();
  }

  // The host let a stream go. A protected one is kept among the ended ids:
  // what this side still writes for it, like its terminate, goes sealed,
  // what still comes for it is a record, opened and dropped. Once even its
  // id is forgotten a sealed chunk for it is still a record, never plain
  release(id) {
    if (!this.#streams.delete(id)) return;
    this.#readers.delete(id);
    this.#endedReaders.delete(id);
    rememberBounded(this.#ended, id);
  }

  // Sizes of the tables of this connection
  get tracked() {
    const calls = this.#ownCalls.size + this.#peerCalls.size;
    const streams = this.#streams.size;
    return { calls, streams, ended: this.#ended.size };
  }

  // A readable announced protected: its init and chunks must come sealed
  expect(id) {
    if (this.#local || this.#streams.has(id)) return;
    this.#streams.set(id, { state: 'expected', own: false });
  }

  // Plain refusal of a call that needed a session; under sealing all with
  // keys it goes sealed like everything else
  refuse(id) {
    const packet = { type: 'callback', id, error: SESSION_REQUIRED };
    if (!this.#records) return void this.#reply(packet);
    this.write(JSON.stringify(packet), { packet });
  }

  // Apply the same fallback as the public protection description.
  #hops() {
    const hops = this.#channel.hops();
    return hops.length === 0 ? UNKNOWN_PROTECTION.hops : hops;
  }

  // Policy refusals known before any packet: an unencrypted network hop
  // under required encryption, a required session a link cannot carry
  refusal() {
    const hops = this.#hops();
    const isNetwork = hops.some((hop) => hop.network);
    const isPlain = hops.some(isPlainNetwork);
    const { encryption, session: mode } = this.#policy;
    if (encryption === 'required' && isPlain) {
      return this.#refuse('off', 'EUNENCRYPTED');
    }
    const isInitiator = this.#role === 'initiator';
    const isRequired = mode === 'required' && isInitiator && isNetwork;
    if (isRequired && !this.#channel.duplex) {
      return this.#refuse('unavailable', 'EPROTECTION');
    }
    return null;
  }

  #refuse(state, code) {
    this.#state = state;
    this.#code = code;
    this.#channel.change();
    return sessionFailure(code);
  }

  // The application opens again: past failures are forgotten, the same
  // policy applies to the next connection
  reset() {
    this.#stop();
    this.#discard();
    this.#closing = false;
    this.#isDeclined = false;
    this.#session = null;
    this.#state = 'off';
    this.#code = '';
  }

  // Connection is open: an initiator that needs a session says hello
  // first, a required responder starts counting. A link that carries one
  // exchange per request has no session for selected traffic. A failed
  // link stays failed until reset() by the application's open()
  open() {
    if (this.halted) return void this.#shut();
    this.reset();
    const hops = this.#hops();
    this.#local = !hops.some((hop) => hop.network);
    if (this.held) this.#waiter = createWaiter();
    if (this.#local) return;
    const policy = this.#policy;
    const isRequired = policy.session === 'required';
    const isSelected = hasSelection(policy);
    if (!this.#channel.duplex) {
      if (isSelected) this.#refuse('unavailable', 'EPROTECTION');
      return;
    }
    if (this.#role === 'responder') {
      if (isRequired) this.#arm();
      return;
    }
    const isAuto = policy.session === 'auto' && isSelected;
    if (isRequired || isAuto) this.#initiate(hops);
  }

  // Connection is closed, or is closing at the host's request: a running
  // or established session ends with it, and nothing more is received
  // until the next open() or reset()
  close() {
    const isActive = this.#isActive();
    this.#closing = true;
    this.#stop();
    this.#discard();
    if (!isActive) return;
    this.#session = null;
    this.#state = 'off';
    this.#code = '';
  }

  // Resolves when traffic may flow, rejects when the session does not come
  ready() {
    if (!this.held) return Promise.resolve();
    if (this.#waiter) return this.#waiter.promise;
    return Promise.reject(sessionFailure(this.#code || 'EPROTECTION'));
  }

  // Whoever waits for the session learns why it did not come
  #stop(error = new Error('Connection closed')) {
    clearTimeout(this.#timer);
    this.#timer = null;
    this.#current = null;
    this.#expected = '';
    this.#busy = false;
    this.#peerReady = false;
    this.#waiting = new SizedFifo();
    this.#flow();
    this.#assigned = 0;
    this.#opening = 0;
    this.#openingBytes = 0;
    this.#settle(error);
  }

  // Keys, queues and tables belong to one connection: a record started for
  // it is never written, opened or delivered after this
  #discard() {
    this.#generation++;
    this.#records = null;
    this.#sealing = '';
    this.#outbox = new SizedFifo();
    this.#flow();
    this.#pumping = false;
    this.#ownCalls.clear();
    this.#peerCalls.clear();
    this.#streams.clear();
    this.#ended.clear();
    this.#readers.clear();
    this.#endedReaders.clear();
    this.#kindsInbound = false;
    this.#kindsOutbound = false;
    this.#kindsFrom = '';
    this.#drainWaiters.release();
  }

  #settle(error) {
    const waiter = this.#waiter;
    this.#waiter = null;
    if (!waiter) return;
    if (error) waiter.reject(error);
    else waiter.resolve();
  }

  // A session runs or holds keys; after unavailable or failed it is over
  #isActive() {
    return this.#state === 'pending' || this.#state === 'established';
  }

  // A responder answers one hello per connection, whatever comes after it
  // is part of that session; an initiator ignores late handshake packets
  // once its session ended
  #isEngaged() {
    if (this.#role === 'responder') return this.#session !== null;
    return this.#isActive();
  }

  // A step that awaited may resume after its connection or session ended:
  // only the session that is still current may write, expect or establish
  #isCurrent(endpointSession) {
    return endpointSession !== null && this.#current === endpointSession;
  }

  #arm() {
    if (this.#timer) return;
    const expire = () => this.#expire();
    this.#timer = setTimeout(expire, this.#policy.timeout);
  }

  // A key the application is still judging when time is up is rejected
  #expire() {
    this.#timer = null;
    if (this.#state === 'established') return;
    if (this.#current?.verifying) return void this.#fail('EUNTRUSTED', true);
    this.#unavailable(false);
  }

  #begin(endpointSession) {
    this.#session = endpointSession;
    this.#current = endpointSession;
    this.#state = 'pending';
    this.#code = '';
    this.#arm();
    this.#channel.change();
  }

  #initiate(hops) {
    const endpointSession = new EndpointSession(this.#policy);
    const binding = linkBinding(hops, 'initiator');
    this.#begin(endpointSession);
    if (binding === null) return void this.#fail('EHANDSHAKE', true);
    const audience = this.#channel.audience();
    this.#step(endpointSession, async () => {
      const hello = await endpointSession.start(audience, binding);
      if (!this.#isCurrent(endpointSession)) return;
      this.#send(hello);
      this.#kindsFrom = 'metacom:accept';
      this.#expected = 'metacom:accept';
    });
  }

  // One handshake step at a time, inbound packets wait behind it
  async #step(endpointSession, action) {
    this.#busy = true;
    try {
      await action();
    } catch (error) {
      if (this.#isCurrent(endpointSession)) this.#abort(error);
    } finally {
      if (this.#isCurrent(endpointSession)) {
        this.#busy = false;
        this.#drain();
      }
    }
  }

  #abort(error) {
    const code = error?.code;
    if (code === 'EPROTECTION') return void this.#unavailable(true);
    const isKnown = Object.hasOwn(FAILURE_ALERTS, code);
    this.#fail(isKnown ? code : 'EHANDSHAKE', true);
  }

  // Traffic keys of the session: the current generation's only. What
  // waited for them is sealed in the order it was written, a responder's
  // confirmation first of all
  #keys(endpointSession) {
    const { traffic, sealing } = endpointSession.result;
    this.#records = new RecordLayer(traffic, this.#recordLimit);
    this.#sealing = sealing;
    if (this.#role === 'responder') {
      this.#outbox.unshift(createQueued(CONFIRMED_TEXT, true));
    }
    const sealAll = this.#isAllSealed();
    const outbox = this.#outbox;
    for (let i = 0; i < outbox.length; i++) {
      const entry = outbox.at(i);
      if (sealAll) entry.seal = true;
      if (!entry.seal || entry.sealing) continue;
      if (!this.#startSealing(entry)) return;
    }
    this.#pump();
  }

  // Established releases held traffic once; a link that never held it
  // already let it through when it opened
  #establish(endpointSession) {
    if (!this.#isCurrent(endpointSession)) return;
    const wasHeld = this.held;
    this.#state = 'established';
    clearTimeout(this.#timer);
    this.#timer = null;
    this.#settle(null);
    this.#channel.change();
    if (wasHeld) this.#channel.established();
  }

  // Failure is final for this connection: alert, close, no reconnect
  #fail(code, isAlerted) {
    const error = sessionFailure(code);
    this.#stop(error);
    this.#discard();
    this.#state = 'failed';
    this.#code = code;
    if (isAlerted) this.#send(createAlert(FAILURE_ALERTS[code]));
    this.#channel.change();
    this.#channel.fail(error);
    this.#shut();
  }

  // No session: selected traffic is refused, a required session closes.
  // An initiator that already sealed records with keys its responder never
  // confirmed closes too: nobody may open them on this connection
  #unavailable(isAlerted) {
    const isRequired = this.#policy.session === 'required';
    const hadKeys = this.#records !== null;
    const error = sessionFailure('EPROTECTION');
    this.#stop(error);
    this.#state = 'unavailable';
    this.#code = 'EPROTECTION';
    if (hadKeys) this.#discard();
    else this.#refuseQueued(error);
    if (isAlerted) this.#send(createAlert('unsupported'));
    this.#channel.change();
    this.#channel.fail(error);
    if (isRequired || hadKeys) this.#shut();
  }

  // What was written, an alert among it, goes first; a peer that does not
  // read it is closed after CLOSE_TIMEOUT_MS
  #shut(reason = '') {
    this.#closing = true;
    let isClosed = false;
    let timer = null;
    const close = () => {
      if (isClosed) return;
      isClosed = true;
      clearTimeout(timer);
      this.#channel.close(reason);
    };
    const drain = this.#channel.drain;
    if (!drain) return void close();
    timer = setTimeout(close, CLOSE_TIMEOUT_MS);
    drain().then(close, close);
  }

  // Handshake messages and alerts go before anything queued for sealing,
  // whether the peer reads or not: a connection has a few of them. What a
  // peer can ask for again and again goes through #reply
  #send(packet) {
    try {
      this.#channel.write(JSON.stringify(packet));
    } catch {
      // ignore: the connection is closing, its close ends the session
    }
  }

  // An unsealed answer of the link itself, limited like any other output
  #reply(packet) {
    try {
      this.#enqueue(JSON.stringify(packet), false);
    } catch {
      // ignore: the connection is closing, its close ends the session
    }
  }

  // One answer per connection: an honest peer says hello or confirms once
  #decline() {
    if (this.#isDeclined) return;
    this.#isDeclined = true;
    this.#send(createAlert('unsupported'));
  }

  // An unsent call can be withdrawn until sealing assigns a sequence
  // number. After that the caller must send a cancel in order.
  withdraw(id) {
    if (!id) return false;
    const outbox = this.#outbox;
    const index = outbox.findIndex((entry) => entry.id === id);
    const entry = index === -1 ? null : outbox.at(index);
    if (!entry || entry.sealing) return false;
    outbox.remove(index);
    this.#flow();
    if (entry.seal) this.#ownCalls.delete(id);
    if (index === 0) this.#pump();
    return true;
  }

  // Protected packets wait in order for the session keys. The host can
  // supply the parsed packet, a call id for withdrawal, a protection flag
  // and a callback for refusal. False asks the writer to wait for drain().
  write(data, options = {}) {
    const isText = typeof data === 'string';
    if (!isText && !binaryBytes(data)) throw new TypeError('Chunk of bytes');
    const packet = isText ? this.#sealedPacket(data, options) : null;
    const seal = isText
      ? packet !== null
      : this.#sealsChunk(data, options.protect === true);
    if (seal && !this.protectable) throw sessionFailure('EPROTECTION');
    if (seal) return this.#writeSealed(data, packet, options);
    // The tables of sealed calls end with the session, so a late reply to
    // one looks plain here: a link that closes or is held writes nothing
    if (this.#closing) return false;
    if (this.held) throw sessionFailure('EPROTECTION');
    if (isText) this.#releaseTerminated(data, options.packet);
    return this.#enqueue(data, false, options);
  }

  // Check before changing the call tables or taking a record number.
  #writeSealed(data, packet, options) {
    const limit = this.#channel.maxMessageBytes;
    const size = sizeOf(data);
    if (limit !== undefined && sealedSize(size, packet !== null) > limit) {
      if (packet?.type === 'callback' && packet.error !== MESSAGE_TOO_LARGE) {
        const { id } = packet;
        const reply = { type: 'callback', id, error: MESSAGE_TOO_LARGE };
        return this.#writeSealed(JSON.stringify(reply), reply, options);
      }
      throw new RangeError(MESSAGE_TOO_LARGE.message);
    }
    if (packet) {
      this.#trackOwn(packet);
      this.#releaseTerminated(data, packet);
    }
    return this.#enqueue(data, true, options, size);
  }

  // Written at once when nothing waits ahead of it
  #enqueue(data, seal, options, bytes) {
    const isText = typeof data === 'string';
    if (!seal && !this.#pumping && this.#outbox.length === 0) {
      const wire = isText ? data : this.#wire(data);
      const writable = this.#channel.write(wire, options?.packet);
      if (writable === false) this.#pump(Math.max(sizeOf(data), 1));
      return writable;
    }
    const entry = createQueued(data, seal, options, bytes);
    this.#outbox.push(entry);
    this.#flow();
    if (seal && this.#records && !this.#startSealing(entry)) return false;
    this.#pump();
    return this.#outbox.bytes < OUTBOX_HIGH_WATER_BYTES;
  }

  // A plain chunk of the host as this direction carries it
  #wire(data) {
    return this.#kindsOutbound ? plainWire(data) : data;
  }

  // This side terminates a stream of the peer, which sends no closing for
  // it: the link lets it go as the host would, a protected one stays among
  // the ended ids
  #releaseTerminated(data, parsed) {
    if (this.#streams.size === 0) return;
    // A packet the host gave is read as is, text only after a cheap scan
    const isUnparsed = !parsed;
    if (isUnparsed && !data.includes('"terminate"')) return;
    const packet = isUnparsed ? jsonParse(data) : parsed;
    if (packet?.type !== 'stream' || packet.status !== 'terminate') return;
    const { id } = packet;
    if (this.#streams.get(id)?.own === false) this.release(id);
  }

  // What was written reached the transport and the transport drained
  async drain() {
    while (this.#pumping || this.#outbox.length > 0) {
      await this.#drainWaiters.wait();
    }
    const drain = this.#channel.drain;
    if (drain) await drain();
  }

  #isAllSealed() {
    return this.#policy.sealing === 'all' || this.#sealing === 'all';
  }

  // Traffic of a peer under sealing all arrives sealed once the peer sends
  // records: a responder after its keys, an initiator's peer once confirmed
  #isAllInbound() {
    if (this.#sealing !== 'all') return false;
    return this.#role === 'responder' || this.#state === 'established';
  }

  // The host packet if it needs sealing, null for ordinary text
  #sealedPacket(data, options) {
    if (this.#local) return null;
    const { protect = false } = options;
    const isTracking = protect || this.#isTracking();
    if (!isTracking) return null;
    const packet = options.packet ?? jsonParse(data);
    if (!packet) return null;
    const seal = this.#isAllSealed() || this.#isProtected(packet, protect);
    return seal ? packet : null;
  }

  #isTracking() {
    if (this.#records || hasSelection(this.#policy)) return true;
    const size = this.#ownCalls.size + this.#peerCalls.size;
    return size + this.#streams.size + this.#ended.size > 0;
  }

  // A protected stream, live or let go
  #knows(id) {
    return this.#streams.has(id) || this.#ended.has(id);
  }

  #isProtected(packet, protect) {
    if (protect) return true;
    const { type, id } = packet;
    const policy = this.#policy;
    if (type === 'call') return selects(policy, packet.method);
    if (type === 'event') return selects(policy, packet.name);
    if (type === 'callback') {
      return this.#peerCalls.has(id) || this.#knows(id);
    }
    if (type === 'cancel') return this.#ownCalls.has(id);
    if (type === 'stream') return this.#knows(id);
    return false;
  }

  // Tables after a sealed packet of this side
  #trackOwn(packet) {
    const { type, id } = packet;
    if (type === 'call') return void this.#ownCalls.add(id);
    if (type === 'cancel') return void this.#ownCalls.delete(id);
    if (type === 'callback') return void this.#settlePeerCall(id);
    if (type !== 'stream') return;
    if (packet.status === undefined) {
      // Under the id of a stream of the peer it takes its place in the
      // table: that one is no reader any more
      this.#readers.delete(id);
      this.#endedReaders.delete(id);
      return void this.#streams.set(id, { state: 'open', own: true });
    }
    const stream = this.#streams.get(id);
    if (stream?.own && isClosing(packet)) this.release(id);
  }

  #settlePeerCall(id) {
    const count = this.#peerCalls.get(id);
    if (count === undefined) return;
    if (count > 1) this.#peerCalls.set(id, count - 1);
    else this.#peerCalls.delete(id);
  }

  // Tables after a packet of the peer that arrived sealed; the host answers
  // one without an id as malformed and nothing settles it
  #trackPeer(packet) {
    const { type, id } = packet;
    if (!isId(id)) return;
    if (type === 'call') {
      const count = this.#peerCalls.get(id) ?? 0;
      return void this.#peerCalls.set(id, count + 1);
    }
    if (type === 'cancel') return void this.#settlePeerCall(id);
    if (type === 'callback') return void this.#ownCalls.delete(id);
    if (type !== 'stream') return;
    if (packet.status === undefined) {
      this.#streams.set(id, { state: 'open', own: false });
      this.#readers.add(id);
      this.#endedReaders.delete(id);
      return void this.#limitReaders();
    }
    const stream = this.#streams.get(id);
    const isEnded = stream && !stream.own && isClosing(packet);
    if (!isEnded) return;
    stream.state = 'ended';
    this.#endedReaders.add(id);
  }

  // Ended streams make room first, the one that ended first before the
  // others: no chunk of theirs is in flight. The peer chooses the order of
  // its streams, so they are not searched for an ended one
  #limitReaders() {
    if (this.#readers.size <= this.#readerLimit) return;
    const first = this.#endedReaders.values().next();
    if (!first.done) return void this.release(first.value);
    this.#overflow('Too many streams at once');
  }

  // A chunk is sealed when its stream is protected; a chunk the host
  // protects belongs to a stream whose init went sealed
  #sealsChunk(data, protect) {
    if (this.#local) return false;
    if (this.#isAllSealed()) return true;
    const isTracked = this.#streams.size > 0;
    const bytes = isTracked || protect ? binaryBytes(data) : null;
    const isSealed = bytes !== null && this.#streams.has(chunkDecode(bytes).id);
    if (protect && !isSealed) throw sessionFailure('EPROTECTION');
    return isSealed;
  }

  // Sealing starts in queue order, so sequence numbers follow the order in
  // which records are written. A key at its record limit seals no more:
  // the connection closes with alert limit and the next one has new keys
  #startSealing(entry) {
    const records = this.#records;
    if (records.exhausted) {
      this.#overflow('The keys sealed as many records as they may');
      return false;
    }
    if (entry.text) {
      entry.sealing = records.sealText(entry.data);
    } else {
      const { id, payload } = chunkDecode(binaryBytes(entry.data));
      entry.sealing = records.sealChunk(id, payload);
    }
    entry.sealing.catch(() => {});
    return true;
  }

  // One writer: packets leave in the order the host wrote them, each sealed
  // one once its record is ready; a packet waits for keys at the head
  async #pump(blockedBytes = 0) {
    if (this.#pumping) return;
    // Size of the entry the transport has taken and not passed on yet
    let blocked = blockedBytes;
    this.#pumping = true;
    const generation = this.#generation;
    const isCurrent = () => generation === this.#generation;
    while (isCurrent()) {
      if (blocked > 0) {
        try {
          await this.#channel.drain?.();
        } catch (error) {
          if (isCurrent()) this.#writeFailed(error);
          return;
        }
        if (!isCurrent()) return;
        this.#sent(blocked);
        blocked = 0;
      }
      const entry = this.#outbox.at(0);
      if (!entry || (entry.seal && !entry.sealing)) break;
      let { data } = entry;
      try {
        if (entry.sealing) {
          data = await entry.sealing;
          if (!isCurrent()) return;
        }
        if (!entry.text && !entry.sealing) data = this.#wire(data);
        this.#outbox.shift();
        this.#flow();
        const isWritable = this.#channel.write(data) !== false;
        if (isWritable) this.#sent(entry.size);
        else blocked = Math.max(entry.size, 1);
      } catch (error) {
        if (!isCurrent()) return;
        // Skipping an assigned sequence number would break all later records.
        if (entry.sealing) return void this.#fail('ERECORD', true);
        // A call fails alone, its owner is told. Nobody settles a lost chunk
        // or reply, so without it the connection can not go on
        if (!entry.fail) return void this.#writeFailed(error);
        refuseEntry(entry, error);
      }
    }
    if (!isCurrent()) return;
    this.#pumping = false;
    if (this.#outbox.length === 0) this.#drainWaiters.release();
  }

  #writeFailed(error) {
    this.close();
    this.#channel.fail(error);
    this.#channel.close();
  }

  // No keys will come: protected packets still waiting fail, plain ones
  // behind them go on
  #refuseQueued(error) {
    const refused = [];
    const kept = new SizedFifo();
    const outbox = this.#outbox;
    for (let i = 0; i < outbox.length; i++) {
      const entry = outbox.at(i);
      if (entry.seal) refused.push(entry);
      else kept.push(entry);
    }
    if (refused.length === 0) return;
    this.#outbox = kept;
    this.#flow();
    this.#ownCalls.clear();
    this.#streams.clear();
    for (let i = 0; i < refused.length; i++) refuseEntry(refused[i], error);
    this.#pump();
  }

  // Inbound data waits in arrival order behind a handshake step, a Blob
  // being read or a record being opened. A record takes its sequence
  // number when it arrives and starts opening at once; what it carries is
  // delivered in arrival order
  receive(data) {
    if (this.#closing) return;
    const isIdle = !this.#busy && this.#waiting.length === 0;
    const isDirect = !this.#records && !isBlob(data);
    if (isIdle && isDirect) return void this.#handle(data);
    const item = createInbound(data);
    if (!this.#admit(item)) {
      const subject = this.#keyed ? 'delivery' : 'the endpoint session';
      return void this.#overflow(`Too much waits for ${subject}`);
    }
    this.#waiting.push(item);
    this.#drain();
  }

  // A remote close can follow the last record before WebCrypto opens it.
  // Include confirmation ahead of the first reply in auto mode. A required
  // session that still holds calls has no replies to deliver.
  pendingReads() {
    if (this.held || !this.#opening) return null;
    this.#reading ??= createWaiter();
    return this.#reading.promise;
  }

  // The host stops reading while its reader can not take more
  throttle(isThrottled) {
    this.#throttled = isThrottled;
    this.#flow();
  }

  // Reading stops while much waits, as far as the transport can stop it:
  // a peer that does not read what it is sent sends no more calls
  #flow() {
    if (this.#reading && !this.#waiting.length) {
      this.#reading.resolve();
      this.#reading = null;
    }
    const waiting = this.#waiting.bytes;
    const unsent = this.#outbox.bytes;
    const wasUnsent = this.#unsent;
    this.#backlogged = isOver(this.#backlogged, waiting, PAUSE_BYTES);
    this.#unsent = isOver(wasUnsent, unsent, this.#maxUnsentBytes);
    if (this.#unsent !== wasUnsent) this.#watchUnsent();
    const isFull = this.#backlogged || this.#unsent;
    const isPaused = isFull || this.#throttled || this.#isJudging;
    if (isPaused === this.#paused) return;
    this.#paused = isPaused;
    if (isPaused) this.#channel.pause?.();
    else this.#channel.resume?.();
  }

  // Over the mark the timer runs until enough has left. Where the transport
  // does not tell of progress within one write, a single entry the peer takes
  // longer than UNSENT_TIMEOUT_MS to read counts as none
  #watchUnsent() {
    clearTimeout(this.#unsentTimer);
    this.#unsentTimer = null;
    if (!this.#unsent) return;
    this.#restartUnsent();
    const check = () => {
      const passed = this.#transportBytes() - this.#sentBefore;
      if (passed >= this.#unsentProgress()) this.#restartUnsent();
      const idleMs = Date.now() - this.#sentAt;
      if (idleMs >= UNSENT_TIMEOUT_MS) {
        return void this.#overflow('The client does not read what waits');
      }
      this.#unsentTimer = setTimeout(check, UNSENT_TIMEOUT_MS - idleMs);
    };
    this.#unsentTimer = setTimeout(check, UNSENT_TIMEOUT_MS);
  }

  #sent(bytes) {
    if (!this.#unsent) return;
    this.#sentBytes += bytes;
    if (this.#sentBytes >= this.#unsentProgress()) this.#restartUnsent();
  }

  #restartUnsent() {
    this.#sentAt = Date.now();
    this.#sentBytes = 0;
    this.#sentBefore = this.#transportBytes();
  }

  #transportBytes() {
    return this.#channel.bytesSent?.() ?? 0;
  }

  #unsentProgress() {
    return Math.min(UNSENT_PROGRESS_BYTES, this.#maxUnsentBytes / 4);
  }

  // Few items wait before the peer can be established; after it the bound
  // is in bytes, each item counted with an overhead
  #admit(item) {
    const count = this.#waiting.length + 1;
    const bytes = this.#waiting.bytes + item.size;
    if (this.#keyed) {
      const charged = bytes + count * INBOUND_OVERHEAD_BYTES;
      if (charged > MAX_WAITING_BYTES) return false;
    } else if (count > PRE_SESSION_PACKETS || bytes > PRE_SESSION_BYTES) {
      return false;
    }
    return true;
  }

  // Not a failure: the next connection starts anew. The host learns why
  #overflow(reason) {
    this.#stop();
    this.#discard();
    this.#send(createAlert('limit'));
    this.#shut(reason);
  }

  // Sequence numbers in arrival order, as far as what waits ahead allows:
  // a chunk is a record only for a protected stream, and a record ahead
  // may be the init that protects it. The next record opens when it fits the
  // window, one larger than the window alone
  #assign() {
    const waiting = this.#waiting;
    while (this.#assigned < waiting.length) {
      const item = waiting.at(this.#assigned);
      const bytes = this.#openingBytes + item.size;
      if (this.#opening >= OPENING_RECORDS) return;
      if (this.#opening > 0 && bytes > OPENING_BYTES) return;
      if (!this.#classify(item)) return;
      this.#assigned++;
    }
  }

  // False leaves the item to the head, where nothing is ahead of it
  #classify(item) {
    const records = this.#records;
    const { data } = item;
    if (typeof data === 'string') {
      // It may wait long for keys, and parsed it takes many times its size
      if (!records) return false;
      item.packet = jsonParse(data);
      const type = item.packet?.type;
      if (HANDSHAKE_TYPES.includes(type)) return false;
      if (type !== 'sealed') {
        item.kind = 'packet';
        return true;
      }
      if (!isSealedPacket(item.packet)) return false;
      this.#start(item, records.openText(item.packet.data), 'text');
      return true;
    }
    const bytes = binaryBytes(data);
    if (!bytes) return false;
    const { id, payload } = chunkDecode(bytes);
    item.id = id;
    item.wire = this.#kindsInbound;
    const kind = this.#kindOf(bytes, id, item.wire);
    if (kind !== 'record') {
      // A record ahead may still protect a chunk's stream: checked in turn
      item.kind = kind;
      return true;
    }
    // A record before the keys fails at the head
    if (!records) return false;
    this.#start(item, records.openChunk(id, payload), 'record');
    return true;
  }

  // What binary is: a record, malformed, plain for a stream that has to
  // arrive sealed, or a plain chunk
  #kindOf(bytes, id, isWire) {
    const kind = isWire ? chunkKind(bytes) : PLAIN_CHUNK;
    if (kind === SEALED_CHUNK) return 'record';
    if (kind !== PLAIN_CHUNK) return 'malformed';
    return this.#protectsInbound(id) ? 'unsealed' : 'chunk';
  }

  // Binary of any kind but a record, once its turn came
  #takeChunk(kind, data, isWire) {
    if (kind === 'malformed') return void this.#fail('ERECORD', true);
    if (kind === 'unsealed') return void this.#dropped(true);
    const chunk = isWire ? hostPlainChunk(binaryBytes(data)) : data;
    this.#deliver(chunk, undefined, false);
  }

  #start(item, opening, kind) {
    const generation = this.#generation;
    item.kind = kind;
    this.#opening++;
    this.#openingBytes += item.size;
    const settle = (isOpened, value) => {
      item.state = isOpened ? 'opened' : 'failed';
      item.value = value;
      if (generation === this.#generation) this.#drain();
    };
    opening.then(
      (value) => settle(true, value),
      () => settle(false, null),
    );
  }

  // Binary of this stream must arrive sealed
  #protectsInbound(id) {
    if (this.#local) return false;
    if (this.#isAllInbound()) return true;
    return this.#guarded.some((ids) => ids.has(id));
  }

  // Binary of some stream must: without it no id has to be read
  #protectsAnyInbound() {
    if (this.#local) return false;
    if (this.#isAllInbound()) return true;
    return this.#guarded.some((ids) => ids.size > 0);
  }

  #drain() {
    this.#assign();
    this.#takeReady();
    this.#flow();
  }

  // Head items whose turn came, in arrival order
  #takeReady() {
    while (!this.#busy && this.#waiting.length > 0) {
      if (this.#closing || this.#state === 'failed') return;
      const item = this.#waiting.at(0);
      if (item.state === 'reading') return;
      if (item.kind === '' && isBlob(item.data)) {
        return void this.#readBlob(item);
      }
      const isRecord = item.kind === 'text' || item.kind === 'record';
      if (isRecord && item.state === '') return;
      this.#waiting.shift();
      if (this.#assigned > 0) this.#assigned--;
      this.#take(item);
      this.#assign();
    }
  }

  // The head item, in arrival order
  #take(item) {
    const { kind } = item;
    if (kind === 'text' || kind === 'record') {
      this.#opening--;
      this.#openingBytes -= item.size;
      if (item.state === 'failed') return void this.#fail('ERECORD', true);
    }
    if (kind === 'text') return void this.#opened(item.value);
    if (kind === 'record') {
      if (!this.#streams.has(item.id)) return;
      return void this.#deliver(item.value, undefined, true);
    }
    if (!CHUNK_KINDS.includes(kind)) {
      return void this.#handle(item.data, item.packet);
    }
    const isExposed = kind === 'chunk' && this.#protectsInbound(item.id);
    this.#takeChunk(isExposed ? 'unsealed' : kind, item.data, item.wire);
  }

  #handle(data, parsed) {
    if (this.#state === 'failed' || this.#closing) return;
    if (typeof data !== 'string') return void this.#binary(data);
    const packet = parsed === undefined ? jsonParse(data) : parsed;
    const type = packet?.type;
    if (HANDSHAKE_TYPES.includes(type)) {
      return void this.#handshake(packet, data);
    }
    if (type === 'sealed') return void this.#sealed();
    if (this.held) return void this.#refusePacket(packet);
    if (this.#dropsPlain(packet)) return;
    this.#deliver(data, packet, false);
  }

  #deliver(data, packet, sealed) {
    if (this.held) return;
    try {
      this.#channel.deliver(data, packet, sealed);
    } catch (error) {
      this.#channel.fail(error);
    }
  }

  // Held traffic: an initiator drops it, a responder answers calls, and
  // every request of a link that carries one exchange, with EPROTECTION
  #refusePacket(packet) {
    if (this.#role === 'initiator') return;
    const isCall = packet?.type === 'call';
    if (!isCall && this.#channel.duplex) return;
    const id = isId(packet?.id) ? packet.id : '';
    this.#reply({ type: 'callback', id, error: SESSION_REQUIRED });
  }

  // Plain packet the session says must have come sealed: a reply to a
  // sealed call, a cancel or duplicate of one, an event of the selection,
  // a packet of a protected stream, anything under sealing all. A plain
  // init of a stream only expected protected reaches the host, which
  // refuses it. Calls reach the host with their sealed flag. The host
  // answers what it can not take under the id it came with, so nothing
  // plain reaches it under the id of a sealed call it owes a reply to
  #dropsPlain(packet) {
    if (this.#local) return false;
    if (this.#isAllInbound()) return this.#dropped(true);
    const type = packet?.type;
    const id = packet?.id;
    if (type === CONFIRMED_TYPE) return this.#channel.duplex;
    const isOwed = this.#peerCalls.has(id);
    if (type === 'call' || type === 'cancel') return isOwed;
    if (isOwed) return this.#dropped(true);
    if (type === 'callback') {
      const isOpen = this.#streams.get(id)?.state === 'open';
      return this.#dropped(isOpen || this.#ownCalls.has(id));
    }
    if (type === 'event') {
      return this.#dropped(selects(this.#policy, packet.name));
    }
    if (type !== 'stream') return false;
    const stream = this.#streams.get(id);
    if (!stream) return this.#dropped(this.#ended.has(id));
    const isInit = packet.status === undefined;
    if (stream.state !== 'expected' || !isInit) return this.#dropped(true);
    this.#streams.delete(id);
    return false;
  }

  #dropped(isDropped) {
    if (isDropped) this.#channel.fail(unsealedDropped());
    return isDropped;
  }

  // A record with nothing ahead of it that did not start opening: no keys
  // yet, or not a record
  #sealed() {
    this.#fail(this.#records ? 'ERECORD' : 'EHANDSHAKE', true);
  }

  // Binary with nothing ahead of it before the keys: a plain chunk, unless
  // its stream is protected, or a record that can not be opened yet
  #binary(data) {
    const bytes = binaryBytes(data);
    const id = this.#protectsAnyInbound() ? chunkDecode(bytes).id : '';
    const isWire = this.#kindsInbound;
    const kind = this.#kindOf(bytes, id, isWire);
    if (kind === 'record') return void this.#fail('EHANDSHAKE', true);
    this.#takeChunk(kind, data, isWire);
  }

  // A Blob at the head is read before its stream id is known: it keeps
  // its place while what arrived after it waits, then its bytes replace
  // it there, or it leaves if it can not be read
  #readBlob(item) {
    const generation = this.#generation;
    item.state = 'reading';
    const resume = (bytes) => {
      if (generation !== this.#generation) return;
      item.state = '';
      if (bytes) {
        this.#waiting.bytes += bytes.byteLength - item.size;
        item.data = bytes;
        item.size = bytes.byteLength;
      } else {
        this.#waiting.shift();
      }
      this.#drain();
    };
    item.data.arrayBuffer().then(
      (buffer) => resume(new Uint8Array(buffer)),
      () => resume(null),
    );
  }

  // Inner packet of a text record. An initiator's first one is the
  // responder's confirmation, nothing else may be
  #opened(text) {
    const packet = jsonParse(text);
    const type = packet?.type;
    const isPacket = typeof type === 'string';
    if (!isPacket) return void this.#fail('ERECORD', true);
    const isWaiting = this.#role === 'initiator' && this.#state === 'pending';
    const isConfirmation = type === CONFIRMED_TYPE;
    if (isConfirmation !== isWaiting) {
      return void this.#fail('EHANDSHAKE', true);
    }
    if (isConfirmation) return void this.#establish(this.#current);
    if (NOT_PACKETS.includes(type)) return void this.#fail('ERECORD', true);
    // A detached port owes no reply, even for a record already opening.
    if (type === 'call' && this.#channel.serves === false) return;
    this.#trackPeer(packet);
    if (this.#closing) return;
    this.#deliver(text, packet, true);
  }

  #handshake(packet, data) {
    const { type } = packet;
    const isResponder = this.#role === 'responder';
    // One exchange per request: it carries no session and waits for an answer
    if (isResponder && !this.#channel.duplex) return void this.#decline();
    const isEngaged = this.#isEngaged();
    const isOversized = data.length > MAX_HANDSHAKE_LENGTH;
    const canFail = isEngaged || isResponder;
    if (isOversized && canFail) return void this.#fail('EHANDSHAKE', true);
    if (isOversized) return;
    if (type === 'metacom:alert') return void this.#alert(packet);
    // The peer starts the kind byte as it sends this message, so this side
    // does as it reads it, also late after a timeout
    if (type === this.#kindsFrom) this.#kindsInbound = true;
    const isExpected = this.#current !== null && type === this.#expected;
    if (isExpected) {
      const isAccept = type === 'metacom:accept';
      return void (isAccept ? this.#accepted(packet) : this.#confirmed(packet));
    }
    const isHello = type === 'metacom:hello';
    if (isHello && !isEngaged && isResponder) return void this.#answer(packet);
    // A confirm after the responder gave up: the initiator, waiting for the
    // confirmation of its keys, learns it has no session from this alert
    const isConfirm = type === 'metacom:confirm';
    const isTimedOut = isResponder && this.#state === 'unavailable';
    if (isConfirm && isTimedOut) return void this.#decline();
    if (isEngaged) return void this.#fail('EHANDSHAKE', true);
    if (isHello) this.#decline();
  }

  #answer(packet) {
    const { session: mode, identity } = this.#policy;
    const canAnswer = mode !== 'off' && identity !== null;
    if (!canAnswer) return void this.#decline();
    const endpointSession = new EndpointSession(this.#policy);
    const binding = linkBinding(this.#hops(), 'responder');
    this.#begin(endpointSession);
    if (binding === null) return void this.#fail('EHANDSHAKE', true);
    this.#step(endpointSession, async () => {
      const accept = await endpointSession.answer(packet, binding);
      if (!this.#isCurrent(endpointSession)) return;
      this.#send(accept);
      this.#kindsOutbound = true;
      this.#kindsFrom = 'metacom:confirm';
      this.#expected = 'metacom:confirm';
    });
  }

  // Initiator has keys once it confirms and may seal at once; the session
  // is established when the responder's confirmation record opens
  #accepted(packet) {
    const endpointSession = this.#current;
    this.#expected = '';
    this.#step(endpointSession, async () => {
      const confirm = await endpointSession.confirm(packet);
      if (!this.#isCurrent(endpointSession)) return;
      this.#send(confirm);
      this.#kindsOutbound = true;
      this.#keys(endpointSession);
    });
  }

  // Records behind the confirm stay unopened until it is checked, and are
  // dropped with the connection when it is not
  #confirmed(packet) {
    const endpointSession = this.#current;
    this.#expected = '';
    this.#peerReady = true;
    this.#flow();
    this.#step(endpointSession, async () => {
      await endpointSession.complete(packet);
      if (!this.#isCurrent(endpointSession)) return;
      this.#keys(endpointSession);
      this.#establish(endpointSession);
    });
  }

  // Alerts can only make this side stricter: unsupported is no session for
  // an initiator, waiting for an answer or told its confirm came too late;
  // limit is a normal close, the rest a failure
  #alert(packet) {
    if (!this.#isEngaged()) return;
    const code = readAlert(packet);
    if (code === null) return void this.#fail('EHANDSHAKE', false);
    if (code === 'limit') {
      this.#closing = true;
      this.#stop();
      this.#discard();
      return void this.#channel.close('Closed by an alert of the client');
    }
    const failureCode = ALERT_CODES[code];
    const isInitiator = this.#role === 'initiator';
    const isUnsupported = failureCode === 'EPROTECTION';
    if (isUnsupported && isInitiator) return void this.#unavailable(false);
    this.#fail(isUnsupported ? 'EHANDSHAKE' : failureCode, false);
  }
}

module.exports = { ProtectedLink };
