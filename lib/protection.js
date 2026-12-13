'use strict';

const { TEXT_ENCODER } = require('./utils.js');

const PROTECTION_VERSION = 1;
const MAX_CREDENTIAL_BYTES = 64 * 1024;
const FINGERPRINT_LINE = 'a=fingerprint:';
const IPV4 =
  /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/;
const IPV6_GROUP = /^[0-9a-f]{1,4}$/i;
const FINGERPRINT = /^[a-z0-9-]+ [0-9A-F]{2}(:[0-9A-F]{2})*$/;
const SECURE_SCHEMES = ['wss:', 'https:'];
const LINKS = [
  'websocket',
  'http',
  'webrtc',
  'service-worker',
  'rtc-bridge',
  'port',
  'unknown',
];
const ENCRYPTIONS = ['none', 'tls', 'dtls'];
const AUTHENTICATIONS = ['none', 'certificate', 'fingerprint', 'verified'];
const ROUTES = ['direct', 'relay', 'unknown', ''];
const STATES = ['off', 'pending', 'established', 'unavailable', 'failed'];
const CODES = [
  '',
  'EPROTECTION',
  'EUNTRUSTED',
  'EHANDSHAKE',
  'ERECORD',
  'EUNENCRYPTED',
];
const ROLES = ['initiator', 'responder', ''];
const SEALINGS = ['selected', 'all', ''];
const ALGORITHMS = ['Ed25519', 'ECDSA-P256'];
const BINDINGS = ['dtls', 'none'];
const RTC_UNKNOWN = Object.freeze({ fingerprints: null, route: 'unknown' });

const parseIpv4 = (text) => {
  const match = IPV4.exec(text);
  if (!match) return null;
  const octets = match.slice(1).map(Number);
  return octets.every((octet) => octet <= 255) ? octets : null;
};

// Dotted tail is rewritten as two groups: 1.2.3.4 is 102:304
const expandIpv6Tail = (address) => {
  if (!address.includes('.')) return address;
  const cut = address.lastIndexOf(':') + 1;
  const octets = parseIpv4(address.slice(cut));
  if (!octets) return null;
  const high = (octets[0] * 256 + octets[1]).toString(16);
  const low = (octets[2] * 256 + octets[3]).toString(16);
  return `${address.slice(0, cut)}${high}:${low}`;
};

// Eight 16-bit groups of a textual IPv6 address, null when it is not one
const parseIpv6 = (text) => {
  const zone = text.indexOf('%');
  const address = expandIpv6Tail(zone === -1 ? text : text.slice(0, zone));
  if (!address?.includes(':')) return null;
  const halves = address.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const isCompressed = halves.length === 2;
  const tail = isCompressed && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (isCompressed ? missing < 1 : missing !== 0) return null;
  const gap = isCompressed ? new Array(missing).fill('0') : [];
  const groups = head.concat(gap, tail);
  if (!groups.every((group) => IPV6_GROUP.test(group))) return null;
  return groups.map((group) => parseInt(group, 16));
};

const isLoopbackIpv6 = (groups) => {
  const isZero = (group) => group === 0;
  if (!groups.slice(0, 5).every(isZero)) return false;
  const isLocal = groups[5] === 0 && groups[6] === 0 && groups[7] === 1;
  const isMapped = groups[5] === 0xffff && groups[6] >> 8 === 127;
  return isLocal || isMapped;
};

// Only the text of a URL or of an accepted socket address is looked at:
// localhost, *.localhost, 127.0.0.0/8, ::1 and ::ffff:127.0.0.0/104
const isLoopback = (host) => {
  if (typeof host !== 'string') return false;
  const lower = host.toLowerCase();
  const isBracketed = lower.startsWith('[') && lower.endsWith(']');
  const name = isBracketed ? lower.slice(1, -1) : lower;
  if (name === 'localhost' || name.endsWith('.localhost')) return true;
  const octets = parseIpv4(name);
  if (octets) return octets[0] === 127;
  const groups = parseIpv6(name);
  return groups !== null && isLoopbackIpv6(groups);
};

const freezeFingerprints = (fingerprints) => {
  if (!fingerprints) return null;
  const { local, remote } = fingerprints;
  return Object.freeze({ local, remote });
};

const freezeRemote = (remote) => {
  if (!remote) return null;
  const { address, port } = remote;
  return Object.freeze({ address, port });
};

// Hop facts are fixed here, each builder below knows its own link
const createHop = (fields) => {
  const { link, network, encryption = 'none', name = '' } = fields;
  const { authenticated = 'none', loopback = false, route = '' } = fields;
  const fingerprints = freezeFingerprints(fields.fingerprints);
  const remote = freezeRemote(fields.remote);
  return Object.freeze({
    link,
    network,
    encryption,
    authenticated,
    name,
    loopback,
    route,
    fingerprints,
    remote,
  });
};

const parseUrl = (url) => {
  try {
    return new URL(url, globalThis.location?.href);
  } catch {
    return null;
  }
};

// Browsers refuse a TLS connection whose certificate they did not validate.
// Node.js WebSocket and fetch hide their socket, so its `authorized` flag is
// not known and the hop stays unauthenticated
const platformCertifies = () =>
  typeof globalThis.process?.versions !== 'object';

// Client hop for the URL the application opened, nothing else is trusted.
// Certificate is reported only when the platform validated it
const urlHop = (link, url, isCertified = false) => {
  const target = parseUrl(url);
  if (!target) return createHop({ link, network: true });
  const isSecure = SECURE_SCHEMES.includes(target.protocol);
  const encryption = isSecure ? 'tls' : 'none';
  const authenticated = isSecure && isCertified ? 'certificate' : 'none';
  const { host, hostname } = target;
  const loopback = isLoopback(hostname);
  const name = host;
  const fields = { link, network: true, encryption, authenticated };
  return createHop({ ...fields, name, loopback });
};

// Server hop for an accepted socket: client certificates are not requested
const socketHop = (link, socket) => {
  const { remoteAddress, remotePort, servername } = socket;
  const hasAddress = typeof remoteAddress === 'string' && remoteAddress !== '';
  const remote = hasAddress
    ? { address: remoteAddress, port: remotePort }
    : null;
  return createHop({
    link,
    network: true,
    encryption: socket.encrypted === true ? 'tls' : 'none',
    name: typeof servername === 'string' ? servername : '',
    loopback: isLoopback(remoteAddress),
    remote,
  });
};

const portHop = () => createHop({ link: 'port', network: false });

const serviceWorkerHop = () =>
  createHop({ link: 'service-worker', network: false });

// A link nothing is known about: it may be on a network and unencrypted
const unknownHop = () => createHop({ link: 'unknown', network: true });

const bridgeHop = () => createHop({ link: 'rtc-bridge', network: false });

const webrtcHop = (name, facts = RTC_UNKNOWN) => {
  const { fingerprints, route } = facts;
  const authenticated = fingerprints ? 'fingerprint' : 'none';
  return createHop({
    link: 'webrtc',
    network: true,
    encryption: 'dtls',
    authenticated,
    name,
    route,
    fingerprints,
  });
};

const normalizeFingerprint = (line) => {
  const text = line.slice(FINGERPRINT_LINE.length).trim();
  const space = text.indexOf(' ');
  if (space === -1) return '';
  const algorithm = text.slice(0, space).toLowerCase();
  const digest = text
    .slice(space + 1)
    .trim()
    .toUpperCase();
  return `${algorithm} ${digest}`;
};

// The one distinct certificate fingerprint of a description, else null
const sdpFingerprint = (sdp) => {
  if (typeof sdp !== 'string') return null;
  const found = new Set();
  const lines = sdp.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith(FINGERPRINT_LINE)) continue;
    const fingerprint = normalizeFingerprint(line);
    if (!FINGERPRINT.test(fingerprint)) return null;
    found.add(fingerprint);
  }
  return found.size === 1 ? found.values().next().value : null;
};

const sdpFingerprints = (local, remote) => {
  const first = sdpFingerprint(local?.sdp);
  const second = sdpFingerprint(remote?.sdp);
  return first && second ? { local: first, remote: second } : null;
};

// Route of the selected ICE pair: either side relayed through TURN is relay
const routeFromStats = (stats) => {
  if (!stats || typeof stats.values !== 'function') return 'unknown';
  let selected = '';
  for (const report of stats.values()) {
    if (report.type === 'transport' && report.selectedCandidatePairId) {
      selected = report.selectedCandidatePairId;
    }
  }
  const pair = stats.get(selected);
  if (!pair) return 'unknown';
  const local = stats.get(pair.localCandidateId)?.candidateType;
  const remote = stats.get(pair.remoteCandidateId)?.candidateType;
  if (typeof local !== 'string' || typeof remote !== 'string') return 'unknown';
  return local === 'relay' || remote === 'relay' ? 'relay' : 'direct';
};

const isVerifiedDtls = (hop) =>
  hop.encryption === 'dtls' && hop.authenticated === 'verified';

const deriveOrdinary = (network, endpoint) => {
  if (network.length === 0) return 'local';
  const isSealed = endpoint.state === 'established';
  const isAll = isSealed && endpoint.sealing === 'all';
  if (isAll || network.every(isVerifiedDtls)) return 'endpoint';
  return network.some((hop) => hop.encryption === 'none') ? 'none' : 'hop';
};

const deriveSelected = (network, endpoint) => {
  if (network.length === 0) return 'local';
  return endpoint.state === 'established' ? 'endpoint' : 'refused';
};

const deriveIntermediaries = (network) => {
  if (network.length === 0) return 'none';
  if (!network.every(isVerifiedDtls)) return 'unknown';
  if (network.every((hop) => hop.route === 'direct')) return 'none';
  return network.every((hop) => hop.route !== 'unknown')
    ? 'ciphertext'
    : 'unknown';
};

// Parsed JSON is frozen in depth, so a description stays immutable
const freezeJson = (value) => {
  if (typeof value !== 'object' || value === null) return value;
  Object.freeze(value);
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i++) freezeJson(value[keys[i]]);
  return value;
};

const createPeer = (peer) => {
  if (!peer) return null;
  const { fingerprint, algorithm, verified } = peer;
  const credential = freezeJson(peer.credential ?? null);
  return Object.freeze({ fingerprint, algorithm, verified, credential });
};

// An endpoint session sets its values, any other key is dropped. Without
// them the endpoint is off
const createEndpoint = (values = {}) => {
  const { state = 'off', code = '', role = '', sealing = '' } = values;
  const { audience = '', binding = 'none', id = '' } = values;
  const peer = createPeer(values.peer);
  return Object.freeze({
    state,
    code,
    role,
    sealing,
    peer,
    audience,
    binding,
    id,
  });
};

// The one network hop of a link that a session can bind: WebRTC, else null
const boundHop = (hops) => {
  const network = hops.filter((hop) => hop.network);
  const hop = network.length === 1 ? network[0] : null;
  return hop?.link === 'webrtc' ? hop : null;
};

// Channel binding for a session role: both DTLS certificate fingerprints of
// the WebRTC hop, the initiator's first. Empty when no hop binds, null when
// a description lacks exactly one fingerprint and the hop can not be bound
const linkBinding = (hops, role) => {
  const hop = boundHop(hops);
  if (!hop) return '';
  const { fingerprints } = hop;
  if (!fingerprints) return null;
  const { local, remote } = fingerprints;
  const isInitiator = role === 'initiator';
  const first = isInitiator ? local : remote;
  const second = isInitiator ? remote : local;
  return `dtls|${first}|${second}`;
};

const hasVerifiedBinding = (endpoint) => {
  const isEstablished = endpoint.state === 'established';
  const isBound = endpoint.binding === 'dtls';
  return isEstablished && isBound && endpoint.peer?.verified === true;
};

const authenticationOf = (hop, isBound) => {
  if (hop.link !== 'webrtc') {
    return hop.authenticated === 'verified' ? 'none' : hop.authenticated;
  }
  if (!hop.fingerprints) return 'none';
  return isBound ? 'verified' : 'fingerprint';
};

// The hop's certificates in session role order are the ones bound. A
// description relayed from the side that holds the session has no binding
// and keeps verified only where that side reported it
const isBoundHop = (hop, endpoint, binding) => {
  if (binding === undefined) return hop.authenticated === 'verified';
  return linkBinding([hop], endpoint.role) === binding;
};

// Verified is never taken from the facts: it is the WebRTC hop an
// established session bound, with a peer key the application accepted
const authenticateHops = (hops, endpoint, binding) => {
  const bound = hasVerifiedBinding(endpoint) ? boundHop(hops) : null;
  return hops.map((hop) => {
    const isBound = hop === bound && isBoundHop(hop, endpoint, binding);
    const authenticated = authenticationOf(hop, isBound);
    if (authenticated === hop.authenticated) return hop;
    return createHop({ ...hop, authenticated });
  });
};

// One immutable JSON-safe description of a connection, derived fields included
// No hop at all is not a local connection, it is one nothing is known about.
// binding is the channel binding of the session, undefined when relayed
const describeProtection = (hops, endpointValues, binding) => {
  const endpoint = createEndpoint(endpointValues);
  const facts = hops.length === 0 ? [unknownHop()] : hops;
  const known = authenticateHops(facts, endpoint, binding);
  const network = known.filter((hop) => hop.network);
  return Object.freeze({
    version: PROTECTION_VERSION,
    hops: Object.freeze(known.slice()),
    endpoint,
    ordinary: deriveOrdinary(network, endpoint),
    selected: deriveSelected(network, endpoint),
    intermediaries: deriveIntermediaries(network),
  });
};

// Description of a link that is local: a MessagePort has no network behind it
const PORT_PROTECTION = describeProtection([portHop()]);

// Description of a link nothing is known about
const UNKNOWN_PROTECTION = describeProtection([unknownHop()]);

const sameProtection = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const isRecord = (value) =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isText = (value) => typeof value === 'string';

const readFingerprints = (value) => {
  if (value === null) return { ok: true, value: null };
  const { local, remote } = value ?? {};
  const ok = FINGERPRINT.test(local) && FINGERPRINT.test(remote);
  return { ok, value: ok ? { local, remote } : null };
};

const readRemote = (value) => {
  if (value === null) return { ok: true, value: null };
  const { address, port } = value ?? {};
  const ok = isText(address) && Number.isInteger(port);
  return { ok, value: ok ? { address, port } : null };
};

// Hop received from another context: every field is checked, none is kept
const readHop = (value) => {
  if (!isRecord(value)) return null;
  const { link, network, encryption, authenticated } = value;
  const { name, loopback, route } = value;
  const fingerprints = readFingerprints(value.fingerprints);
  const remote = readRemote(value.remote);
  const isValid =
    LINKS.includes(link) &&
    typeof network === 'boolean' &&
    ENCRYPTIONS.includes(encryption) &&
    AUTHENTICATIONS.includes(authenticated) &&
    isText(name) &&
    typeof loopback === 'boolean' &&
    ROUTES.includes(route) &&
    fingerprints.ok &&
    remote.ok;
  if (!isValid) return null;
  const fields = { link, network, encryption, authenticated, name };
  fields.loopback = loopback;
  fields.route = route;
  fields.fingerprints = fingerprints.value;
  fields.remote = remote.value;
  return createHop(fields);
};

// JSON text of a value, empty when it has none
const jsonText = (value) => {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '';
  }
};

// Credential is opaque JSON of at most 64 KiB, as a handshake carries it
const isCredential = (value) => {
  if (value === null || value === undefined) return true;
  const text = jsonText(value);
  const isJson = text !== '';
  return isJson && TEXT_ENCODER.encode(text).length <= MAX_CREDENTIAL_BYTES;
};

const readPeer = (value) => {
  if (value === null) return true;
  if (!isRecord(value)) return false;
  const { fingerprint, algorithm, verified, credential } = value;
  return (
    isText(fingerprint) &&
    ALGORITHMS.includes(algorithm) &&
    typeof verified === 'boolean' &&
    isCredential(credential)
  );
};

const isEndpoint = (value) =>
  isRecord(value) &&
  STATES.includes(value.state) &&
  CODES.includes(value.code) &&
  ROLES.includes(value.role) &&
  SEALINGS.includes(value.sealing) &&
  readPeer(value.peer) &&
  isText(value.audience) &&
  BINDINGS.includes(value.binding) &&
  isText(value.id);

// Protection received from another context, null when it is not one.
// Derived fields are computed again, never taken from the sender
const readProtection = (value) => {
  if (!isRecord(value) || value.version !== PROTECTION_VERSION) return null;
  if (!Array.isArray(value.hops) || !isEndpoint(value.endpoint)) return null;
  const hops = value.hops.map(readHop);
  if (hops.includes(null)) return null;
  return describeProtection(hops, value.endpoint);
};

module.exports = {
  PROTECTION_VERSION,
  MAX_CREDENTIAL_BYTES,
  isLoopback,
  platformCertifies,
  createHop,
  urlHop,
  socketHop,
  portHop,
  serviceWorkerHop,
  unknownHop,
  bridgeHop,
  webrtcHop,
  sdpFingerprints,
  routeFromStats,
  freezeJson,
  jsonText,
  createEndpoint,
  linkBinding,
  describeProtection,
  PORT_PROTECTION,
  UNKNOWN_PROTECTION,
  sameProtection,
  readHop,
  readProtection,
};
